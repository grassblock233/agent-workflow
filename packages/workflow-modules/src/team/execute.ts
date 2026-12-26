import { summarize } from './stages';
import { consult } from './consult';
import { enqueue } from '@weave/agent-node';
import { choose, define, fail, ok, schema, type Tool } from '@weave/tool';
import type { Execution, Outcome } from '@weave/workflow';
import { nonempty, strings, waiting } from '../shared';
import {
  BoardError,
  USER,
  announceReady,
  assign,
  candidates,
  claim,
  claimTask,
  mayWake,
  occupied,
  progress,
  releaseTask,
  send,
  settle,
  startDraft,
  taskView,
  type Assignment,
  type RunTask,
  type Team,
} from './board';
import { stopTeam } from './lifecycle';
import {
  checked,
  constrained,
  memberRole,
  openTeam,
  plan,
  resetPlan,
  supervisor,
  supervisorInputs,
  supplementTask,
  type ExecutionBoard,
  type TeamRuntime,
} from './plan';

type Work = Assignment;
const deliveryTools = new Set(['submit_task_result', 'report_blocker']);

function failure(error: unknown) {
  return error instanceof BoardError ? fail(error.code, error.details) : fail((error as Error).message);
}
function agents(b: ExecutionBoard, t: Team) {
  return {
    owner: b.instance,
    user: USER,
    members: t.members.map(({ name, id, status, template }) => ({ name, id, status, template })),
  };
}
function requestReplan(b: ExecutionBoard, t: Team, member: string, error: BoardError, key: string) {
  const detail = (error.details ?? {}) as { reason?: string };
  const reason = '成员申请重规划：' + (detail.reason ?? error.code);
  t.replanRequest = reason;
  try {
    send(b, t, member, b.instance, 'replan-' + key, reason, true, undefined, undefined, 'replan');
  } catch {
    /* The tool result still reports the reason when the inbox is unavailable. */
  }
}

