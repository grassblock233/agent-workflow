import assert from 'node:assert/strict';
import test from 'node:test';
import type { Graph, Node, ProjectModule, PublicFrame, PublicSlot, Resource, Workflow } from '@weave/contracts';
import type { RunSnapshot } from '../src/run/types';
import {
  executionConfig,
  lastFrameDecision,
  moduleLike,
  normalizeGraph,
} from '../src/workflow/moduleNav';

const graph = (label = '子步骤', extra: Partial<Graph> = {}): Graph => ({
  nodes: [
    { id: 'start', type: 'start', label: '开始', config: { outputs: { task: 'String' } } },
    { id: 'work', type: 'agent', label, config: { prompt: 'x' } },
    { id: 'end', type: 'end', label: '结束', config: { inputs: { task: 'String' } } },
  ],
  edges: [
    { kind: 'data', from: ['start', 'task'], to: ['work', 'task'] },
    { kind: 'data', from: ['work', 'text'], to: ['end', 'task'] },
  ],
  ...extra,
});

const childFrame = (id: string, g: Graph): PublicFrame => ({
  id,
  status: 'completed',
  graph: g,
  slots: [],
  history: [],
});

const rootFrame = (nodes: Node[], slots: PublicSlot[]): PublicFrame => ({
  id: 'root',
  status: 'completed',
  graph: { nodes, edges: [] },
  slots,
  history: [],
});

const snapshotOf = (root: PublicFrame): RunSnapshot => ({
  id: 'run-1',
  version: 2,
  lastEventSeq: 2,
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
  workflow: { name: '流程', graph: root.graph },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: root,
  interactions: [],
  operations: [],
  actions: [],
  artifacts: [],
  live: true,
});

const moduleResource = (id: string, g: Graph, version = 1): Resource<ProjectModule> => ({
  id,
  version,
  value: { name: '模块 ' + id, graph: g },
});

test('规范化比较：节点名/标签与配置属于定义，布局与位置不属于', () => {
  const base = graph();
  assert.equal(normalizeGraph(base), normalizeGraph(graph()));
  // Changing a node name inside the module counts as a definition change.
  assert.notEqual(normalizeGraph(base), normalizeGraph(graph('改名后的步骤')));
  // Layout is stored outside the graph; position-ish config keys do not affect execution.
  assert.equal(
    normalizeGraph(graph('子步骤', { layout: { work: { x: 99, y: 99 } } } as unknown as Partial<Graph>)),
    normalizeGraph(base),
  );
  assert.deepEqual(executionConfig({ name: 'm', label: '外层', disabled: true, designId: 'd1' }), {
    name: 'm',
    designId: 'd1',
  });
  assert.deepEqual(executionConfig({ name: 'm', implementation: 1 }), { name: 'm', implementation: 1 });
});

test('子图模块：最后执行子图与当前定义一致时打开上轮只读帧，变化时打开当前定义', () => {
  const node: Node = { id: 'sub', type: 'subgraph', label: '子流程', config: { graph: graph() } };
  const root = rootFrame([node], [
    { id: 's-sub', node: 'sub', status: 'completed', round: 1, child: childFrame('child-1', graph()) },
  ]);
  const snapshot = snapshotOf(root);
  const workflow: Workflow = { name: '流程', graph: root.graph };
  assert.deepEqual(lastFrameDecision({ snapshot, node, workflow }), {
    kind: 'last',
    frameId: 'child-1',
    slotId: 's-sub',
  });
  // Changed current definition -> prefer current.
  const changed: Node = { id: 'sub', type: 'subgraph', label: '子流程', config: { graph: graph('改名后的步骤') } };
  assert.deepEqual(lastFrameDecision({ snapshot, node: changed, workflow }), {
    kind: 'current',
    reason: 'changed',
  });
  // Missing current definition -> current (missing).
  const missing: Node = { id: 'sub', type: 'subgraph', label: '子流程', config: {} };
  assert.deepEqual(lastFrameDecision({ snapshot, node: missing, workflow }), {
    kind: 'current',
    reason: 'missing',
  });
  // No retained child frame -> none (never synthesize a frame).
  const noChildRoot = rootFrame([node], [{ id: 's-sub', node: 'sub', status: 'failed', round: 1 }]);
  assert.deepEqual(lastFrameDecision({ snapshot: snapshotOf(noChildRoot), node, workflow }), {
    kind: 'none',
  });
  assert.deepEqual(lastFrameDecision({ snapshot: undefined, node, workflow }), { kind: 'none' });
});

