import { randomUUID } from 'node:crypto';
import type { Invocation } from '@weave/agent-node';
import { choose, fail, implement, ok, schema, type Tool } from '@weave/tool';
import type { Execution, Handler, Outcome, Values } from '@weave/workflow';
import {
  discuss,
  discussionForm,
  validateDebate,
  type Decision,
  type Discussion,
} from '../multi-agent-debate';
import {
  count,
  missing,
  readonlyRole,
  draft,
  ref,
  renderSpec,
  specTools,
  specIndex,
  specReaderTools,
  checkSpec,
  nonempty as text,
  strings,
  waiting,
  type RequirementSpec,
  type DesignSpec,
  type Draft,
  type ModuleRuntime,
} from '../shared';
type Review = { candidate: RequirementSpec; report: Discussion; resolution?: string };
type Clarification = {
  round: number;
  sufficient: boolean;
  summary: string;
  gaps: string[];
  asks: number;
};
type Analysis = {
  id: string;
  /** State format version. Missing on checkpoints created before approval/clarification revalidation. */
  format?: number;
  /** Legacy runs may skip the newer clarification gate so they can continue or fall back cleanly. */
  legacy?: boolean;
  host?: string;
  attempt: number;
  draft: Draft;
  round: number;
  reviews: Review[];
  decisions: Decision[];
  clarification?: Clarification;
  candidate?: RequirementSpec;
  approved?: RequirementSpec;
};
const clarifyRequirementDefinition = {
  name: 'clarify_requirement',
  description:
    '每轮讨论前调用，明确记录信息是否充分。充分时传 sufficient=true 并可直接制定议程；有缺口时传 sufficient=false、在 gaps 列出缺口，再用 ask_user 向用户提问，获得回答后重新调用本工具确认。',
  parameters: schema(
    {
      sufficient: { type: 'boolean' },
      summary: text,
      gaps: { ...strings, minItems: 1 },
    },
    ['sufficient', 'summary'],
  ),
};
function askCount(inv: Invocation) {
  return inv.requests
    .flatMap((request) => request.batch?.entries ?? [])
    .filter((entry) => entry.call.name === 'ask_user' && entry.result?.status === 'success').length;
}
function clarifyTool(rt: ModuleRuntime, ctx: Execution, s: Analysis, inv: Invocation): Tool {
  return implement(
    clarifyRequirementDefinition,
    ({ sufficient, summary, gaps = [] }: { sufficient: boolean; summary: string; gaps?: string[] }) => {
      const asks = askCount(inv);
      const prior = s.clarification?.round === s.round ? s.clarification : undefined;
      if (prior?.sufficient) return fail('CLARIFICATION_CLOSED');
      if (!sufficient && !gaps.length) return fail('MISSING_CLARIFICATION_GAPS');
      if (sufficient && prior && asks <= prior.asks) return fail('USER_ANSWER_REQUIRED');
      s.clarification = {
        round: s.round,
        sufficient,
        summary,
        gaps: [...gaps],
        asks,
      };
      rt.log(ctx.slot, 'requirements.clarification', {
        round: s.round,
        sufficient,
        summary,
        gaps: s.clarification.gaps,
      });
      return ok({ round: s.round, sufficient, gaps: s.clarification.gaps });
    },
  );
}
const host = (c: Values) => String(c.host ?? 'analyst');
const reviewer = (c: Values) => String(c.reviewer ?? 'requirements-reviewer');
const decisionKey = (decision: Decision) =>
  JSON.stringify([decision.id, decision.answerRef, decision.text]);
function sameRequirementContent(
  a: RequirementSpec | undefined,
  b: RequirementSpec | undefined,
): boolean {
  return (
    !!a &&
    !!b &&
    a.kind === 'requirement' &&
    b.kind === 'requirement' &&
    a.id === b.id &&
    a.version === b.version &&
    a.title === b.title &&
    JSON.stringify(a.sections) === JSON.stringify(b.sections) &&
    JSON.stringify(a.requirements) === JSON.stringify(b.requirements)
  );
}
/**
 * Prove that the stored approval satisfies the current delivery rule: the last review has no
 * issues and reviewed exactly the approved requirement content. Decisions are compared as a
 * subset because review-time decisions are appended to the approved spec after the candidate
 * snapshot was taken.
 */
