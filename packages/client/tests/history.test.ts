import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectRun } from '@weave/contracts';
import { filterRuns, filterRunsByWorkflow, pendingTotal } from '../src/library/logic';

const run = (id: string, workflowId: string, status: string, pending = 0): ProjectRun =>
  ({
    id,
    workflowId,
    status,
    pending,
    version: 1,
    title: id,
    workspaceId: 'project-1',
    lastEventSeq: 0,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    live: true,
  }) as ProjectRun;

const runs = [
  run('a1', 'wf-a', 'completed', 0),
  run('a2', 'wf-a', 'failed', 2),
  run('b1', 'wf-b', 'waiting', 1),
  run('b2', 'wf-b', 'paused', 0),
  run('c1', 'wf-c', 'cancelled', 0),
];

test('filterRunsByWorkflow 按工作流筛选运行，全部时保持原列表', () => {
  assert.equal(filterRunsByWorkflow(runs, ''), runs);
  assert.deepEqual(
    filterRunsByWorkflow(runs, 'wf-a').map((item) => item.id),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    filterRunsByWorkflow(runs, 'wf-b').map((item) => item.id),
    ['b1', 'b2'],
  );
  assert.deepEqual(filterRunsByWorkflow(runs, 'wf-none'), []);
});

test('工作流筛选后状态统计与待处理数按筛选范围计算', () => {
  const scoped = filterRunsByWorkflow(runs, 'wf-a');
  assert.deepEqual(
    filterRuns(scoped, 'all').map((item) => item.id),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    filterRuns(scoped, 'failed').map((item) => item.id),
    ['a2'],
  );
  assert.deepEqual(filterRuns(scoped, 'active'), []);
  assert.equal(pendingTotal(scoped), 2);
  assert.equal(pendingTotal(filterRunsByWorkflow(runs, 'wf-b')), 1);
  assert.deepEqual(
    filterRunsByWorkflow(runs, 'wf-b')
      .filter((item) => filterRuns([item], 'active').length)
      .map((item) => item.id),
    ['b1', 'b2'],
  );
});