test('工程模块：按当前模块图与执行配置比较；已删除或缺失模块不看当前定义替代历史', () => {
  const node: Node = {
    id: 'mod',
    type: 'module',
    label: '设计模块',
    config: { name: 'design', projectModule: true, designId: 'd1' },
  };
  const root = rootFrame([node], [
    {
      id: 's-mod',
      node: 'mod',
      status: 'completed',
      round: 1,
      child: childFrame('child-1', graph()),
    },
  ]);
  const snapshot = snapshotOf(root);
  const modules = [moduleResource('design', graph())];
  assert.deepEqual(lastFrameDecision({ snapshot, node, workflow: undefined, modules }), {
    kind: 'last',
    frameId: 'child-1',
    slotId: 's-mod',
  });
  // Definition changed inside the module -> current.
  assert.deepEqual(
    lastFrameDecision({
      snapshot,
      node,
      workflow: undefined,
      modules: [moduleResource('design', graph('改名后的步骤'))],
    }),
    { kind: 'current', reason: 'changed' },
  );
  // Execution-relevant parent config changed (another designId) -> current even if graph matches.
  const changedConfig: Node = {
    ...node,
    config: { name: 'design', projectModule: true, designId: 'd2' },
  };
  assert.deepEqual(
    lastFrameDecision({ snapshot, node: changedConfig, workflow: undefined, modules }),
    { kind: 'current', reason: 'changed' },
  );
  // Presentation-only parent config changes keep the last frame.
  const labelOnly: Node = { ...node, label: '新显示名' };
  assert.deepEqual(
    lastFrameDecision({ snapshot, node: labelOnly, workflow: undefined, modules }),
    { kind: 'last', frameId: 'child-1', slotId: 's-mod' },
  );
  // Deleted project module -> current missing; history snapshot can still read the retained frame.
  assert.deepEqual(
    lastFrameDecision({ snapshot, node, workflow: undefined, modules: [] }),
    { kind: 'current', reason: 'missing' },
  );
});

test('内置或动态模块：同一调用配置优先保留上轮帧，调用配置变化优先当前定义', () => {
  const node: Node = {
    id: 'builtin',
    type: 'module',
    label: '群聊',
    config: { name: 'group-chat', topic: '任务清单' },
  };
  const root = rootFrame([node], [
    {
      id: 's-builtin',
      node: 'builtin',
      status: 'completed',
      round: 1,
      child: childFrame('child-1', graph()),
    },
  ]);
  const snapshot = snapshotOf(root);
  assert.deepEqual(lastFrameDecision({ snapshot, node, workflow: undefined, modules: [] }), {
    kind: 'last',
    frameId: 'child-1',
    slotId: 's-builtin',
  });
  const changed: Node = { ...node, config: { name: 'group-chat', topic: '另一个话题' } };
  assert.deepEqual(lastFrameDecision({ snapshot, node: changed, workflow: undefined, modules: [] }), {
    kind: 'current',
    reason: 'changed',
  });
});

test('模块节点判定', () => {
  const mk = (type: Node['type']): Node => ({ id: 'n', type, config: {} });
  assert.equal(moduleLike(mk('module')), true);
  assert.equal(moduleLike(mk('subgraph')), true);
  assert.equal(moduleLike(mk('call')), true);
  assert.equal(moduleLike(mk('agent')), false);
  assert.equal(moduleLike(undefined), false);
});
