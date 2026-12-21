import { createHash, randomUUID } from 'node:crypto';
import type { AgentDefinition, Invocation } from '@weave/agent-node';
import { choose, define, ok, schema, type Tool } from '@weave/tool';
import type { Execution, Outcome, Frame, Slot } from '@weave/workflow';
import { nonempty, strings, waiting } from '../shared';
import {
  ancestor,
  changes,
  cleanup,
  collect,
  git,
  integrationBranch,
  journal,
  merge,
  operationKey,
  verifyTree,
  type Tree,
} from '../task-execution/git';
import { checked, constrained, type ExecutionBoard, type TeamRuntime, type ReviewRecord } from './plan';

const reviewArguments = [
  'submit_review',
  '提交结论和本次证据引用。最终回复给出完整审查意见。',
  schema({ verdict: { type: 'string', enum: ['passed', 'failed', 'pending'] }, evidenceRefs: strings }),
] as const;
export const reviewDefinition = {
  name: reviewArguments[0],
  description: reviewArguments[1],
  parameters: reviewArguments[2],
};
function source(f: Frame, node: string, input: string) {
  const edges = f.graph.edges.filter((e) => e.kind === 'data' && e.to[0] === node && e.to[1] === input);
  const e = edges[0];
  if (edges.length !== 1 || e?.kind !== 'data') return;
  const slot = f.slots[e.from[0]];
  if (slot?.status !== 'completed') return;
  return { slot, port: e.from[1] };
}
function designDigest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
function sameDesign(f: Frame, b: ExecutionBoard, slot: Slot) {
  const one = source(f, b.owner, 'design'),
    two = source(f, slot.node, 'design');
  return (
    one && two && one.slot.id === two.slot.id && one.port === two.port && slot.input?.design === b.design
  );
}
async function stable(t: Tree, sha: string) {
  await verifyTree(t, sha);
  if ((await changes(t.path)).length) throw Error('DIRTY_WORKTREE');
}
export async function requestReturn(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  reason: string,
): Promise<Outcome> {
  const edges = ctx.frame.graph.edges.filter((e) => e.kind === 'feedback' && e.to === b.owner);
  const edge = edges[0];
  if (edges.length !== 1 || edge?.kind !== 'feedback') return { status: 'blocked', reason };
  if ((ctx.frame.feedbackCounts?.[edge.from] ?? 0) >= (edge.limit ?? ctx.run.feedbackLimit)) {
    const id = ctx.slot.id + '-return';
    const answer = rt.result(
      ctx.slot,
      id,
      choose('team_limit', '已达到退回上限', ['再执行一轮', '终止'], { reason }),
    );
    if (!answer) return waiting(id, 'team_limit');
    if (answer[0][0] === '终止') return { status: 'cancelled' };
  }
  return { status: 'return', owner: b.owner, reason };
}
type Integration = { tree: string; files?: string[]; problem?: string; prepared?: boolean };
async function integrate(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  d: AgentDefinition,
  task: string,
): Promise<Outcome> {
  const team = b.teams.at(-1)!;
  const available = b.leases.filter(
    (l) =>
      (l.team === team.id || (!l.team && l.tree.version === team.version)) &&
      !l.reason &&
      !l.tree.removed,
  );
  const state = (ctx.slot.state.integration ??= { tree: available[0]?.id }) as Integration;
  const lease = available.find((l) => l.id === state.tree);
  if (!lease || (lease.writer && lease.writer !== ctx.slot.id)) throw Error('WORKTREE_UNAVAILABLE');
  const t = lease.tree,
    mutate = journal(rt, ctx);
  const inputs = team.tasks.map((task) => task.sha!);
  if (!state.prepared) {
    const branch = 'codex/integration-' + team.id;
    if (t.branch !== branch) await integrationBranch(t, branch, mutate);
    if (!lease.writer) {
      lease.writer = ctx.slot.id;
      lease.generation++;
    }
    const conflict = await merge(t, inputs, mutate);
    if (conflict) {
      lease.reason = '整合冲突 ' + conflict + ' ' + t.conflicts?.join(',');
      delete lease.writer;
      state.problem = lease.reason;
      ctx.save('integration.conflict');
      return requestReturn(rt, ctx, b, state.problem);
    }
    for (const sha of inputs) if (!(await ancestor(t.repo, sha, t.head))) throw Error('MISSING_DEPENDENCY');
    await stable(t, t.head);
    state.prepared = true;
    ctx.save('integration.prepared');
  }
  const generation = lease.generation;
  const { agent, inv, outcome } = await rt.agent(ctx, {
    key: 'integrate',
    definition: constrained(d, [
      'read_file',
      'glob',
      'grep',
      'shell',
      'ask_user',
      'write_file',
      'apply_patch',
    ]),
    task:
      task +
      '\n已整合提交 ' +
      t.head +
      '。核验后用 submit_integration 提交变更清单，无变更填空数组。遇到阻塞用 report_blocker。',
    cwd: t.path,
    requireFinalText: true,
    permitted: (name, args) =>
      !['shell', 'write_file', 'apply_patch'].includes(name) ||
      Boolean(
        lease.writer === ctx.slot.id &&
        lease.generation === generation &&
        !state.files &&
        !state.problem &&
        !(args as { background?: boolean })?.background,
      ),
    extra: () => [
      checked<{ files: string[] }>(
        'submit_integration',
        '登记整合时额外修改的相对文件。',
        schema({ files: strings }),
        ({ files }) => {
          if (state.files || state.problem) throw Error('ALREADY_REPORTED');
          state.files = files;
          return '已登记';
        },
      ),
      checked<{ reason: string }>(
        'report_blocker',
        '报告整合阻塞。',
        schema({ reason: nonempty }),
        ({ reason }) => {
          if (state.files || state.problem) throw Error('ALREADY_REPORTED');
          state.problem = reason;
          return '已登记';
        },
      ),
    ],
  });
  if (outcome.status !== 'completed') return outcome;
  await rt.releaseRole(agent.id, ctx.slot.id);
  if (state.problem) {
    lease.reason = state.problem;
    delete lease.writer;
    return requestReturn(rt, ctx, b, state.problem);
  }
  if (!state.files) throw Error('MISSING_INTEGRATION_REPORT');
  if (!rt.canClean(t.path) && !rt.operation(operationKey(ctx.slot.id, t, 'commit')))
    throw Error('EFFECT_UNKNOWN');
  await collect(t, mutate, state.files);
  await stable(t, t.head);
  if (!rt.canClean(t.path)) throw Error('EFFECT_UNKNOWN');
  const parents = (await git(t.path, 'log', '-1', '--format=%P', t.head)).split(' ').filter(Boolean);
  const files = (await git(t.path, 'diff', '--name-only', '-z', t.repo.sha, t.head, '--'))
    .split('\0')
    .filter(Boolean);
  b.candidate = {
    sha: t.head,
    branch: t.branch,
    team: team.id,
    version: team.version,
    generation: team.generation,
    slot: ctx.slot.id,
    source: b.slot,
    tree: lease.id,
    integration: inv.id,
    parents,
    changes: files,
  };
  delete lease.writer;
  return { status: 'completed', output: { text: outcome.output.text } };
}
type ReviewState = { verdict?: ReviewRecord['verdict']; refs?: string[]; diff?: string };
// Only allow a foreground test file under the candidate. No shell fragments or cwd override.
const verificationCommand = 'node --permission --allow-fs-read=. --test --test-isolation=none ';
export function reviewCommand(args: unknown) {
  const input = args as { command?: unknown; cwd?: unknown; background?: unknown };
  if (
    typeof input?.command !== 'string' ||
    input.cwd !== undefined ||
    input.background ||
    !input.command.startsWith(verificationCommand)
  )
    return false;
  const path = input.command.slice(verificationCommand.length);
  return /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.test\.[cm]?js$/.test(path);
}
function reviewEvidence(inv: Invocation, state: ReviewState): ReviewRecord['evidence'] {
  const rows: ReviewRecord['evidence'] = [];
  for (const request of inv.requests)
    for (const e of request.batch?.entries ?? []) {
      const tool = e.call.name,
        result = e.result;
      if (!result) continue;
      if (tool === 'shell') {
        const data = (
          result.status === 'success'
            ? result.data
            : result.status === 'error' && result.code === 'COMMAND_FAILED'
              ? result.details
              : undefined
        ) as { code?: number; confirmed?: boolean } | undefined;
        if (data?.confirmed && Number.isInteger(data.code))
          rows.push({
            ref: e.key,
            tool,
            success: result.status === 'success' && data.code === 0,
            code: data.code,
          });
      } else if (['read_file', 'grep'].includes(tool) && result.status === 'success') {
        rows.push({ ref: e.key, tool, success: true });
      }
    }
  if (state.diff) rows.push({ ref: state.diff, tool: 'candidate_diff', success: true, code: undefined });
  return rows;
}
function reviewTools(t: Tree, inv: Invocation, state: ReviewState, read: boolean): Tool[] {
  const evidence = () => reviewEvidence(inv, state);
  return [
    ...(read
      ? [
          define('candidate_diff', '读取本候选相对起点的真实差异。', schema({}), async (_, call) => {
            await stable(t, t.head);
            const diff = await git(
              t.path,
              'diff',
              '--no-ext-diff',
              '--no-textconv',
              t.repo.sha,
              t.head,
              '--',
            );
            state.diff = call.key;
            return ok({ ref: call.key, diff });
          }),
        ]
      : []),
    checked('list_evidence', '列出本次审查的证据引用。', schema({}), evidence),
    checked<{ verdict: ReviewRecord['verdict']; evidenceRefs: string[] }>(
      ...reviewArguments,
      ({ verdict, evidenceRefs }) => {
        if (state.verdict) throw Error('ALREADY_REPORTED');
        if (
          evidenceRefs.some(
            (ref) => !evidence().some((f) => f.ref === ref && (verdict !== 'passed' || f.success)),
          ) ||
          (verdict === 'passed' && !evidenceRefs.length)
        )
          throw Error('INVALID_EVIDENCE');
        state.verdict = verdict;
        state.refs = evidenceRefs;
        return '已登记';
      },
    ),
  ];
}
async function review(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  d: AgentDefinition,
  task: string,
): Promise<Outcome> {
  const c = b.candidate!;
  const tree = b.leases.find(
    (l) =>
      (l.team === c.team || (!l.team && l.tree.version === c.version)) &&
      l.id === c.tree &&
      !l.writer,
  )!.tree;
  await stable(tree, c.sha);
  const state = (ctx.slot.state.review ??= {}) as ReviewState;
  const role = constrained(d, ['read_file', 'grep', 'glob', 'ask_user', 'shell']);
  const { outcome, inv, agent } = await rt.agent(ctx, {
    key: 'review',
    definition: role,
    cwd: tree.path,
    permitted: (name, args) => !state.verdict && (name !== 'shell' || reviewCommand(args)),
    requireFinalText: true,
    task:
      task +
      '\n固定候选 ' +
      c.sha +
      '，变更文件 ' +
      JSON.stringify(c.changes) +
      '。用 candidate_diff 或只读工具独立取证。仅允许前台执行 ' +
      verificationCommand +
      'delete.test.cjs（替换为实际测试文件名），可用 list_evidence 查询退出码。提交 submit_review 后回复完整结论。',
    extra: (_, inv) => reviewTools(tree, inv, state, role.tools?.includes('read_file') ?? false),
  });
  if (outcome.status !== 'completed') return outcome;
  await rt.releaseRole(agent.id, ctx.slot.id);
  await stable(tree, c.sha);
  if (!rt.canClean(tree.path)) throw Error('EFFECT_UNKNOWN');
  const text = String(outcome.output.text);
  const evidence = reviewEvidence(inv, state).filter((f) => state.refs?.includes(f.ref));
  const record: ReviewRecord = {
    slot: ctx.slot.id,
    instance: agent.id,
    invocation: inv.id,
    integration: c.integration,
    candidate: c.sha,
    generation: c.generation,
    version: c.version,
    designDigest: designDigest(String(ctx.input.design)),
    text,
    verdict: state.verdict ?? 'pending',
    passed:
      state.verdict === 'passed' &&
      evidence.length > 0 &&
      evidence.every((f) => f.success) &&
      Boolean(sameDesign(ctx.frame, b, ctx.slot)),
    evidence,
  };
  (b.reviews ??= []).push(record);
  rt.log(ctx.slot, 'review.recorded', record);
  return { status: 'completed', output: { text } };
}
export async function stage(
  rt: TeamRuntime,
  ctx: Execution,
  d: AgentDefinition,
  task: string,
): Promise<Outcome> {
  const integration = ctx.node.config.stage === 'integration';
  const from = source(ctx.frame, ctx.node.id, integration ? 'results' : 'candidate');
  const board = rt.job.boards?.find(
    (b) =>
      b.frame === ctx.frame.id &&
      b.run === ctx.run.id &&
      b.teams.at(-1)?.status === 'handed' &&
      (integration
        ? b.slot === from?.slot.id
        : b.candidate?.source === b.slot && b.candidate.slot === from?.slot.id),
  );
  if (!board || from?.port !== 'text') return { status: 'failed', reason: 'UNBOUND_STAGE' };
  if (integration) {
    const problem = (ctx.slot.state.integration as Integration | undefined)?.problem;
    if (problem && !board.leases.some((l) => l.writer === ctx.slot.id))
      return requestReturn(rt, ctx, board, problem);
    return integrate(rt, ctx, board, d, task);
  }
  return review(rt, ctx, board, d, task);
}
function accepted(b: ExecutionBoard, frame: Frame, judge: Slot) {
  const candidate = b.candidate;
  if (!candidate || candidate.source !== b.slot) return;
  const config = frame.graph.nodes.find((n) => n.id === judge.node)?.config;
  if (config?.mode !== 'judge' || config.binary !== true || judge.state.result !== true) return;
  const input = String(config.passThrough);
  const review = source(frame, judge.node, input);
  if (!review || review.port !== 'text') return;
  const record = b.reviews?.find((r) => r.slot === review.slot.id);
  if (
    !record?.passed ||
    record.verdict !== 'passed' ||
    record.candidate !== candidate.sha ||
    record.integration !== candidate.integration ||
    record.generation !== candidate.generation ||
    record.version !== candidate.version ||
    record.designDigest !== designDigest(b.design) ||
    !sameDesign(frame, b, review.slot) ||
    record.text !== judge.input?.[input] ||
    !record.evidence.length ||
    record.evidence.some((e) => !e.success)
  )
    return;
  return record;
}
export async function verifyDecision(rt: TeamRuntime, ctx: Execution, outcome: Outcome): Promise<Outcome> {
  if (outcome.status !== 'completed' || outcome.output.result !== true) return outcome;
  const review = source(ctx.frame, ctx.node.id, String(ctx.node.config.passThrough));
  const b = rt.job.boards?.find(
    (b) =>
      b.frame === ctx.frame.id &&
      b.run === ctx.run.id &&
      b.candidate?.source === b.slot &&
      (b.reviews?.some((r) => r.slot === review?.slot.id) || b.candidate.slot === review?.slot.id),
  );
  if (!b || accepted(b, ctx.frame, ctx.slot)) return outcome;
  const id = ctx.slot.id + '-review';
  const canReturn = ctx.frame.graph.edges.some(
    (e) => e.kind === 'feedback' && e.from === ctx.node.id && e.to === b.owner && !e.when,
  );
  const answer = rt.result(
    ctx.slot,
    id,
    choose(
      'review_mismatch',
      '判断通过，但独立审查未通过或缺少本轮有效证据',
      [...(canReturn ? ['退回重审'] : []), '以未受审成果结束', '终止'],
      { candidate: b.candidate?.sha, verdict: b.reviews?.at(-1)?.verdict },
    ),
  );
  if (!answer) return waiting(id, 'review_mismatch');
  if (answer[0][0] === '终止') return { status: 'cancelled' };
  if (answer[0][0] === '退回重审') return requestReturn(rt, ctx, b, String(outcome.output.yes));
  return outcome;
}
export async function register(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard) {
  const c = b.candidate;
  if (!c || c.source !== b.slot) return;
  const decision = source(ctx.frame, ctx.node.id, 'review');
  if (!decision || decision.port !== 'yes') return;
  const review = accepted(b, ctx.frame, decision.slot);
  if (!review || review.text !== ctx.input.review) return;
  if (!b.delivery) {
    const lease = b.leases.find(
      (l) =>
        l.id === c.tree && (l.team === c.team || (!l.team && l.tree.version === c.version)),
    );
    if (!lease || lease.writer || lease.tree.branch !== c.branch) throw Error('CANDIDATE_CHANGED');
    await stable(lease.tree, c.sha);
    b.delivery = {
      deliveryId: randomUUID(),
      runId: ctx.run.id,
      frameId: ctx.frame.id,
      ownerNodeId: b.owner,
      generation: c.generation,
      round: decision.slot.round,
      branch: c.branch,
      sha: c.sha,
      review,
      summary: ctx.slot.id,
      decision: decision.slot.id,
    };
    ctx.save('delivery.changed');
  }
  for (const l of b.leases) {
    if (l.writer || l.reason || l.tree.removed) continue;
    try {
      const old = rt.operation(operationKey(ctx.slot.id, l.tree, 'remove'));
      if (!(await cleanup(l.tree, c, journal(rt, ctx), rt.canClean(l.tree.path), Boolean(old))))
        l.reason = '工作树被锁定、存在未结算写入或成果未受保护';
    } catch (error) {
      l.reason = (error as Error).message;
    }
    ctx.save('worktree.cleanup');
  }
}
