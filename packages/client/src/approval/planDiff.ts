import type { TeamBoardView, Values } from '@weave/contracts';

export type TaskPlan = {
  version: number;
  tasks: Values[];
  members?: Values[];
  deferred?: unknown[];
  reuse?: string;
};

// 同一运行可能有多个编排器，各自从 v1 开始。只取当前计划所在看板的相邻版本。
export function previousTeamPlan(data: Values, boards?: TeamBoardView[]): TaskPlan | undefined {
  const { id, version, digest } = data;
  if (typeof version !== 'number' || version < 2 || !id || !digest) return;
  const board = boards?.find((b) =>
    b.plans.some((p) => p.id === id && p.version === version && p.digest === digest),
  );
  return board?.plans.find((p) => p.id === id && p.version === version - 1);
}

export const fieldLabels: Record<string, string> = {
  title: '标题',
  description: '描述',
  member: '推荐负责人',
  assignee: '指定执行者',
  role: '角色限制',
  basis: '任务依据',
  tree: '逻辑工作树',
  depends: '依赖',
  dependencies: '依赖',
  target: '交付目标',
  verification: '验证方式',
  acceptanceCriteria: '验收条件',
};

function comparable(field: string, value: unknown) {
  if ((field === 'depends' || field === 'dependencies') && Array.isArray(value)) {
    return JSON.stringify([...value].sort());
  }
  return JSON.stringify(value);
}

export type TaskChange = {
  task: Values;
  previous?: Values;
  kind: '新增' | '修改' | '移除' | '沿用' | '';
  fields: string[];
  changed: string[];
};

export function taskChanges(tasks: Values[], previous?: Values[]): TaskChange[] {
  const remaining = new Map(previous?.map((task) => [task.id, task]));
  function inspect(task: Values, old?: Values, removed = false): TaskChange {
    const fields = [...new Set([...Object.keys(task), ...Object.keys(old ?? {})])].filter(
      (key) => key !== 'id' && key !== 'revision',
    );
    const changed = old
      ? fields.filter((key) => comparable(key, task[key]) !== comparable(key, old[key]))
      : [];
    const kind = removed ? '移除' : !previous ? '' : !old ? '新增' : changed.length ? '修改' : '沿用';
    return { task, previous: old, kind, fields, changed };
  }
  const rows = tasks.map((task) => {
    const old = remaining.get(task.id);
    remaining.delete(task.id);
    return inspect(task, old);
  });
  for (const task of remaining.values()) rows.push(inspect(task, undefined, true));
  return rows;
}
