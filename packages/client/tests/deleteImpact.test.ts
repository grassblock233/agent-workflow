import assert from 'node:assert/strict';
import test from 'node:test';
import type { Edge, Graph, Node } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import { deleteImpact } from '../src/workflow/deleteImpact';

const types = { nodes: [], agents: [] } as unknown as NodeCatalog;
const source: Node = { id: 'a', type: 'input', label: '需求', config: {} };
const target: Node = {
  id: 'b', type: 'concat', label: '整理',
  config: { inputs: [
    { id: 'body', label: '正文' },
    { id: 'extra', label: '备注', required: false },
    { id: 'backup', label: '备用', default: '' },
  ] },
};
const data = (port: string, id = 'a'): Edge => ({ kind: 'data', from: [id, 'value'], to: ['b', port] });

test('显示节点和端口名称，只提示失去来源的必填项，预览不修改草稿', () => {
  const graph = { nodes: [source, target], edges: [data('body'), data('extra'), data('backup')] };
  const before = structuredClone(graph);
  const impact = deleteImpact(graph, ['a'], types);
  assert.equal(impact.links.length, 3);
  assert.deepEqual(impact.links[0], { kind: '数据', source: '需求 · value', target: '整理 · 正文' });
  assert.deepEqual(impact.missing, ['整理 · 正文']);
  assert.deepEqual(graph, before);
  assert.deepEqual(deleteImpact(graph, ['b'], types).missing, []);
  assert.equal(deleteImpact(graph, ['a', 'b'], types).links.length, 3);
  assert.deepEqual(deleteImpact(graph, ['a', 'b'], types).missing, []);
});

test('保留替代来源、固定值或禁用的下游不提示缺失，重名节点可区分', () => {
  const graph: Graph = { nodes: [source, target, { ...source, id: 'c' }], edges: [data('body'), data('body', 'c')] };
  const preview = deleteImpact(graph, ['a'], types);
  assert.deepEqual(preview.names, ['需求（a）']);
  assert.deepEqual(preview.missing, []);
  assert.deepEqual(deleteImpact(graph, ['a', 'c'], types).missing, ['整理 · 正文']);
  for (const config of [{ constants: { body: '' } }, { disabled: true }]) {
    const node = { ...target, config: { ...target.config, ...config } };
    assert.deepEqual(deleteImpact({ nodes: [source, node], edges: [data('body')] }, ['a'], types).missing, []);
  }
});

test('授权和控制连线列入预览但不当作必填文本', () => {
  const graph: Graph = {
    nodes: [source, target, { id: 'm', type: 'memory', config: { name: '参考' } }],
    edges: [
      { kind: 'memory', from: ['m', 'read'], to: ['b', 'memory'] },
      { kind: 'control', from: 'a', to: 'b' },
    ],
  };
  const impact = deleteImpact(graph, ['m', 'a'], types);
  assert.deepEqual(impact.links.map((link) => link.kind), ['记忆授权 · 只读', '控制']);
  assert.deepEqual(impact.missing, []);
});

test('组合模块引用子图入口的标签和默认值', () => {
  const entry = { id: 'entry', type: 'start', config: { outputs: target.config.inputs } };
  const module: Node = {
    id: 'b', type: 'module', label: '执行',
    config: { kind: 'composite', graph: { nodes: [entry, { id: 'end', type: 'end', config: { inputs: [] } }], edges: [] } },
  };
  const impact = deleteImpact({ nodes: [source, module], edges: [data('body'), data('backup')] }, ['a'], types);
  assert.deepEqual(impact.missing, ['执行 · 正文']);
});
