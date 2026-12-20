import { register } from './stages';
import { consult } from './consult';
import { enqueue } from '@weave/agent-node';
import { choose, define, ok, schema, type Tool } from '@weave/tool';
import type { Execution, Outcome } from '@weave/workflow';
import { nonempty, strings, waiting } from '../shared';
import {
  assign,
  claim,
  participant,
  mayWake,
  occupied,
  progress,
  send,
  settle,
  startDraft,
  type Assignment,
  type Team,
} from './board';
import { acquire, baseline, finish, writable } from './leases';
import {
  checked,
  constrained,
  memberRole,
  openTeam,
  plan,
  resetPlan,
  supervisor,
  supervisorDefinition,
  supervisorInputs,
  type ExecutionBoard,
  type TeamRuntime,
} from './plan';

type Work = Assignment;
function tools(b: ExecutionBoard, t: Team, a: Work): Tool[] {
  const list: Tool[] = [
    checked('list_agents', '列出本代成员及收件地址。', schema({}), () => ({
      owner: b.instance,
      members: t.members.map(({ name, id, status }) => ({ name, id, status })),
    })),
    checked('list_tasks', '查看当前任务状态。', schema({}), () => t.tasks),
    checked('read_design', '查看完整设计原文。', schema({}), () => b.design),
    checked<{ to: string; body: string; wake?: boolean }>(
      'send_message',
      '向同代成员或编排器发信，wake 为 false 时仅通知。',
      schema({ to: nonempty, body: nonempty, wake: { type: 'boolean' } }, ['to', 'body']),
      ({ to, body, wake }, key) => ({ id: send(b, t, a.member, to, key, body, wake, a.task).id }),
    ),
    define('wait_agent', '等待唤醒消息。', schema({}), (_, ctx) => {
      if (t.messages.some((m) => m.to === a.member && m.wake && !m.delivered)) return ok('已有新消息');
      a.inboxWait = 'inbox-' + ctx.key;
      return { status: 'waiting', wait: { kind: 'childInvocation', next: 'settle', id: a.inboxWait } };
    }),
  ];
  if (a.task)
    list.push(
      checked<{ revision: number; text: string }>(
        'update_task',
        '更新本人任务进展。',
        schema({ revision: { type: 'integer' }, text: nonempty }),
        ({ revision, text }) => progress(t, a.member, a.task!, revision, text),
      ),
      checked<{ files: string[] }>(
        'submit_task_result',
        '登记全部变更相对路径。无变更须显式提交空数组。',
        schema({ files: strings }),
        ({ files }) => {
          if (a.problem || a.files) throw Error('ALREADY_REPORTED');
          a.files = files;
          return '等待宿主核实，回复最终正文';
        },
      ),
      checked<{ reason: string }>(
        'report_blocker',
        '报告无法继续的业务阻塞。',
        schema({ reason: nonempty }),
        ({ reason }) => {
          if (a.files || a.problem) throw Error('ALREADY_REPORTED');
          a.problem = reason;
          t.status = 'blocked';
          return '停止新分派';
        },
      ),
    );
  return list;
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
  const m = participant(t, a.member);
  m.status = 'running';
  const task = t.tasks.find((task) => task.id === a.task);
  const lease = task ? await acquire(rt, ctx, b, t, a) : undefined;
  const generation = lease?.generation;
  const role = memberRole(rt, ctx, m);
  const { outcome } = await rt.agent(ctx, {
    key: 'work-' + a.id,
    definition: constrained(role),
    reuse: m.instance,
    cwd: lease?.tree.path,
    requireFinalText: true,
    task: task
      ? '按批准任务执行，完成后用 submit_task_result 报告相对文件列表，无变更传空数组。无法完成用 report_blocker。\n' +
        JSON.stringify(task)
      : '仅回答收件箱问题，不能执行任务或修改文件。',
    extra: () => tools(b, t, a),
    grantedTools: task ? role.tools : [],
    permitted: (name, args) =>
      !['write_file', 'apply_patch', 'shell'].includes(name) ||
      Boolean(
        lease &&
        writable(lease, a, generation!) &&
        !a.files &&
        !a.problem &&
        !(args as { background?: boolean })?.background,
      ),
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
  if (outcome.status === 'waiting') {
    m.status = 'waiting';
    a.waits = outcome.waits;
    return outcome;
  }
  if (outcome.status !== 'completed') return outcome;
  await rt.closeTools(m.instance);
  if (lease && !a.problem && !a.files) throw Error('MISSING_TASK_REPORT');
  if (lease && a.problem) {
    lease.reason = a.problem;
    delete lease.writer;
  }
  const result = lease
    ? a.problem
      ? { blocked: a.problem }
      : await finish(rt, ctx, lease, a, a.files!)
    : undefined;
  settle(t, a, String(outcome.output.text), result);
  send(b, t, m.id, b.instance, a.id, JSON.stringify({ text: a.text, ...result }), false, a.task);
  ctx.save('assignment.ended');
}
function dispatch(b: ExecutionBoard, t: Team) {
  if (t.status !== 'active') return;
  for (const m of t.members) {
    if (occupied(t) >= b.limits.concurrency) break;
    if (m.status !== 'idle') continue;
    const task = t.tasks.find(
      (task) =>
        task.member === m.name &&
        !task.assignment &&
        task.depends.every((id) => t.tasks.some((d) => d.id === id && d.sha)),
    );
    if (task) assign(b, t, m.id, task.id);
    else if (mayWake(b, t) && t.messages.some((msg) => msg.to === m.id && msg.wake && !msg.delivered))
      assign(b, t, m.id);
  }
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
    }
    if (!ctx.signal.aborted && !ctx.paused()) {
      for (const a of t.assignments) {
        if (a.ended !== undefined || running.has(a) || (suspended.has(a) && !ready(t, a))) continue;
        const m = participant(t, a.member);
        if (m.status === 'waiting' && occupied(t) < b.limits.concurrency) m.status = 'running';
      }
      dispatch(b, t);
      for (const a of t.assignments as Work[]) {
        if (a.ended === undefined && participant(t, a.member).status === 'waiting') continue;
        if (a.ended !== undefined || running.has(a) || (suspended.has(a) && !ready(t, a))) continue;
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
      if (error || (out && out.status !== 'waiting')) {
        await Promise.all(running.values());
        if (error) throw error;
        return out;
      }
      if (out) suspended.add(a);
      continue;
    }
    if (ctx.signal.aborted) return { status: 'cancelled' };
    if (ctx.paused()) return { status: 'paused' };
    for (const a of suspended) if (a.ended !== undefined) suspended.delete(a);
    const requested = t.messages.some((msg) => msg.to === b.instance && msg.wake && !msg.delivered);
    const external = [...suspended].flatMap((a) => a.waits?.filter((id) => id !== a.inboxWait) ?? []);
    const deadlock = suspended.size > 0 && !external.length;
    const token = [...suspended].map((a) => a.inboxWait).join(',');
    if (
      t.status === 'active' &&
      mayWake(b, t) &&
      (requested || (deadlock && ctx.slot.state.consulted !== token))
    ) {
      ctx.slot.state.consulted = token;
      const outcome = await consult(rt, ctx, b, t, requested ? '收到成员请求' : '所有成员都在等待消息');
      if (outcome) return outcome;
      continue;
    }
    if (external.length) return { status: 'waiting', reason: 'team', waits: external };
    const over =
      t.status === 'active' &&
      (requested ||
        t.messages.some(
          (msg) =>
            msg.wake && !msg.delivered && t.members.some((m) => m.id === msg.to && m.status === 'idle'),
        ));
    if (suspended.size || over) {
      const id = t.id + '-stalled-' + (ctx.slot.state.stalls ?? 0);
      const prompt = choose(
        'team_stalled',
        over ? '团队唤醒额度已用完' : '成员都在等待消息',
        over ? ['增加一次唤醒', '仅保留消息', '取消'] : ['解除等待', '取消'],
      );
      const answer = rt.result(ctx.slot, id, prompt)?.[0][0];
      if (!answer) return waiting(id, 'team_stalled');
      if (answer === '取消') return { status: 'cancelled' };
      ctx.slot.state.stalls = Number(ctx.slot.state.stalls ?? 0) + 1;
      if (answer === '增加一次唤醒') t.extraWakes = (t.extraWakes ?? 0) + 1;
      else if (answer === '仅保留消息') {
        for (const msg of t.messages) if (!msg.delivered) msg.wake = false;
      } else for (const a of suspended) a.resume = '用户解除互等，请根据现有信息继续或报告阻塞';
      continue;
    }
    if (t.status === 'blocked') return;
    if (!t.tasks.every((task) => task.sha)) throw Error('TEAM_STALLED');
    t.status = 'handed';
    ctx.save('team.handed');
    return;
  }
}
export async function closeTeam(rt: TeamRuntime, b: ExecutionBoard) {
  const t = b.teams.at(-1);
  if (!t || t.status === 'closed') return;
  if (t.assignments.some((a) => a.ended === undefined) || b.leases.some((l) => l.writer))
    throw Error('CLEANUP_UNCONFIRMED');
  for (const m of t.members) {
    await rt.releaseRole(m.instance, b.slot);
    m.status = 'released';
  }
  t.status = 'closed';
}
export async function executeTeam(rt: TeamRuntime, ctx: Execution): Promise<Outcome> {
  const boards = (rt.job.boards ??= []);
  const owner = ctx.node.config.mode === 'summary' ? String(ctx.node.config.ownerNodeId) : ctx.node.id;
  let b = boards.find((b) => b.run === ctx.run.id && b.frame === ctx.frame.id && b.owner === owner);
  if (ctx.node.config.mode === 'summary') {
    if (!b || !['closed', 'handed'].includes(b.teams.at(-1)?.status ?? '')) throw Error('INVALID_OWNER');
    await closeTeam(rt, b);
    const { outcome } = await rt.agent(ctx, {
      key: 'summary',
      definition: constrained(
        supervisorDefinition(rt, ctx.frame.graph.nodes.find((n) => n.id === owner)!.config),
      ),
      frameOwner: owner,
      reuse: b.instance,
      requireFinalText: true,
      task:
        '仅总结任务、修复、验证、提交和遗留限制。\n' +
        JSON.stringify({
          inputs: ctx.input,
          results: b.teams.flatMap((t) => t.assignments),
          candidate: b.candidate,
        }),
    });
    if (outcome.status !== 'completed') return outcome;
    await register(rt, ctx, b);
    await rt.releaseRole(b.instance, b.scope);
    return { status: 'completed', output: { text: outcome.output.text } };
  }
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
      leases: [],
      plans: [],
      teams: [],
    };
    startDraft(b, feedback ?? '初始计划');
    boards.push(b);
  } else if (b.slot !== ctx.slot.id) {
    if (b.design !== design) throw Error('DESIGN_CHANGED');
    await closeTeam(rt, b);
    b.slot = ctx.slot.id;
    startDraft(b, feedback ?? '重新编排');
  }
  for (;;) {
    const pending = (await plan(rt, ctx, b, prompt)) ?? (await baseline(rt, ctx, b));
    if (pending) return pending;
    const team = b.teams.find((t) => t.version === b!.plans.at(-1)!.version) ?? openTeam(rt, ctx, b);
    const outcome = await schedule(rt, ctx, b, team);
    if (outcome) return outcome;
    if (team.status === 'handed')
      return {
        status: 'completed',
        output: {
          text: team.assignments
            .filter((a) => a.task)
            .map((a) => a.task + ' ' + a.sha + '\n' + a.text)
            .join('\n\n'),
        },
      };
    const reason =
      team.assignments
        .map((a) => a.blocked)
        .filter(Boolean)
        .join('\n') || '成员已移除';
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
    await closeTeam(rt, b);
    counts[back.from] = used + 1;
    startDraft(b, reason);
    resetPlan(ctx);
    ctx.save('team.replan');
  }
}
