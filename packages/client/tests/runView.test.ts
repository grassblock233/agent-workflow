import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Edge, Graph, Node, PublicFrame, PublicSlot, Snapshot, Trace } from '@weave/contracts';
import type { RunSnapshot } from '../src/run/types';
import { RerunUpstreamList } from '../src/run/RerunDialog';
import { TraceEntry } from '../src/run/RunTrace';
import RunFrames from '../src/run/RunFrames';
import RunInspector from '../src/run/RunInspector';
import RunLogs from '../src/run/RunLogs';

const node = (id: string, type: Node['type'] = 'agent', label?: string): Node => ({
  id,
  type,
  ...(label ? { label } : {}),
  config: {},
});

const slot = (
  id: string,
  nodeId: string,
  status: PublicSlot['status'],
  extra: Partial<PublicSlot> = {},
): PublicSlot => ({ id, node: nodeId, status, round: 1, ...extra });

const frame = (
  id: string,
  graph: Graph,
  slots: PublicSlot[] = [],
  extra: Partial<PublicFrame> = {},
): PublicFrame => ({ id, graph, status: 'completed', slots, history: [], ...extra });

const snapshot = (over: Partial<Snapshot> = {}): RunSnapshot => ({
  id: 'run-1',
  version: 3,
  lastEventSeq: 10,
  status: 'completed',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: 0,
  usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
  discussion: [],
  specifications: [],
  workflow: { name: '流程', graph: { nodes: [], edges: [] } },
  workflowVersion: 2,
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: frame('root', { nodes: [], edges: [] }),
  interactions: [],
  operations: [],
  actions: [],
  artifacts: [],
  live: true,
  ...over,
});

test('日志行渲染时间、级别、类型、节点、摘要与可展开详情', () => {
  const row: Trace = {
    id: 'req-1',
    nodeInvocationId: 'slot-a',
    time: '2026-12-18T00:00:01.000Z',
    type: 'business',
    detail: {
      agent: '编码者',
      model: 'm1',
      step: 1,
      startedAt: '2026-12-18T00:00:00.000Z',
      endedAt: '2026-12-18T00:00:02.000Z',
      reply: { status: 'completed', text: '任务完成', usage: { input: 10, output: 4 } },
      tools: [
        {
          id: 'call-1',
          name: 'read_file',
          arguments: { path: 'a.txt' },
          status: 'success',
          result: { status: 'success', data: { text: '内容' } },
          modelContent: '内容',
        },
      ],
    },
  };
  const html = renderToStaticMarkup(
    createElement(TraceEntry, { row, nodeLabel: '编码者', onLocate: () => {} }),
  );
  assert.match(html, /run-log-row is-info/);
  assert.match(html, /模型回复/);
  assert.match(html, /编码者/);
  assert.match(html, /任务完成/);
  assert.match(html, /定位节点/);
  assert.match(html, /完整记录/);
  assert.match(html, /工具调用与结果/);
  assert.match(html, /read_file/);
  assert.match(html, /a\.txt/);
  assert.match(html, /内容/);
  assert.match(html, /耗时 2 秒|耗时 2\.0 秒/);
});

test('检查器：数据边显示端点、轮次与传递值', () => {
  const root = frame(
    'root',
    {
      nodes: [node('a', 'agent', '编码'), node('b', 'agent', '审查')],
      edges: [{ kind: 'data', from: ['a', 'text'], to: ['b', 'task'] }] satisfies Edge[],
    },
    [
      slot('slot-a', 'a', 'completed', { round: 1, output: { text: '你好' } }),
      slot('slot-b', 'b', 'completed', { round: 2, input: { task: '你好' } }),
    ],
  );
  const view = snapshot({ graph: root });
  const html = renderToStaticMarkup(
    createElement(RunInspector, {
      projectId: 'project-1',
      runId: 'run-1',
      view,
      frame: root,
      edge: 0,
      refreshKey: 3,
      live: true,
      online: true,
      onSelect: () => {},
      onEnter: () => {},
      onEdgeClose: () => {},
      onRerun: () => {},
    }),
  );
  assert.match(html, /数据连线/);
  assert.match(html, /编码/);
  assert.match(html, /审查/);
  assert.match(html, /源第 1 轮/);
  assert.match(html, /目标第 2 轮/);
  assert.match(html, /你好/);
  assert.match(html, /数据边把源槽输出端口的值传给目标槽输入端口/);
});

