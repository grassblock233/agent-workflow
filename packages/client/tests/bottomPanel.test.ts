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
      kind: 'business',
      title: '确认执行计划',
      revision: 1,
      status: 'Pending',
      questions: [
        {
          id: 'question-1',
          type: 'text',
          question: '需要确认什么？',
          required: true,
          options: [],
        },
      ],
    },
  ],
  operations: [],
  actions: ['cancel'],
  artifacts: [],
  live: true,
  ...over,
});

function render(
  tab: BottomTab,
  options: {
    run?: RunSnapshot;
    snapshot?: boolean;
    project?: ProjectInfo;
    validation?: string;
    live?: boolean;
    online?: boolean;
  } = {},
) {
  const p = options.project ?? project([]);
  return renderToStaticMarkup(
    createElement(BottomPanel, {
      collapsed: false,
      project: p,
      projectId: 'project-1',
      tab,
      onTab: () => undefined,
      onCollapse: () => undefined,
      onOpenPage: () => undefined,
      ...(options.run ? { run: options.run } : {}),
      ...(options.snapshot ? { snapshot: true } : {}),
      ...(options.validation ? { validation: options.validation } : {}),
      ...(options.live !== undefined ? { live: options.live } : {}),
      ...(options.online !== undefined ? { online: options.online } : {}),
    }),
  );
}

test('底栏按 待处理/问题/输出与交付/终端 排列，不出现旧日志与对话页签', () => {
  const html = render('pending');
  const labels = ['待处理', '问题', '输出与交付', '终端'];
  let last = -1;
  for (const label of labels) {
    const index = html.indexOf('>' + label + '<');
    assert.ok(index > last, label + ' 应按顺序出现');
    last = index;
  }
  assert.doesNotMatch(html, /运行日志|Agent 对话/);
  const snapshotHtml = render('pending', { snapshot: true });
  assert.doesNotMatch(snapshotHtml, />终端</);
});

test('待处理页列出当前工程的待办并标明工作流、运行与来源节点', () => {
  const run = snapshot();
  const p = project([
    {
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
      live: true,
    },
  ]);
  const html = render('pending', { run, project: p });
  assert.match(html, /确认执行计划/);
  assert.match(html, /流程 · 一次运行 · 审查 · business/);
  assert.match(html, /待处理/);
});

test('输出与交付只显示绑定运行，不把其他工作流的最近运行混入当前工作流', () => {
  const run = snapshot({
    status: 'completed',
    pending: 0,
    interactions: [],
    output: { text: '完成结果' },
    delivery: {
      branch: 'delivery/run-1',
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      summary: '审查通过',
      repairs: 0,
      review: {
        candidate: 'abcdef1234567890abcdef1234567890abcdef12',
        passed: true,
        checks: [{ criterion: '结果正确', passed: true, summary: '通过', evidenceRefs: [] }],
        design: { version: 1 },
      },
    },
  });
  const html = render('delivery', { run });
  assert.match(html, /流程 · 运行 run-1 · 已完成/);
  assert.match(html, /完成结果/);
  assert.match(html, /delivery\/run-1/);
  const p = project([
    {
      id: 'other-run',
      version: 2,
      lastEventSeq: 2,
      status: 'completed',
      title: '其他工作流最近运行',
      workspaceId: 'project-1',
      workflowId: 'wf-other',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:01:00.000Z',
      pending: 0,
      live: true,
    },
  ]);
  const empty = render('delivery', { project: p });
  assert.match(empty, /当前工作流还没有运行/);
  assert.doesNotMatch(empty, /其他工作流最近运行/);
});

test('问题页汇总工程缺失依赖、失败节点、待核对操作与系统暂停原因', () => {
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
  const html = render('issues', {
    run,
    project: project([], [{ kind: 'credential', id: 'p1', reason: '缺少凭据' }]),
  });
  assert.match(html, /credential p1 缺失/);
  assert.match(html, /运行失败：COMMAND_FAILED/);
  assert.match(html, /执行 执行失败/);
  assert.match(html, /MISSING_REQUIRED_OUTPUT/);
  assert.match(html, /外部操作结果待核对/);
  const paused = render('issues', {
    run: snapshot({ status: 'paused', pending: 0, reason: 'SKILL_DISABLED' }),
  });
  assert.match(paused, /运行已暂停：SKILL_DISABLED/);
  assert.match(paused, /解除阻塞后会由服务重新核验并恢复/);
});

test('只读快照的待处理列表只读且不提供终端页签', () => {
  const run = snapshot();
  const html = render('pending', { run, snapshot: true });
  assert.match(html, /只读快照仅显示记录时的待处理事项/);
  assert.match(html, /确认执行计划/);
  assert.match(html, /class="studio-run-row is-readonly"/);
  assert.doesNotMatch(html, /<button[^>]*><span><strong>确认执行计划/);
  assert.doesNotMatch(html, /当前工程待处理/);
});

test('输出与交付在只读视图隐藏写入控件，活动运行按权限显示', () => {
  const run = snapshot({
    status: 'completed',
    pending: 0,
    interactions: [],
    output: { text: '完成结果' },
    artifacts: [
      {
        id: 'a1',
        version: 1,
        value: {
          status: 'conflict',
          copy: 'docs/a.md',
          reason: '本地已修改',
          source: { version: 1 },
        },
      },
    ],
  });
  const readonly = render('delivery', { run, snapshot: true });
  assert.match(readonly, /完成结果/);
  assert.match(readonly, /docs\/a.md/);
  assert.doesNotMatch(readonly, /确认覆盖|保留本地文件|另存一份|重试导出/);
  assert.doesNotMatch(readonly, /交付文件/);

  // 已结束的本地运行仍属于当前工作流，可继续处理交付、导出与核对；只有历史快照只读。
  const ended = render('delivery', { run, snapshot: false, live: false });
  assert.match(ended, /确认覆盖|另存一份|重试导出/);

  // Active run with a live connection may reconcile/export; offline keeps the controls disabled.
  const active = render('delivery', {
    run: { ...run, status: 'waiting', live: true },
    live: true,
    online: true,
  });
  assert.match(active, /确认覆盖/);
  assert.match(active, /另存一份/);
});
