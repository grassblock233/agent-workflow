import { randomUUID } from 'node:crypto';
import { enqueue } from '@weave/agent-node';
import { define, fail, ok, schema } from '@weave/tool';
import type { Execution, Outcome } from '@weave/workflow';
import { nonempty, strings } from '../shared';
import {
  BoardError,
  USER,
  announceReady,
  claim,
  releaseOwnedTasks,
  reassignTask,
  send,
  taskView,
  type MemberSpec,
  type Team,
} from './board';
import { quiesceAssignment, quiesceTeam } from './leases';
import {
  checked,
  supplementMember,
  supplementTask,
  constrained,
  supervisorDefinition,
  type ExecutionBoard,
  type TeamRuntime,
} from './plan';

function failure(error: unknown) {
  return error instanceof BoardError ? fail(error.code, error.details) : fail((error as Error).message);
}
export async function consult(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
  reason: string,
): Promise<Outcome | undefined> {
  if (!t.consultation) {
    t.consultation = { key: 'consult-' + randomUUID(), reason };
    t.wakes++;
  }
  const { outcome, inv } = await rt.agent(ctx, {
    frameOwner: b.owner,
    reuse: b.instance,
    ...supervisorTools(rt, ctx, b, t),
    key: t.consultation.key,
    task:
      t.consultation.reason +
      (t.consultation.reason.endsWith('。') ? '' : '。') +
      '通过 send_message 直接答复成员，必要时用 reassign_task 改派、create_task 补充任务、create_agent 或 remove_agent 调整成员，或在无法继续时用 request_replan 申请重编排。不要直接修改文件或任务板状态。\n' +
      JSON.stringify({
        team: { id: t.id, generation: t.generation, status: t.status, wakes: t.wakes },
        ...teamView(b, t),
        tasks: t.tasks.map((task) => taskView(t, task)),
        worktrees: worktreeView(b),
      }),
    beforePrepare: (agent, invocation) => {
      if (!t.invocations?.includes(invocation.id)) (t.invocations ??= []).push(invocation.id);
      for (const msg of claim(t, b.instance, invocation.id))
        enqueue(agent, { id: msg.id, source: '团队消息 ' + msg.from, text: msg.body });
    },
  });
  if (!t.invocations?.includes(inv.id)) (t.invocations ??= []).push(inv.id);
  if (outcome.status !== 'completed') return outcome;
  delete t.consultation;
  ctx.save('team.consulted');
}

function teamView(b: ExecutionBoard, t: Team) {
  return {
    owner: b.instance,
    user: USER,
    members: t.members.map(({ name, id, status, template, model }) => ({
      name,
      id,
      status,
      template,
      ...(model ? { model } : {}),
    })),
  };
}
function worktreeView(b: ExecutionBoard) {
  return b.leases.map((lease) => ({
    id: lease.id,
    team: lease.team,
    version: lease.tree.version,
    branch: lease.tree.branch,
    path: lease.tree.path,
    head: lease.tree.head,
    writer: lease.writer,
    reason: lease.reason,
    removed: lease.tree.removed,
  }));
}

