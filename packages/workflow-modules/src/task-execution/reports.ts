import { commit, type Invocation } from '@weave/agent-node';
import { schema, implement, ok, fail, type Tool } from '@weave/tool';
import { nonempty as text, strings, ref, type DesignSpec, type Ref } from '../shared';
import type { Task, TaskPlan, Reuse } from '../task-planning';
import { changes, verifyTree, type Tree } from './git';
export type Check = {
  criterion: string;
  passed: boolean;
  summary: string;
  evidenceRefs: string[];
  commit?: string;
};
export type Submission = { summary: string; files: string[]; checks: Check[] };
export type Result = Submission & {
  taskId: string;
  planVersion: number;
  start: string;
  commit: string;
  dependencies: string[];
  noChange: boolean;
  reuse?: Reuse;
  worktree: string;
  deliverables: string[];
};
export type Blocker = { reason: string; affected: string[]; evidence: string[]; progress: string };
export type Issue = { criterion: string; reason: string; blocking: boolean };
export type Review = {
  design: Ref;
  plan: Ref;
  candidate: string;
  passed: boolean;
  summary: string;
  checks: Check[];
  issues: Issue[];
};
const checks = {
  type: 'array',
  items: schema({
    criterion: text,
    passed: { type: 'boolean' },
    summary: text,
    evidenceRefs: { ...strings, minItems: 1 },
  }),
};
function facts(inv: Invocation) {
  return inv.requests.flatMap(
    (r) =>
      r.batch?.entries.flatMap((e) => {
        if (
          !['read_file', 'glob', 'grep', 'shell', 'write_file', 'apply_patch'].includes(e.call.name) ||
          e.result?.status !== 'success'
        )
          return [];
        const data = e.result.data as { code?: number; confirmed?: boolean };
        if (e.call.name === 'shell' && (data.code !== 0 || !data.confirmed)) return [];
        return [
          {
            ref: e.key,
            tool: e.call.name,
            request: r.requestId,
            arguments: e.call.arguments,
          },
        ];
      }) ?? [],
  );
}
const listEvidenceDefinition = {
  name: 'list_evidence',
  description: '列出本次调用已成功的文件和前台命令证据。使用 ref 作为 evidenceRefs。',
  parameters: schema({}),
};

const reportBlockerDefinition = {
  name: 'report_blocker',
  description: '无法按计划完成时报告原因、受影响任务、证据与进展。提交后停止修改。',
  parameters: schema({
    reason: text,
    affected: strings,
    evidence: strings,
    progress: text,
  }),
};

const submitTaskResultDefinition = {
  name: 'submit_task_result',
  description:
    '先 list_evidence。提交实际变更文件相对路径与逐条验收检查，宿主负责提交。纯检查时 files 为空。',
  parameters: schema({ summary: text, files: strings, checks }),
};

const submitIntegrationDefinition = {
  name: 'submit_integration',
  description: '核对前置合入结果，若有冲突，解决并验证后提交所有实际变更路径，宿主执行 Git 提交。',
  parameters: schema({ summary: text, files: strings, evidenceRefs: strings }),
};

const reportIssueDefinition = {
  name: 'report_issue',
  description: '按验收条件登记问题，说明原因与是否阻塞。',
  parameters: schema({
    criterion: text,
    reason: text,
    blocking: { type: 'boolean' },
  }),
};

const submitReviewDefinition = {
  name: 'submit_review',
  description: '核对受审 SHA，先 list_evidence，再逐条提交验收结论。',
  parameters: schema({
    candidate: text,
    passed: { type: 'boolean' },
    summary: text,
    checks,
  }),
};

export const reportGuidance = {
  id: 'task-execution-report',
  order: 400,
  render(available: ReadonlySet<string>) {
    return Object.entries({
      submit_task_result: '提交实际变更和验收结论前，核对当前证据与文件清单。',
      submit_integration: '核对合入和冲突状态，验证实际变更后提交集成报告。',
      submit_review: '保持审查只读，核对受审 SHA 和验收证据再提交结论。',
    })
      .filter(([name]) => available.has(name))
      .map(([, text]) => text)
      .join('');
  },
};

export const executionReportDefinitions = [
  listEvidenceDefinition,
  reportBlockerDefinition,
  submitTaskResultDefinition,
  submitIntegrationDefinition,
  reportIssueDefinition,
  submitReviewDefinition,
].map((definition) => ({ definition, guidance: reportGuidance }));

