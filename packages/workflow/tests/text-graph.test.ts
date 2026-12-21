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

test('D03 D04 文本判断只发布命中分支，回边按节点范围恢复', async () => {
  const graph: TextGraph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'review', label: '审查', default: '默认' }] } },
      {
        id: 'judge',
        type: 'condition',
        config: {
          inputs: [{ id: 'review', label: '审查' }],
          predicate: { input: 'review', op: 'nonempty' },
          passThrough: 'review',
        },
      },
      { id: 'out', type: 'end', config: { inputs: [{ id: 'result', label: '结果' }] } },
    ],
    edges: [
      { id: 'a', kind: 'data', from: ['in', 'review'], to: ['judge', 'review'] },
      { id: 'b', kind: 'data', from: ['judge', 'yes'], to: ['out', 'result'] },
    ],
  };
  const prepared = prepareTextGraph(graph);
  const run = await createWorkflow({ handlers: textHandlers() }).start(prepared.graph, { review: '通过' });
  assert.equal(run.status, 'completed');
  assert.equal(run.root.output?.result, '通过');
});

test('D05 D06 D10 回边保留设计原文、只重跑体内工具，单轮许可恢复不重放判断', async () => {
  const source: TextGraph = {
    nodes: [
      { id: 'design', type: 'input', config: { value: '原始设计' } },
      {
        id: 'edit',
        type: 'tool',
        config: { name: 'revise', params: { design: { source: 'edge' }, feedback: { source: 'edge' } } },
      },
      {
        id: 'check',
        type: 'condition',
        config: { inputs: [port('review')], predicate: { op: 'eq', input: 'review', value: '通过' } },
      },
      { id: 'write', type: 'tool', config: { name: 'save', params: { content: { source: 'edge' } } } },
      { id: 'out', type: 'end', config: { inputs: [port('result')] } },
    ],
    edges: [
      data('design', ['design', 'value'], ['edit', 'design']),
      data('review', ['edit', 'text'], ['check', 'review']),
      { id: 'retry', kind: 'feedback', from: ['check', 'no'], to: ['edit', 'feedback'], limit: 0 },
      data('content', ['edit', 'text'], ['write', 'content']),
      { id: 'allow', kind: 'control', from: 'check', branch: 'yes', to: 'write' },
      data('receipt', ['write', 'text'], ['out', 'result']),
    ],
  };
  const bindings: TextBindings = {
    tools: new Map<string, Record<string, import('@weave/workflow').TextParameter>>([
      ['revise', { design: { type: 'string' }, feedback: { type: 'string', optional: true } }],
      ['save', { content: { type: 'string' } }],
    ]),
  };
  const { graph, input } = prepareTextGraph(source, bindings);
  const calls: unknown[] = [];
  const host = createWorkflow({
    handlers: textHandlers(bindings, async (name, args) => {
      calls.push(args);
      return name === 'save' ? '已写入' : calls.length === 3 ? '通过' : '退回' + calls.length;
    }),
  });
  const run = await host.start(graph, input);
  const writeId = run.root.slots.write.id;
  for (let i = 1; i <= 2; i++) {
    assert.equal(run.status, 'waiting');
    const id = run.root.slots.check.id;
    assert.equal(host.wake(run, id), true);
    assert.equal(host.wake(run, id), false);
    host.restore(run);
    await host.pump(run);
  }
  assert.equal(run.status, 'completed', run.reason);
  assert.equal(run.root.slots.write.id, writeId);
  assert.deepEqual(run.root.feedbackCounts, { check: 2 });
  assert.deepEqual(calls, [
    { design: '原始设计' },
    { design: '原始设计', feedback: '退回1' },
    { design: '原始设计', feedback: '退回2' },
    { content: '通过' },
  ]);
  source.edges = source.edges.filter((e) => e.id !== 'allow');
  assert.throws(() => prepareTextGraph(source, bindings), /INVALID_FEEDBACK/);
});

