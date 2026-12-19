import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createWorkflow, textHandlers } from '@weave/workflow';
import { prepareTextGraph, type TextGraph, type TextBindings } from '@weave/workflow/graph';

const fixture = (): TextGraph =>
  JSON.parse(readFileSync(new URL('./fixtures/text.json', import.meta.url), 'utf8'));
const engine = createWorkflow({ handlers: textHandlers(), concurrency: 1 });
const port = (id: string) => ({ id, label: id, required: true });
const data = (id: string, from: [string, string], to: [string, string]) => ({
  id,
  kind: 'data' as const,
  from,
  to,
});

test('A02 本地原文扇出，拼接按声明顺序，缺失的可选输出省略', async () => {
  for (const value of ['', '  ', '\uFEFF中文\r\n\n~~~json\n{"key":"$&"}\n~~~']) {
    const source = fixture();
    source.nodes[0].config.value = value;
    source.nodes.push({
      id: 'join',
      type: 'concat',
      config: { inputs: [port('2'), port('1')], separator: '/' },
    });
    source.nodes[3].config.inputs = [port('result'), { ...port('missing'), required: false }];
    source.edges.splice(
      2,
      1,
      data('c', ['format', 'text'], ['join', '2']),
      data('d', ['local', 'value'], ['join', '1']),
      data('e', ['join', 'text'], ['out', 'result']),
    );
    const { graph, input } = prepareTextGraph(source);
    assert.deepEqual((await engine.start(graph, input)).root.output, {
      result: '默认|' + value + '/' + value,
    });
  }
  const source = fixture();
  source.nodes[0].config.value = {};
  assert.throws(() => prepareTextGraph(source), /local.*INVALID_INPUT/);
});

test('A03 草稿可缺线，嵌套图严格检查来源、身份和端点', () => {
  const child = fixture();
  const outer: TextGraph = {
    nodes: [
      { id: 'nested', type: 'module', config: { kind: 'composite', graph: child } },
      { id: 'end', type: 'end', config: { inputs: [] } },
    ],
    edges: [{ id: 'done', kind: 'control', from: 'nested', to: 'end' }],
  };
  const edge = child.edges.pop()!;
  prepareTextGraph(outer, {}, 'draft');
  assert.throws(() => prepareTextGraph(outer), /root\/nested MISSING_REQUIRED_INPUT out.result/);
  child.edges.push(edge, edge);
  assert.throws(() => prepareTextGraph(outer), /nested INVALID_EDGE c/);
  child.edges.pop();
  child.edges.push({ ...edge, id: 'other' });
  assert.throws(() => prepareTextGraph(outer), /nested MULTIPLE_SOURCES/);
  child.edges.pop();
  child.edges.push(data('bad', ['nested', 'result'], ['out', 'result']));
  assert.throws(() => prepareTextGraph(outer), /nested INVALID_EDGE/);
  child.edges.pop();
  child.nodes.push(child.nodes[0]);
  assert.throws(() => prepareTextGraph(outer), /nested\/local INVALID_NODE/);
});

test('A04 A06 兄弟调用独立，默认值只补缺失，调用栈拒绝递归', async () => {
  const child = fixture();
  const bindings = { workflows: new Map([['format', child]]) };
  const source: TextGraph = {
    nodes: [
      { id: 'empty', type: 'input', config: { value: '' } },
      ...['a', 'b'].map((id) => ({ id, type: 'call' as const, config: { workflowId: 'format' } })),
      { id: 'out', type: 'end', config: { inputs: [port('one'), port('two')] } },
    ],
    edges: [
      data('a', ['empty', 'value'], ['a', 'title']),
      data('b', ['a', 'result'], ['out', 'one']),
      data('c', ['b', 'result'], ['out', 'two']),
    ],
  };
  const { graph, input } = prepareTextGraph(source, bindings);
  child.nodes[0].config.value = 'changed';
  const { root } = await engine.start(graph, input);
  assert.deepEqual(root.output, { one: '|正文', two: '默认|正文' });
  assert.notEqual(root.slots.a.child!.id, root.slots.b.child!.id);
  child.nodes[1].config.outputs = [port('title')];
  assert.throws(() => prepareTextGraph(child), /in MISSING_REQUIRED_INPUT title/);
  assert.throws(() => prepareTextGraph(source, bindings), /MISSING_REQUIRED_INPUT b.title/);
  child.nodes.push({ id: 'again', type: 'call', config: { workflowId: 'format' } });
  assert.throws(() => prepareTextGraph(source, bindings), /root\/a\/again RECURSIVE_CALL/);
});