function factsTool(inv: Invocation) {
  return implement(listEvidenceDefinition, () => ok(facts(inv)));
}
export function reviewAccepted(
  review: Review,
  design: DesignSpec,
  plan: TaskPlan,
  candidate: string,
): boolean {
  if (
    !review.passed ||
    review.issues.length ||
    review.candidate !== candidate ||
    review.design.id !== design.id ||
    review.design.version !== design.version ||
    review.plan.id !== plan.id ||
    review.plan.version !== plan.version
  )
    return false;
  const required = new Set(design.acceptanceCriteria.map((criterion) => criterion.id)),
    seen = new Set<string>();
  for (const check of review.checks) {
    if (
      !required.has(check.criterion) ||
      seen.has(check.criterion) ||
      !check.passed ||
      check.commit !== candidate
    )
      return false;
    seen.add(check.criterion);
  }
  return seen.size === required.size;
}
export function validateChecks(required: string[], items: Check[], refs: string[]) {
  const remaining = new Set(required);
  for (const c of items) {
    if (
      !remaining.delete(c.criterion) ||
      !c.evidenceRefs.length ||
      c.evidenceRefs.some((r) => !refs.includes(r))
    )
      throw Error('INVALID_EVIDENCE ' + c.criterion);
  }
  if (remaining.size) throw Error('MISSING_CHECKS ' + [...remaining].join(','));
}
export function blockerTool(inv: Invocation) {
  return implement(reportBlockerDefinition, (input: Blocker, call) =>
    inv.commits.result ? fail('TASK_CLOSED') : commit(inv, 'blocker', call.key, input),
  );
}
export function executionTools(inv: Invocation, task: Task, tree: Tree): Tool[] {
  return [
    factsTool(inv),
    blockerTool(inv),
    implement(
      submitTaskResultDefinition,
      async (input: Submission, call) => {
        if (inv.commits.blocker) return fail('TASK_CLOSED');
        try {
          validateChecks(
            task.acceptanceCriteria,
            input.checks,
            facts(inv).map((f) => f.ref),
          );
          await verifyTree(tree, tree.start);
          const actual = (await changes(tree.path)).map((c) => c.slice(3));
          if (actual.length !== input.files.length || actual.some((path) => !input.files.includes(path)))
            return fail('FILES_CHANGED', actual);
          return commit(inv, 'result', call.key, input);
        } catch (e) {
          return fail('INVALID_SUBMISSION', (e as Error).message);
        }
      },
      { guidance: reportGuidance },
    ),
  ];
}
export function integrationTools(inv: Invocation, conflict: boolean): Tool[] {
  return [
    blockerTool(inv),
    factsTool(inv),
    implement(
      submitIntegrationDefinition,
      (input: { summary: string; files: string[]; evidenceRefs: string[] }, call) => {
        if (inv.commits.blocker) return fail('TASK_CLOSED');
        if (
          (conflict && !input.evidenceRefs.length) ||
          input.evidenceRefs.some((r) => !facts(inv).some((f) => f.ref === r))
        )
          return fail('INVALID_EVIDENCE');
        return commit(inv, 'result', call.key, input);
      },
      { guidance: reportGuidance },
    ),
  ];
}
export function reviewTools(
  inv: Invocation,
  design: DesignSpec,
  plan: TaskPlan,
  candidate: string,
  issues: Issue[],
): Tool[] {
  const ids = design.acceptanceCriteria.map((a) => a.id);
  return [
    factsTool(inv),
    implement(reportIssueDefinition, (issue: Issue) => {
      if (inv.commits.review) return fail('REVIEW_CLOSED');
      if (!ids.includes(issue.criterion)) return fail('UNKNOWN_CRITERION');
      issues.push(issue);
      return ok(issue);
    }),
    implement(
      submitReviewDefinition,
      (input: Pick<Review, 'candidate' | 'checks' | 'summary' | 'passed'>, call) => {
        if (input.candidate !== candidate) return fail('STALE_CANDIDATE');
        try {
          validateChecks(
            ids,
            input.checks,
            facts(inv).map((f) => f.ref),
          );
        } catch (e) {
          return fail('INVALID_REVIEW', (e as Error).message);
        }
        if (input.passed && (issues.length || input.checks.some((c) => !c.passed)))
          return fail(
            'REVIEW_BLOCKED',
            '存在未解决问题或未通过的验收项，不能提交通过报告。保留已登记问题并提交 passed=false 的失败报告。',
          );
        if (!input.passed && !issues.length && input.checks.every((c) => c.passed))
          return fail('MISSING_ISSUE');
        return commit(inv, 'review', call.key, {
          ...input,
          checks: input.checks.map((check) => ({
            ...check,
            commit: candidate,
          })),
          issues,
          design: ref(design),
          plan: ref(plan),
        });
      },
      { guidance: reportGuidance },
    ),
  ];
}
