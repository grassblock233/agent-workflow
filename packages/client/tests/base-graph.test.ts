import assert from 'node:assert/strict';
import test from 'node:test';
import type { Graph } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import { checkEdge, ports, templatePorts } from '../src/workflow/graph';

const types = { nodes: [], operators: [], tools: [] } as unknown as NodeCatalog;
const node = (id: string, type: Graph['nodes'][number]['type'], config: Record<string, unknown> = {}) => ({
  id,
  type,
  config,
});

test('模板占位符、公开输入与合并节点的端口推导', () => {
  assert.deepEqual(templatePorts(node('t', 'template', { template: '你好 {{name}}，{{note?}}，{{name}}' })), {
    name: 'String',
    note: 'String?',
  });
  const inputs = [{ id: 'a', label: '甲', required: false }];
  assert.deepEqual(ports(node('i', 'input', { value: '' }), types).outputs, { value: 'String' });
  assert.deepEqual(ports(node('m', 'merge', { inputs }), types), {
    inputs: { a: 'String?' },
    outputs: { text: 'String' },
  });
  assert.deepEqual(ports(node('w', 'wait', { inputs }), types).outputs, { a: 'String?' });
  assert.deepEqual(
    ports(
      node('t', 'tool', { params: { path: { source: 'literal', value: 'a' }, content: { source: 'edge' } } }),
      types,
    ).inputs,
    { content: 'String' },
  );
});

test('尚未添加入口和出口的草稿可以连线，拒绝未知端口和旧节点', () => {
  const graph: Graph = {
    nodes: [node('i', 'input', { value: '' }), node('t', 'template', { template: '{{value}}' })],
    edges: [],
  };
  const link = { kind: 'data', from: ['i', 'value'], to: ['t', 'value'] } as const;
  assert.doesNotThrow(() => checkEdge(graph, structuredClone({ ...link }) as Graph['edges'][number], types));
  assert.throws(
    () => checkEdge(graph, { kind: 'data', from: ['i', 'value'], to: ['t', 'missing'] }, types),
    /missing/,
  );
  graph.nodes.push(node('b', 'branch'));
  assert.throws(
    () => checkEdge(graph, { kind: 'control', from: 'i', to: 'b' }, types),
    /UNSUPPORTED_TEXT_NODE/,
  );
});
