import type { Execution, Handler, Outcome, Frame, Slot } from '@weave/workflow';
import { missing, specIndex, specReaderTools, type DesignSpec, type ModuleRuntime } from '../shared';
import { order, resolveExecutor, type Task, type TaskPlan, type Planning } from '../task-planning';
import type { Decision } from '../multi-agent-debate';
import {
  treeFor,
  verifyTree,
  journal,
  operationKey,
  collect,
  merge,
  createTree,
  changes,
  type Base,
  type Tree,
} from './git';
import {
  executionTools,
  integrationTools,
  type Submission,
  type Blocker,
  type Result,
  type Review,
  type Issue,
} from './reports';
import { planSummary, resultReaderTool, resultSummary, taskDesignContext } from './context';
export type Cycle = {
  plan: TaskPlan;
  approved?: boolean;
  trees: Record<string, Tree>;
  results: Record<string, Result>;
  blockers: Blocker[];
  review?: Review;
  issues: Issue[];
  summary?: string;
  trigger?: string;
  amendment?: string;
};
export type Process = {
  base: Base;
  design: DesignSpec;
  cycles: Cycle[];
  planning?: Planning;
  repairs: number;
  integrator: string;
  reviewer: string;
  decisions?: Decision[];
};
export function cycle(plan: TaskPlan): Cycle {
  return { plan, trees: {}, results: {}, blockers: [], issues: [] };
}
function owner(frame: Frame, child: Frame): Slot | undefined {
  for (const slot of Object.values(frame.slots)) {
    if (slot.child === child) return slot;
    if (slot.child) {
      const match = owner(slot.child, child);
      if (match) return match;
    }
  }
}
function parent(ctx: Execution) {
  const slot = owner(ctx.run.root, ctx.frame);
  const state = slot?.state.process as Process | undefined;
  const c = state?.cycles.at(-1);
  const config = ctx.node.config;
  const task = c?.plan.tasks.find((t) => t.id === config.taskId);
  if (
    !slot ||
    !state ||
    !c ||
    !task ||
    !c.approved ||
    config.planId !== c.plan.id ||
    config.version !== c.plan.version ||
    slot.version !== config.version
  )
    throw Error('UNAUTHORIZED_TASK');
  return { state, c, task };
}
const taskKeys = [
  'title',
  'description',
  'deliverables',
  'verification',
  'acceptanceCriteria',
  'scope',
] as const;
export function reuse(s: Process, t: Task) {
  if (!t.reuse) return;
  const r = t.reuse;
  const previous = s.cycles.find((c) => c.plan.version === r.planVersion);
  const task = previous?.plan.tasks.find((task) => task.id === r.taskId),
    result = previous?.results[r.taskId];
  if (
    !previous ||
    !task ||
    !result ||
    result.commit !== r.commit ||
    !result.checks.every((c) => c.passed) ||
    !r.evidenceRefs.length ||
    taskKeys.some((k) => JSON.stringify(t[k]) !== JSON.stringify(task[k])) ||
    previous.blockers.some((b) => b.affected.includes(task.id)) ||
    previous.review?.issues.some((i) => task.acceptanceCriteria.includes(i.criterion)) ||
    previous.review?.checks.some((i) => !i.passed && task.acceptanceCriteria.includes(i.criterion)) ||
    !r.evidenceRefs.every((ref) => result.checks.some((c) => c.evidenceRefs.includes(ref)))
  )
    throw Error('INVALID_REUSE ' + t.id);
  return result;
}
export function worktree(rt: ModuleRuntime, ctx: Execution, s: Process, c: Cycle, task: string) {
  const tree = (c.trees[task] ??= treeFor(
    s.base,
    ctx.run.id,
    c.plan.id,
    c.plan.version,
    task,
    rt.worktrees,
  ));
  if (rt.workspace() !== tree.repo.root) throw Error('WORKSPACE_REVOKED');
  return tree;
}
function block(c: Cycle, b: Blocker): Outcome {
  c.blockers.push(b);
  return { status: 'blocked', reason: b.reason };
}
export async function integrate(
  rt: ModuleRuntime,
  ctx: Execution,
  s: Process,
  c: Cycle,
  tree: Tree,
  inputs: string[],
): Promise<Outcome | undefined> {
  const mutate = journal(rt, ctx);
  await createTree(tree, mutate);
  for (;;) {
    const conflict = await merge(tree, inputs, mutate);
    if (!conflict) return;
    if (!rt.operation(operationKey(ctx.slot.id, tree, 'resolve-' + conflict)))
      await verifyTree(tree, tree.head);
    const { agent, inv, outcome } = await rt.agent(ctx, {
      key: 'resolve-' + c.plan.version + '-' + conflict,
      task: JSON.stringify({
        design: specIndex(s.design),
        plan: planSummary(c.plan),
        inputs,
        conflict,
        paths: tree.conflicts,
        changes: await changes(tree.path),
      }),
      definition: rt.role(s.integrator),
      cwd: tree.path,
      extra: (_, i) => [
        ...specReaderTools({ design: s.design }),
        resultReaderTool(c.results),
        ...integrationTools(i, true),
      ],
    });
    if (outcome.status !== 'completed') return outcome;
    await rt.releaseRole(agent.id, ctx.slot.id);
    if (inv.commits.blocker) return block(c, inv.commits.blocker.value as Blocker);
    const result = inv.commits.result?.value as { files: string[] } | undefined;
    if (!result) return missing;
    await collect(tree, mutate, result.files, conflict);
    ctx.save('git.resolved');
  }
}
function dependencies(c: Cycle, t: Task) {
  return order(c.plan.tasks)
    .filter((d) => t.dependencies.includes(d.id))
    .map((d) => c.results[d.id].commit);
}
export function stages(rt: ModuleRuntime): Record<string, Handler> {
  return {
    'task-prepare': {
      version: 1,
      ports: (config) => ({
        inputs: {
          base: 'String',
          ...Object.fromEntries((config.dependencies as string[]).map((d) => [d, 'JSON'])),
        },
        outputs: { work: 'JSON' },
      }),
      async execute(ctx) {
        const { state, c, task } = parent(ctx);
        const inputs = dependencies(c, task);
        if (
          ctx.input.base !== state.base.sha ||
          task.dependencies.some((id) => (ctx.input[id] as Result).commit !== c.results[id].commit)
        )
          throw Error('WRONG_DEPENDENCY');
        const source = reuse(state, task);
        if (source) {
          if (JSON.stringify(source.dependencies) !== JSON.stringify(inputs))
            return block(c, {
              reason: '前置提交已改变',
              affected: [task.id],
              progress: '',
              evidence: inputs,
            });
          const tree = worktree(rt, ctx, state, c, task.id);
          const result = await integrate(rt, ctx, state, c, tree, [source.commit]);
          if (result) return result;
          await verifyTree(tree, source.commit);
          return { status: 'completed', output: { work: { task: task.id, reuse: source.commit } } };
        }
        const tree = worktree(rt, ctx, state, c, task.id);
        const result = await integrate(rt, ctx, state, c, tree, inputs);
        if (result) return result;
        await verifyTree(tree, tree.start);
        return {
          status: 'completed',
          output: { work: { task: task.id, sha: tree.start, dependencies: inputs } },
        };
      },
    },
    'task-agent': {
      version: 1,
      ports: () => ({ inputs: { work: 'JSON' }, outputs: { submission: 'JSON' } }),
      async execute(ctx) {
        const { state, c, task } = parent(ctx);
        if (task.reuse) return { status: 'completed', output: { submission: { reuse: task.reuse } } };
        const tree = worktree(rt, ctx, state, c, task.id);
        await verifyTree(tree, tree.start);
        const definition = resolveExecutor(rt, task.agent);
        const { agent, inv, outcome } = await rt.agent(ctx, {
          key: 'task',
          task: JSON.stringify({
            task,
            ...taskDesignContext(state.design, task),
            start: tree.start,
            dependencies: task.dependencies.map((id) => resultSummary(c.results[id])),
          }),
          definition,
          cwd: tree.path,
          extra: (_, i) => [
            ...specReaderTools({ design: state.design }),
            resultReaderTool(c.results),
            ...executionTools(i, task, tree),
          ],
        });
        if (outcome.status !== 'completed') return outcome;
        await rt.releaseRole(agent.id, ctx.slot.id);
        const blocker = inv.commits.blocker?.value as Blocker | undefined;
        if (blocker) {
          if (!blocker.affected.includes(task.id)) blocker.affected.push(task.id);
          return block(c, blocker);
        }
        const submission = inv.commits.result?.value as Submission | undefined;
        if (!submission) return missing;
        return { status: 'completed', output: { submission } };
      },
    },
    'task-collect': {
      version: 1,
      ports: () => ({ inputs: { submission: 'JSON' }, outputs: { result: 'JSON' } }),
      async execute(ctx) {
        const { state, c, task } = parent(ctx);
        const tree = worktree(rt, ctx, state, c, task.id);
        const source = reuse(state, task);
        const data = source ?? (ctx.input.submission as Submission);
        if (!source) await collect(tree, journal(rt, ctx), data.files);
        await verifyTree(tree, tree.head);
        if ((await changes(tree.path)).length) throw Error('DIRTY_WORKTREE');
        const result: Result = {
          ...data,
          checks: data.checks.map((check) => ({ ...check, commit: tree.head })),
          taskId: task.id,
          deliverables: task.deliverables,
          planVersion: c.plan.version,
          worktree: tree.path,
          start: tree.start,
          commit: tree.head,
          noChange: tree.start === tree.head,
          dependencies: dependencies(c, task),
          ...(task.reuse ? { reuse: task.reuse } : {}),
        };
        c.results[task.id] = result;
        rt.log(ctx.slot, 'task.result', result);
        return { status: 'completed', output: { result } };
      },
    },
  };
}
