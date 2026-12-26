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
    }),
  );
}

test('工作台和只读快照都只显示待处理与问题页签', () => {
  for (const snapshot of [false, true]) {
    const html = render('pending', { snapshot });
    assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>.*待处理.*role="tab"[^>]*aria-selected="false"[^>]*>.*问题/s);
    assert.doesNotMatch(html, /输出与交付|>终端<|运行日志|Agent 对话/);
  }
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
  assert.match(html, /p1 缺少 API 密钥/);
  assert.match(html, /前往模型配置/);
  // 折叠的“技术详情”由 Collapsible 承担，内容保留挂载但默认隐藏。
  assert.match(html, /aria-expanded="false"[^>]*>技术详情/);
  assert.match(html, /<div(?=[^>]*data-slot="collapsible-content")(?=[^>]*\shidden="")[^>]*>/);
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

test('只读快照展示缺失原因和诊断，但没有修复操作', () => {
  const html = render('issues', {
    snapshot: true,
    project: project([], [{ kind: 'credential', id: 'default', reason: 'MISSING_CREDENTIAL default' }]),
  });
  assert.match(html, /默认供应商 缺少 API 密钥/);
  assert.match(html, /MISSING_CREDENTIAL default/);
  assert.doesNotMatch(html, /前往模型配置|设置凭据/);
});

test('只读快照的待处理列表不提供回答或审批', () => {
  const run = snapshot();
  const html = render('pending', { run, snapshot: true });
  assert.match(html, /只读快照仅显示记录时的待处理事项/);
  assert.match(html, /确认执行计划/);
  assert.match(html, /class="[^"]*studio-run-row is-readonly/);
  assert.doesNotMatch(html, /<button[^>]*><span><strong>确认执行计划/);
  assert.doesNotMatch(html, /当前工程待处理/);
});
