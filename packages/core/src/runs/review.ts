import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Conflict } from '@weave/dao';
import { frames, type Slot } from '@weave/workflow';
import { interaction, type ReviewDetails, type ReviewReply, type RevisionScope } from '@weave/tool';
import type { Job } from '@weave/runtime/host';

function current(job: Job, judge: Slot) {
  const frame = [...frames(job.run.root)].find((f) => f.slots[judge.node] === judge)!;
  const edge = frame.graph.edges.find((e) => e.kind === 'feedback' && e.from === judge.node);
  const back = edge?.kind === 'feedback' ? edge : undefined;
  const policy = back?.reviewConfirmation ?? {};
  const pass = frame.graph.nodes.find((n) => n.id === judge.node)?.config.passThrough;
  const input = frame.graph.edges.find(
    (e) => e.kind === 'data' && e.to[0] === judge.node && e.to[1] === pass,
  );
  const node = input?.kind === 'data' ? input.from[0] : '';
  const review = frame.slots[node];
  const board = job.boards?.find((b) => b.frame === frame.id && b.owner === back?.to && b.run === job.run.id);
  const record = board?.reviews?.at(-1);
  const candidate = board?.candidate;
  const valid =
    back?.reviewConfirmation &&
    board &&
    candidate &&
    review &&
    record &&
    frame.slots[board.owner]?.id === board.slot &&
    candidate.source === board.slot &&
    review.status === 'completed' &&
    review.id === record.slot &&
    review.round === judge.round &&
    record.candidate === candidate.sha &&
    record.integration === candidate.integration &&
    record.version === candidate.version &&
    record.generation === candidate.generation &&
    review.input?.design === board.design &&
    record.text === judge.input?.[String(pass)] &&
    record.designDigest === createHash('sha256').update(board.design).digest('hex');
  const issues = record?.issues ?? [];
  const problem = !valid
    ? '本轮审查绑定失效，无法安全恢复。'
    : (record.problem ??
      (!issues.length ||
      issues.some(
        (i) =>
          !i.evidenceRefs.length || i.evidenceRefs.some((ref) => !record.evidence.some((e) => e.ref === ref)),
      )
        ? '缺少问题或本轮证据，请重新审查。'
        : undefined));
  const unresolved: NonNullable<ReviewDetails['unresolved']> = [];
  for (const prior of board?.reviews ?? []) {
    for (const decision of prior.reply?.decisions ?? []) {
      if (decision.action === 'fix') continue;
      const issue = prior.issues?.find((i) => i.id === decision.issueId);
      if (issue && !board?.reviews?.some((r) => r.issues?.some((i) => i.previousIssueId === issue.id)))
        unresolved.push({ title: issue.title, action: decision.action });
    }
  }
  const details: ReviewDetails = {
    previousScope: board?.revisionScope,
    checks: record?.checks,
    unresolved,
    binding: {
      runId: job.run.id,
      frameId: frame.id,
      judgeSlotId: judge.id,
      reviewId: review?.id ?? '',
      candidateSha: candidate?.sha ?? '',
      designDigest: record?.designDigest ?? '',
      round: judge.round,
    },
    node,
    policy,
    used: frame.feedbackCounts?.[judge.node] ?? 0,
    problem,
    issues: valid ? issues : [],
    evidence: valid ? record.evidence : [],
    text: valid ? record.text : String(judge.input?.[String(pass)] ?? ''),
  };
  return { details, record: valid ? record : undefined };
}

export function reviewPrompt(job: Job, slot: Slot) {
  const details = current(job, slot).details;
  const { binding: b, issues, used } = details;
  return interaction(
    slot.id,
    {
      kind: 'review_confirmation',
      title:
        '打回确认 · ' +
        (job.catalog.workspaces.find((w) => w.id === job.workspaceId)?.value.name ?? job.workspaceId) +
        ' · ' +
        b.runId.slice(0, 8) +
        ' · 第 ' +
        b.round +
        ' 轮 · ' +
        b.candidateSha.slice(0, 8) +
        ' · ' +
        issues.length +
        ' 项 · 已打回 ' +
        used +
        ' 次',
      details,
      questions: [{ type: 'text', question: '审查决定' }],
    },
    slot.waits![0],
  );
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_REVIEW_REPLY');
}
function field(value: unknown, optional = false) {
  if (value === undefined && optional) return;
  check(typeof value === 'string' && value.length <= 4000 && (optional || value.trim()));
  return value.trim() || undefined;
}

