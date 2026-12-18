import { choose } from '@weave/tool';
import type { Execution, Handler, Outcome, Values } from '@weave/workflow';
import { count, missing, specIndex, specReaderTools, waiting, type DesignSpec, type ModuleRuntime } from '../shared';
import {
  order,
  round,
  planTasks,
  plannerForm,
  toGraph,
  checkPlan,
  resolveExecutor,
  type TaskPlan,
} from '../task-planning';
import { cycle, reuse, integrate, worktree, type Cycle, type Process } from './stages';
import {
  collect,
  repository,
  ancestor,
  verifyTree,
  changes,
  journal,
  operationKey,
  cleanup,
  git,
  type Base,
} from './git';
import {
  integrationTools,
  reviewTools,
  reviewAccepted,
  type Blocker,
  type Review,
} from './reports';
import { planSummary, resultReaderTool, resultSummary } from './context';
export * from './git';
export {
  executionReportDefinitions,
  validateChecks,
  reviewAccepted,
  facts,
  type Check,
  type EvidenceFact,
  type Review,
  type VerificationContext,
} from './reports';
export { stages } from './stages';
export function baseline(rt?: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '核对 Git 基线',
    ports: () => ({
      inputs: { design: 'DesignSpec' },
      outputs: { base: 'RepositoryBase', design: 'DesignSpec' },
    }),
    async execute(ctx): Promise<Outcome> {
      const slot = ctx.slot;
      const complete = (base: Base): Outcome => ({
        status: 'completed',
        output: { base, design: ctx.input.design },
      });
      if (slot.state.base) return complete(slot.state.base as Base);
      let n = Number(slot.state.attempt ?? 0);
      for (;;) {
        const id = slot.id + '-baseline-' + n;
        const info = await repository(rt!.workspace());
        if (ctx.signal.aborted) return { status: 'cancelled' };
        const prior = slot.state.question as { prompt: ReturnType<typeof choose>; base?: Base } | undefined;
        if (!prior && info.base && !info.status) {
          slot.state.base = info.base;
          return complete(info.base);
        }
        const prompt =
          prior?.prompt ??
          (info.base
            ? choose(
                'baseline',
                '工作区有未提交变化，执行将使用独立工作树',
                ['仅使用已提交的 HEAD', '自行提交后重新检查', '取消'],
                { status: info.status, sha: info.base.sha },
              )
            : choose(
                'baseline',
                info.problem === 'MISSING_HEAD'
                  ? '请在本机自行选择文件并创建首个提交'
                  : '请先在工作区根目录初始化 Git 仓库并自行提交所选文件',
                ['重新检查', '取消'],
                { path: info.root },
              ));
        if (!prior) slot.state.question = { prompt, ...(info.base ? { base: info.base } : {}) };
        const answer = rt!.result(slot, id, prompt)?.[0][0];
        if (!answer) return waiting(id, 'baseline');
        if (answer === '取消') return { status: 'cancelled' };
        if (
          answer === '仅使用已提交的 HEAD' &&
          prior?.base &&
          info.base?.sha === prior.base.sha &&
          info.base.common === prior.base.common
        ) {
          slot.state.base = info.base;
          return complete(info.base);
        }
        delete slot.state.question;
        slot.state.attempt = ++n;
      }
    },
  };
}
const integrator = (c: Values) => String(c.integrator ?? 'integrator');
const reviewer = (c: Values) => String(c.reviewer ?? 'reviewer');
async function summarize(
  rt: ModuleRuntime,
  ctx: Execution,
  s: Process,
  c: Cycle,
): Promise<Outcome | undefined> {
  const version = c.plan.version;
  const tree = worktree(rt, ctx, s, c, 'integration');
  const results = order(c.plan.tasks).map((t) => c.results[t.id]);
  if (!c.summary) {
    const blocked = await integrate(
      rt,
      ctx,
      s,
      c,
      tree,
      results.map((r) => r.commit),
    );
    if (blocked) return blocked;
    if (!rt.operation(operationKey(ctx.slot.id, tree, 'commit'))) await verifyTree(tree, tree.head);
    const { agent, inv, outcome } = await rt.agent(ctx, {
      key: 'integrate-' + version,
      task: JSON.stringify({
        design: specIndex(s.design),
        plan: planSummary(c.plan),
        results: results.map(resultSummary),
        candidate: tree.head,
        merges: tree.merges,
      }),
      definition: rt.role(s.integrator),
      cwd: tree.path,
      extra: (_, i) => [
        ...specReaderTools({ design: s.design }),
        resultReaderTool(c.results),
        ...integrationTools(i, false),
      ],
    });
    if (outcome.status !== 'completed') return outcome;
    await rt.releaseRole(agent.id, ctx.slot.id);
    if (inv.commits.blocker) {
      const b = inv.commits.blocker.value as Blocker;
      c.blockers.push(b);
      return { status: 'blocked', reason: b.reason };
    }
    const report = inv.commits.result?.value as { summary: string; files: string[] } | undefined;
    if (!report) return missing;
    await collect(tree, journal(rt, ctx), report.files);
    c.summary = report.summary;
    ctx.save('integration.completed');
  }
  await verifyTree(tree, tree.head);
  if ((await changes(tree.path)).length) throw Error('CANDIDATE_CHANGED');
  if (!c.review) {
    const definition = rt.role(s.reviewer);
    const { agent, inv, outcome } = await rt.agent(ctx, {
      key: 'review-' + version,
      task: JSON.stringify({
        design: specIndex(s.design),
        acceptance: s.design.acceptanceCriteria,
        plan: planSummary(c.plan),
        results: results.map(resultSummary),
        summary: c.summary,
        candidate: tree.head,
        changes: await git(tree.path, 'diff', '--name-status', s.base.sha, tree.head),
      }),
      definition: {
        ...definition,
        tools: definition.tools?.filter((t) =>
          ['read_file', 'grep', 'glob', 'shell', 'ask_user'].includes(t),
        ),
        optionalTools: [],
      },
      cwd: tree.path,
      extra: (_, i) => [
        ...specReaderTools({ design: s.design }),
        resultReaderTool(c.results),
        ...reviewTools(i, s.design, c.plan, tree.head, c.issues),
      ],
    });
    if (outcome.status !== 'completed') return outcome;
    await rt.releaseRole(agent.id, ctx.slot.id);
    const report = inv.commits.review?.value as Review | undefined;
    if (!report) return missing;
    await verifyTree(tree, report.candidate);
    if ((await changes(tree.path)).length) throw Error('CANDIDATE_CHANGED');
    c.review = report;
    rt.log(ctx.slot, 'execution.review', report);
    ctx.save('execution.reviewed');
  }
}
async function delivery(rt: ModuleRuntime, ctx: Execution, s: Process, c: Cycle): Promise<Outcome> {
  const tree = c.trees.integration;
  const reviewed = c.review!;
  const result = { branch: tree.branch, sha: reviewed.candidate };
  const check = async () => {
    if (!reviewAccepted(reviewed, s.design, c.plan, result.sha))
      throw Error('REVIEW_NOT_ACCEPTED');
    if ((await git(s.base.root, 'rev-parse', '--verify', 'refs/heads/' + tree.branch)) !== result.sha)
      throw Error('CANDIDATE_CHANGED');
  };
  await check();
  const retained: string[] = s.cycles.slice(0, -1).flatMap((old) =>
    Object.values(old.trees)
      .filter((t) => !t.removed)
      .map((t) => t.path),
  );
  for (const tr of Object.values(c.trees)) {
    if (ctx.signal.aborted) return { status: 'cancelled' };
    if (ctx.paused()) return { status: 'paused' };
    if (tr.removed) continue;
    const recovering = !!rt.operation(operationKey(ctx.slot.id, tr, 'remove'));
    if (!(await cleanup(tr, result, journal(rt, ctx), rt.canClean(tr.path), recovering)))
      retained.push(tr.path);
    ctx.save('git.cleanup');
  }
  await check();
  return {
    status: 'completed',
    output: {
      delivery: {
        ...result,
        results: c.results,
        summary: c.summary,
        review: reviewed,
        retained,
        plan: c.plan,
        repairs: s.repairs,
      },
    },
  };
}
async function execute(rt: ModuleRuntime, ctx: Execution): Promise<Outcome> {
  const { slot, node } = ctx,
    cfg = node.config;
  const design = ctx.input.design as DesignSpec,
    initial = ctx.input.plan as TaskPlan,
    base = ctx.input.base as Base;
  if (!slot.state.process) {
    if (base.root !== rt.workspace() || !(await ancestor(base, base.sha, base.sha)))
      throw Error('WRONG_BASE');
    checkPlan(initial, design, (t) => {
      resolveExecutor(rt, t.agent);
      if (t.reuse) throw Error('INVALID_REUSE');
    });
    slot.state.process = {
      base,
      design,
      cycles: [cycle(initial)],
      repairs: 0,
      integrator: integrator(cfg),
      reviewer: reviewer(cfg),
      decisions: Array.isArray(initial.decisions) ? structuredClone(initial.decisions) : [],
    };
  }
  const s = slot.state.process as Process;
  const accepted = (c: Cycle) =>
    !!c.review && reviewAccepted(c.review, s.design, c.plan, c.review.candidate);
  for (;;) {
    if (ctx.signal.aborted) return { status: 'cancelled' };
    if (ctx.paused()) return { status: 'paused' };
    if (s.planning) {
      const planned = await planTasks(rt, ctx, s.planning, s.design, (t) => {
        reuse(s, t);
      });
      if (planned.status !== 'completed') return planned;
      s.decisions ??= [];
      for (const decision of s.planning.decisions ?? [])
        if (!s.decisions.some((item) => item.answerRef === decision.answerRef))
          s.decisions.push(decision);
      s.cycles.push(cycle(planned.output.plan as TaskPlan));
      delete s.planning;
      ctx.save('plan.revised');
    }
    const c = s.cycles.at(-1)!,
      plan = c.plan;
    if (!c.approved) {
      if (cfg.confirm !== false) {
        const id = slot.id + '-approve-' + plan.version;
        const prompt = choose(
          'plan',
          '确认执行计划 v' + plan.version + '？',
          ['批准', '提出修改', '取消'],
          { plan, base: base.sha, previous: s.cycles.at(-2)?.plan },
        );
        prompt.questions.push({ type: 'text', question: '修改意见', required: false });
        const answer = rt.result(slot, id, prompt);
        if (!answer) return waiting(id, 'plan');
        if (answer[0][0] === '取消') return { status: 'cancelled' };
        if (answer[0][0] === '提出修改') {
          c.amendment = answer[1][0] ?? '重新检查任务分解';
          s.planning = round(plan, c.amendment, true, s.decisions);
          ctx.save('plan.amendment');
          continue;
        }
      }
      c.approved = true;
      rt.log(slot, 'plan.approved', { version: plan.version, confirmation: cfg.confirm !== false });
      ctx.save('plan.approved');
    }
    if (slot.version !== plan.version)
      return {
        status: 'expand',
        graph: toGraph(plan),
        version: plan.version,
        input: { base: base.sha },
        limit: count(cfg.concurrency, 4),
      };
    const f = slot.child!;
    if (!c.trigger) {
      if (f.status === 'blocked') {
        const blocked = new Set(c.blockers.flatMap((b) => b.affected));
        const remaining = plan.tasks.filter(
          (t) =>
            !blocked.has(t.id) &&
            !c.results[t.id] &&
            ['paused', 'waiting', 'completed'].includes(f.slots[t.id].status) &&
            !['blocked', 'failed'].includes(f.slots['collect-' + t.id].status),
        );
        if (remaining.length) {
          const ids = remaining.flatMap((t) => [t.id, 'collect-' + t.id]);
          const pending = remaining.filter((t) => f.slots[t.id].status === 'waiting');
          let finish = true;
          if (pending.length) {
            const id = slot.id + '-freeze-' + plan.version + '-' + pending.map((t) => t.id).join('-');
            const prompt = choose(
              'freeze',
              '独立任务仍有待办，是否等它们完成？',
              ['等待独立任务', '取消这些任务并保留现场'],
              { tasks: pending.map((t) => t.title), reason: f.reason },
            );
            const answer = rt.result(slot, id, prompt);
            if (!answer) return waiting(id, 'freeze');
            finish = answer[0][0] === '等待独立任务';
          }
          const resume = ids.filter(
            (id) => finish || !pending.some((t) => t.id === id || 'collect-' + t.id === id),
          );
          if (resume.length) {
            for (const id of resume) if (f.slots[id].status === 'paused') f.slots[id].status = 'pending';
            return { status: 'drain', nodes: resume };
          }
        }
        await rt.invalidate(Object.values(f.slots).map((s) => s.id));
        c.trigger = f.reason ?? 'BLOCKED';
      } else if (f.status === 'completed') {
        if (accepted(c)) return delivery(rt, ctx, s, c);
        const outcome = await summarize(rt, ctx, s, c);
        if (outcome && outcome.status !== 'blocked') return outcome;
        if (accepted(c)) return delivery(rt, ctx, s, c);
        c.trigger = outcome?.reason ?? 'REVIEW_FAILED';
      } else throw Error('INVALID_CHILD_STATE');
      ctx.save('execution.repair');
    }
    if (s.repairs >= Number(cfg.repairs ?? 3)) {
      const id = slot.id + '-repair-' + plan.version;
      const prompt = choose('repair', '自动修复次数已用完，是否再编排一次？', ['再编排一次', '取消'], {
        version: plan.version,
        repairs: s.repairs,
        blockers: c.blockers,
        review: c.review ?? null,
      });
      const answer = rt.result(slot, id, prompt);
      if (!answer) return waiting(id, 'repair');
      if (answer[0][0] === '取消') return { status: 'cancelled' };
    }
    s.repairs++;
    s.planning = round(
      plan,
      {
        trigger: c.trigger,
        plan,
        results: c.results,
        blockers: c.blockers,
        review: c.review,
        issues: c.issues,
        failedChecks: c.review?.checks.filter((check) => !check.passed) ?? [],
        decisions: s.decisions ?? [],
      },
      false,
      s.decisions,
    );
    ctx.save('plan.repair');
  }
}
export function execution(rt?: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '执行、汇总与独立验收',
    ports: () => ({
      inputs: { design: 'DesignSpec', base: 'RepositoryBase', plan: 'TaskPlan' },
      outputs: { delivery: 'JSON' },
    }),
    form: {
      ...plannerForm,
      integrator: { type: 'string', resource: 'agent-templates', title: '汇总角色', default: 'integrator' },
      reviewer: { type: 'string', resource: 'agent-templates', title: '审查角色', default: 'reviewer' },
      confirm: { type: 'boolean', title: '逐版确认', default: true },
      concurrency: { type: 'integer', title: '本轮并发上限', default: 4 },
      repairs: { type: 'integer', title: '自动修复次数', default: 3, minimum: 0 },
    },
    validate(c) {
      count(c.concurrency, 4);
      if (
        (c.confirm !== undefined && typeof c.confirm !== 'boolean') ||
        (c.repairs !== undefined && (!Number.isSafeInteger(c.repairs) || Number(c.repairs) < 0))
      )
        throw Error('INVALID_PLAN_OPTIONS');
      rt?.role(String(c.planner ?? 'planner'));
      rt?.role(integrator(c));
      rt?.role(reviewer(c));
    },
    execute: (ctx) => execute(rt!, ctx),
  };
}
