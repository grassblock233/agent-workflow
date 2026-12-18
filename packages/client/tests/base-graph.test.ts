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
  assert.deepEqual(
    ports(node('t', 'template', { template: '{{x}}', inputs: { x: 'Number' } }), types).inputs,
    { x: 'Number' },
  );
  assert.deepEqual(ports(node('i', 'input', { name: '任务', required: false }), types).outputs, {
    value: 'String?',
  });
  assert.deepEqual(ports(node('f', 'file', { name: '附件' }), types).outputs, { value: 'File' });
  assert.deepEqual(ports(node('m', 'merge', { inputs: { a: 'String?', b: 'JSON?' } }), types), {
    inputs: { a: 'String?', b: 'JSON?' },
    outputs: { a: 'String?', b: 'JSON?' },
  });
});

test('分支按出口选择，条件与分支的连线标记不能混用', () => {
  const branch = node('b', 'branch', {
    inputs: { value: 'String' },
    cases: [{ name: 'yes', predicate: { op: 'eq', input: 'value', value: 'yes' } }],
    fallback: 'no',
  });
  const target = node('r', 'result');
  const graph: Graph = { nodes: [branch, target], edges: [] };
  assert.doesNotThrow(() =>
    checkEdge(graph, { kind: 'data', from: ['b', 'value'], to: ['r', 'text'], case: 'yes' }, types),
  );
  assert.doesNotThrow(() =>
    checkEdge(graph, { kind: 'data', from: ['b', 'value'], to: ['r', 'text'], case: 'no' }, types),
  );
  assert.throws(
    () => checkEdge(graph, { kind: 'data', from: ['b', 'value'], to: ['r', 'text'], case: 'other' }, types),
    /分支出口/,
  );
  assert.throws(
    () =>
      checkEdge(
        graph,
        { kind: 'data', from: ['b', 'value'], to: ['r', 'text'], case: 'yes', when: true },
        types,
      ),
    /不能同时/,
  );
  assert.throws(
    () => checkEdge(graph, { kind: 'data', from: ['b', 'value'], to: ['r', 'text'], when: true }, types),
    /仅条件节点/,
  );
  const condition = node('c', 'condition', {
    inputs: { value: 'Boolean' },
    predicate: { op: 'eq', input: 'value', value: true },
  });
  const fromCondition: Graph = { nodes: [condition, target], edges: [] };
  assert.throws(
    () =>
      checkEdge(
        fromCondition,
        { kind: 'data', from: ['c', 'value'], to: ['r', 'text'], case: 'yes' },
        types,
      ),
    /仅分支节点/,
  );
});

test('类型不匹配、重复来源和源节点向输入节点连接都被拒绝', () => {
  const text = node('t', 'text', { value: 'x' });
  const extract = node('e', 'extract', { path: 'a' });
  const input = node('i', 'input', { name: '任务' });
  const result = node('r', 'result');
  const graph: Graph = { nodes: [text, extract, input, result], edges: [] };
  assert.throws(
    () => checkEdge(graph, { kind: 'data', from: ['t', 'text'], to: ['e', 'value'] }, types),
    /输出为 String/,
  );
  assert.throws(
    () => checkEdge(graph, { kind: 'data', from: ['i', 'value'], to: ['i', 'anything'] }, types),
    /有效的起点和终点|需要/,
  );
  const first: Graph = {
    nodes: [text, result],
    edges: [{ kind: 'data', from: ['t', 'text'], to: ['r', 'text'] }],
  };
  assert.throws(
    () => checkEdge(first, { kind: 'data', from: ['t', 'text'], to: ['r', 'text'] }, types),
    /已连接|已存在/,
  );
});