test('检查器：根帧节点显示输入输出与重跑按钮，子帧节点提示不可重跑', () => {
  const root = frame('root', { nodes: [node('a', 'agent', '编码')], edges: [] }, [
    slot('slot-a', 'a', 'completed', { round: 2, input: { task: '写代码' }, output: { text: '完成' } }),
  ]);
  const child = frame('child', { nodes: [node('c1', 'agent', '子任务')], edges: [] }, [
    slot('slot-c', 'c1', 'running'),
  ]);
  const view = snapshot({
    graph: {
      ...root,
      slots: [
        {
          ...slot('slot-a', 'a', 'completed', {
            round: 2,
            input: { task: '写代码' },
            output: { text: '完成' },
          }),
          child,
        },
      ],
    },
  });
  const rootHtml = renderToStaticMarkup(
    createElement(RunInspector, {
      projectId: 'project-1',
      runId: 'run-1',
      view,
      frame: view.graph,
      selected: 'a',
      refreshKey: 3,
      live: true,
      online: true,
      onSelect: () => {},
      onEnter: () => {},
      onEdgeClose: () => {},
      onRerun: () => {},
    }),
  );
  assert.match(rootHtml, /编码/);
  assert.match(rootHtml, /第 2 轮/);
  assert.match(rootHtml, /写代码/);
  assert.match(rootHtml, /完成/);
  assert.match(rootHtml, /从此节点运行/);
  assert.match(rootHtml, /单节点试跑/);
  assert.match(rootHtml, /展开子图/);
  assert.match(rootHtml, /节点耗时/);
  assert.match(rootHtml, /该节点暂无模型调用记录/);

  const historyHtml = renderToStaticMarkup(
    createElement(RunInspector, {
      projectId: 'project-1',
      runId: 'run-1',
      view,
      frame: view.graph,
      selected: 'a',
      refreshKey: 3,
      live: false,
      online: false,
      onSelect: () => {},
      onEnter: () => {},
      onEdgeClose: () => {},
      onRerun: () => {},
    }),
  );
  assert.match(historyHtml, /历史运行只读，不能局部重跑/);

  const childHtml = renderToStaticMarkup(
    createElement(RunInspector, {
      projectId: 'project-1',
      runId: 'run-1',
      view,
      frame: child,
      selected: 'c1',
      refreshKey: 3,
      live: true,
      online: true,
      onSelect: () => {},
      onEnter: () => {},
      onEdgeClose: () => {},
      onRerun: () => {},
    }),
  );
  assert.match(childHtml, /仅根帧节点支持局部重跑/);
  assert.doesNotMatch(childHtml, /从此节点运行/);
});


test('子图与模块 tab 保留根帧、子帧、图变更记录与另存为模块', () => {
  const child = frame(
    'child',
    { nodes: [node('c1', 'agent', '子任务')], edges: [] },
    [slot('slot-c', 'c1', 'completed')],
    {
      edits: [
        {
          id: 'edit-1',
          at: '2026-12-18T00:00:00.000Z',
          by: '编排器',
          nodeInvocationId: 'slot-m',
          before: { nodes: 1, edges: 0 },
          after: { nodes: 2, edges: 1 },
          changes: {
            addedNodes: [{ id: 'c1', type: 'agent', label: '子任务' }],
            updatedNodes: [],
            removedNodes: [],
            addedEdges: [{ kind: 'data', from: ['c1', 'text'], to: ['c1', 'task'] }],
            removedEdges: [],
          },
        },
      ],
    },
  );
  const root = frame('root', { nodes: [node('m', 'module', '执行模块')], edges: [] }, [
    { ...slot('slot-m', 'm', 'expanded'), child },
  ]);
  const view = snapshot({ graph: root, workflow: { name: '主流程', graph: root.graph } });
  const html = renderToStaticMarkup(
    createElement(RunFrames, {
      projectId: 'project-1',
      runId: 'run-1',
      view,
      onSavedModule: () => {},
    }),
  );
  assert.match(html, /子图与模块/);
  assert.match(html, /主流程/);
  assert.match(html, /执行模块/);
  assert.match(html, /图变更记录（1）/);
  assert.match(html, /新增节点 子任务/);
  assert.match(html, /新增连线 c1\.text → c1\.task/);
  assert.match(html, /另存为模块/);
});

test('日志 tab 渲染运行选择、节点与级别过滤、空状态和实时片段', () => {
  const root = frame('root', { nodes: [node('a', 'agent', '编码')], edges: [] }, [
    slot('slot-a', 'a', 'running'),
  ]);
  const running = snapshot({
    graph: root,
    status: 'running',
    title: '实时运行',
    live: true,
  });
  const html = renderToStaticMarkup(
    createElement(RunLogs, {
      projectId: 'project-1',
      runId: 'run-1',
      view: running,
      selectedSlotId: 'slot-a',
      selectedLabel: '编码',
      fragments: { 'inv-1': { requestId: 'req-1', text: '正在生成正文' } },
      refreshKey: 3,
      onLocate: () => {},
      onOpenRun: () => {},
    }),
  );
  assert.match(html, /日志与轨迹/);
  assert.match(html, /选择运行/);
  assert.match(html, /实时运行 · 运行中 · 实时 · run-1/);
  assert.match(html, /按节点过滤/);
  assert.match(html, /编码 · 第 1 轮 · slot-a/);
  assert.match(html, /全部级别/);
  assert.match(html, /只看选中节点：编码/);
  assert.match(html, /实时片段/);
  assert.match(html, /正在生成正文/);
  assert.match(html, /这次运行还没有调用记录/);
});

test('重跑弹窗上游列表：可用项可切换，缺失根帧槽的项禁用并给出原因', () => {
  const html = renderToStaticMarkup(
    createElement(RerunUpstreamList, {
      choices: [
        { node: 'A', label: '节点 A', status: 'completed', slotId: 'slot-a', disabled: false },
        {
          node: 'B',
          label: '节点 B',
          status: 'completed',
          disabled: true,
          reason: '根帧缺少该节点的活动槽位，无法从此节点重跑。',
        },
      ],
      onSwitch: () => {},
    }),
  );
  assert.match(html, /节点 A/);
  assert.match(html, /已完成/);
  assert.match(html, /改从此节点重跑/);
  assert.match(html, /节点 B/);
  assert.match(html, /根帧缺少该节点的活动槽位，无法从此节点重跑/);
  assert.equal((html.match(/改从此节点重跑/g) ?? []).length, 1);
  assert.match(
    renderToStaticMarkup(createElement(RerunUpstreamList, { choices: [], onSwitch: () => {} })),
    /当前目标没有上游节点/,
  );
});