test('D03 D08 空串可被选中并合并，未命中分支跳过普通消费者', async () => {
  const source: TextGraph = {
    nodes: [
      { id: 'i', type: 'input', config: { value: '' } },
      {
        id: 'check',
        type: 'condition',
        config: { inputs: [port('v')], predicate: { op: 'exists', input: 'v' } },
      },
      { id: 'skip', type: 'template', config: { template: '{{v}}{{other}}' } },
      { id: 'merge', type: 'merge', config: { inputs: [port('a'), port('b')] } },
      { id: 'out', type: 'end', config: { inputs: [port('text')] } },
    ],
    edges: [
      data('v', ['i', 'value'], ['check', 'v']),
      data('other', ['i', 'value'], ['skip', 'other']),
      data('no', ['check', 'no'], ['skip', 'v']),
      data('yes', ['check', 'yes'], ['merge', 'a']),
      data('b', ['skip', 'text'], ['merge', 'b']),
      data('out', ['merge', 'text'], ['out', 'text']),
    ],
  };
  const { graph, input } = prepareTextGraph(source);
  const run = await engine.start(graph, input);
  assert.equal(run.status, 'completed', run.reason);
  assert.deepEqual(run.root.output, { text: '' });
  assert.equal(run.root.slots.skip.status, 'skipped');
});

test('同方向端口的显示名去空白和 NFC 规范化后唯一，注释不能建立依赖', () => {
  const graph:TextGraph = {
    nodes: [
      {id:'out', type:'end',config:{inputs:[{id:'a',label:' é '},{id:'b',label:'e\u0301'}]}},
      {id:'memo',type:'note',config:{text:'只供阅读'}},
    ],
    edges: [],
  };
  assert.throws(()=>prepareTextGraph(graph,{},'draft'),/INVALID_PORT b/);
  graph.nodes[0].config.inputs=[];
  graph.edges.push({kind:'control',id:'control',from:'memo',to:'out'});
  assert.throws(()=>prepareTextGraph(graph),/INVALID_NOTE_EDGE/);
});

test('记忆授权不能赋予判断或独立审查节点', () => {
  const graph:TextGraph = {
    nodes:[
      {id:'pool',type:'memory',config:{name:'材料'}},
      {id:'role',type:'agent',config:{}},
      {id:'out', type:'end',config:{inputs:[]}},
    ],
    edges:[{id:'access',kind:'memory',from:['pool','read'],to:['role','memory']}],
  };
  for(const stage of ['review','judge']){
    graph.nodes[1].config=stage==='judge'?
      {mode:'judge',question:'通过吗？',inputs:[port('x')],passThrough:'x'}:
      {mode:'normal',stage,template:'role',inputs:[]};
    assert.throws(()=>prepareTextGraph(graph,{},'draft'),/INVALID_MEMORY_EDGE/);
  }
});

test('C05 空文件路径允许先连接正文，但启动前必须通过路径校验', () => {
  const graph = fixture();
  graph.nodes.push({id:'save',type:'tool',config:{name:'write_file',params:{
    path:{source:'literal',value:''},content:{source:'edge'}
  }}});
  graph.edges.push(data('write',['local','value'],['save','content']));
  const bindings:TextBindings={tools:new Map([['write_file',{
    path:{type:'string',accepts:v=>v!==''},content:{type:'string'}
  }]])};
  assert.doesNotThrow(()=>prepareTextGraph(graph,bindings,'draft'));
  assert.throws(()=>prepareTextGraph(graph,bindings),/save.path INVALID_PARAMETER/);
});

test('常量原样输出固定文本，不解析占位符或接受非文本', async () => {
  const source: TextGraph = {
    nodes: [
      { id: 'fixed', type: 'constant', config: { value: '' } },
      { id: 'out', type: 'end', config: { inputs: [port('result')] } },
    ],
    edges: [data('c', ['fixed', 'value'], ['out', 'result'])],
  };
  for (const value of ['', '  {{name}}\r\n正文  ']) {
    source.nodes[0].config.value = value;
    const { graph, input } = prepareTextGraph(source);
    assert.deepEqual((await engine.start(graph, input)).root.output, { result: value });
  }
  source.nodes[0].config.value = 1;
  assert.throws(() => prepareTextGraph(source), /INVALID_INPUT/);
});

test('专用总结调用和代码汇总阶段不再是有效的文本图节点', () => {
  for (const config of [
    { mode: 'summary', ownerNodeId: 'lead', inputs: [port('review')] },
    { mode: 'normal', template: 'role', stage: 'integration', inputs: [port('results')] },
  ]) {
    const graph = fixture();
    graph.nodes.unshift({ id: 'obsolete', type: 'agent', config });
    assert.throws(() => prepareTextGraph(graph), /INVALID_FIELD|INVALID_STAGE/);
  }
});
