import assert from 'node:assert/strict';
import test from 'node:test';
import type { Graph, Workflow } from '@weave/core/public';
import type { NodeCatalog } from '../src/api/index';
import {
  checkEdge,
  copyNodes,
  draftForAddition,
  nextNodePosition,
  place,
  pasteNodes,
  removeNodes,
  reconnectEdge,
  subgraph,
  layerLayout,
} from '../src/workflow/graph';

test('跨层复制保留子图内的坐标和端口，重写所选节点之间的连线，删除只影响副本', () => {
  const inner: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
    ],
    edges: [{ kind: 'data', from: ['in', 'task'], to: ['out', 'task'] }],
  };
  const draft: Workflow = {
    name: '嵌套任务',
    graph: {
      nodes: [
        { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
        { id: 'a', type: 'subgraph', config: { graph: inner } },
        { id: 'b', type: 'subgraph', config: { graph: structuredClone(inner) } },
        { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
      ],
      edges: [
        { kind: 'data', from: ['in', 'task'], to: ['a', 'task'] },
        { kind: 'data', from: ['a', 'task'], to: ['b', 'task'] },
        { kind: 'control', from: 'a', to: 'b' },
        { kind: 'data', from: ['b', 'task'], to: ['out', 'task'] },
      ],
    },
    layout: {
      a: { x: 10, y: 25 },
      'a/in': { x: -5, y: 16 },
      'b/in': { x: 25, y: 80 },
      in: { x: 50, y: 50 },
    },
  };
  const original = structuredClone(draft);
  const selection = copyNodes(draft, [], ['a', 'b'], { b: { x: 360, y: 0 } });
  const [a, b] = pasteNodes(draft, ['b'], selection, 40);
  const target = subgraph(draft, ['b']);
  assert.deepEqual(target.edges.slice(1), [
    { kind: 'data', from: [a, 'task'], to: [b, 'task'] },
    { kind: 'control', from: a, to: b },
  ]);
  assert.deepEqual(layerLayout(draft.layout, ['b']), {
    [a]: { x: 50, y: 65 },
    [b]: { x: 400, y: 40 },
    in: { x: 25, y: 80 },
  });
  assert.deepEqual(layerLayout(draft.layout, ['b', a]), { in: { x: -5, y: 16 } });
  assert.deepEqual(subgraph(draft, ['b', b]), inner);
  removeNodes(draft, ['b'], [a, b]);
  assert.deepEqual(draft, original);
});
const catalog: NodeCatalog = {
  nodes: [
    { type: 'module', name: 'sink', title: 'sink', version: 1, inputs: { text: 'String' }, outputs: {} },
    {
      type: 'module',
      name: 'other',
      title: 'other',
      version: 1,
      inputs: { text: 'String', extra: 'String' },
      outputs: {},
    },
    {
      type: 'module',
      name: 'number',
      title: 'number',
      version: 1,
      inputs: { value: 'Number' },
      outputs: {},
    },
    {
      type: 'module',
      name: 'source',
      title: 'source',
      version: 1,
      inputs: {},
      outputs: { tag: 'String', count: 'Number' },
    },
  ],
  operators: [],
  tools: [],
};
const graph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { text: 'String' } } },
    { id: 'sink', type: 'module', config: { name: 'sink', implementation: 1 } },
    { id: 'other', type: 'module', config: { name: 'other', implementation: 1 } },
    { id: 'number', type: 'module', config: { name: 'number', implementation: 1 } },
    { id: 'source', type: 'module', config: { name: 'source', implementation: 1 } },
  ],
  edges: [
    { kind: 'data', from: ['in', 'text'], to: ['sink', 'text'] },
    { kind: 'data', from: ['in', 'text'], to: ['other', 'text'] },
  ],
};
test('拖动连线端点时按端口类型和唯一输入校验，源端可改到另一节点', () => {
  assert.deepEqual(
    reconnectEdge(
      graph,
      0,
      { source: 'in', target: 'other', sourceHandle: 'text', targetHandle: 'extra' },
      catalog,
    ),
    { kind: 'data', from: ['in', 'text'], to: ['other', 'extra'] },
  );
  assert.deepEqual(
    reconnectEdge(
      graph,
      0,
      { source: 'source', target: 'sink', sourceHandle: 'tag', targetHandle: 'text' },
      catalog,
    ),
    { kind: 'data', from: ['source', 'tag'], to: ['sink', 'text'] },
  );
  assert.throws(
    () =>
      reconnectEdge(
        graph,
        0,
        { source: 'in', target: 'number', sourceHandle: 'text', targetHandle: 'value' },
        catalog,
      ),
    /需要 Number/,
  );
  assert.throws(
    () =>
      reconnectEdge(
        graph,
        0,
        { source: 'in', target: 'other', sourceHandle: 'text', targetHandle: 'text' },
        catalog,
      ),
    /该输入已连接/,
  );
});
test('条件分支连线重连保留 when，但不能移到非条件来源', () => {
  const conditional: Graph = {
    nodes: [
      ...graph.nodes,
      {
        id: 'check',
        type: 'condition',
        config: { inputs: { text: 'String' }, predicate: { op: 'eq', input: 'text', value: 'x' } },
      },
    ],
    edges: [{ kind: 'data', from: ['check', 'text'], to: ['sink', 'text'], when: false }],
  };
  assert.deepEqual(
    reconnectEdge(
      conditional,
      0,
      { source: 'check', target: 'other', sourceHandle: 'text', targetHandle: 'extra' },
      catalog,
    ),
    { kind: 'data', from: ['check', 'text'], to: ['other', 'extra'], when: false },
  );
  assert.throws(
    () =>
      checkEdge(
        conditional,
        { kind: 'data', from: ['source', 'tag'], to: ['sink', 'text'], when: true },
        catalog,
      ),
    /仅条件节点可以/,
  );
});

