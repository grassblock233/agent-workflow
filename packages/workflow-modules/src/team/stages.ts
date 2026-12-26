import { createHash, randomUUID } from 'node:crypto';
import type { AgentDefinition, Invocation } from '@weave/agent-node';
import { choose, schema, type Tool } from '@weave/tool';
import type { Execution, Outcome, Frame, Slot } from '@weave/workflow';
import { strings, waiting } from '../shared';
import { supervisorTools } from './consult';
import { checked, constrained, type ExecutionBoard, type TeamRuntime, type ReviewRecord } from './plan';

type Issue = import('@weave/tool').ReviewIssue;
const field = { type: 'string', minLength: 1, maxLength: 4000, pattern: '\\S' };
const issuesSchema = {
  type: 'array',
  maxItems: 100,
  items: schema(
    {
      title: field,
      severity: { type: 'string', enum: ['critical', 'major', 'minor', 'suggestion'] },
      reason: field,
      impact: field,
      suggestion: field,
      previousIssueId: field,
      locations: {
        type: 'array',
        maxItems: 50,
        items: schema({ path: field, line: { type: 'integer', minimum: 1 } }, ['path']),
      },
      evidenceRefs: { ...strings, minItems: 1, uniqueItems: true },
    },
    ['title', 'severity', 'reason', 'locations', 'evidenceRefs'],
  ),
};
type Check = import('@weave/tool').RevisionCheck;
const checksSchema = {
  type: 'array',
  items: schema({
    revisionId: field,
    resolved: { type: 'boolean' },
    result: field,
    evidenceRefs: { ...strings, minItems: 1, uniqueItems: true },
  }),
};
const reviewArguments = [
  'submit_review',
  '提交结论和本次证据引用。最终回复给出完整审查意见。',
  schema(
    {
      verdict: { type: 'string', enum: ['passed', 'failed', 'pending'] },
      evidenceRefs: strings,
      issues: issuesSchema,
      checks: checksSchema,
    },
    ['verdict', 'evidenceRefs'],
  ),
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

function recordSupervisorCall(b: ExecutionBoard, inv: Invocation) {
  const calls = (b.teams.at(-1)!.invocations ??= []);
  if (!calls.includes(inv.id)) calls.push(inv.id);
}

export async function summarize(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard): Promise<Outcome> {
  const team = b.teams.at(-1)!;
  const { outcome } = await rt.agent(ctx, {
    key: 'summary-' + team.id,
    beforePrepare: (_, inv) => recordSupervisorCall(b, inv),
    ...supervisorTools(rt, ctx, b, team),
    frameOwner: b.owner,
    reuse: b.instance,
    requireFinalText: true,
    task:
      '仅总结任务、修复、验证和遗留限制。保留未核验事项，供独立审查。可查询任务、成员和当前工作区文件，不再派发或修改文件。\n' +
      JSON.stringify({
        inputs: ctx.input,
        tasks: team.tasks,
        results: team.assignments.filter((a) => a.task),
      }),
  });
  if (outcome.status !== 'completed') return outcome;
  return { status: 'completed', output: { text: outcome.output.text } };
}
type ReviewState = { checks?: Check[]; issues?: Issue[]; verdict?: ReviewRecord['verdict']; refs?: string[] };
// Only allow a foreground test file under the workspace. No shell fragments or cwd override.
const verificationCommand = 'node --permission --allow-fs-read=. --test --experimental-test-isolation=none ';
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
function reviewEvidence(inv: Invocation): ReviewRecord['evidence'] {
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
  return rows;
}
function reviewTools(inv: Invocation, state: ReviewState): Tool[] {
  const evidence = () => reviewEvidence(inv);
  return [
    checked('list_evidence', '列出本次审查的证据引用。', schema({}), evidence),
    checked<{
      verdict: ReviewRecord['verdict'];
      evidenceRefs: string[];
      issues?: Omit<Issue, 'id'>[];
      checks?: Check[];
    }>(...reviewArguments, ({ verdict, evidenceRefs, issues, checks }) => {
      if (state.verdict) throw Error('ALREADY_REPORTED');
      if (
        evidenceRefs.some(
          (ref) => !evidence().some((f) => f.ref === ref && (verdict !== 'passed' || f.success)),
        ) ||
        (verdict === 'passed' && !evidenceRefs.length)
      )
        throw Error('INVALID_EVIDENCE');
      if (
        checks?.some((c) =>
          c.evidenceRefs.some(
            (ref) =>
              !evidenceRefs.includes(ref) ||
              (c.resolved && !evidence().some((e) => e.ref === ref && e.success)),
          ),
        )
      )
        throw Error('INVALID_REVISION_EVIDENCE');
      if (issues) {
        const unique = new Set(
          issues.map((i) => JSON.stringify([i.title.trim(), i.reason.trim(), i.locations])),
        );
        if (
          unique.size !== issues.length ||
          (verdict === 'passed' && issues.length) ||
          issues.some(
            (i) =>
              i.evidenceRefs.some((ref) => !evidenceRefs.includes(ref)) ||
              i.locations.some((l) => /^(?:[A-Za-z]:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(l.path)),
          )
        )
          throw Error('INVALID_REVIEW_ISSUES');
        state.issues = issues.map((i) => ({ ...i, id: randomUUID() }));
      }
      state.checks = checks;
      state.verdict = verdict;
      state.refs = evidenceRefs;
      return '已登记';
    }),
  ];
}
async function review(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  d: AgentDefinition,
  task: string,
): Promise<Outcome> {
  const state = (ctx.slot.state.review ??= {}) as ReviewState;
  const role = constrained(d, ['read_file', 'grep', 'glob', 'ask_user', 'shell']);
  const { outcome, inv, agent } = await rt.agent(ctx, {
    key: 'review',
    definition: role,
    permitted: (name, args) => !state.verdict && (name !== 'shell' || reviewCommand(args)),
    requireFinalText: true,
    task:
      task +
      (ctx.frame.graph.edges.some((e) => e.kind === 'feedback' && e.to === b.owner && e.reviewConfirmation)
        ? '。失败时用 issues 逐项列出所有独立问题，引用本次证据，正文逐项包含原样标题。复核设计、修订任务和回归，用 checks 逐项返回 revisionId、resolved、result 和本次 evidenceRefs，未解决项同时列入 issues。相同问题填写 previousIssueId。上次报告及要求 ' +
          JSON.stringify({
            issues: b.reviews?.at(-1)?.issues,
            scope: b.revisionScope,
            reason: ctx.slot.state.recheckReason,
          })
        : '') +
      '。根据原始需求和编排器总结，用只读工具检查当前工作区实际文件并独立取证。仅允许前台执行 ' +
      verificationCommand +
      'delete.test.cjs（替换为实际测试文件名），可用 list_evidence 查询退出码。提交 submit_review 后回复完整结论。',
    extra: (_, inv) => reviewTools(inv, state),
  });
  if (outcome.status !== 'completed') return outcome;
  await rt.releaseRole(agent.id, ctx.slot.id);
  const text = String(outcome.output.text);
  const evidence = reviewEvidence(inv).filter((f) => state.refs?.includes(f.ref));
  for (const row of evidence) {
    const entry = inv.requests.flatMap((r) => r.batch?.entries ?? []).find((e) => e.key === row.ref);
    const result = entry?.result;
    if (result?.status === 'success' || result?.status === 'error') {
      const details = result.status === 'success' ? result.data : result.details;
      row.excerpt = JSON.stringify(details, null, 2)?.slice(0, 4000);
    }
  }
  const scope = b.revisionScope;
  const confirmation = ctx.frame.graph.edges.some(
    (e) => e.kind === 'feedback' && e.to === b.owner && e.reviewConfirmation,
  );
  const contradictory =
    confirmation && state.verdict === 'passed' && /^(?:未通过|不通过|审查失败|failed\b)/i.test(text.trim());
  const complete =
    !scope ||
    (scope.tasks.length === state.checks?.length &&
      scope.tasks.every((t) => state.checks?.some((c) => c.revisionId === t.id)));
  const record: ReviewRecord = {
    checks: state.checks,
    slot: ctx.slot.id,
    instance: agent.id,
    invocation: inv.id,
    generation: b.teams.at(-1)!.generation,
    version: b.teams.at(-1)!.version,
    designDigest: designDigest(String(ctx.input.design)),
    text,
    verdict: state.verdict ?? 'pending',
    passed:
      !contradictory &&
      complete &&
      !state.checks?.some((c) => !c.resolved) &&
      state.verdict === 'passed' &&
      evidence.length > 0 &&
      evidence.every((f) => f.success) &&
      Boolean(sameDesign(ctx.frame, b, ctx.slot)),
    evidence,
  };
  const previous = b.reviews?.at(-1);
  record.issues = state.issues;
  if (contradictory) record.problem = '审查正文与通过结论冲突，请重新审查。';
  else if (!complete) record.problem = '缺少已确认任务的逐项验证，请重新审查。';
  else if (!record.passed && (record.verdict !== 'failed' || !record.issues?.length))
    record.problem = '缺少可逐项核验的失败清单，请重新审查。';
  else if (
    record.verdict === 'failed' &&
    (record.issues?.some((i) => !text.includes(i.title)) || /^通过[。！\s]/.test(text.trim()))
  )
    record.problem = '审查正文与清单不一致，请重新审查。';
  if (previous && record.issues?.some((i) => i.previousIssueId)) {
    linkReviewIssues(previous, record);
  }
  (b.reviews ??= []).push(record);
  rt.log(ctx.slot, 'review.recorded', record);
  return { status: 'completed', output: { text } };
}
export function linkReviewIssues(previous: ReviewRecord, record: ReviewRecord) {
  const links = record.issues?.map((i) => i.previousIssueId) ?? [];
  for (const issue of record.issues ?? []) {
    const old = previous.issues?.find((i) => i.id === issue.previousIssueId);
    if (
      !old ||
      links.filter((id) => id === old.id).length !== 1 ||
      previous.designDigest !== record.designDigest ||
      JSON.stringify(old.locations) !== JSON.stringify(issue.locations) ||
      old.reason !== issue.reason ||
      old.impact !== issue.impact ||
      old.severity !== issue.severity ||
      old.title !== issue.title ||
      old.suggestion !== issue.suggestion
    ) {
      delete issue.previousIssueId;
      continue;
    }
  }
}

export async function stage(
  rt: TeamRuntime,
  ctx: Execution,
  d: AgentDefinition,
  task: string,
): Promise<Outcome> {
  const from = source(ctx.frame, ctx.node.id, 'summary') ?? source(ctx.frame, ctx.node.id, 'candidate');
  const board = rt.job.boards?.find(
    (b) =>
      b.frame === ctx.frame.id &&
      b.run === ctx.run.id &&
      b.slot === from?.slot.id &&
      b.teams.at(-1)?.status === 'handed',
  );
  if (!board || from?.port !== 'text') return { status: 'failed', reason: 'UNBOUND_STAGE' };
  return review(rt, ctx, board, d, task);
}
function accepted(b: ExecutionBoard, frame: Frame, judge: Slot) {
  const team = b.teams.at(-1);
  if (team?.status !== 'handed') return;
  const config = frame.graph.nodes.find((n) => n.id === judge.node && n.type === 'agent')?.config;
  if (config?.mode !== 'judge' || config.binary !== true || judge.state.result !== true) return;
  const input = String(config.passThrough);
  const review = source(frame, judge.node, input);
  if (!review || review.port !== 'text') return;
  const from = source(frame, review.slot.node, 'summary') ?? source(frame, review.slot.node, 'candidate');
  if (
    from?.slot.id !== b.slot ||
    from.port !== 'text' ||
    from.slot.output?.text !== (review.slot.input?.summary ?? review.slot.input?.candidate)
  )
    return;
  const record = b.reviews?.find((r) => r.slot === review.slot.id);
  if (
    !record?.passed ||
    record.verdict !== 'passed' ||
    record.generation !== team.generation ||
    record.version !== team.version ||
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
      b.frame === ctx.frame.id && b.run === ctx.run.id && b.reviews?.some((r) => r.slot === review?.slot.id),
  );
  if (b && accepted(b, ctx.frame, ctx.slot)) return outcome;
  if (
    ctx.frame.graph.edges.some((e) => e.kind === 'feedback' && e.from === ctx.node.id && e.reviewConfirmation)
  ) {
    ctx.slot.state.originalDecision = outcome.output;
    return { status: 'completed', output: { result: false, no: outcome.output.yes } };
  }
  if (!b) return outcome;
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
      [...(canReturn ? ['退回重审'] : []), '接受当前结果', '终止'],
      { verdict: b.reviews?.at(-1)?.verdict },
    ),
  );
  if (!answer) return waiting(id, 'review_mismatch');
  if (answer[0][0] === '终止') return { status: 'cancelled' };
  if (answer[0][0] === '退回重审') return requestReturn(rt, ctx, b, String(outcome.output.yes));
  return outcome;
}
