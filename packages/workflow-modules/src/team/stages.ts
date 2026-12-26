import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentDefinition, Invocation } from '@weave/agent-node';
import { choose, define, fail, ok, schema, type Tool } from '@weave/tool';
import type { Execution, Outcome, Frame, Slot } from '@weave/workflow';
import { strings, waiting } from '../shared';
import { supervisorTools } from './consult';
import { auditRows, changedLines, scopeInstructions, scopePrompt, scopeReport } from './scope';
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
import {
  checked,
  constrained,
  type ExecutionBoard,
  type GitActivity,
  type Lease,
  type TeamRuntime,
  type ReviewRecord,
} from './plan';

type Issue = import('@weave/tool').ReviewIssue;
const field = { type: 'string', minLength: 1, maxLength: 4000, pattern: '\\S' };
const issuesSchema = { type: 'array', maxItems: 100, items: schema({
  title: field, severity: { type: 'string', enum: ['critical','major','minor','suggestion'] },
  reason: field, impact: field, suggestion: field, previousIssueId: field,
  locations: { type: 'array', maxItems: 50, items: schema({ path: field, line: { type: 'integer', minimum: 1 } }, ['path']) },
  evidenceRefs: { ...strings, minItems: 1, uniqueItems: true },
}, ['title','severity','reason','locations','evidenceRefs']) };
type Check = import('@weave/tool').RevisionCheck;
const checksSchema = { type: 'array', items: schema({
  revisionId: field, resolved: {type:'boolean'}, result: field,
  evidenceRefs: { ...strings, minItems:1, uniqueItems:true },
}) };
const reviewArguments = [
  'submit_review',
  '提交结论和本次证据引用。最终回复给出完整审查意见。',
  schema({ verdict: { type: 'string', enum: ['passed', 'failed', 'pending'] }, evidenceRefs: strings, issues: issuesSchema, checks: checksSchema }, ['verdict','evidenceRefs']),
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
type Conflict = { sha: string; files: string[]; problem?: string };

function recordSupervisorCall(b: ExecutionBoard, inv: Invocation) {
  const calls = (b.teams.at(-1)!.invocations ??= []);
  if (!calls.includes(inv.id)) calls.push(inv.id);
}

async function resolveConflict(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  lease: Lease,
  state: Conflict,
): Promise<Outcome | undefined> {
  const t = lease.tree;
  const files = t.conflicts!;
  const generation = lease.generation;
  const key = operationKey(ctx.slot.id, t, 'resolve-' + state.sha);
  if (!rt.operation(key)) {
    await verifyTree(t, t.head);
    if ((await git(t.path, 'rev-parse', 'MERGE_HEAD')) !== state.sha) throw Error('MERGE_CHANGED');
    const { inv, outcome } = await rt.agent(ctx, {
      key: 'conflict-' + b.teams.at(-1)!.id + '-' + state.sha,
      frameOwner: b.owner,
      reuse: b.instance,
      beforePrepare: (_, inv) => recordSupervisorCall(b, inv),
      cwd: t.path,
      task:
        '合并冲突。仅在当前候选工作树读取冲突文件，用 write_file 写入解决后的完整文件，保留双方意图并清除冲突标记。' +
        '无法安全解决时用 report_blocker 说明原因。完成后说明解决情况，由宿主执行 Git 提交。\n' +
        JSON.stringify({ path: t.path, head: t.head, incoming: state.sha, files }),
      ...supervisorTools(rt, ctx, b, b.teams.at(-1)!, {
        writable: (path) =>
          !state.problem &&
          lease.writer === ctx.slot.id &&
          lease.generation === generation &&
          files.includes(path),
        block: (reason) => {
          state.problem = reason;
        },
      }),
    });
    if (outcome.status !== 'completed') return outcome;
    if (!rt.canClean(t.path)) throw Error('EFFECT_UNKNOWN');
    if (!state.problem) {
      const written = new Set(
        inv.requests.flatMap(
          (step) =>
            step.batch?.entries.flatMap((entry) =>
              entry.call.name === 'write_file' && entry.result?.status === 'success'
                ? [(entry.call.arguments as { path: string }).path]
                : [],
            ) ?? [],
        ),
      );
      for (const file of files) {
        const path = join(t.path, file);
        if (
          !written.has(file) ||
          !(await lstat(path)).isFile() ||
          /^(?:<{7,}|={7,}|>{7,})(?: |$)/m.test(await readFile(path, 'utf8'))
        ) {
          state.problem = '合并冲突未解决 ' + file;
          break;
        }
      }
    }
    if (state.problem) {
      lease.reason = state.problem;
      delete lease.writer;
      return requestReturn(rt, ctx, b, state.problem);
    }
  }
  await collect(t, journal(rt, ctx), state.files, state.sha);
  delete t.conflicts;
}

// A host operation has its own identity. It survives retries without inventing a model call.
function activity(b: ExecutionBoard, lease: Lease, action: GitActivity['action'], branch: string) {
  const rows = (b.gitActivities ??= []);
  const previous = rows.find(
    (row) => row.slot === b.slot && row.action === action && row.path === lease.tree.path,
  );
  if (previous) return previous;
  const team = b.teams.at(-1)!;
  const row: GitActivity = {
    id: randomUUID(),
    time: new Date().toISOString(),
    slot: b.slot,
    team: team.id,
    action,
    branch,
    tree: lease.id,
    path: lease.tree.path,
    status: 'running',
  };
  if (action === 'merge')
    row.sources = b.leases.filter((l) => l.team === team.id && !l.tree.removed).map((l) => l.tree.branch);
  rows.push(row);
  return row;
}

export async function integrate(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard): Promise<Outcome> {
  const team = b.teams.at(-1)!;
  const blocked = (ctx.slot.state.conflict as Conflict | undefined)?.problem;
  if (blocked && b.leases.some((l) => l.team === team.id && l.reason === blocked))
    return requestReturn(rt, ctx, b, blocked);
  const leases = b.leases.filter((l) => l.team === team.id && !l.tree.removed);
  const lease = leases.find((l) => !l.reason);
  if (!lease || leases.some((l) => l.writer && l.writer !== ctx.slot.id)) throw Error('WORKTREE_UNAVAILABLE');
  const t = lease.tree;
  const inputs = team.tasks.map((task) => task.sha!);
  if (b.candidate?.team !== team.id) {
    const mutate = journal(rt, ctx);
    const branch = 'codex/integration-' + team.id;
    const row = activity(b, lease, 'merge', branch);
    if (!lease.writer) {
      lease.writer = ctx.slot.id;
      lease.generation++;
    }
    if (t.branch !== branch) await integrationBranch(t, branch, mutate);
    for (;;) {
      let conflict = ctx.slot.state.conflict as Conflict | undefined;
      if (!conflict) {
        const sha = await merge(t, inputs, mutate);
        if (!sha) break;
        // Git also stages non-conflicting changes from the incoming commit.
        const files = (await git(t.path, 'diff', '--cached', '--no-renames', '--name-only', '-z'))
          .split('\0')
          .filter(Boolean);
        conflict = { sha, files };
        ctx.slot.state.conflict = conflict;
        row.status = 'conflict';
        row.conflicts = [...new Set([...(row.conflicts ?? []), ...t.conflicts!])];
        ctx.save('integration.conflict');
      }
      const pending = await resolveConflict(rt, ctx, b, lease, conflict);
      if (pending) {
        if (conflict.problem) {
          row.status = 'failed';
          row.reason = conflict.problem;
        }
        return pending;
      }
      row.status = 'running';
      delete ctx.slot.state.conflict;
      ctx.save('integration.resolved');
    }
    for (const sha of inputs) if (!(await ancestor(t.repo, sha, t.head))) throw Error('MISSING_DEPENDENCY');
    await stable(t, t.head);
    if (!rt.canClean(t.path)) throw Error('EFFECT_UNKNOWN');
    const parents = (await git(t.path, 'log', '-1', '--format=%P', t.head)).split(' ').filter(Boolean);
    const changedFiles = (await git(t.path, 'diff', '--name-only', '-z', t.repo.sha, t.head, '--'))
      .split('\0')
      .filter(Boolean);
    b.candidate = {
      sha: t.head,
      branch: t.branch,
      team: team.id,
      version: team.version,
      generation: team.generation,
      source: b.slot,
      tree: lease.id,
      integration: randomUUID(),
      parents,
      changes: changedFiles,
    };
    delete lease.writer;
    row.status = 'completed';
    row.sha = t.head;
    ctx.save('integration.completed');
  }
  if (b.revisionScope) {
    const base = b.revisionScope.sha;
    const sha = b.candidate.sha;
    await stable(t, sha);
    if (!(await ancestor(t.repo, base, sha))) return { status: 'blocked', reason: '修订未复用指定候选' };
    const files = (await git(t.path, 'diff', '--no-renames', '--name-only', '-z', base, sha, '--')).split('\0').filter(Boolean);
    const expected = new Set(team.tasks.flatMap((task) => task.files ?? []));
    const extra = files.filter((path) => !expected.has(path));
    const id = team.id + '-scope-' + sha;
    // The stored interaction is authoritative on recovery, including pre-upgrade decisions.
    let prompt = choose('revision_scope', '核对修订差异', ['确认范围', '拒绝']);
    if (!rt.job.interactions?.[id]) {
      const diff = await git(
        t.path,
        'diff',
        '--no-renames',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        base,
        sha,
        '--',
      );
      const rows = changedLines(files, diff);
      const report = scopeReport(files, extra, rows);
      // Bound cost, including very long generated lines. Never label a partial review clean.
      let offset = 0;
      for (let batch = 0; offset < rows.length && batch < 8; batch++) {
        let part = rows.slice(offset, offset + 120);
        let task = scopePrompt(b.revisionScope, part);
        while (task.length > 32000 && part.length > 1) {
          part = part.slice(0, Math.ceil(part.length / 2));
          task = scopePrompt(b.revisionScope, part);
        }
        if (task.length > 32000) break;
        const edge = ctx.frame.graph.edges.find(
          (e) => e.kind === 'data' && e.from[0] === b.owner && e.to[1] === 'candidate',
        );
        const config =
          edge?.kind === 'data' ? ctx.frame.graph.nodes.find((n) => n.id === edge.to[0])?.config : undefined;
        const reviewer = config?.template
          ? rt.role(String(config.template))
          : (config?.definition as AgentDefinition | undefined);
        const { outcome, agent } = await rt.agent(ctx, {
          key: id + '-' + offset,
          definition: {
            name: '修订范围审查',
            systemPrompt: scopeInstructions,
            enableFinishTask: false,
            model: (config?.model as string | undefined) ?? reviewer?.model,
            tools: [],
          },
          graph: false,
          permitted: () => false,
          requireFinalText: true,
          task,
        });
        if (outcome.status !== 'completed') return outcome;
        const partial = auditRows(part, b.revisionScope, String(outcome.output.text));
        report.findings.push(...partial.findings);
        if (partial.warning) report.warning = partial.warning;
        offset += part.length;
        await rt.releaseRole(agent.id, ctx.slot.id);
        await stable(t, sha);
      }
      if (offset < rows.length)
        report.warning = '变更较大，未能逐行核对全部差异。请人工核对剩余 ' + (rows.length - offset) + ' 行。';
      const flagged = report.findings.length > 0 || !!report.warning;
      prompt = choose(
        'revision_scope',
        flagged ? '修订范围需要人工核对' : '核对修订差异',
        [flagged ? '允许本次变更' : '确认范围', '要求撤销越界修改', '终止'],
        { base, sha, extra, files, diff, scope: b.revisionScope, ...report },
      );
    }
    const answer = rt.result(ctx.slot, id, prompt);
    if (!answer) return waiting(id, 'revision_scope');
    const decision = answer[0][0];
    if (decision === '终止') return { status: 'cancelled' };
    if (decision !== '确认范围' && decision !== '允许本次变更')
      return { status: 'blocked', reason: '用户拒绝修订差异，要求撤销越界修改 ' + files.join('、') };
  }
  const { outcome } = await rt.agent(ctx, {
    key: 'summary-' + team.id,
    beforePrepare: (_, inv) => recordSupervisorCall(b, inv),
    ...supervisorTools(rt, ctx, b, team),
    cwd: t.path,
    frameOwner: b.owner,
    reuse: b.instance,
    requireFinalText: true,
    task:
      '仅总结任务、修复、验证、候选提交和遗留限制。保留未核验事项，供独立审查。可查询任务、成员、工作树和候选文件，不再派发或修改文件。\n' +
      JSON.stringify({
        inputs: ctx.input,
        tasks: team.tasks,
        results: team.assignments.filter((a) => a.task),
        candidate: b.candidate,
      }),
  });
  if (outcome.status !== 'completed') return outcome;
  await stable(t, b.candidate.sha);
  return { status: 'completed', output: { text: outcome.output.text } };
}
type ReviewState = { checks?: Check[]; issues?: Issue[]; verdict?: ReviewRecord['verdict']; refs?: string[] };
// Only allow a foreground test file under the candidate. No shell fragments or cwd override.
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
      } else if (['read_file', 'grep', 'candidate_diff'].includes(tool) && result.status === 'success') {
        rows.push({ ref: e.key, tool, success: true });
      }
    }
  return rows;
}
function reviewTools(t: Tree, inv: Invocation, state: ReviewState, read: boolean, files: string[]): Tool[] {
  const evidence = () => reviewEvidence(inv);
  return [
    ...(read
      ? [
          define<{ path?: string; offset?: number; limit?: number }>('candidate_diff',
            '默认列出变更统计。指定变更文件 path 读取补丁。offset 从 0 开始，limit 按 Unicode 码点计，续读使用 nextOffset。',
            schema({
              path: { type: 'string', minLength: 1 },
              offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
              limit: { type: 'integer', minimum: 1, maximum: 32000 },
            }, []), async ({ path, offset = 0, limit = 32000 }, call) => {
            if (path !== undefined && !files.includes(path)) return fail('INVALID_CANDIDATE_PATH');
            await stable(t, t.head);
            const diff = await git(
              t.path,
              '--literal-pathspecs',
              '-c', 'core.quotePath=false',
              'diff',
              '--no-ext-diff',
              '--no-textconv',
              path ? '--patch' : '--numstat',
              t.repo.sha,
              t.head,
              '--',
              ...(path ? [path] : []),
            );
            let index = 0, page = '', size = 0;
            for (const char of diff) {
              if (index < offset) {
                index++;
                continue;
              }
              // Budget both JSON encodings: the page and the enclosing tool-result block.
              size += char < ' ' ? 7 : char === '"' || char === '\\' ? 4 : char.length;
              if (index - offset >= limit || size > 31600)
                return ok({ ref: call.key, diff: page, truncated: true, nextOffset: index });
              page += char;
              index++;
            }
            if (index <= offset) return fail('EMPTY_DIFF_PAGE');
            return ok({ ref: call.key, diff: page, truncated: false });
          }),
        ]
      : []),
    checked('list_evidence', '列出本次审查的证据引用。', schema({}), evidence),
    checked<{ verdict: ReviewRecord['verdict']; evidenceRefs: string[]; issues?: Omit<Issue,'id'>[]; checks?: Check[] }>(
      ...reviewArguments,
      ({ verdict, evidenceRefs, issues, checks }) => {
        if (state.verdict) throw Error('ALREADY_REPORTED');
        if (
          evidenceRefs.some(
            (ref) => !evidence().some((f) => f.ref === ref && (verdict !== 'passed' || f.success)),
          ) ||
          (verdict === 'passed' && !evidenceRefs.length)
        )
          throw Error('INVALID_EVIDENCE');
        if (checks?.some(c => c.evidenceRefs.some(ref => !evidenceRefs.includes(ref) ||
            (c.resolved && !evidence().some(e => e.ref === ref && e.success))))) throw Error('INVALID_REVISION_EVIDENCE');
        if (issues) {
          const unique = new Set(issues.map(i => JSON.stringify([i.title.trim(), i.reason.trim(), i.locations])));
          if (unique.size !== issues.length || (verdict === 'passed' && issues.length) ||
              issues.some(i => i.evidenceRefs.some(ref => !evidenceRefs.includes(ref)) ||
                i.locations.some(l => /^(?:[A-Za-z]:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(l.path))))
            throw Error('INVALID_REVIEW_ISSUES');
          state.issues = issues.map(i => ({ ...i, id: randomUUID() }));
        }
        state.checks = checks;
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
    (l) => (l.team === c.team || (!l.team && l.tree.version === c.version)) && l.id === c.tree && !l.writer,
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
      (ctx.frame.graph.edges.some(e => e.kind === 'feedback' && e.to === b.owner && e.reviewConfirmation)
        ? '。失败时用 issues 逐项列出所有独立问题，引用本次证据，正文逐项包含原样标题。复核设计、修订任务和回归，用 checks 逐项返回 revisionId、resolved、result 和本次 evidenceRefs，未解决项同时列入 issues。相同问题填写 previousIssueId。上次报告及要求 ' +
          JSON.stringify({ issues: b.reviews?.at(-1)?.issues, scope: b.revisionScope, reason: ctx.slot.state.recheckReason }) : '') +
      '。先用 candidate_diff({}) 查看变更统计，再指定 path 审查实际补丁，按 nextOffset 续读。统计和截断预览不能代替正文，证据不足时不要通过。仅允许前台执行 ' +
      verificationCommand +
      'delete.test.cjs（替换为实际测试文件名），可用 list_evidence 查询退出码。提交 submit_review 后回复完整结论。',
    extra: (_, inv) => reviewTools(tree, inv, state, role.tools?.includes('read_file') ?? false, c.changes),
  });
  if (outcome.status !== 'completed') return outcome;
  await rt.releaseRole(agent.id, ctx.slot.id);
  await stable(tree, c.sha);
  if (!rt.canClean(tree.path)) throw Error('EFFECT_UNKNOWN');
  const text = String(outcome.output.text);
  const evidence = reviewEvidence(inv).filter((f) => state.refs?.includes(f.ref));
  for (const row of evidence) {
    const entry = inv.requests.flatMap(r => r.batch?.entries ?? []).find(e => e.key === row.ref);
    const result = entry?.result;
    if (result?.status === 'success' || result?.status === 'error') {
      const details = result.status === 'success' ? result.data : result.details;
      row.excerpt = JSON.stringify(details, null, 2)?.slice(0, 4000);
    }
  }
  const scope = b.revisionScope;
  const confirmation = ctx.frame.graph.edges.some(e => e.kind === 'feedback' && e.to === b.owner && e.reviewConfirmation);
  const contradictory = confirmation && state.verdict === 'passed' && /^(?:未通过|不通过|审查失败|failed\b)/i.test(text.trim());
  const complete = !scope || (scope.tasks.length === state.checks?.length &&
    scope.tasks.every(t => state.checks?.some(c => c.revisionId === t.id)));
  const record: ReviewRecord = {
    checks: state.checks,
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
      !contradictory && complete && !state.checks?.some(c => !c.resolved) &&
      state.verdict === 'passed' &&
      evidence.length > 0 &&
      evidence.every((f) => f.success) &&
      Boolean(sameDesign(ctx.frame, b, ctx.slot)),
    evidence,
  };
  const previous = b.reviews?.at(-1);
  record.issues = state.issues;
  record.changes = b.revisionScope
    ? (await git(tree.path, 'diff', '--name-only', '-z', b.revisionScope.sha, c.sha, '--')).split('\0').filter(Boolean)
    : c.changes;
  if (contradictory) record.problem = '审查正文与通过结论冲突，请重新审查。';
  else if (!complete) record.problem = '缺少已确认任务的逐项验证，请重新审查。';
  else if (!record.passed && (record.verdict !== 'failed' || !record.issues?.length)) record.problem = '缺少可逐项核验的失败清单，请重新审查。';
  else if (record.verdict === 'failed' && (record.issues?.some(i => !text.includes(i.title)) || /^通过[。！\s]/.test(text.trim())))
    record.problem = '审查正文与清单不一致，请重新审查。';
  if (previous && record.issues?.some(i => i.previousIssueId)) {
    const changed = previous.candidate === c.sha ? [] :
      (await git(tree.path, 'diff', '--no-renames', '--name-only', '-z', previous.candidate, c.sha, '--')).split('\0');
    const tracked = (await git(tree.path, 'ls-tree', '-r', '-z', '--name-only', c.sha)).split('\0');
    linkReviewIssues(previous, record, new Set(changed), new Set(tracked));
  }
  (b.reviews ??= []).push(record);
  rt.log(ctx.slot, 'review.recorded', record);
  return { status: 'completed', output: { text } };
}
export function linkReviewIssues(
  previous: ReviewRecord, record: ReviewRecord, changed: Set<string>, tracked: Set<string>,
) {
  const links = record.issues?.map(i => i.previousIssueId) ?? [];
  for (const issue of record.issues ?? []) {
    const old = previous.issues?.find(i => i.id === issue.previousIssueId);
    if (!old || links.filter(id => id === old.id).length !== 1 ||
        previous.designDigest !== record.designDigest ||
        JSON.stringify(old.locations) !== JSON.stringify(issue.locations) ||
        old.reason !== issue.reason || old.impact !== issue.impact || old.severity !== issue.severity ||
        old.title !== issue.title || old.suggestion !== issue.suggestion) {
      delete issue.previousIssueId;
      continue;
    }
    const decision = previous.reply?.decisions.find(d => d.issueId === old.id);
    const risk = decision?.action === 'accept_risk' ? decision.reason : !decision ? old.inheritedRisk : undefined;
    const unchanged = issue.locations.length && issue.locations.every(l => tracked.has(l.path) && !changed.has(l.path));
    if (risk && (previous.candidate === record.candidate || unchanged)) issue.inheritedRisk = risk;
  }
}

export async function stage(
  rt: TeamRuntime,
  ctx: Execution,
  d: AgentDefinition,
  task: string,
): Promise<Outcome> {
  const from = source(ctx.frame, ctx.node.id, 'candidate');
  const board = rt.job.boards?.find(
    (b) =>
      b.frame === ctx.frame.id &&
      b.run === ctx.run.id &&
      b.slot === from?.slot.id &&
      b.teams.at(-1)?.status === 'handed' &&
      b.candidate?.source === b.slot,
  );
  if (!board || from?.port !== 'text') return { status: 'failed', reason: 'UNBOUND_STAGE' };
  return review(rt, ctx, board, d, task);
}
function accepted(b: ExecutionBoard, frame: Frame, judge: Slot) {
  const candidate = b.candidate;
  if (!candidate || candidate.source !== b.slot) return;
  const config = frame.graph.nodes.find((n) => n.id === judge.node && n.type === 'agent')?.config;
  if (config?.mode !== 'judge' || config.binary !== true || judge.state.result !== true) return;
  const input = String(config.passThrough);
  const review = source(frame, judge.node, input);
  if (!review || review.port !== 'text') return;
  const from = source(frame, review.slot.node, 'candidate');
  if (
    from?.slot.id !== b.slot ||
    from.port !== 'text' ||
    from.slot.output?.text !== review.slot.input?.candidate
  )
    return;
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
      b.reviews?.some((r) => r.slot === review?.slot.id),
  );
  if (b && accepted(b, ctx.frame, ctx.slot)) return outcome;
  if (ctx.frame.graph.edges.some(e => e.kind === 'feedback' && e.from === ctx.node.id && e.reviewConfirmation)) {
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
      [...(canReturn ? ['退回重审'] : []), '以未受审成果结束', '终止'],
      { candidate: b.candidate?.sha, verdict: b.reviews?.at(-1)?.verdict },
    ),
  );
  if (!answer) return waiting(id, 'review_mismatch');
  if (answer[0][0] === '终止') return { status: 'cancelled' };
  if (answer[0][0] === '退回重审') return requestReturn(rt, ctx, b, String(outcome.output.yes));
  return outcome;
}
// Follow only values that reached this exit through completed text concatenations.
function exitDecisions(ctx: Execution) {
  const pending = new Set([ctx.node.id]);
  const decisions = new Set<Slot>();
  for (const node of pending) {
    const input = ctx.frame.slots[node].input;
    for (const key of Object.keys(input ?? {})) {
      const edge = source(ctx.frame, node, key);
      if (!edge || !Object.hasOwn(edge.slot.output ?? {}, edge.port)) continue;
      if (edge.port === 'yes' && edge.slot.output?.result === true) decisions.add(edge.slot);
      else if (
        edge.port === 'text' &&
        ctx.frame.graph.nodes.some((n) => n.id === edge.slot.node && n.type === 'concat')
      )
        pending.add(edge.slot.node);
    }
  }
  return decisions;
}