test('控制边改接保留命名出口，拒绝非法来源、混合端口和重复边', () => {
  const branch: Graph = {
    nodes: [
      ...graph.nodes,
      { id: 'route', type: 'branch', config: { cases: [{ name: 'retry' }] } },
    ],
    edges: [{ kind: 'control', from: 'route', to: 'sink', case: 'retry' }],
  };
  const move = {
    source: 'route', target: 'other', sourceHandle: '$control', targetHandle: '$control',
  };
  const next = reconnectEdge(branch, 0, move, catalog);
  assert.deepEqual(next, { kind: 'control', from: 'route', to: 'other', case: 'retry' });
  assert.throws(() => reconnectEdge(branch, 0, { ...move, source: 'source' }, catalog), /分支节点/);
  assert.throws(() => reconnectEdge(branch, 0, { ...move, targetHandle: 'text' }, catalog), /控制端口/);
  branch.edges.push({ case: 'retry', to: 'other', from: 'route', kind: 'control' });
  assert.throws(() => reconnectEdge(branch, 0, move, catalog), /已存在/);
  assert.equal(branch.edges[0].to, 'sink');
});

test('添加前只补齐当前子图的缺失坐标，保留拖动位置和撤销快照', () => {
  const inner: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'agent', type: 'agent', config: {} },
    ],
    edges: [],
  };
  const draft: Workflow = {
    name: '嵌套',
    graph: { nodes: [{ id: 'sub', type: 'subgraph', config: { graph: inner } }], edges: [] },
    layout: { sub: { x: 20, y: 30 }, 'sub/agent': { x: 50, y: 400 } },
  };
  const before = structuredClone(draft);
  const next = draftForAddition(draft, ['sub'], catalog);
  const graph = subgraph(next, ['sub']);
  const pos = nextNodePosition(graph, layerLayout(next.layout, ['sub']), catalog);
  assert.ok(pos.y > 400);
  graph.nodes.push({ id: 'pool', type: 'memory', config: {} });
  assert.deepEqual(next.layout, { ...draft.layout, 'sub/in': place(inner, catalog, false).in });
  assert.notDeepEqual(next.layout['sub/in'], place(graph, catalog, false).in);
  assert.deepEqual(draft, before);
});
