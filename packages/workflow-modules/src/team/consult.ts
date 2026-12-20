import { randomUUID } from 'node:crypto';
import { enqueue } from '@weave/agent-node';
import { define, fail, ok, schema } from '@weave/tool';
import type { Execution, Outcome } from '@weave/workflow';
import { nonempty } from '../shared';
import { assign, claim, participant, send, settle, type Team } from './board';
import { checked, supervisor, type ExecutionBoard, type TeamRuntime } from './plan';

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
  const action = (remove: boolean) =>
    define<{ member: string }>(
      remove ? 'remove_agent' : 'stop_agent',
      remove ? '停止分派并回收本代成员。' : '停止当前分派，保留成员。',
      schema({ member: nonempty }),
      async ({ member }) => {
        try {
          const m = t.members.find((m) => m.id === member);
          if (!m) return fail('MEMBER_FORBIDDEN');
          if (m.status === 'released') return ok(m.status);
          const work = t.assignments.find((a) => a.member === member && a.ended === undefined);
          if (work) {
            await rt.stopCall(m.instance, b.slot);
            const lease = b.leases.find((l) => l.writer === work.id);
            if (lease) {
              if (!rt.canClean(lease.tree.path)) return fail('CLEANUP_UNCONFIRMED');
              lease.reason = '分派中止，保留现场';
              delete lease.writer;
            }
            settle(t, work, '编排器停止分派', { blocked: '分派中止' });
          }
          if (remove) {
            await rt.releaseRole(m.instance, b.slot);
            m.status = 'released';
            if (t.tasks.some((task) => task.member === m.name && !task.sha)) t.status = 'blocked';
          }
          return ok(m.status);
        } catch (error) {
          return fail((error as Error).message);
        }
      },
    );
  const { outcome } = await rt.agent(ctx, {
    frameOwner: b.owner,
    reuse: b.instance,
    definition: supervisor(rt, ctx),
    key: t.consultation.key,
    task:
      t.consultation.reason +
      '。通过 send_message 直接答复成员，必要时停止分派。\n' +
      JSON.stringify({
        members: t.members.map(({ name, id, status }) => ({ name, id, status })),
        tasks: t.tasks,
      }),
    beforePrepare: (agent, inv) => {
      for (const msg of claim(t, b.instance, inv.id))
        enqueue(agent, { id: msg.id, source: '团队消息 ' + msg.from, text: msg.body });
    },
    extra: () => [
      checked('list_agents', '成员及当前状态。', schema({}), () =>
        t.members.map(({ id, name, status }) => ({ id, name, status })),
      ),
      checked('list_tasks', '查看任务板与分派。', schema({}), () => ({
        tasks: t.tasks,
        assignments: t.assignments,
      })),
      checked('list_worktrees', '查看逻辑树和写入者。', schema({}), () =>
        b.leases.map((l) => ({ id: l.id, version: l.tree.version, head: l.tree.head, writer: l.writer })),
      ),
      checked<{ to: string; body: string; wake?: boolean }>(
        'send_message',
        '定向答复成员。',
        schema({ to: nonempty, body: nonempty, wake: { type: 'boolean' } }, ['to', 'body']),
        ({ to, body, wake }, key) => send(b, t, b.instance, to, key, body, wake).id,
      ),
      checked<{ member: string; task: string }>(
        'assign_agent',
        '按批准计划异步分派已就绪任务。',
        schema({ member: nonempty, task: nonempty }),
        ({ member, task }) => assign(b, t, participant(t, member).id, task).id,
      ),
      checked<{ id: string }>(
        'collect_agent',
        '读取分派状态。',
        schema({ id: nonempty }),
        ({ id }) => t.assignments.find((a) => a.id === id) ?? null,
      ),
      action(false),
      action(true),
    ],
  });
  if (outcome.status !== 'completed') return outcome;
  delete t.consultation;
  ctx.save('team.consulted');
}