function approvalProblem(s: Analysis, approved: RequirementSpec): string | undefined {
  if (approved.kind !== 'requirement') return 'INVALID_APPROVED';
  if (approved.version !== s.round) return 'VERSION_MISMATCH';
  const review = s.reviews.at(-1);
  if (!review || !review.report) return 'REVIEW_MISSING';
  if (!Array.isArray(review.report.issues)) return 'REVIEW_INVALID';
  if (review.report.issues.length) return 'ISSUES_PRESENT';
  if (!sameRequirementContent(review.candidate, approved)) return 'CANDIDATE_MISMATCH';
  const known = new Set((approved.decisions ?? []).map(decisionKey));
  const reviewed = Array.isArray(review.candidate.decisions) ? review.candidate.decisions : [];
  if (reviewed.some((decision) => !known.has(decisionKey(decision)))) return 'DECISION_MISMATCH';
  return undefined;
}
function preservedCandidate(
  s: Analysis,
  approved: RequirementSpec,
  review?: Review,
): RequirementSpec {
  for (const proposal of [s.candidate, review?.candidate]) {
    if (!proposal) continue;
    if (
      sameRequirementContent(proposal, approved) ||
      sameRequirementContent(proposal, review?.candidate)
    )
      return proposal;
  }
  return review?.candidate ?? approved;
}
async function analysisRound(
  rt: ModuleRuntime,
  ctx: Execution,
  s: Analysis,
  session: Parameters<typeof discuss>[2],
) {
  try {
    return await discuss(rt, ctx, session);
  } catch (error) {
    // Old approvals released the analysis host. If an approval is revoked on recovery, start a
    // fresh host from the preserved draft, reviews and decisions instead of failing the run.
    if (
      session.reuse &&
      error instanceof Error &&
      /INSTANCE_(DISPOSED|FAULTED)/.test(error.message)
    ) {
      rt.log(ctx.slot, 'requirements.host.replaced', {
        previous: session.reuse,
        round: s.round,
        reason: error.message,
      });
      delete s.host;
      return discuss(rt, ctx, { ...session, reuse: undefined });
    }
    throw error;
  }
}
export function requirements(rt?: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '需求讨论与独立审查',
    ports: () => ({ inputs: { brief: 'String' }, outputs: { requirement: 'RequirementSpec' } }),
    form: {
      host: { type: 'string', resource: 'agent-templates', title: '需求主持人', default: 'analyst' },
      reviewer: {
        type: 'string',
        resource: 'agent-templates',
        title: '审查主持人',
        default: 'requirements-reviewer',
      },
      returns: { type: 'integer', title: '询问用户前的退回次数', default: 3 },
      minSpeakers: { type: 'integer', title: '每题最少有效发言角色', default: 2 },
      ...discussionForm,
    },
    validate(c) {
      validateDebate(c, rt);
      count(c.returns, 3);
      const min = count(c.minSpeakers, 2);
      if (min > count(c.members, 8) || min > count(c.rounds, 12))
        throw Error('INVALID_PARTICIPATION_LIMIT');
      rt?.role(host(c));
      rt?.role(reviewer(c));
    },
    async execute(ctx): Promise<Outcome> {
      const c = ctx.node.config,
        slot = ctx.slot,
        minSpeakers = count(c.minSpeakers, 2);
      const s = (slot.state.analysis ??= {
        format: 2,
        id: randomUUID(),
        attempt: 0,
        round: 1,
        draft: draft(),
        reviews: [],
        decisions: [],
      }) as Analysis;
      if (!String(ctx.input.brief).trim()) throw Error('EMPTY_BRIEF');
      s.id ??= randomUUID();
      s.attempt ??= 0;
      s.round ??= 1;
      s.draft ??= draft();
      s.reviews ??= [];
      s.decisions ??= [];
      if (s.format === undefined) {
        s.format = 2;
        s.legacy = true;
        rt!.log(slot, 'requirements.compat.legacy', {
          round: s.round,
          approved: !!s.approved,
        });
      }
      if (s.approved) {
        const problem = approvalProblem(s, s.approved);
        if (problem) {
          const approved = s.approved;
          const review = s.reviews.at(-1);
          delete s.approved;
          rt!.log(slot, 'requirements.approval.revoked', {
            version: approved.version,
            round: s.round,
            reason: problem,
          });
          // Keep the authored draft, review history and user decisions; start a fresh round so
          // discussion and review keys do not collide with the unproven approval.
          s.draft = draft(preservedCandidate(s, approved, review));
          s.round = Math.max(s.round, approved.version, s.reviews.length) + 1;
          delete s.candidate;
          delete s.clarification;
          ctx.save('requirements.approval.revoked');
        }
      }
      while (!s.approved) {
        if (ctx.signal.aborted || ctx.paused()) return { status: 'paused' };
        if (!s.candidate) {
          const v = { id: s.id, version: s.round };
          const priorReview = s.reviews.at(-1);
          const r = await analysisRound(rt!, ctx, s, {
            key: 'analysis-' + s.round,
            template: host(c),
            material: {
              brief: ctx.input.brief,
              version: s.round,
              previous: priorReview
                ? {
                    candidate: specIndex(priorReview.candidate),
                    summary: priorReview.report.summary,
                    issues: priorReview.report.issues,
                  }
                : undefined,
              draft: {
                sections: s.draft.sections.map(({ id, title, markdown }) => ({
                  id,
                  title,
                  length: markdown.length,
                })),
                requirements: s.draft.requirements,
                acceptanceCriteria: s.draft.criteria,
              },
              decisions: s.decisions,
              clarification: s.clarification,
            },
            reuse: s.host,
            preserve: true,
            minSpeakers,
            agendaGate: () =>
              s.legacy || (s.clarification?.round === s.round && s.clarification.sufficient)
                ? undefined
                : 'CLARIFICATION_REQUIRED',
            extra: (inv, decisions) => [
              clarifyTool(rt!, ctx, s, inv),
              ...(priorReview ? specReaderTools({ requirement: priorReview.candidate }) : []),
              ...specTools(inv, s.draft, v, decisions),
            ],
            ...(priorReview
              ? { memberExtra: () => specReaderTools({ requirement: priorReview.candidate }) }
              : {}),
          });
          if (r.outcome.status !== 'completed') return r.outcome;
          const candidate = r.inv!.commits.requirement?.value as RequirementSpec | undefined;
          if (!candidate) return missing;
          s.host = r.host;
          s.decisions.push(...candidate.decisions);
          s.candidate = { ...candidate, decisions: structuredClone(s.decisions) };
          checkSpec(s.candidate);
          ctx.save('requirements.proposed');
        }
        const candidate = s.candidate;
        let review = s.reviews[s.round - 1];
        if (!review) {
          const r = await discuss(rt!, ctx, {
            key: 'review-' + s.round,
            template: reviewer(c),
            material: {
              brief: ctx.input.brief,
              candidate: specIndex(candidate),
              decisions: s.decisions,
            },
            review: true,
            minSpeakers,
            extra: () => specReaderTools({ requirement: candidate }),
            memberExtra: () => specReaderTools({ requirement: candidate }),
          });
          if (r.outcome.status !== 'completed') return r.outcome;
          review = { candidate, report: r.discussion! };
          s.reviews.push(review);
          s.decisions.push(...review.report.decisions);
          if (review.report.issues.length) s.attempt++;
          rt!.log(slot, 'review.result', {
            version: s.round,
            text: review.report.summary,
            issues: review.report.issues,
          });
          ctx.save('requirements.reviewed');
        }
        const issues = review.report.issues;
        let accepted = !issues.length;
        if (!accepted && s.attempt >= count(c.returns, 3)) {
          const id = slot.id + '-review-' + s.round;
          const prompt = choose(
            'revision',
            '需求已多次退回，请决定如何处理',
            ['继续修订', '调整需求', '取消'],
            { version: s.round, issues },
          );
          prompt.questions.push({ type: 'text', question: '调整内容或补充意见', required: false });
          const answer = rt!.result(slot, id, prompt);
          if (!answer) return waiting(id, prompt.kind);
          const action = answer[0][0];
          if (action === '取消') return { status: 'cancelled' };
          review.resolution = answer.flat().join(' ');
          const decision = {
            id: 'D-' + id,
            answerRef: id,
            text:
              '需求 v' +
              s.round +
              ' · ' +
              review.resolution +
              '\n' +
              issues.map((i) => i.item + ' · ' + i.reason).join('\n'),
          };
          s.decisions.push(decision);
          rt!.log(slot, 'discussion.decision', { ...decision, version: s.round });
          s.attempt = 0;
        }
        if (accepted) {
          s.approved = { ...candidate, decisions: structuredClone(s.decisions) };
          await rt!.releaseRole(s.host!, slot.id);
        } else {
          s.round++;
          s.draft = draft(candidate);
          delete s.candidate;
          delete s.clarification;
        }
        ctx.save('requirements.decision');
      }
      const spec = s.approved;
      rt!.document(ctx, {
        source: ref(spec),
        group: spec.id,
        title: spec.title,
        kind: 'requirement',
        markdown: renderSpec(spec),
        value: spec,
      });
      return { status: 'completed', output: { requirement: spec } };
    },
  };
}
export function design(rt?: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '设计与验收条件',
    ports: () => ({ inputs: { requirement: 'RequirementSpec' }, outputs: { design: 'DesignSpec' } }),
    form: {
      author: { type: 'string', resource: 'agent-templates', title: '设计编写者', default: 'designer' },
    },
    validate(c) {
      rt?.role(String(c.author ?? 'designer'));
    },
    async execute(ctx) {
      const req = ctx.input.requirement as RequirementSpec;
      checkSpec(req);
      const d = (ctx.slot.state.design ??= { draft: draft(), id: randomUUID() }) as {
        draft: Draft;
        id: string;
      };
      const { agent, inv, outcome } = await rt!.agent(ctx, {
        key: 'design',
        task: JSON.stringify({
          requirement: specIndex(req),
          decisions: req.decisions,
          goal: '为已获准需求编写设计规格与可观察验收条件',
        }),
        definition: readonlyRole(rt!.role(String(ctx.node.config.author ?? 'designer'))),
        extra: (_, i) => [
          ...specReaderTools({ requirement: req }),
          ...specTools(i, d.draft, { id: d.id, version: 1 }, [], req),
        ],
      });
      if (outcome.status !== 'completed') return outcome;
      await rt!.releaseRole(agent.id, ctx.slot.id);
      const design = inv.commits.design?.value as DesignSpec | undefined;
      if (!design) return missing;
      checkSpec(design, req);
      rt!.document(ctx, {
        source: ref(design),
        group: req.id,
        title: design.title,
        kind: 'design',
        markdown: renderSpec(design),
        value: design,
      });
      return { status: 'completed', output: { design } };
    },
  };
}