function tools(b: ExecutionBoard, t: Team, a: Work, invocation: string): Tool[] {
  const list: Tool[] = [
    checked('list_agents', '列出本代成员、编排器与用户地址。', schema({}), () => agents(b, t)),
    checked('list_tasks', '查看共享任务板：推荐人、实际负责人、状态、等待原因与修订。', schema({}), () =>
      t.tasks.map((task) => taskView(t, task)),
    ),
    checked('read_design', '查看完整设计原文。', schema({}), () => b.design),
    checked<{ to: string; body: string; wake?: boolean; task?: string; replyTo?: string }>(
      'send_message',
      'to 填 list_agents 返回的 owner、成员 id 或 user，不能填成员名称或任务编号；wake 为 false 时仅通知。可带 task 和 replyTo 关联任务或原消息。',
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
      ({ to, body, wake, task, replyTo }, key) => ({
        id: send(b, t, a.member, to, key, body, wake ?? true, task, replyTo).id,
      }),
    ),
    define(
      'wait_agent',
      '等待唤醒消息。认领任务后应先结束本次回复，让宿主安排执行。',
      schema({}),
      (_, ctx) => {
        if (t.messages.some((m) => m.to === a.member && m.wake && !m.delivered)) return ok('已有新消息');
        a.inboxWait = 'inbox-' + ctx.key;
        return { status: 'waiting', wait: { kind: 'childInvocation', next: 'settle', id: a.inboxWait } };
      },
    ),
    define<{ task: string; revision: number }>(
      'claim_task',
      '认领一个就绪的共享任务。身份来自当前调用；校验活动代次、修订、未被认领、角色资格与前置完成。',
      schema({ task: nonempty, revision: { type: 'integer', minimum: 0 } }),
      (input, ctx) => {
        try {
          return ok(claimTask(b, t, a.member, a.invocation ?? '', ctx.key, input.task, input.revision));
        } catch (error) {
          return failure(error);
        }
      },
    ),
    define<{ task: string; revision?: number }>(
      'release_task',
      '释放本人尚未开始执行的任务，让其他合格成员认领。',
      schema({ task: nonempty, revision: { type: 'integer', minimum: 0 } }, ['task']),
      (input, ctx) => {
        if (ctx.signal.aborted) return fail('CANCELLED');
        try {
          return ok(releaseTask(b, t, a.member, input.task, input.revision));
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
      depends: string[];
      target: string;
      verification: string;
      role?: string;
      assignee?: string;
      basis: string;
    }>(
      'create_task',
      '在已批准范围内补充任务：填写所依据的获准任务 basis。越界请求交编排器重规划。',
      schema(
        {
          id: nonempty,
          title: nonempty,
          description: nonempty,
          member: nonempty,
          depends: strings,
          target: nonempty,
          verification: nonempty,
          role: nonempty,
          assignee: nonempty,
          basis: nonempty,
        },
        ['id', 'title', 'description', 'depends', 'target', 'verification', 'basis'],
      ),
      (input, ctx) => {
        if (ctx.signal.aborted) return fail('CANCELLED');
        try {
          const task = supplementTask(b, t, { kind: 'member', id: a.member }, input as never, ctx.key);
          return ok(task);
        } catch (error) {
          if (error instanceof BoardError && error.code === 'REPLAN_REQUIRED')
            requestReplan(b, t, a.member, error, ctx.key);
          return failure(error);
        }
      },
    ),
  ];
  if (a.task)
    list.push(
      checked<{ revision: number; text: string }>(
        'update_task',
        '更新本人任务进展。',
        schema({ revision: { type: 'integer' }, text: nonempty }),
        ({ revision, text }) => progress(t, a.member, a.task!, revision, text),
      ),
      checked<{ result: string }>(
        'submit_task_result',
        '报告本人任务的执行结果、验证情况和遗留问题。写入已在共享工作区生效。',
        schema({ result: nonempty }),
        ({ result }) => {
          if (
            a.invocation !== invocation ||
            a.ended !== undefined ||
            !t.tasks.some(
              (task) =>
                task.id === a.task &&
                task.revision === a.taskRevision &&
                task.assignment === a.id &&
                task.owner === a.member,
            )
          )
            throw Error('ASSIGNMENT_STALE');
          if (a.problem || a.report) throw Error('ALREADY_REPORTED');
          a.report = result;
          return '已登记，请回复最终正文';
        },
      ),
      checked<{ reason: string }>(
        'report_blocker',
        '报告无法继续的业务阻塞。',
        schema({ reason: nonempty }),
        ({ reason }) => {
          if (a.report || a.problem) throw Error('ALREADY_REPORTED');
          a.problem = reason;
          t.status = 'blocked';
          t.blockReason = reason;
          return '停止新分派';
        },
      ),
    );
  return a.deliveryRetry ? list.filter(tool => deliveryTools.has(tool.definition.name)) : list;
}
function ready(t: Team, a: Work) {
  return a.inboxWait && (a.resume || t.messages.some((m) => m.to === a.member && m.wake && !m.delivered));
}
async function run(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
  a: Work,
): Promise<Outcome | undefined> {
  const m = t.members.find((member) => member.id === a.member);
  if (!m || m.status === 'released') return undefined;
  m.status = 'running';
  const task = t.tasks.find((item) => item.id === a.task);
  if (task && task.assignment === a.id) delete task.wait;
  const retryDelivery = (): Outcome | undefined => {
    const retry = a.deliveryRetry ??= { attempt: 0, pending: true };
    retry.pending = true;
    const id = a.id + '-delivery-' + retry.attempt;
    const answer = rt.result(ctx.slot, id, choose(
      'task_delivery',
      '任务「' + task!.title + '」未收到执行报告。重试仅让原成员补交报告，保留已有修改。取消将终止本轮运行。',
      ['仅重试交付', '取消运行'],
    ))?.[0][0];
    if (!answer) {
      m.status = 'waiting';
      task!.wait = '等待补交执行报告';
      a.waits = [id];
      ctx.save('assignment.delivery_waiting');
      return waiting(id, 'task_delivery');
    }
    if (answer !== '仅重试交付') return { status: 'cancelled' };
    retry.pending = false;
    retry.attempt++;
    delete a.waits;
    ctx.save('assignment.delivery_retry');
  };
  if (a.deliveryRetry?.pending) return retryDelivery();
  const retry = a.deliveryRetry;
  const role = memberRole(rt, ctx, m);
  let partner;
  try {
    partner = await rt.agent(ctx, {
      key: 'work-' + a.id + (retry ? '-delivery-' + retry.attempt : ''),
      definition: constrained(role),
      reuse: m.instance,
      restrictCwd: true,
      requireFinalText: true,
      task: retry
        ? '仅补交任务「' + task!.title + '」的执行报告。依据已有执行记录用 submit_task_result 的 result 报告成果和验证情况。无法确认时用 report_blocker。不要重新执行任务。'
        : task
        ? '按已认领任务执行。在用户选择的共享工作区操作，文件和 Shell 使用同一根目录。读取并保留已有改动，修改立即生效。其他成员可能同时修改同一文件，请用消息协调并在写前复读。完成后用 submit_task_result 的 result 报告结果和验证情况。无法完成用 report_blocker。可用 update_task 报告进展；可在批准范围内 create_task 补充任务、claim_task 认领其他就绪任务、release_task 释放尚未开始的任务，并通过 send_message（可带 replyTo）联系成员或用户。不要自行切换分支、提交或推送。\n' +
          (b.revisionScope
            ? '本任务的用户要求与整轮约束 ' +
              JSON.stringify({
                tasks: b.revisionScope.tasks.filter((r) => task.revisionIds?.includes(r.id)),
                generalInstruction: b.revisionScope.generalInstruction,
              }) +
              '\n'
            : '') +
          JSON.stringify(taskView(t, task))
        : '这是协调调用：查看任务板，用 claim_task 认领就绪且符合资格的任务；可在获准范围内用 create_task 补充任务，并向其他成员、编排器或 user 发送消息。认领后结束本次回复，宿主会安排执行；不要写文件或执行任务。\n可用地址 ' +
          JSON.stringify(agents(b, t)),
      extra: (_, inv) => tools(b, t, a, inv.id),
      grantedTools: task && !retry ? role.tools : [],
      permitted: (name, args) =>
        (!retry || deliveryTools.has(name)) &&
        !ctx.signal.aborted &&
        a.ended === undefined &&
        b.teams.at(-1) === t &&
        t.status !== 'closed' &&
        (!task || (task.owner === a.member && task.assignment === a.id)) &&
        (!['write_file', 'apply_patch', 'shell'].includes(name) ||
          (!!task && !a.report && !a.problem && !(args as { background?: boolean })?.background)),
      beforePrepare: (agent, inv) => {
        a.invocation = inv.id;
        for (const msg of claim(t, m.id, inv.id))
          enqueue(agent, { id: msg.id, source: '团队消息 ' + msg.from, text: msg.body });
      },
      settle: (wait) => {
        if (wait.kind !== 'childInvocation' || wait.id !== a.inboxWait || !ready(t, a)) return;
        const reason = a.resume;
        delete a.resume;
        delete a.inboxWait;
        return ok(reason ?? '收到消息');
      },
    });
  } catch (error) {
    if (a.ended !== undefined || t.status === 'closed') {
      await rt.closeTools(m.instance).catch(() => undefined);
      return undefined;
    }
    throw error;
  }
  const { outcome } = partner;
  // 改派或关闭后，旧调用不能再登记任何结果。
  if (a.ended !== undefined || t.status === 'closed') {
    await rt.closeTools(m.instance).catch(() => undefined);
    return undefined;
  }
  if (task && (task.assignment !== a.id || task.owner !== a.member)) {
    await rt.closeTools(m.instance).catch(() => undefined);
    return undefined;
  }
  if (outcome.status === 'waiting') {
    m.status = 'waiting';
    a.waits = outcome.waits;
    if (task) task.wait = a.inboxWait ? '等待消息或用户答复' : '等待用户或外部操作';
    ctx.save('assignment.waiting');
    return outcome;
  }
  if (outcome.status !== 'completed') return outcome;
  await rt.closeTools(m.instance);
  if (
    a.ended !== undefined ||
    ctx.signal.aborted ||
    a.invocation !== partner.inv.id ||
    (task && (task.assignment !== a.id || task.owner !== a.member))
  )
    return undefined;
  if (task && !a.problem && !a.report) return retryDelivery();
  settle(
    t,
    a,
    String(outcome.output.text),
    task ? (a.problem ? { blocked: a.problem } : { result: a.report! }) : undefined,
  );
  ctx.save('assignment.ended');
  return undefined;
}
function dependencyReady(t: Team, task: RunTask) {
  return task.depends.every((id) => t.tasks.some((d) => d.id === id && d.result));
}
function liveAssignment(t: Team, task: RunTask) {
  return task.assignment
    ? t.assignments.find((a) => a.id === task.assignment && a.ended === undefined)
    : undefined;
}
function dispatch(b: ExecutionBoard, t: Team) {
  if (t.status !== 'active') return;
  // 先计算等待中的已认领任务，给模型和界面一个明确原因。
  for (const task of t.tasks) {
    if (task.result || !task.owner || liveAssignment(t, task)) continue;
    const owner = t.members.find((m) => m.id === task.owner);
    let wait: string | undefined;
    if (!owner || owner.status === 'released') wait = '负责人已释放';
    else if (!dependencyReady(t, task)) wait = '等待前置任务完成';
    else if (owner.status !== 'idle') wait = '等待成员结束当前调用';
    else if (occupied(t) >= b.limits.concurrency) wait = '等待并发名额';
    else wait = '等待宿主调度';
    if (wait) task.wait = wait;
    else delete task.wait;
  }
  for (const task of t.tasks) {
    if (t.status !== 'active' || occupied(t) >= b.limits.concurrency) break;
    if (task.result || !task.owner || liveAssignment(t, task) || !dependencyReady(t, task)) continue;
    const owner = t.members.find((m) => m.id === task.owner);
    if (!owner || owner.status !== 'idle') continue;
    assign(b, t, owner.id, task.id);
  }
  for (const m of t.members) {
    if (t.status !== 'active') break;
    if (m.status !== 'idle') continue;
    // 拥有可执行任务的成员先等待工作名额，不把名额花在协调调用上。
    if (
      t.tasks.some(
        (task) => task.owner === m.id && !task.result && !liveAssignment(t, task) && dependencyReady(t, task),
      )
    )
      continue;
    if (!mayWake(b, t)) continue;
    if (t.messages.some((msg) => msg.to === m.id && !msg.delivered && msg.wake)) assign(b, t, m.id);
  }
}
function stallToken(t: Team, suspended: Set<Work>) {
  return JSON.stringify({
    status: t.status,
    tasks: t.tasks.map((task) => [
      task.id,
      task.revision,
      task.owner ?? null,
      task.assignment ?? null,
      task.result ?? null,
      task.blocker ?? null,
    ]),
    waits: [...suspended].map((a) => a.member).sort(),
    inbox: t.messages
      .filter((m) => m.wake && !m.delivered)
      .map((m) => m.id)
      .sort(),
    replan: t.replanRequest ?? null,
    blocked: t.blockReason ?? null,
  });
}
async function settleSuspended(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
  suspended: Set<Work>,
) {
  for (const a of [...suspended]) {
    if (a.ended !== undefined) {
      suspended.delete(a);
      continue;
    }
    const m = t.members.find((member) => member.id === a.member);
    if (m) await rt.stopCall(m.instance, b.slot).catch(() => undefined);
    settle(t, a, '团队交接', { released: '团队交接' });
    suspended.delete(a);
  }
  ctx.save('team.handed');
}
async function schedule(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
): Promise<Outcome | undefined> {
  const running = new Map<Work, Promise<{ a: Work; out?: Outcome; error?: unknown }>>();
  const suspended = new Set<Work>();
  for (;;) {
    if (t.consultation) {
      const outcome = await consult(rt, ctx, b, t, t.consultation.reason);
      if (outcome) return outcome;
      continue;
    }
    if (!t.coordinated && t.status === 'active') {
      t.coordinated = true;
      announceReady(b, t);
      const outcome = await consult(rt, ctx, b, t, '团队已激活，请查看任务板并通知候选成员认领就绪任务。');
      if (outcome) return outcome;
      ctx.slot.state.consulted = stallToken(t, suspended);
      continue;
    }
    if (!ctx.signal.aborted && !ctx.paused()) {
      if (announceReady(b, t)) ctx.save('team.notice');
      dispatch(b, t);
      for (const a of t.assignments) {
        if (a.ended !== undefined || running.has(a)) continue;
        if (
          suspended.has(a) &&
          !ready(t, a) &&
          !a.waits?.some((id) => rt.job.interactions?.[id]?.status === 'Answered')
        )
          continue;
        const m = t.members.find((member) => member.id === a.member);
        if (!m || m.status === 'released') continue;
        if (m.status === 'waiting') {
          if (a.task && occupied(t) >= b.limits.concurrency) continue;
          m.status = 'running';
        }
        if (m.status !== 'running') continue;
        suspended.delete(a);
        running.set(
          a,
          run(rt, ctx, b, t, a).then(
            (out) => ({ a, out }),
            (error) => ({ a, error }),
          ),
        );
      }
    }
    if (running.size) {
      const { a, out, error } = await Promise.race(running.values());
      running.delete(a);
      if (error) {
        if (a.ended !== undefined || t.status === 'closed') continue;
        await Promise.all(running.values());
        throw error;
      }
      if (out && out.status !== 'waiting') {
        await Promise.all(running.values());
        return out;
      }
      if (out) suspended.add(a);
      continue;
    }
    if (ctx.signal.aborted) return { status: 'cancelled' };
    if (ctx.paused()) return { status: 'paused' };
    for (const a of suspended) if (a.ended !== undefined) suspended.delete(a);
    if (t.status === 'handed') return;
    if (t.status === 'blocked') return;
    // 关闭接收新任务后处理剩余调用；先同步拒绝新增，再等待挂起调用收尾。
    if (t.status === 'closing' || (t.status === 'active' && t.tasks.every((task) => task.result))) {
      if (t.status === 'active') {
        t.status = 'closing';
        ctx.save('team.closing');
      }
      if (suspended.size) await settleSuspended(rt, ctx, b, t, suspended);
      if (t.tasks.every((task) => task.result) && !t.assignments.some((a) => a.ended === undefined)) {
        t.status = 'handed';
        ctx.save('team.handed');
        return;
      }
      // 崩溃恢复可能落在关闭检查点；仍有未完成任务时恢复接收并继续推进。
      t.status = 'active';
      ctx.save('team.reopen');
      continue;
    }
    const requested = t.messages.some((msg) => msg.to === b.instance && msg.wake && !msg.delivered);
    const external = [...suspended].flatMap((a) => a.waits?.filter((id) => id !== a.inboxWait) ?? []);
    const deadlock = suspended.size > 0 && !external.length;
    const unowned = t.tasks.filter((task) => !task.result && !task.owner && dependencyReady(t, task));
    const pendingWakes = t.members.some(
      (m) => m.status === 'idle' && t.messages.some((msg) => msg.to === m.id && msg.wake && !msg.delivered),
    );
    const unclaimable = unowned.filter((task) => candidates(t, task).length === 0);
    const token = stallToken(t, suspended);
    const need = requested || deadlock || unowned.length > 0 || pendingWakes || Boolean(t.replanRequest);
    if (need && mayWake(b, t) && ctx.slot.state.consulted !== token) {
      ctx.slot.state.consulted = token;
      const reason = requested
        ? '收到成员或用户请求'
        : t.replanRequest
          ? t.replanRequest
          : unclaimable.length
            ? '存在无人可认领的任务：' + unclaimable.map((task) => task.id).join('、')
            : unowned.length
              ? '存在就绪任务待认领：' + unowned.map((task) => task.id).join('、')
              : '所有成员都在等待消息';
      const outcome = await consult(rt, ctx, b, t, reason);
      if (outcome) return outcome;
      ctx.slot.state.consulted = stallToken(t, suspended);
      continue;
    }
    if (external.length) return { status: 'waiting', reason: 'team', waits: external };
    if (t.replanRequest && ctx.slot.state.consulted === token) {
      t.status = 'blocked';
      t.blockReason = t.replanRequest;
      return;
    }
    if (unclaimable.length) {
      t.status = 'blocked';
      t.blockReason = '无人可认领任务：' + unclaimable.map((task) => task.id).join('、');
      return;
    }
    const quotaFull = (pendingWakes || unowned.length > 0 || requested || deadlock) && !mayWake(b, t);
    if (deadlock && !quotaFull && !unowned.length && !pendingWakes) {
      const recovery = JSON.stringify([t.id, token, t.messages.length]);
      if (ctx.slot.state.lastRecovery === recovery) {
        t.status = 'blocked';
        t.blockReason = '自动解除等待后成员再次互等，任务和消息均无进展';
        return;
      }
      ctx.slot.state.lastRecovery = recovery;
      for (const a of suspended) a.resume = '系统已自动解除互等，请根据现有信息继续或报告阻塞';
      ctx.save('team.resumed');
      continue;
    }
    if (quotaFull || suspended.size || pendingWakes || unowned.length || requested) {
      const id = t.id + '-stalled-' + (ctx.slot.state.stalls ?? 0);
      const prompt = choose(
        'team_stalled',
        quotaFull ? '团队唤醒额度已用完' : '团队无法继续推进',
        quotaFull ? ['增加一次唤醒', '仅保留消息', '取消'] : ['重新协调', '取消'],
      );
      const answer = rt.result(ctx.slot, id, prompt)?.[0][0];
      if (!answer) return waiting(id, 'team_stalled');
      if (answer === '取消') return { status: 'cancelled' };
      ctx.slot.state.stalls = Number(ctx.slot.state.stalls ?? 0) + 1;
      if (answer === '增加一次唤醒') t.extraWakes = (t.extraWakes ?? 0) + 1;
      else if (answer === '仅保留消息') {
        for (const msg of t.messages) if (!msg.delivered) msg.wake = false;
      } else if (answer === '重新协调') {
        t.extraWakes = (t.extraWakes ?? 0) + 1;
        delete ctx.slot.state.consulted;
      }
      continue;
    }
    if ((t.status as Team['status']) === 'blocked') return;
    if (!t.tasks.every((task) => task.result)) throw Error('TEAM_STALLED');
    t.status = 'closing';
    ctx.save('team.closing');
  }
}
async function closeTeam(rt: TeamRuntime, b: ExecutionBoard, reason = '团队关闭') {
  const t = b.teams.at(-1);
  if (!t || t.status === 'closed') return;
  if (b.archivedHandoff) {
    t.status = 'closed';
    return;
  }
  await stopTeam(rt, b, t, reason);
  for (const m of t.members) {
    await rt.releaseRole(m.instance, b.slot);
    m.status = 'released';
  }
  t.status = 'closed';
}
export async function executeTeam(rt: TeamRuntime, ctx: Execution): Promise<Outcome> {
  const boards = (rt.job.boards ??= []);
  const owner = ctx.node.id;
  let b = boards.find((b) => b.run === ctx.run.id && b.frame === ctx.frame.id && b.owner === owner);
  const { design, feedback, prompt } = supervisorInputs(ctx);
  if (!b) {
    const c = ctx.node.config,
      scope = JSON.stringify([ctx.run.id, ctx.frame.id, owner]);
    b = {
      run: ctx.run.id,
      frame: ctx.frame.id,
      owner,
      scope,
      slot: ctx.slot.id,
      design,
      instance: rt.createRole({ ...ctx.slot, id: scope }, supervisor(rt, ctx)),
      limits: {
        members: Number(c.members ?? 6),
        concurrency: Number(c.concurrency ?? 4),
        wakes: Number(c.wakes ?? 16),
      },
      plans: [],
      teams: [],
    };
    startDraft(b, feedback ?? '初始计划');
    boards.push(b);
  } else if (b.slot !== ctx.slot.id) {
    if (b.design !== design) throw Error('DESIGN_CHANGED');
    const scope = b.reviews?.at(-1)?.scope;
    await closeTeam(rt, b, '团队交接');
    if (scope || b.archivedHandoff) {
      b.revisionScope = scope;
      if (!b.archivedHandoff) await rt.releaseRole(b.instance, b.scope);
      delete b.archivedHandoff;
      b.instance = rt.createRole({ ...ctx.slot, id: b.scope }, supervisor(rt, ctx));
    }
    b.slot = ctx.slot.id;
    startDraft(b, feedback ?? '重新编排');
  }
  for (;;) {
    const pending = await plan(rt, ctx, b, prompt);
    if (pending) return pending;
    const team = b.teams.find((t) => t.version === b!.plans.at(-1)!.version) ?? openTeam(rt, ctx, b);
    if (announceReady(b, team)) ctx.save('team.notice');
    const outcome = await schedule(rt, ctx, b, team);
    if (outcome) return outcome;
    if (team.status === 'handed') return summarize(rt, ctx, b);
    const reason =
      team.blockReason ??
      (team.assignments
        .map((a) => a.blocked)
        .filter(Boolean)
        .join('\n') ||
        '成员已移除');
    const paths = ctx.frame.graph.edges.filter((edge) => edge.kind === 'feedback' && edge.to === owner);
    const back = paths[0];
    if (paths.length !== 1 || back?.kind !== 'feedback') return { status: 'blocked', reason };
    const counts = (ctx.frame.feedbackCounts ??= {});
    const used = counts[back.from] ?? 0;
    if (used >= (back.limit ?? ctx.run.feedbackLimit)) {
      const id = team.id + '-blocked';
      const answer = rt.result(
        ctx.slot,
        id,
        choose('team_limit', '团队阻塞，已达到退回上限', ['再执行一轮', '终止'], { reason, team: team.id }),
      );
      if (!answer) return waiting(id, 'team_limit');
      if (answer[0][0] === '终止') return { status: 'cancelled' };
    }
    await closeTeam(rt, b, '团队交接');
    counts[back.from] = used + 1;
    startDraft(b, reason);
    resetPlan(ctx);
    ctx.save('team.replan');
  }
}

export async function exitTeams(rt: TeamRuntime, ctx: Execution): Promise<Outcome> {
  for (const b of rt.job.boards ?? []) {
    if (b.run !== ctx.run.id || b.frame !== ctx.frame.id || ctx.frame.slots[b.owner]?.id !== b.slot) continue;
    await closeTeam(rt, b);
    if (!b.archivedHandoff) await rt.releaseRole(b.instance, b.scope);
  }
  return { status: 'completed', output: ctx.input };
}
