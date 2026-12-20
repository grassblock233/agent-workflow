import assert from 'node:assert/strict';
import test from 'node:test';
import type { Graph, Node, NodeType, ProjectModule, Resource, Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import { describeProjectError } from '../src/projects/logic';
import { describeEditorError } from '../src/workflow/validation';
import {
  blankModuleValue,
  checkModuleEndpoints,
  copyModuleId,
  graphEndpoints,
  moduleGraphOf,
  modulePortChanges,
  modulePortsOf,
  resolveCallTarget,
  withProjectModuleTypes,
} from '../src/workflow/moduleLogic';
import { copyNodes, nodeTitle, pasteNodes, ports, validateTextLinks } from '../src/workflow/graph';

const catalog = (extra: Partial<NodeCatalog> = {}): NodeCatalog =>
  ({ nodes: [], operators: [], tools: [], ...extra }) as NodeCatalog;

const node = (id: string, type: string, config: Record<string, unknown> = {}) =>
  ({ id, type, config }) as unknown as Node;

test('模块校验区分入口、出口和端口不一致，画布报错使用中文', () => {
  const graph: Graph = { nodes: [], edges: [] };
  assert.throws(() => checkModuleEndpoints(graph), /缺少入口/);
  graph.nodes.push(node('s', 'start'));
  assert.throws(() => checkModuleEndpoints(graph), /缺少出口/);
  graph.nodes.push(node('e', 'end'), node('e2', 'end', { inputs: { task: 'String' } }));
  assert.throws(() => checkModuleEndpoints(graph), /模块中有 2 个出口/);
  assert.match(describeEditorError('SUBGRAPH_EXIT_SHAPE', graph), /出口的端口不一致/);
  assert.match(describeEditorError('INVALID_MODULE_GRAPH', graph), /模块图无效/);
  assert.match(describeEditorError('root MISSING_REQUIRED_INPUT e.task', graph), /出口.*task.*缺少输入/);
  assert.match(describeEditorError('root CYCLE s', graph), /循环/);
  assert.doesNotMatch(describeEditorError('UNEXPECTED_FAILURE', graph), /[A-Z]/);
});

test('文本模块的两个相同出口仍违反唯一出口约束', () => {
  const graph = blankModuleValue().graph!;
  graph.nodes.push({ ...graph.nodes.find((item) => item.type === 'end')!, id: 'second' });
  assert.throws(() => checkModuleEndpoints(graph), /模块中有 2 个出口/);
});

function workflowResource(
  id: string,
  version: number,
  inputs: Record<string, string>,
  outputs: Record<string, string>,
): Resource<Workflow> {
  return {
    id,
    version,
    value: {
      name: id + ' v' + version,
      graph: {
        nodes: [
          { id: 'start', type: 'start', config: { outputs: inputs } },
          { id: 'end', type: 'end', config: { inputs: outputs } },
        ],
        edges: [],
      },
    },
  };
}

function moduleResource(
  id: string,
  version: number,
  inputs: Record<string, string>,
  outputs: Record<string, string>,
  name = id,
): Resource<ProjectModule> {
  const workflow = workflowResource(id, version, inputs, outputs);
  return {
    id,
    version,
    value: { name, graph: workflow.value.graph },
  };
}

test('公开端点镜像 start.outputs / end.inputs，并拒绝不一致的多出口', () => {
  const local = catalog();
  const graph: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { a: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { x: 'String' } } },
    ],
    edges: [],
  };
  assert.deepEqual(graphEndpoints(graph), { inputs: { a: 'String' }, outputs: { x: 'String' } });
  assert.deepEqual(modulePortsOf({ graph }), { inputs: { a: 'String' }, outputs: { x: 'String' } });
  assert.equal(moduleGraphOf({ name: '旧模块' }), undefined);
  assert.deepEqual(modulePortsOf({ graph: { nodes: [], edges: [] } }), undefined);
  const mismatch: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: {} } },
      { id: 'end1', type: 'end', config: { inputs: { a: 'String' } } },
      { id: 'end2', type: 'end', config: { inputs: { a: 'Number' } } },
    ],
    edges: [],
  };
  assert.throws(() => graphEndpoints(mismatch), /SUBGRAPH_EXIT_SHAPE/);
  assert.equal(local.nodes.length, 0);
});

test('call 节点按目标工作流当前内容解析公开端口', () => {
  const types = catalog({
    projectWorkflows: [
      workflowResource('flow', 2, { a: 'String', b: 'Number' }, { x: 'String', y: 'JSON' }),
      workflowResource('other', 1, { c: 'Boolean' }, { z: 'Boolean' }),
    ],
  });
  assert.deepEqual(ports(node('c', 'call', { workflowId: 'flow' }), types), {
    inputs: { a: 'String', b: 'Number' },
    outputs: { x: 'String', y: 'JSON' },
  });
  assert.deepEqual(ports(node('c', 'call', { workflowId: 'flow', version: 1 }), types), {
    inputs: { a: 'String', b: 'Number' },
    outputs: { x: 'String', y: 'JSON' },
  });
  assert.deepEqual(ports(node('c', 'call', { workflowId: 'flow', version: 99 }), types), {
    inputs: { a: 'String', b: 'Number' },
    outputs: { x: 'String', y: 'JSON' },
  });
  assert.deepEqual(ports(node('c', 'call', { workflowId: 'missing' }), types), {
    inputs: {},
    outputs: {},
  });
  const target = resolveCallTarget({ workflowId: 'flow', version: 1 }, types.projectWorkflows);
  assert.equal(target.resource?.version, 2);
  assert.equal(target.workflowName, 'flow v2');
  assert.equal(nodeTitle(node('c', 'call', { workflowId: 'flow' }), types), 'flow v2');
  assert.equal(nodeTitle(node('c', 'call', { workflowId: 'flow', version: 1 }), types), 'flow v2');
  assert.equal(
    nodeTitle({ ...node('c', 'call', { workflowId: 'flow', version: 1 }), label: '自定义调用' }, types),
    'flow v2',
  );
  assert.equal(
    nodeTitle({ ...node('c', 'call', { workflowId: 'missing' }), label: '自定义调用' }, types),
    '自定义调用',
  );
});

