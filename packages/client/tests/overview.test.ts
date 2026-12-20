import test from 'node:test';
import assert from 'node:assert/strict';
import type { Graph, Node, Snapshot, PublicFrame } from '@weave/contracts';
import { overview, arrange, flatten } from '../src/workflow/overview';

const nested = (id: string, graph: Graph): Node => ({
  type: 'module',
  id,
  label: '同名',
  config: { kind: 'composite', graph },
});
const call = (id: string, workflowId: string): Node => ({ type: 'call', id, config: { workflowId } });
test('H01 H06 三层同名实例独立展开，递归、断线与缺失只标注所在路径', () => {
  const leaf: Graph = {
    nodes: [call('again', 'main'), call('lost', 'other')],
    edges: [{ kind: 'control', from: 'lost', to: 'missing' }],
  };
  const inner: Graph = { nodes: [nested('deep', leaf)], edges: [] };
  const graph: Graph = {
    nodes: [nested('one', inner), nested('two', inner)],
    edges: [
      { kind: 'data', from: ['one', 'text'], to: ['two', 'in'] },
      { kind: 'feedback', from: 'two', to: 'one', when: false, map: { feedback: 'no' } },
    ],
  };
  const workflow = { name: '主图', graph };
  const before = structuredClone(workflow);
  const root = overview({ id: 'main', workflow, resolve: (id) => (id === 'main' ? workflow : undefined) });
  const all = flatten(root);
  assert.equal(new Set(all.map((i) => i.key)).size, 8);
  assert.equal(all.filter((i) => i.issue?.startsWith('递归')).length, 2);
  assert.equal(all.filter((i) => i.issue?.startsWith('缺少')).length, 2);
  assert.match(root.items[1].child!.items[0].child!.issues[0], /main\/two\/deep/);
  const open = new Set(root.items.map((i) => i.key));
  assert.equal(flatten(root, open).length, 4);
  open.add(root.items[0].child!.items[0].key);
  assert.equal(flatten(root, open).length, 6);
  const { boxes } = arrange(root, open);
  assert.ok(boxes[1].x > boxes[0].x + boxes[0].width);
  assert.ok(boxes[0].height > boxes[1].height);
  assert.deepEqual(workflow, before);
});
test('H03 切换历史轮次时只用该槽的计划和执行帧', () => {
  const graph: Graph = {
    nodes: [
      { type: 'agent', id: 'lead', config: { mode: 'supervisor' } },
      nested('missing', { nodes: [], edges: [] }),
    ],
    edges: [],
  };
  const frame: PublicFrame = {
    id: 'f',
    status: 'completed',
    graph,
    slots: [{ id: 'b', node: 'lead', status: 'completed', round: 2 }],
    history: [{ id: 'a', node: 'lead', status: 'completed', round: 1 }],
  };
  const run = {
    id: 'r',
    graph: frame,
    interactions: [],
    boards: [
      {
        frame: 'f',
        owner: 'lead',
        plans: [
          { slot: 'a', version: 1 },
          { slot: 'a', version: 2 },
          { slot: 'b', version: 3 },
        ],
      },
    ],
  } as unknown as Snapshot;
  const source = { id: 'main', workflow: { name: '主图', graph }, run };
  const current = overview(source),
    previous = overview({ ...source, rounds: { f: 1 } });
  assert.deepEqual(
    current.items[0].board?.plans.map((p) => p.version),
    [3],
  );
  assert.deepEqual(
    previous.items[0].board?.plans.map((p) => p.version),
    [1, 2],
  );
  assert.notEqual(previous.items[0].key, current.items[0].key);
  assert.equal(current.items[1].issue, '没有记录执行帧');
  assert.equal(current.items[1].child, undefined);
});
