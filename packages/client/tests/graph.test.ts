import assert from 'node:assert/strict';
import test from 'node:test';
import type { Graph, Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import {
  copyNodes,
  draftForEdit,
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
const catalog: NodeCatalog = { nodes: [], operators: [], tools: [] };
const graph = {
  nodes: [
    { id: 'in', type: 'input', config: { value: '' } },
    { id: 'source', type: 'input', config: { value: 'source' } },
    { id: 'sink', type: 'template', config: { template: '{{text}}' } },
    { id: 'other', type: 'template', config: { template: '{{text}} {{extra?}}' } },
  ],
  edges: [
    { id: 'first', kind: 'data', from: ['in', 'value'], to: ['sink', 'text'] },
    { id: 'second', kind: 'data', from: ['in', 'value'], to: ['other', 'text'] },
  ],
} as Graph;
test('数据边两端改接保留稳定标识，拒绝重复输入', () => {
  const move = { source: 'in', target: 'other', sourceHandle: 'value', targetHandle: 'extra' };
  assert.deepEqual(reconnectEdge(graph, 0, move, catalog), { ...graph.edges[0], to: ['other', 'extra'] });
  assert.deepEqual(
    reconnectEdge(graph, 0, { ...move, source: 'source', target: 'sink', targetHandle: 'text' }, catalog),
    { ...graph.edges[0], from: ['source', 'value'] },
  );
  assert.throws(
    () => reconnectEdge(graph, 0, { ...move, targetHandle: 'text' }, catalog),
    /MULTIPLE_SOURCES/,
  );
});

test('控制边改接保留二分支，拒绝非法来源、混合端口和重复边', () => {
  const branch = {
    nodes: [
      ...graph.nodes,
      {
        id: 'route',
        type: 'condition',
        config: { inputs: [{ id: 'value', label: '内容' }], predicate: { input: 'value', op: 'exists' } },
      },
    ],
    edges: [{ id: 'yes', kind: 'control', from: 'route', to: 'sink', branch: 'yes' }],
  } as unknown as Graph;
  const move = {
    source: 'route',
    target: 'other',
    sourceHandle: '$control',
    targetHandle: '$control',
  };
  const next = reconnectEdge(branch, 0, move, catalog);
  assert.deepEqual(next, { ...branch.edges[0], to: 'other' });
  assert.throws(() => reconnectEdge(branch, 0, { ...move, source: 'source' }, catalog), /INVALID_BRANCH/);
  assert.throws(() => reconnectEdge(branch, 0, { ...move, targetHandle: 'text' }, catalog), /控制端口/);
  branch.edges.push({ ...next, id: 'duplicate' } as Graph['edges'][number]);
  assert.throws(() => reconnectEdge(branch, 0, move, catalog), /DUPLICATE_EDGE/);
  assert.equal(branch.edges[0].to, 'sink');
});

test('断线保留初始横排，只有出口拖过时重连也保留入口位置', () => {
  const draft: Workflow = {
    name: '新工作流',
    graph: { nodes: [graph.nodes[0], graph.nodes[2]], edges: [graph.edges[0]] },
  };
  const before = place(draft.graph, catalog, false);
  const disconnected = draftForEdit(draft, [], catalog);
  disconnected.graph.edges = [];
  assert.deepEqual(disconnected.layout, before);
  assert.equal(draft.layout, undefined);
  assert.equal(draft.graph.edges.length, 1);

  const moved = { x: 510, y: 130 };
  const partial = { ...disconnected, layout: { sink: moved } };
  const reconnected = draftForEdit(partial, [], catalog);
  reconnected.graph.edges.push(graph.edges[0]);
  assert.deepEqual(reconnected.layout, { in: place(partial.graph, catalog, false).in, sink: moved });
  assert.notDeepEqual(reconnected.layout.in, before.in);
  assert.deepEqual(partial.layout, { sink: moved });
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
  const next = draftForEdit(draft, ['sub'], catalog);
  const graph = subgraph(next, ['sub']);
  const pos = nextNodePosition(graph, layerLayout(next.layout, ['sub']), catalog);
  assert.ok(pos.y > 400);
  graph.nodes.push({ id: 'pool', type: 'memory', config: {} });
  assert.deepEqual(next.layout, { ...draft.layout, 'sub/in': place(inner, catalog, false).in });
  assert.notDeepEqual(next.layout['sub/in'], place(graph, catalog, false).in);
  assert.deepEqual(draft, before);
});
