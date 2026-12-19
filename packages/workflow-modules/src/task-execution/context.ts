import { fail, implement, ok, schema, type Tool } from '@weave/tool';
import { nonempty as text, specIndex, type DesignSpec } from '../shared';
import type { Task, TaskPlan } from '../task-planning';
import type { Result } from './reports';

export function planSummary(plan: TaskPlan) {
  return {
    id: plan.id,
    version: plan.version,
    design: plan.design,
    tasks: plan.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      deliverables: task.deliverables,
      dependencies: task.dependencies,
      acceptanceCriteria: task.acceptanceCriteria,
      ...(task.scope ? { scope: task.scope } : {}),
      ...(task.reuse ? { reuse: task.reuse } : {}),
    })),
    deferred: plan.deferred,
    ...(plan.decisions?.length ? { decisions: plan.decisions } : {}),
  };
}
export function resultSummary(result: Result) {
  return {
    taskId: result.taskId,
    commit: result.commit,
    noChange: result.noChange,
    summary: result.summary,
    files: result.files,
    deliverables: result.deliverables,
    planVersion: result.planVersion,
    checks: result.checks.map((check) => ({
      criterion: check.criterion,
      passed: check.passed,
      ...(check.pending ? { pending: true } : {}),
    })),
    ...(result.reuse ? { reuse: result.reuse } : {}),
  };
}
export function relevantSections(design: DesignSpec, task: Task) {
  const tokens = [task.title, ...task.acceptanceCriteria].filter(
    (token) => token.trim().length >= 2,
  );
  return design.sections.filter((section) =>
    tokens.some((token) => section.title.includes(token) || section.markdown.includes(token)),
  );
}
export function taskDesignContext(design: DesignSpec, task: Task) {
  return {
    design: specIndex(design),
    acceptance: design.acceptanceCriteria.filter((criterion) =>
      task.acceptanceCriteria.includes(criterion.id),
    ),
    sections: relevantSections(design, task),
  };
}
export function resultReaderTool(results: Record<string, Result>): Tool {
  return implement(
    {
      name: 'read_result',
      description: '按任务 ID 读取本轮已完成任务的完整结果、逐项验证记录和提交。',
      parameters: schema({ taskId: text }),
    },
    ({ taskId }: { taskId: string }) => {
      const result = results[taskId];
      return result ? ok(result) : fail('UNKNOWN_RESULT');
    },
    { concurrency: 'parallel' },
  );
}
