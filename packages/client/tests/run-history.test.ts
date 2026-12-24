import assert from 'node:assert/strict';
import test from 'node:test';
import { historyWorkflowOptions, searchRunHistory } from '../src/library/logic';

test('改名前后均可按名字或 ID 定位历史运行', () => {
  const names = new Map([['flow-1', '新名称']]);
  const rows = [{ id: 'Run-99', title: '原名称', workflowId: 'flow-1' }];
  for (const query of [' 新名称 ', '原名称', 'RUN-99', 'FLOW-1']) {
    assert.deepEqual(searchRunHistory(rows, names, query), rows);
  }
  assert.equal(searchRunHistory(rows, names, '   '), rows);
  assert.deepEqual(searchRunHistory(rows, names, '缺失'), []);
});

test('历史工作流追加在现有工作流之后，同一 ID 只出现一次', () => {
  const names = new Map([['live', '已改名']]);
  const rows = ['old', 'live', 'old'].map(workflowId => ({ workflowId }));
  assert.deepEqual([...historyWorkflowOptions(names, rows)], [['live', '已改名'], ['old', '历史工作流 · old']]);
  assert.equal(names.size, 1);
});
