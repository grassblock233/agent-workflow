import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflow, memoryConfig, validate, type Graph, type Handler, type MemoryEdge } from '@weave/workflow';

const grants: MemoryEdge[] = [
  { kind: 'memory', from: ['a', 'read'], to: ['worker', 'memory'] },
  { kind: 'memory', from: ['b', 'readwrite'], to: ['worker', 'memory'] },
  { kind: 'memory', from: ['c', 'write'], to: ['worker', 'memory'] },
];
const graph: Graph = {
  nodes: [
    ...['a', 'b', 'c'].map((id) => ({ id, type: 'memory' as const, config: { name: id } })),
    { id: 'in', type: 'start', config: { outputs: { memory: 'String' } } },
    { id: 'worker', type: 'agent', config: {} },
    { id: 'out', type: 'end', config: { inputs: { result: 'String' } } },
  ],
  edges: [
    ...grants,
    { kind: 'data', from: ['in', 'memory'], to: ['worker', 'memory'] },
    { kind: 'data', from: ['worker', 'result'], to: ['out', 'result'] },
  ],
};
const worker: Handler = {
  version: 1,
  ports: () => ({ inputs: { memory: 'String' }, outputs: { result: 'String' } }),
  execute: ({ input }) => ({ status: 'completed', output: { result: input.memory } }),
};

test('多个授权边与同名业务输入独立，池没有执行调用', async () => {
  const engine = createWorkflow({ handlers: (node) => {
    assert.equal(node.id, 'worker');
    return worker;
  } });
  const run = engine.create(graph, { memory: '仅业务数据' });
  assert.equal(run.root.slots.a.status, 'completed');
  await engine.pump(run);
  assert.equal(run.status, 'completed', run.reason);
  assert.deepEqual(run.root.output, { result: '仅业务数据' });
  assert.deepEqual(run.root.slots.a.output, {});
});

test('授权端点、访问权、重复、同名和非授权边约束', () => {
  assert.deepEqual(memoryConfig({ name: ' 池名 ' }), { name: '池名', maxEntries: 20, maxChars: 5000 });
  const check = (g: Graph) => validate(g, () => worker);
  assert.throws(() => check({ ...graph, edges: [...graph.edges, grants[0]] }), /DUPLICATE_MEMORY_EDGE/);
  assert.throws(() => check({ ...graph, edges: [...graph.edges, { kind: 'control', from: 'a', to: 'worker' }] }), /INVALID_MEMORY_EDGE/);
  assert.throws(() => check({ ...graph, edges: [...graph.edges, { kind: 'data', from: ['a', 'read'], to: ['worker', 'memory'] }] }), /INVALID_MEMORY_EDGE/);
  assert.throws(() => check({ ...graph, edges: graph.edges.slice(0, 3) }), /MISSING_REQUIRED_INPUT worker.memory/);
  assert.throws(() => check({ ...graph, edges: [...graph.edges, graph.edges[3]] }), /MULTIPLE_SOURCES/);
  const bad = structuredClone(graph);
  bad.nodes[0].config.name = 'e\u0301';
  bad.nodes[1].config.name = ' é ';
  assert.throws(() => check(bad), /DUPLICATE_MEMORY_NAME/);
  for (const edge of [{ ...grants[0], when: true }, { ...grants[0], to: ['in', 'memory'] }, { ...grants[0], from: ['a', 'admin'] }]) {
    const candidate = structuredClone(graph);
    candidate.edges[0] = edge as MemoryEdge;
    assert.throws(() => check(candidate), /INVALID_MEMORY_EDGE/);
  }
  for (const maxEntries of [0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, '3'])
    assert.throws(() => memoryConfig({ name: '池名', maxEntries }), /INVALID_MEMORY_CAPACITY/);
});
