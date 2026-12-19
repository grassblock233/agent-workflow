import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProjectInfo, Snapshot } from '@weave/contracts';
import BottomPanel, { type BottomTab } from '../src/projects/BottomPanel';
import type { RunSnapshot } from '../src/run/types';

const project = (runs: ProjectInfo['runs'], missing: ProjectInfo['missing'] = []): ProjectInfo =>
  ({
    id: 'project-1',
    name: '工程',
    path: '/tmp/project-1',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    handoffs: [],
    workflows: [],
    agents: [],
    modules: [],
    contexts: [],
    runs,
    missing,
    workspaceVersion: 1,
  }) as ProjectInfo;

const snapshot = (over: Partial<Snapshot> = {}): RunSnapshot => ({
  id: 'run-1',
  version: 2,
  lastEventSeq: 2,
  status: 'waiting',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: 1,
  usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
  discussion: [],
  specifications: [],
  workflow: { name: '流程', graph: { nodes: [], edges: [] } },
  workflowVersion: 2,
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: {
    id: 'root',
    status: 'running',
    history: [],
    graph: {
      nodes: [{ id: 'review', type: 'agent', label: '审查', config: {} }],
      edges: [],
    },
    slots: [{ id: 'slot-review', node: 'review', status: 'waiting', round: 1 }],
  },
  interactions: [
    {
      id: 'q-1',
      source: 'slot-review',
      kind: 'plan',
      title: '确认执行计划',
      revision: 1,
      status: 'Pending',
      questions: [],
    },
  ],
  operations: [],
  actions: ['pause', 'cancel'],
  artifacts: [],
  live: true,
  ...over,
});

function render(tab: BottomTab, run?: RunSnapshot, p = project([])) {
  return renderToStaticMarkup(
    createElement(BottomPanel, {
      collapsed: false,
      project: p,
      projectId: 'project-1',
      tab,
      onTab: () => undefined,
      onCollapse: () => undefined,
      onOpenPage: () => undefined,
      onFocusRun: () => undefined,
      ...(run ? { run } : {}),
    }),
  );
}

test('底栏待办页列出待办标题、节点与运行名', () => {
  const html = render('pending', snapshot());
  assert.match(html, /确认执行计划/);
  assert.match(html, /一次运行 · 审查 · plan/);
  assert.match(html, /待处理/);
});

test('底栏讨论与输出页展示当前运行的讨论记录、输出和交付入口', () => {
  const run = snapshot({
    status: 'completed',
    pending: 0,
    discussion: [
      {
        id: 'd-1',
        nodeInvocationId: 'slot-review',
        time: '2026-12-18T00:00:02.000Z',
        type: 'discussion.speech',
        detail: { role: '产品', text: '先去首尾空白' },
      },
    ],
    output: { text: '完成结果' },
    delivery: {
      branch: 'delivery/run-1',
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      summary: '审查通过',
    },
  });
  const agents = render('agents', run);
  assert.match(agents, /公开发言/);
  assert.match(agents, /先去首尾空白/);
  const delivery = render('delivery', run);
  assert.match(delivery, /打开完整交付/);
  assert.match(delivery, /完成结果/);
  assert.match(delivery, /delivery\/run-1/);
});

test('底栏问题页汇总工程缺失依赖、失败节点与未核对操作', () => {
  const run = snapshot({
    status: 'failed',
    pending: 0,
    reason: 'COMMAND_FAILED',
    interactions: [],
    graph: {
      id: 'root',
      status: 'failed',
      history: [],
      graph: { nodes: [{ id: 'work', type: 'agent', label: '执行', config: {} }], edges: [] },
      slots: [
        { id: 'slot-work', node: 'work', status: 'failed', round: 1, reason: 'MISSING_REQUIRED_OUTPUT' },
      ],
    },
    operations: [{ id: 'op-1', kind: 'files', intent: {}, status: 'unknown', version: 1 }],
  });
  const html = render('issues', run, project([], [{ kind: 'credential', id: 'p1', reason: '缺少凭据' }]));
  assert.match(html, /credential p1 缺失/);
  assert.match(html, /运行失败：COMMAND_FAILED/);
  assert.match(html, /执行 执行失败/);
  assert.match(html, /MISSING_REQUIRED_OUTPUT/);
  assert.match(html, /外部操作结果待核对/);
  assert.match(html, /结果未知，重跑前需要先核对/);
});

test('底栏日志页在没有运行快照时列出最近运行', () => {
  const p = project([
    {
      id: 'run-1',
      version: 2,
      lastEventSeq: 2,
      status: 'completed',
      title: '最近一次运行',
      workspaceId: 'project-1',
      workflowId: 'wf-1',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:01:00.000Z',
      pending: 0,
      live: true,
    },
  ]);
  const html = render('logs', undefined, p);
  assert.match(html, /最近一次运行/);
  assert.match(html, /打开日志页|运行日志/);
});
