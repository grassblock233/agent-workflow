import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import type { ProjectRun } from '@weave/contracts';
import { projects } from '../src/api/projects';
import RunHistory from '../src/library/RunHistory';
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

test('跨工程切换忽略迟到响应，清除筛选并按当前结果统计镜像待办', async t => {
  const dom = new JSDOM('<main></main>');
  const { document } = dom.window;
  const globals = { window: dom.window, document, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const { createRoot } = await import('react-dom/client');
  const main = document.querySelector('main')!;
  const root = createRoot(main);
  const row: ProjectRun = {
    id: 'snapshot', status: 'waiting', live: false, workflowId: 'old', workspaceId: 'new',
    title: '待核对', pending: 2, createdAt: '', updatedAt: '', version: 1, lastEventSeq: 0,
  };
  let finish!: (rows: ProjectRun[]) => void;
  t.mock.method(projects, 'runs', async (id: string) => id === 'previous'
    ? new Promise<ProjectRun[]>(resolve => { finish = resolve; })
    : [row, { ...row, id: 'done', title: '已归档', workflowId: 'other', status: 'completed', pending: 0 }]);
  const open = (projectId: string) => root.render(createElement(RunHistory, {
    projectId, workflowNames: new Map(), onOpenRun: () => {},
  }));
  const click = async (name: string) => act(async () => {
    const item = [...main.querySelectorAll('button')].find(b => b.textContent?.startsWith(name));
    assert.ok(item, name);
    item.click();
  });
  try {
    await act(async () => open('previous'));
    await act(async () => open('new'));
    await act(async () => finish([]));
    assert.match(main.textContent!, /记录时有 2 项待处理/);
    const select = main.querySelector('select')!;
    await act(async () => {
      select.value = 'old';
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await click('已完成');
    assert.doesNotMatch(main.textContent!, /项待处理/);
    await click('查看全部');
    assert.equal(select.value, '');
    assert.equal(main.querySelectorAll('.lib-run-open').length, 2);
    await click('记录时未结束');
    assert.equal(main.querySelectorAll('.lib-run-open').length, 1);
    assert.match(main.textContent!, /待核对/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
