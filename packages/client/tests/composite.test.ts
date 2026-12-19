import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTextGraph, type TextGraph } from '@weave/workflow/graph';
import type { Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import { wrapSelection, removePort } from '../src/workflow/composite';
import { copyNodes, pasteNodes } from '../src/workflow/graph';
const types = { nodes: [] } as unknown as NodeCatalog;
function example(): Workflow {
  return {
    name: '原图',
    layout: { a: { x: 10, y: 20 }, b: { x: 410, y: 60 } },
    graph: {
      nodes: [
        { id: 'i', type: 'input', config: { value: '任务' } },
        { id: 'a', type: 'template', config: { template: '{{brief}}' } },
        { id: 'b', type: 'template', config: { template: '{{brief}}{{draft}}' } },
        { id: 'c', type: 'template', config: { template: '{{draft}}' } },
        {
          id: 'o',
          type: 'end',
          config: { inputs: ['draft', 'design', 'copy'].map((id) => ({ id, label: id })) },
        },
      ],
      edges: [
        { id: '1', kind: 'data', from: ['i', 'value'], to: ['a', 'brief'] },
        { id: '2', kind: 'data', from: ['i', 'value'], to: ['b', 'brief'] },
        { id: '3', kind: 'data', from: ['a', 'text'], to: ['b', 'draft'] },
        { id: '4', kind: 'data', from: ['a', 'text'], to: ['c', 'draft'] },
        { id: '5', kind: 'data', from: ['a', 'text'], to: ['o', 'draft'] },
        { id: '6', kind: 'data', from: ['b', 'text'], to: ['o', 'design'] },
        { id: '7', kind: 'data', from: ['c', 'text'], to: ['o', 'copy'] },
      ],
    },
  };
}
test('C03 封装的预览隔离原图，合并相同来源并保留扇出与相对位置', () => {
  const source = example();
  const { draft, inputs, outputs, id } = wrapSelection(source, [], ['a', 'b'], types);
  assert.deepEqual(source, example());
  assert.equal(inputs.length, 1);
  assert.deepEqual(
    outputs.map((p) => p.label),
    ['text', 'text 2'],
  );
  assert.equal(draft.graph.edges.filter((e) => e.kind === 'data' && e.from[0] === id).length, 3);
  assert.deepEqual(draft.layout![id + '/b'], { x: 770, y: 40 });
  prepareTextGraph(draft.graph as TextGraph);
});
test('C03 拒绝压缩后互等、跨层依赖、边界与拆开的编排器绑定', () => {
  const source = example();
  assert.throws(() => wrapSelection(source, [], ['i', 'b'], types), /循环依赖/);
  assert.throws(() => wrapSelection(source, [], ['o'], types), /入口和出口/);
  source.graph.edges.push({ kind: 'feedback', from: 'b', to: 'a', when: false, map: {} });
  assert.throws(() => wrapSelection(source, [], ['b'], types), /扩选/);
  source.graph.edges.pop();
  source.graph.nodes[2].config.ownerNodeId = 'a';
  assert.throws(() => wrapSelection(source, [], ['b'], types), /编排器/);
  const copy = copyNodes(source, [], ['a', 'b'], source.layout!);
  pasteNodes(source, [], copy, 20);
  assert.equal(source.graph.nodes.at(-1)?.config.ownerNodeId, source.graph.nodes.at(-2)?.id);
  assert.notEqual(source.graph.edges.at(-1)?.id, '3');
});

test('C02 删除端口同时预览父子连线，可改接到空闲端口且不污染原始草稿', () => {
  const { draft, id, inputs } = wrapSelection(example(), [], ['a', 'b'], types);
  const inner = draft.graph.nodes.find((n) => n.id === id)!.config.graph as TextGraph;
  const start = inner.nodes.find((n) => n.type === 'start')!;
  inputs.push({ id: 'replacement', label: '替代值' });
  const before = structuredClone(draft);
  const result = removePort(draft, [id], start.id, inputs[0].id, 'replacement');
  assert.deepEqual(draft, before);
  assert.equal(result.effects.length, 3);
  assert.ok(result.effects.some((text) => text.startsWith('父图')));
  prepareTextGraph(result.draft.graph as TextGraph);
  const deleted = removePort(draft, [id], start.id, inputs[0].id);
  assert.equal(deleted.effects.length, 3);
  assert.throws(() => prepareTextGraph(deleted.draft.graph as TextGraph), /MISSING_REQUIRED_INPUT/);
});