test('工具参数转换在宿主调用前完成，拒绝错误类型和未登记工具', async () => {
  const bindings: TextBindings = {
    tools: new Map([
      [
        'echo',
        {
          flag: { type: 'boolean' },
          count: { type: 'number' },
          options: { type: 'json', accepts: Array.isArray },
          name: { type: 'string' },
        },
      ],
    ]),
  };
  const source: TextGraph = {
    nodes: [
      { id: 'n', type: 'input', config: { value: '1.25' } },
      { id: 'flag', type: 'input', config: { value: 'false' } },
      { id: 'opts', type: 'input', config: { value: '[]' } },
      {
        id: 'echo',
        type: 'tool',
        config: {
          name: 'echo',
          params: {
            flag: { source: 'edge' },
            count: { source: 'edge' },
            options: { source: 'edge' },
            name: { source: 'literal', value: '' },
          },
        },
      },
      { id: 'end', type: 'end', config: { inputs: [port('result')] } },
    ],
    edges: [
      data('1', ['n', 'value'], ['echo', 'count']),
      data('2', ['flag', 'value'], ['echo', 'flag']),
      data('3', ['opts', 'value'], ['echo', 'options']),
      data('4', ['echo', 'text'], ['end', 'result']),
    ],
  };
  assert.throws(() => prepareTextGraph(source), /UNKNOWN_TOOL/);
  let calls = 0;
  const runtime = createWorkflow({
    handlers: textHandlers(bindings, async (_, args) => {
      calls++;
      assert.deepEqual(args, { flag: false, count: 1.25, options: [], name: '' });
      return 'ok';
    }),
  });
  const start = () => {
    const { graph, input } = prepareTextGraph(source, bindings);
    return runtime.start(graph, input);
  };
  assert.deepEqual((await start()).root.output, { result: 'ok' });
  for (const [idx, value] of [
    [0, '1x'],
    [0, '1e999'],
    [1, '1'],
    [2, '{}'],
  ] as const) {
    const node = source.nodes[idx];
    const old = node.config.value;
    node.config.value = value;
    assert.match((await start()).reason!, /echo\..* INVALID_PARAMETER/);
    node.config.value = old;
  }
  assert.equal(calls, 1);
});

test('内联实例只读自身定义，恢复时使用冻结的图和默认值', async () => {
  const child = fixture();
  const source: TextGraph = {
    nodes: [
      { id: 'copy', type: 'module', config: { kind: 'composite', sourceId: 'unused', graph: child } },
      { id: 'out', type: 'end', config: { inputs: [port('result')] } },
    ],
    edges: [data('x', ['copy', 'result'], ['out', 'result'])],
  };
  const { graph, input } = prepareTextGraph(source);
  const edge = child.edges[0];
  if (edge.kind === 'data') edge.to[1] = 'deleted';
  const first = createWorkflow({ handlers: textHandlers(), stopping: () => true });
  const run = await first.start(graph, input);
  const restored = engine.restore(JSON.parse(JSON.stringify(run)));
  assert.deepEqual((await engine.pump(restored)).root.output, { result: '默认|正文' });
});

test('草稿拒绝伪造内部节点、重复端口和非字符串默认值', () => {
  const source = fixture();
  for (const outputs of [
    [port('x'), port('x')],
    [{ ...port('x'), default: null }],
    [{ ...port('x'), type: 'JSON' }],
  ]) {
    source.nodes[1].config.outputs = outputs;
    assert.throws(() => prepareTextGraph(source, {}, 'draft'), /in INVALID_/);
  }
  const invalid = fixture();
  Object.assign(invalid.nodes[0], { type: 'subgraph', config: { graph: fixture() } });
  assert.throws(() => prepareTextGraph(invalid, {}, 'draft'), /UNSUPPORTED_TEXT_NODE/);
});