// Keep the execution-time tool definitions stable across turns in the same supervisor history.
// The host checks the current phase and lease again at dispatch time.
export function supervisorTools(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
  conflict?: { writable: (path: string) => boolean; block: (reason: string) => void },
) {
  const member = (id: string) => t.members.find((m) => m.id === id);
  const stop = (memberId: string) => {
    const m = member(memberId);
    if (!m) throw new BoardError('MEMBER_FORBIDDEN');
    const active = t.assignments.find((a) => a.member === m.id && a.ended === undefined);
    return active;
  };
  const definition = supervisorDefinition(rt, ctx.node.config);
  const grantedTools = (definition.tools ?? []).filter((name) =>
    ['read_file', 'grep', 'glob', 'ask_user', 'write_file'].includes(name),
  );
  return {
    definition: constrained(definition),
    grantedTools,
    permitted(name: string, args: unknown) {
      if (name === 'write_file') return !!conflict?.writable((args as { path: string }).path);
      if (name === 'report_blocker') return !!conflict;
      return (
        t.status === 'active' ||
        grantedTools.includes(name) ||
        ['list_agents', 'list_tasks', 'list_worktrees', 'collect_agent'].includes(name)
      );
    },
    extra: () => [
      checked<{ reason: string }>(
        'report_blocker',
        '报告不能安全解决的合并冲突。',
        schema({ reason: nonempty }),
        ({ reason }) => {
          if (!conflict) throw Error('NO_CONFLICT');
          conflict.block(reason);
          return '已登记';
        },
      ),
      checked('list_agents', '成员、编排器与用户地址。', schema({}), () => teamView(b, t)),
      checked('list_tasks', '查看共享任务板、实际负责人、等待与阻塞原因。', schema({}), () =>
        t.tasks.map((task) => taskView(t, task)),
      ),
      checked('list_worktrees', '查看逻辑工作树和写入者。', schema({}), () => worktreeView(b)),
      checked<{ to: string; body: string; wake?: boolean; task?: string; replyTo?: string }>(
        'send_message',
        'to 填成员列表中的 id 或 user，不能填成员名称或任务编号；wake 为 false 时仅通知。',
        schema(
          {
            to: nonempty,
            body: nonempty,
            wake: { type: 'boolean' },
            task: nonempty,
            replyTo: nonempty,
          },
          ['to', 'body'],
        ),
        ({ to, body, wake, task, replyTo }, key) =>
          send(b, t, b.instance, to, key, body, wake ?? true, task, replyTo).id,
      ),
      define<{ name: string; template: string; model?: string; followRole?: boolean }>(
        'create_agent',
        '在批准的模板与模型范围内补充普通成员，不能创建子编排器。',
        schema(
          {
            name: nonempty,
            template: nonempty,
            model: nonempty,
            followRole: { type: 'boolean' },
          },
          ['name', 'template'],
        ),
        ({ followRole, ...input }, _ctx) => {
          try {
            const spec: MemberSpec = { ...input };
            if (followRole) {
              if (spec.model) return fail('INVALID_MODEL');
              spec.model = rt.role(spec.template).model;
            }
            const added = supplementMember(rt, ctx, b, t, spec, b.instance);
            return ok({ name: added.name, id: added.id, status: added.status, template: added.template });
          } catch (error) {
            return failure(error);
          }
        },
      ),
      define<{ task: string; member: string; revision?: number; reason?: string }>(
        'reassign_task',
        '改派任务。先停止旧执行、核对现场并回收写入权，再变更负责人；现场待核验时拒绝交接。',
        schema(
          {
            task: nonempty,
            member: nonempty,
            revision: { type: 'integer', minimum: 0 },
            reason: nonempty,
          },
          ['task', 'member'],
        ),
        async (input, _ctx) => {
          try {
            const task = t.tasks.find((item) => item.id === input.task);
            if (!task) return fail('UNKNOWN_TASK');
            if (input.revision !== undefined && task.revision !== input.revision)
              return fail('TASK_STALE', { task: taskView(t, task) });
            const active = task.assignment
              ? t.assignments.find((a) => a.id === task.assignment && a.ended === undefined)
              : undefined;
            if (active) {
              const stopped = await quiesceAssignment(
                rt,
                ctx,
                b,
                t,
                active,
                '改派给 ' + (member(input.member)?.name ?? input.member),
              );
              if (!stopped.ok) return fail(stopped.code ?? 'EFFECT_UNKNOWN', { task: taskView(t, task) });
            }
            // 停止旧调用会结束旧分派并递增任务修订；此时归属校验已使用调用方给出的修订。
            const next = reassignTask(b, t, input.task, input.member);
            announceReady(b, t);
            return ok(next);
          } catch (error) {
            return failure(error);
          }
        },
      ),
      define<{
        id: string;
        title: string;
        description: string;
        member?: string;
        tree: string;
        depends: string[];
        target: string;
        verification: string;
        role?: string;
        assignee?: string;
        basis: string;
      }>(
        'create_task',
        '在批准范围内补充任务，记录来源、创建者与依据。越界请求需 request_replan。',
        schema(
          {
            id: nonempty,
            title: nonempty,
            description: nonempty,
            member: nonempty,
            tree: nonempty,
            depends: strings,
            target: nonempty,
            verification: nonempty,
            role: nonempty,
            assignee: nonempty,
            basis: nonempty,
          },
          ['id', 'title', 'description', 'tree', 'depends', 'target', 'verification', 'basis'],
        ),
        (input, ctx) => {
          try {
            return ok(supplementTask(b, t, { kind: 'supervisor', id: b.instance }, input as never, ctx.key));
          } catch (error) {
            return failure(error);
          }
        },
      ),
      define<{ id: string }>(
        'collect_agent',
        '读取成员最近一次分派状态。',
        schema({ id: nonempty }),
        ({ id }) => {
          const m = member(id);
          if (!m) return fail('MEMBER_FORBIDDEN');
          return ok({
            member: { id: m.id, name: m.name, status: m.status },
            assignment: t.assignments.filter((a) => a.member === m.id).at(-1) ?? null,
          });
        },
      ),
      define<{ member: string }>(
        'stop_agent',
        '停止当前分派并保留成员；任务保持未核实，团队进入阻塞。',
        schema({ member: nonempty }),
        async ({ member: id }) => {
          try {
            const m = member(id);
            if (!m) return fail('MEMBER_FORBIDDEN');
            if (m.status === 'released') return ok(m.status);
            const active = stop(m.id);
            if (active) {
              const stopped = await quiesceAssignment(rt, ctx, b, t, active, '分派中止');
              if (!stopped.ok) return fail(stopped.code ?? 'EFFECT_UNKNOWN', { task: active.task });
            }
            t.status = 'blocked';
            t.blockReason = '分派中止';
            return ok(m.status);
          } catch (error) {
            return failure(error);
          }
        },
      ),
      define<{ member: string }>(
        'remove_agent',
        '停止分派并回收本代成员；未完成任务回到待认领，现场待核验时拒绝移除。',
        schema({ member: nonempty }),
        async ({ member: id }) => {
          try {
            const m = member(id);
            if (!m) return fail('MEMBER_FORBIDDEN');
            if (m.status === 'released') return ok(m.status);
            const active = stop(m.id);
            if (active) {
              const stopped = await quiesceAssignment(rt, ctx, b, t, active, '成员移除');
              if (!stopped.ok) return fail(stopped.code ?? 'EFFECT_UNKNOWN', { task: active.task });
            }
            releaseOwnedTasks(t, m.id);
            await rt.releaseRole(m.instance, b.slot);
            m.status = 'released';
            announceReady(b, t);
            return ok(m.status);
          } catch (error) {
            return failure(error);
          }
        },
      ),
      define<{ reason: string }>(
        'request_replan',
        '停止当前工作、核对并回收写入权后申请重新规划。现场待核验时失败并保持隔离。',
        schema({ reason: nonempty }),
        async ({ reason: why }) => {
          try {
            const stopped = await quiesceTeam(rt, ctx, b, t, why);
            if (!stopped.ok) return fail(stopped.code ?? 'EFFECT_UNKNOWN', { task: stopped.task });
            t.status = 'blocked';
            t.blockReason = why;
            t.replanRequest = why;
            return ok({ replan: true, reason: why });
          } catch (error) {
            return failure(error);
          }
        },
      ),
    ],
  };
}