export function applyReview(job: Job, slot: Slot, saved: ReviewDetails, raw: string) {
  let reply: ReviewReply;
  try {
    reply = JSON.parse(raw);
  } catch {
    throw Error('INVALID_REVIEW_REPLY');
  }
  const { record, details } = current(job, slot);
  const { binding, policy, issues, problem } = details;
  check(
    reply &&
      field(reply.requestId) &&
      ['revise', 'accept_current', 'recheck', 'cancel'].includes(reply.action),
  );
  if (
    !isDeepStrictEqual(binding, reply.binding) ||
    !isDeepStrictEqual(binding, saved.binding) ||
    !isDeepStrictEqual(policy, saved.policy)
  )
    throw new Conflict('STALE_INTERACTION');
  if (job.boards?.some((b) => b.reviews?.some((r) => r.reply?.requestId === reply.requestId)))
    throw new Conflict('INTERACTION_CONFLICT');
  if (reply.action === 'cancel') {
    if (record)
      record.reply = { binding, action: 'cancel', requestId: reply.requestId, decisions: [], additions: [] };
    return 'cancel';
  }
  if (!record || record.reply) throw new Conflict('STALE_INTERACTION');
  const reason = field(reply.reason, true);
  if (reply.action === 'recheck') {
    slot.reviewResume = { action: 'recheck', node: details.node, reason };
  } else if (reply.action === 'accept_current') {
    const ids = reply.acknowledgedIssueIds;
    check(
      !problem &&
        policy.acceptRisk &&
        reason &&
        Array.isArray(ids) &&
        ids.length === issues.length &&
        issues.every((i) => ids.includes(i.id)),
    );
    slot.reviewResume = { action: 'accept_current', text: record.text };
  } else {
    check(
      !problem &&
        Array.isArray(reply.decisions) &&
        reply.decisions.length === issues.length &&
        Array.isArray(reply.additions) &&
        reply.additions.length <= 100 &&
        (policy.additions !== false || !reply.additions.length),
    );
    const scope: RevisionScope = {
      sha: binding.candidateSha,
      tasks: [],
      generalInstruction: field(reply.generalInstruction, true),
    };
    for (const issue of issues) {
      const d = reply.decisions.find((d) => d?.issueId === issue.id);
      check(d && ['fix', 'defer', 'accept_risk'].includes(d.action));
      if (d.action === 'accept_risk') check(policy.acceptRisk && field(d.reason));
      if (d.action !== 'fix') continue;
      const instruction = field(d.instruction, true);
      scope.tasks.push({
        id: 'R' + (scope.tasks.length + 1),
        issueId: issue.id,
        instruction,
        text: [issue.title, issue.reason, instruction ? undefined : issue.suggestion]
          .filter(Boolean)
          .join('\n'),
        location: issue.locations.map((l) => l.path + (l.line ? ':' + l.line : '')).join('、'),
      });
    }
    for (const a of reply.additions)
      scope.tasks.push({
        id: 'R' + (scope.tasks.length + 1),
        text: field(a?.text)!,
        location: field(a.location, true),
        acceptance: field(a.acceptance, true),
      });
    check(scope.tasks.length);
    record.scope = scope;
    slot.reviewResume = { action: 'revise', feedback: JSON.stringify(scope) };
  }
  record.reply = {
    binding,
    requestId: reply.requestId,
    action: reply.action,
    reason,
    acknowledgedIssueIds: reply.action === 'accept_current' ? reply.acknowledgedIssueIds : undefined,
    decisions:
      reply.action === 'revise'
        ? reply.decisions.map((d) => ({
            issueId: d.issueId,
            action: d.action,
            ...(d.action === 'fix'
              ? { instruction: field(d.instruction, true) }
              : d.action === 'accept_risk'
                ? { reason: field(d.reason) }
                : {}),
          }))
        : [],
    additions: reply.action === 'revise' ? reply.additions : [],
    generalInstruction: record.scope?.generalInstruction,
  };
  return reply.action;
}
