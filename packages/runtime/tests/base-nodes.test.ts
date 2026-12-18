import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkflow,
  prepareRun,
  runInputs,
  validate,
  type Edge,
  type Graph,
  type Node,
} from '@weave/workflow';
import { handlers } from '../src/handlers';
import type { Catalog } from '@weave/contracts';

const catalog = {
  providers: [],
  models: [],
  workspaces: [],
  'agent-templates': [],
  workflows: [],
} as unknown as Catalog;
const describe = handlers(catalog, {});
const node = (id: string, type: Node['type'], config: Record<string, unknown> = {}): Node => ({
  id,
  type,
  config,
});
const data = (from: string, out: string, to: string, input: string, extra: Record<string, unknown> = {}): Edge => ({
  kind: 'data',
  from: [from, out],
  to: [to, input],
  ...extra,
});

test('公开输入、文本模板与结果展示组成可运行的基础流程', async () => {
  const graph: Graph = {
    nodes: [
      node('who', 'input', { name: '称呼', description: '要问候的人', order: 0 }),
      node('say', 'template', { template: '你好，{{称呼}}！' }),
      node('show', 'result'),
    ],
    edges: [data('who', 'value', 'say', '称呼'), data('say', 'text', 'show', 'text')],
  };
  validate(graph, describe);
  const form = runInputs(graph, describe);
  assert.deepEqual(
    form.map((f) => [f.key, f.type, f.required]),
    [['称呼', 'String', true]],
  );
  const prepared = prepareRun(graph, describe, {}, { 称呼: '甲' });
  assert.equal(prepared.graph.nodes[0].config.value, '甲');
  assert.equal(graph.nodes[0].config.value, undefined);
  const run = await createWorkflow({ handlers: describe }).start(prepared.graph, prepared.input);
  assert.equal(run.status, 'completed');
  assert.equal(run.root.slots.show.input?.text, '你好，甲！');
});

test('模板占位符支持可选输入并校验声明', () => {
  const ok: Graph = {
    nodes: [node('t', 'template', { template: 'A{{x}}B{{y?}}' })],
    edges: [],
  };
  assert.deepEqual(describe(ok.nodes[0]).ports(ok.nodes[0].config).inputs, {
    x: 'String',
    y: 'String?',
  });
  assert.throws(
    () => validate({ nodes: [node('t', 'template', { template: '{{x}}', inputs: {} })], edges: [] }, describe),
    /UNDECLARED_PORT x/,
  );
  assert.throws(() => validate({ nodes: [node('t', 'template', {})], edges: [] }, describe), /INVALID_TEMPLATE/);
});

test('分支按条件选择出口，合并不等待跳过的分支', async () => {
  const graph: Graph = {
    nodes: [
      node('pick', 'input', { name: '选择', defaultValue: 'yes' }),
      node('branch', 'branch', {
        inputs: { value: 'String' },
        cases: [{ name: 'yes', predicate: { op: 'eq', input: 'value', value: 'yes' } }],
        fallback: 'no',
      }),
      node('yes', 'result'),
      node('no', 'result'),
    ],
    edges: [
      data('pick', 'value', 'branch', 'value'),
      data('branch', 'value', 'yes', 'text', { case: 'yes' }),
      data('branch', 'value', 'no', 'text', { case: 'no' }),
    ],
  };
  validate(graph, describe);
  const prepared = prepareRun(graph, describe, {}, { 选择: 'yes' });
  const run = await createWorkflow({ handlers: describe }).start(prepared.graph, prepared.input);
  assert.equal(run.status, 'completed');
  assert.equal(run.root.slots.yes.status, 'completed');
  assert.equal(run.root.slots.no.status, 'skipped');
  assert.equal(run.root.slots.yes.input?.text, 'yes');
  assert.throws(
    () => validate({ nodes: [node('b', 'branch', { cases: [{ name: 'x' }] })], edges: [] }, describe),
    /INVALID_PREDICATE|INVALID_CONDITION_INPUT/,
  );
});

test('拼接、JSON 提取和合并传递值', async () => {
  const graph: Graph = {
    nodes: [
      node('a', 'text', { value: '甲' }),
      node('b', 'text', { value: '乙' }),
      node('join', 'concat', { inputs: { a: 'String', b: 'String' }, separator: '-' }),
      node('json', 'input', { name: '数据', inputType: 'JSON' }),
      node('get', 'extract', { path: 'a.b[0]' }),
      node('merge', 'merge', { inputs: { a: 'String?', b: 'JSON?' } }),
      node('show', 'result', { inputs: { text: 'String?', data: 'JSON?' } }),
    ],
    edges: [
      data('a', 'text', 'join', 'a'),
      data('b', 'text', 'join', 'b'),
      data('join', 'text', 'merge', 'a'),
      data('json', 'value', 'get', 'value'),
      data('get', 'value', 'merge', 'b'),
      data('merge', 'a', 'show', 'text'),
      data('merge', 'b', 'show', 'data'),
    ],
  };
  validate(graph, describe);
  const prepared = prepareRun(graph, describe, {}, { 数据: { a: { b: ['42'] } } });
  const run = await createWorkflow({ handlers: describe }).start(prepared.graph, prepared.input);
  assert.equal(run.status, 'completed');
  assert.equal(run.root.slots.join.output?.text, '甲-乙');
  assert.equal(run.root.slots.get.output?.value, '42');
  assert.equal(run.root.slots.get.output?.text, '42');
  assert.equal(run.root.slots.merge.output?.a, '甲-乙');
  assert.equal(run.root.slots.merge.output?.b, '42');
  assert.equal(run.root.slots.show.input?.text, '甲-乙');
  assert.equal(run.root.slots.show.input?.data, '42');
});

test('基础节点拒绝错误端口和无效配置', () => {
  const mismatch: Graph = {
    nodes: [node('t', 'text', { value: 'x' }), node('e', 'extract', { path: 'a' })],
    edges: [data('t', 'text', 'e', 'value')],
  };
  assert.throws(() => validate(mismatch, describe), /INVALID_PORT t\.text -> e\.value/);
  assert.throws(
    () => validate({ nodes: [node('e', 'extract', { path: 'a..b' })], edges: [] }, describe),
    /INVALID_PATH/,
  );
  assert.throws(
    () => validate({ nodes: [node('c', 'concat', { inputs: {} })], edges: [] }, describe),
    /EMPTY_INPUTS/,
  );
  assert.throws(
    () => validate({ nodes: [node('b', 'branch', { cases: [] })], edges: [] }, describe),
    /INVALID_CASES/,
  );
  assert.throws(
    () => validate({ nodes: [node('x', 'text', { value: 'x', script: 'bad' })], edges: [] }, describe),
    /FORBIDDEN_FIELD script|INVALID_FIELD script/,
  );
});
