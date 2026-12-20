import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTextGraph, type TextGraph } from '@weave/workflow/graph';
import type { Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import { workflowModule, wrapSelection, removePort } from '../src/workflow/composite';
import { copyNodes, pasteNodes } from '../src/workflow/graph';
import { affectedLinks } from '../src/workflow/InterfaceDialog';
const types = { nodes: [] } as unknown as NodeCatalog;
function example(): Workflow {
  return {
    name: '原图',
    layout: { a: { x: 10, y: 20 }, b: { x: 410, y: 60 } },
    graph: {
      nodes: [
        { id: 'i', type: 'input', config: { value: '任务' } },
        { id: 'a', type: 'template', config: { template: '{{brief}}' } },
        {
          id: 'b',
          type: 'template',
          config: { template: '{{brief}}{{draft}}' },
        },
        { id: 'c', type: 'template', config: { template: '{{draft}}' } },
        {
          id: 'o',
          type: 'end',
          config: {
            inputs: ['draft', 'design', 'copy'].map((id) => ({
              id,
              label: id,
            })),
          },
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
test('封装整图保留扇出和输入默认值，不改草稿或已有接口', () => {
  const source = example();
  source.graph.nodes.push({ id: 'j', type: 'input', config: { value: '', description: '补充' } });
  source.layout!.j = { x: 1, y: 2 };
  const before = structuredClone(source);
  const copy = workflowModule(source, '任务模块');
  assert.deepEqual(source, before);
  assert.equal(copy.name, '任务模块');
  assert.deepEqual(copy.layout, example().layout);
  assert.deepEqual(copy.graph.nodes[0].config.outputs, [
    { id: 'i', label: '用户输入', default: '任务' },
    { id: 'j', label: '用户输入 2', default: '', description: '补充' },
  ]);
  assert.deepEqual(copy.graph.edges.slice(0, 2).map(e => e.from), [['i', 'i'], ['i', 'i']]);
  prepareTextGraph(copy.graph as TextGraph);
  copy.graph.nodes.push({ id: 'local', type: 'input', config: { value: '内部' } });
  assert.deepEqual(workflowModule(copy, copy.name), copy);
});

test('参与控制的用户输入留在模块内部，自动补空入口', () => {
  const source = example();
  source.graph.edges.push({ id: 'control', kind: 'control', from: 'i', to: 'c' });
  const { graph } = workflowModule(source, '控制');
  assert.deepEqual(graph.nodes[0].config.outputs, []);
  assert.deepEqual(graph.nodes.slice(1), source.graph.nodes);
  assert.deepEqual(graph.edges, source.graph.edges);
  prepareTextGraph(graph as TextGraph);
});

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
  source.graph.edges.push({
    kind: 'feedback',
    from: 'b',
    to: 'a',
    when: false,
    map: {},
  });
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

test('D04 回边在编辑器与运行定义中共用校验，复制、改接与删除保留作用域', async () => {
  const { checkEdge, checkReplacement, from, to, removeNodes } = await import('../src/workflow/graph');
  const definition: TextGraph = {
    nodes: [
      {
        id: 'a',
        type: 'concat',
        config: {
          inputs: [
            { id: 'review', label: '审查', required: false },
            { id: 'other', label: '建议', required: false },
            { id: 'fixed', label: '原文' },
          ],
        },
      },
      {
        id: 'b',
        type: 'agent',
        config: {
          mode: 'judge',
          question: '通过？',
          inputs: [{ id: 'doc', label: '文档' }],
        },
      },
      {
        id: 'c',
        type: 'end',
        config: { inputs: [{ id: 'out', label: '结果' }] },
      },
    ],
    edges: [
      { kind: 'data', id: 'forward', from: ['a', 'text'], to: ['b', 'doc'] },
      { kind: 'data', id: 'exit', from: ['b', 'yes'], to: ['c', 'out'] },
    ],
  };
  const draft: Workflow = {
    name: '回路',
    graph: definition as Workflow['graph'],
  };
  const feedback = {
    kind: 'feedback',
    id: 'back',
    from: ['b', 'no'],
    to: ['a', 'review'],
    limit: 0,
  } as unknown as Workflow['graph']['edges'][number];
  const graph = draft.graph;
  checkEdge(graph, feedback, types);
  assert.throws(
    () => checkEdge(graph, { kind: 'data', from: ['b', 'no'], to: ['a', 'review'] }, types),
    /CYCLE/,
  );
  assert.throws(
    () => checkEdge(graph, { ...feedback, to: ['a', 'fixed'] } as typeof feedback, types),
    /FEEDBACK_INPUT/,
  );
  graph.edges.push(feedback);
  assert.throws(
    () => checkEdge(graph, { ...feedback, id: 'again' } as typeof feedback, types),
    /INVALID_FEEDBACK/,
  );
  checkReplacement(graph, 2, { ...feedback, limit: 1 } as typeof feedback, types);
  const remapped = removePort(draft, [], 'a', 'review', 'other');
  assert.deepEqual(remapped.draft.graph.edges[2].to, ['a', 'other']);
  const selection = copyNodes(draft, [], ['a', 'b'], {
    a: { x: 0, y: 0 },
    b: { x: 1, y: 1 },
  });
  const [a, b] = pasteNodes(draft, [], selection, 16);
  const pasted = graph.edges.at(-1)!;
  assert.equal(from(pasted), b);
  assert.equal(to(pasted), a);
  assert.notEqual(pasted.id, feedback.id);
  removeNodes(draft, [], [a, b]);
  assert.equal(graph.edges.length, 3);
});

test('C02 切换工作流目标时检查两个方向，保留有效端口并排除已有来源', () => {
  const port = (id: string) => ({ id, label: id });
  const catalog: NodeCatalog = {
    ...types,
    projectWorkflows: [
      {
        id: 'child',
        version: 1,
        value: {
          name: '子图',
          graph: {
            nodes: [
              {
                id: 'in',
                type: 'start',
                config: { outputs: [port('keep'), port('free')] },
              },
              { id: 'out', type: 'end', config: { inputs: [port('result')] } },
            ],
            edges: [],
          },
        },
      },
    ],
  };
  const changes = affectedLinks(
    { type: 'call', id: 'call', config: { workflowId: 'child' } },
    [
      { kind: 'data', from: ['a', 'value'], to: ['call', 'keep'] },
      { kind: 'data', from: ['b', 'value'], to: ['call', 'removed'] },
      { kind: 'data', from: ['call', 'old'], to: ['out', 'value'] },
    ],
    catalog,
  );
  assert.deepEqual(
    changes.map((c) => [c.side, c.index, c.choices]),
    [
      ['to', 1, ['free']],
      ['from', 2, ['result']],
    ],
  );
});