export async function register(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard) {
  const c = b.candidate;
  if (!c || c.source !== b.slot) return;
  for (const decision of exitDecisions(ctx)) {
    const review = accepted(b, ctx.frame, decision);
    if (!review || review.text !== decision.output?.yes) continue;
    await registerCandidate(rt, ctx, b, c, decision, review);
    break;
  }
  // Standalone supervisors also retain their candidate branch. Cleanup never grants review status.
  for (const l of b.leases) {
    if (l.tree.removed || (!b.delivery && l.team !== c.team)) continue;
    const row = activity(b, l, 'remove', l.tree.branch);
    row.sha = l.tree.head;
    if (!l.reason && !l.writer) {
      try {
        const old = rt.operation(operationKey(ctx.slot.id, l.tree, 'remove'));
        if (!(await cleanup(l.tree, c, journal(rt, ctx), rt.canClean(l.tree.path), Boolean(old))))
          l.reason = '工作树被锁定、存在未结算写入或成果未受保护';
      } catch (error) {
        l.reason = (error as Error).message;
      }
    }
    row.status = l.tree.removed ? 'completed' : 'retained';
    if (!l.tree.removed) row.reason = l.reason ?? '写入权尚未收回';
    ctx.save('worktree.cleanup');
  }
}

async function registerCandidate(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  c: NonNullable<ExecutionBoard['candidate']>,
  decision: Slot,
  review: ReviewRecord,
) {
  if (!b.delivery) {
    const lease = b.leases.find(
      (l) => l.id === c.tree && (l.team === c.team || (!l.team && l.tree.version === c.version)),
    );
    if (!lease || lease.writer || lease.tree.branch !== c.branch) throw Error('CANDIDATE_CHANGED');
    await stable(lease.tree, c.sha);
    if (!rt.canClean(lease.tree.path)) throw Error('EFFECT_UNKNOWN');
    b.delivery = {
      deliveryId: randomUUID(),
      runId: ctx.run.id,
      frameId: ctx.frame.id,
      ownerNodeId: b.owner,
      generation: c.generation,
      round: decision.round,
      branch: c.branch,
      sha: c.sha,
      review,
      exit: ctx.slot.id,
      decision: decision.id,
    };
    ctx.save('delivery.changed');
  }
}