test('组合端口和标题从实例读取，源定义变更或删除不影响已有副本', () => {
  const graph = workflowResource('mod', 1, { a: 'String' }, { b: 'String' }).value.graph;
  const instance = {
    ...node('m', 'module', { kind: 'composite', sourceId: 'mod', graph }),
    label: '我的副本',
  };
  for (const projectModules of [[], [moduleResource('mod', 2, { c: 'String' }, { d: 'String' })]]) {
    const types = catalog({ projectModules });
    assert.deepEqual(ports(instance, types), { inputs: { a: 'String' }, outputs: { b: 'String' } });
    assert.equal(nodeTitle(instance, types), '我的副本');
  }
});

test('工程模块注入节点目录时替换同名内置模块并跳过无图旧模块', () => {
  const builtin: NodeType[] = [
    {
      type: 'module',
      name: 'mod',
      title: '旧内置模块',
      version: 1,
      inputs: { old: 'String' },
      outputs: { old: 'String' },
    },
    {
      type: 'module',
      name: 'keep',
      title: '保留内置',
      version: 1,
      inputs: {},
      outputs: {},
    },
  ];
  const result = withProjectModuleTypes(builtin, [
    moduleResource('mod', 1, { a: 'String' }, { x: 'String' }, '模块一'),
    moduleResource('mod', 2, { b: 'Number' }, { y: 'JSON' }, '模块二'),
    { id: 'broken', version: 1, value: { name: '无图' } },
  ]);
  assert.equal(result.filter((item) => item.name === 'mod').length, 1);
  const injected = result.find((item) => item.name === 'mod')!;
  assert.equal(injected.title, '模块二');
  assert.equal(injected.version, 2);
  assert.deepEqual(injected.inputs, { b: 'Number' });
  assert.deepEqual(injected.outputs, { y: 'JSON' });
  assert.deepEqual(injected.form, {});
  assert.deepEqual(injected.defaults, { projectModule: true });
  assert.ok(result.some((item) => item.name === 'keep'));
  assert.ok(!result.some((item) => item.name === 'broken'));
});

test('空白模块带有效入口出口与默认 task 端口', () => {
  const value = blankModuleValue(' 新模块 ', ' 说明 ');
  assert.equal(value.name, '新模块');
  assert.equal(value.description, '说明');
  assert.deepEqual(graphEndpoints(value.graph), {
    inputs: { task: 'String' },
    outputs: { task: 'String' },
  });
  assert.ok(moduleGraphOf(value));
  assert.doesNotThrow(() => validateTextLinks(value.graph!, catalog()));
  assert.equal(copyModuleId('m', ['m', 'm-copy']), 'm-copy-2');
});

test('模块端口变化摘要列出增删改，并保留递归路径错误详情', () => {
  const before: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { keep: 'String', removed: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { result: 'String', changed: 'String' } } },
    ],
    edges: [],
  };
  const after: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { keep: 'String', added: 'Number' } } },
      { id: 'end', type: 'end', config: { inputs: { result: 'Boolean', changed: 'String' } } },
    ],
    edges: [],
  };
  const changes = modulePortChanges(before, after);
  assert.ok(changes.some((item) => /输入端口“removed”.*已移除/.test(item)));
  assert.ok(changes.some((item) => /输入端口“added”.*新增/.test(item)));
  assert.ok(changes.some((item) => /输出端口“result”.*String.*Boolean/.test(item)));
  assert.deepEqual(modulePortChanges(before, before), []);
  assert.match(
    describeProjectError(new Error('WORKFLOW_RECURSION A (a) -> B (b)'), 'library'),
    /A \(a\) -> B \(b\)/,
  );
  assert.match(
    describeProjectError(new Error('VERSION_UNAVAILABLE module/mod@9'), 'library'),
    /module\/mod@9/,
  );
  assert.match(describeProjectError(new Error('INVALID_MODULE_GRAPH'), 'library'), /模块图无效/);
});

test('复制节点时只保留选区内部的记忆授权', () => {
  const graph: Graph = {
    nodes: [
      { id: 'pool', type: 'memory', config: { name: '记忆池 1' } },
      { id: 'agent', type: 'agent', config: { definition: { name: 'Agent', systemPrompt: '处理任务' } } },
    ],
    edges: [{ kind: 'memory', from: ['pool', 'readwrite'], to: ['agent', 'memory'] }],
  };
  const positions = { pool: { x: 0, y: 0 }, agent: { x: 200, y: 0 } };
  const draft = { name: '共享记忆', graph: structuredClone(graph) };
  const partial = copyNodes(draft, [], ['agent'], positions);
  assert.deepEqual(partial.graph.edges, []);
  const selection = copyNodes(draft, [], ['pool', 'agent'], positions);
  const [pool, agent] = pasteNodes(draft, [], selection, 20);
  assert.equal(draft.graph.nodes.find(({ id }) => id === pool)?.config.name, '记忆池 2');
  assert.deepEqual(draft.graph.edges[1], {
    kind: 'memory',
    from: [pool, 'readwrite'],
    to: [agent, 'memory'],
  });
});
