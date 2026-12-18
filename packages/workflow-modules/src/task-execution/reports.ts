import { commit, type Invocation } from '@weave/agent-node';
import { schema, implement, ok, fail, type Tool } from '@weave/tool';
import { nonempty as text, strings, ref, type DesignSpec, type Ref } from '../shared';
import {
  planVerification,
  taskVerification,
  type Task,
  type TaskPlan,
  type VerificationKind,
  type Reuse,
} from '../task-planning';
import { changes, verifyTree, type Tree } from './git';
export type Check = {
  criterion: string;
  verification: string;
  expected: string;
  actual: string;
  passed: boolean;
  pending?: boolean;
  summary?: string;
  evidenceRefs: string[];
  commit?: string;
};
export type EvidenceFact = {
  ref: string;
  tool: string;
  request: string;
  arguments: unknown;
  success: boolean;
  code?: number;
  confirmed?: boolean;
};
export type VerificationContext = Map<
  string,
  { methods: string[]; kind: VerificationKind | 'any'; commands: string[] }
>;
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
  items: schema(
    {
      criterion: text,
      verification: text,
      expected: text,
      actual: text,
      passed: { type: 'boolean' },
      pending: { type: 'boolean' },
      summary: text,
      evidenceRefs: strings,
    },
    ['criterion', 'verification', 'expected', 'actual', 'passed', 'evidenceRefs'],
  ),
};
export function facts(inv: Invocation): EvidenceFact[] {
  return inv.requests.flatMap(
    (r) =>
      r.batch?.entries.flatMap((e) => {
        const name = e.call.name;
        if (
          ![
            'read_file',
            'glob',
            'grep',
            'shell',
            'write_file',
            'apply_patch',
            'ask_user',
          ].includes(name) ||
          e.result?.status !== 'success'
        )
          return [];
        const data = e.result.data as { code?: number; confirmed?: boolean } | undefined;
        const success = name === 'shell' ? data?.code === 0 && data?.confirmed === true : true;
        return [
          {
            ref: e.key,
            tool: name,
            request: r.requestId,
            arguments: e.call.arguments,
            success,
            ...(name === 'shell' ? { code: data?.code, confirmed: !!data?.confirmed } : {}),
          },
        ];
      }) ?? [],
  );
}
const listEvidenceDefinition = {
  name: 'list_evidence',
  description:
    '列出本次调用已完成的文件读取、目录、命令和用户问答证据，包含命令退出码与是否成功。使用 ref 作为 evidenceRefs；通过结论只能引用成功命令和有效读取结果。',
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
    '先 list_evidence。提交实际变更文件相对路径与逐条验收检查，每项包含条件 ID、验证动作、预期结果、实际结果和本次证据引用；宿主负责提交。纯检查时 files 为空。',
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
  description:
    '核对受审 SHA，先 list_evidence，再逐条提交验收结论。每项包含条件 ID、验证动作、预期结果、实际结果、本次证据引用和候选 SHA。目录枚举只能定位文件，行为条件须提供声明的命令及结果，手动确认须引用本次用户回答；无法验证的项标记 pending。',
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
      submit_task_result:
        '提交实际变更和验收结论前，核对当前证据与文件清单；每项检查写明验证动作、预期、实际与本次证据引用。',
      submit_integration: '核对合入和冲突状态，验证实际变更后提交集成报告。',
      submit_review:
        '保持审查只读，核对受审 SHA、验证动作、预期与实际结果和本次证据；行为条件须有命令结果，目录枚举不能单独证明行为，无法确认的项标记 pending。',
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
export function validateChecks(
  required: string[],
  items: Check[],
  evidence: EvidenceFact[],
  context?: VerificationContext,
  candidate?: string,
) {
  const remaining = new Set(required),
    available = new Map(evidence.map((fact) => [fact.ref, fact]));
  for (const c of items) {
    if (!remaining.delete(c.criterion)) throw Error('INVALID_EVIDENCE ' + c.criterion);
    if (
      !c.verification?.trim() ||
      !c.expected?.trim() ||
      !c.actual?.trim() ||
      typeof c.passed !== 'boolean'
    )
      throw Error('INVALID_EVIDENCE ' + c.criterion);
    if (c.pending) {
      if (c.passed) throw Error('PENDING_CHECK_PASSED ' + c.criterion);
      if (candidate !== undefined && c.commit !== candidate)
        throw Error('STALE_EVIDENCE ' + c.criterion);
      continue;
    }
    if (!c.evidenceRefs?.length) throw Error('MISSING_EVIDENCE ' + c.criterion);
    if (candidate !== undefined && c.commit !== candidate)
      throw Error('STALE_EVIDENCE ' + c.criterion);
    const refs = c.evidenceRefs.map((reference) => available.get(reference));
    if (refs.some((fact) => !fact)) throw Error('INVALID_EVIDENCE ' + c.criterion);
    const found = refs as EvidenceFact[];
    if (!c.passed) continue;
    if (found.some((fact) => !fact.success)) throw Error('FAILED_EVIDENCE ' + c.criterion);
    const proof = found.some(
      (fact) => fact.success && ['read_file', 'grep', 'shell', 'ask_user'].includes(fact.tool),
    );
    if (!proof) throw Error('INVALID_EVIDENCE ' + c.criterion);
    const kind = context?.get(c.criterion)?.kind ?? 'any';
    if (kind === 'behavior') {
      const shells = found.filter((fact) => fact.tool === 'shell' && fact.success);
      if (!shells.length) throw Error('MISSING_VERIFICATION_COMMAND ' + c.criterion);
      const commands = context?.get(c.criterion)?.commands ?? [];
      if (!commands.length) throw Error('MISSING_VERIFICATION_COMMAND ' + c.criterion);
      if (
        !shells.some((fact) => {
          const args = fact.arguments as { command?: unknown } | undefined;
          return commands.some(
            (command) =>
              (typeof fact.arguments === 'string' && fact.arguments === command) ||
              (args && typeof args.command === 'string' && args.command === command),
          );
        })
      )
        throw Error('VERIFICATION_COMMAND_MISMATCH ' + c.criterion);
    } else if (kind === 'manual') {
      if (!found.some((fact) => fact.tool === 'ask_user' && fact.success))
        throw Error('MANUAL_CONFIRMATION_REQUIRED ' + c.criterion);
    } else if (kind === 'static') {
      if (!found.some((fact) => ['read_file', 'grep', 'shell'].includes(fact.tool) && fact.success))
        throw Error('INVALID_EVIDENCE ' + c.criterion);
    }
  }
  if (remaining.size) throw Error('MISSING_CHECKS ' + [...remaining].join(','));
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
      check.pending ||
      !check.passed ||
      check.commit !== candidate ||
      !check.verification?.trim() ||
      !check.expected?.trim() ||
      !check.actual?.trim()
    )
      return false;
    seen.add(check.criterion);
  }
  return seen.size === required.size;
}
export function blockerTool(inv: Invocation) {
  return implement(reportBlockerDefinition, (input: Blocker, call) =>
    inv.commits.result ? fail('TASK_CLOSED') : commit(inv, 'blocker', call.key, input),
  );
}
export function executionTools(inv: Invocation, task: Task, tree: Tree): Tool[] {
  const context: VerificationContext = new Map(
    taskVerification(task).map((entry) => [
      entry.criterion,
      {
        methods: [entry.method],
        kind: entry.kind,
        commands: entry.command ? [entry.command] : [],
      },
    ]),
  );
  return [
    factsTool(inv),
    blockerTool(inv),
    implement(
      submitTaskResultDefinition,
      async (input: Submission, call) => {
        if (inv.commits.blocker) return fail('TASK_CLOSED');
        try {
          validateChecks(task.acceptanceCriteria, input.checks, facts(inv), context);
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
  const ids = design.acceptanceCriteria.map((a) => a.id),
    context = planVerification(plan, design);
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
        if (inv.commits.review) return fail('REVIEW_CLOSED');
        if (input.candidate !== candidate) return fail('STALE_CANDIDATE');
        const report = input.checks.map((check) => ({ ...check, commit: candidate }));
        try {
          validateChecks(ids, report, facts(inv), context, candidate);
        } catch (e) {
          return fail('INVALID_REVIEW', (e as Error).message);
        }
        if (
          input.passed &&
          (issues.length || report.some((check) => !check.passed || check.pending))
        )
          return fail(
            'REVIEW_BLOCKED',
            '存在未解决问题、未通过的验收项或待确认项，不能提交通过报告。保留已登记问题并提交 passed=false 的失败报告。',
          );
        if (
          !input.passed &&
          !issues.length &&
          report.every((check) => check.passed) &&
          report.every((check) => !check.pending)
        )
          return fail('MISSING_ISSUE');
        return commit(inv, 'review', call.key, {
          ...input,
          checks: report,
          issues,
          design: ref(design),
          plan: ref(plan),
        });
      },
      { guidance: reportGuidance },
    ),
  ];
}
