import assert from 'node:assert/strict';
import test from 'node:test';
import type { Edge, Graph, Node, NodeType, ProjectModule, Resource, Workflow } from '@weave/core/public';
import type { NodeCatalog } from '../src/api/index';
import { describeProjectError } from '../src/projects/logic';
import {
  applyEncapsulation,
  buildModuleValue,
  encapsulationFormErrors,
  planEncapsulation,
  selectionNestedLayout,
  selectionProblem,
} from '../src/workflow/encapsulate';
import {
  blankModuleValue,
  copyModuleId,
  graphEndpoints,
  moduleGraphOf,
  modulePortChanges,
  modulePortsOf,
  resolveCallTarget,
  resolveProjectModuleTarget,
  withProjectModuleTypes,
} from '../src/workflow/moduleLogic';
import { copyNodes, nodeTitle, pasteNodes, ports } from '../src/workflow/graph';

const catalog = (extra: Partial<NodeCatalog> = {}): NodeCatalog =>
  ({ nodes: [], operators: [], tools: [], ...extra }) as NodeCatalog;

const node = (id: string, type: string, config: Record<string, unknown> = {}) =>
  ({ id, type, config }) as unknown as Node;

const data = (from: [string, string], to: [string, string]): Edge => ({
  kind: 'data',
  from,
  to,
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

const mergeGraph = (): Graph => ({
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    node('n1', 'merge', { inputs: { task: 'String' } }),
    node('n2', 'merge', { inputs: { task: 'String' } }),
    { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
  ],
  edges: [
    data(['in', 'task'], ['n1', 'task']),
    data(['n1', 'task'], ['n2', 'task']),
    data(['n2', 'task'], ['out', 'task']),
  ],
});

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

test('工程模块按固定版本解析端口，缺版本时仍可按最新或回退内置元数据', () => {
  const types = catalog({
    projectModules: [
      moduleResource('mod', 1, { a: 'String' }, { x: 'String' }, '模块一'),
      moduleResource('mod', 2, { a: 'String', b: 'Number' }, { x: 'String', y: 'JSON' }, '模块二'),
      { id: 'mod', version: 3, value: { name: '无图模块' } },
      {
        id: 'legacy',
        version: 1,
        value: {
          name: '旧模块',
          graph: { nodes: [{ id: 'start', type: 'start', config: { outputs: {} } }], edges: [] },
        },
      },
    ],
    nodes: [
      {
        type: 'module',
        name: 'builtin-only',
        title: '内置模块',
        version: 1,
        inputs: { input: 'String' },
        outputs: { output: 'String' },
      },
    ],
  });
  assert.deepEqual(ports(node('m', 'module', { name: 'mod', projectModule: true }), types), {
    inputs: { a: 'String', b: 'Number' },
    outputs: { x: 'String', y: 'JSON' },
  });
  assert.deepEqual(
    ports(node('m', 'module', { name: 'mod', implementation: 1, projectModule: true }), types),
    { inputs: { a: 'String' }, outputs: { x: 'String' } },
  );
  assert.deepEqual(
    ports(node('m', 'module', { name: 'mod', implementation: 99, projectModule: true }), types),
    { inputs: {}, outputs: {} },
  );
  assert.deepEqual(ports(node('m', 'module', { name: 'builtin-only' }), types), {
    inputs: { input: 'String' },
    outputs: { output: 'String' },
  });
  assert.deepEqual(ports(node('m', 'module', { name: 'legacy', projectModule: true }), types), {
    inputs: {},
    outputs: {},
  });
  const target = resolveProjectModuleTarget(
    { name: 'mod', implementation: 1, projectModule: true },
    types.projectModules,
  );
  assert.equal(target.resource?.version, 1);
  assert.equal(target.moduleName, '模块一');
  assert.equal(target.versions.join(','), '2,1');
  assert.equal(
    nodeTitle(node('m', 'module', { name: 'mod', implementation: 1, projectModule: true }), types),
    '模块一',
  );
  assert.equal(nodeTitle(node('m', 'module', { name: 'legacy', projectModule: true }), types), 'legacy');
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
  assert.equal(copyModuleId('m', ['m', 'm-copy']), 'm-copy-2');
});

test('封装规划区分内部连线与边界数据端口，并生成稳定端口名', () => {
  const types = catalog();
  const graph = mergeGraph();
  const plan = planEncapsulation(
    graph,
    ['n1', 'n2'],
    { n1: { x: 100, y: 100 }, n2: { x: 300, y: 160 } },
    types,
  );
  assert.equal(plan.canApply, true);
  assert.deepEqual(plan.internalEdgeIndices, [1]);
  assert.equal(plan.boundaryInputs.length, 1);
  assert.equal(plan.boundaryOutputs.length, 1);
  assert.deepEqual(plan.boundaryInputs[0].source, ['in', 'task']);
  assert.deepEqual(plan.boundaryInputs[0].target, ['n1', 'task']);
  assert.equal(plan.boundaryInputs[0].name, 'task');
  assert.equal(plan.boundaryOutputs[0].name, 'task');
  assert.equal(plan.boundaryOutputs[0].type, 'String');
  assert.deepEqual(plan.moduleNodePosition, { x: 100, y: 100 });
  assert.deepEqual(plan.positions.n2, { x: 300, y: 160 });
});

test('封装为模块生成内部图、公开端口、布局，并在一次快照中替换外层节点', () => {
  const types = catalog();
  const graph = mergeGraph();
  const plan = planEncapsulation(
    graph,
    ['n1', 'n2'],
    { n1: { x: 100, y: 100 }, n2: { x: 300, y: 160 } },
    types,
  );
  const built = buildModuleValue(plan, {
    name: ' 分析模块 ',
    description: ' 负责分析 ',
    inputNames: ['input'],
    outputNames: ['result'],
  });
  assert.equal(built.value.name, '分析模块');
  assert.equal(built.value.description, '负责分析');
  assert.deepEqual(graphEndpoints(built.value.graph), {
    inputs: { input: 'String' },
    outputs: { result: 'String' },
  });
  assert.deepEqual(
    built.graph.nodes.map((item) => item.type),
    ['start', 'merge', 'merge', 'end'],
  );
  assert.equal(built.graph.edges.length, 3);
  assert.equal(built.startId, 'module-start');
  assert.equal(built.endId, 'module-end');
  assert.deepEqual(built.layout['module-start'], { x: 40, y: 40 });
  assert.deepEqual(built.layout.n1, { x: 360, y: 40 });
  assert.deepEqual(built.layout.n2, { x: 560, y: 100 });
  assert.ok(built.layout['module-end'].x > built.layout.n2.x);

  const draft: Workflow = {
    name: '主流程',
    graph,
    layout: {
      in: { x: 0, y: 0 },
      n1: { x: 100, y: 100 },
      n2: { x: 300, y: 160 },
      out: { x: 900, y: 0 },
    },
  };
  const applied = applyEncapsulation(draft, [], plan, {
    moduleId: 'mod',
    version: 2,
    nodeId: 'mod-node',
    label: '分析模块',
    inputNames: ['input'],
    outputNames: ['result'],
  });
  assert.equal(applied.nodeId, 'mod-node');
  assert.deepEqual(
    applied.draft.graph.nodes.map((item) => item.id),
    ['in', 'mod-node', 'out'],
  );
  const moduleNode = applied.draft.graph.nodes[1];
  assert.equal(moduleNode.type, 'module');
  assert.equal(moduleNode.label, '分析模块');
  assert.deepEqual(moduleNode.config, {
    name: 'mod',
    implementation: 2,
    projectModule: true,
  });
  assert.deepEqual(applied.draft.graph.edges, [
    data(['in', 'task'], ['mod-node', 'input']),
    data(['mod-node', 'result'], ['out', 'task']),
  ]);
  assert.deepEqual(applied.draft.layout, {
    in: { x: 0, y: 0 },
    out: { x: 900, y: 0 },
    'mod-node': { x: 100, y: 100 },
  });
  assert.equal(draft.graph.nodes.length, 4);
  assert.equal(draft.graph.edges.length, 3);
});

test('封装时边界冲突端口自动加后缀，子图内部布局随节点进入模块', () => {
  const types = catalog();
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      node('n1', 'merge', { inputs: { task: 'String' } }),
      node('n2', 'merge', { inputs: { task: 'String' } }),
      { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
    ],
    edges: [data(['in', 'task'], ['n1', 'task']), data(['in', 'task'], ['n2', 'task'])],
  };
  const plan = planEncapsulation(graph, ['n1', 'n2'], { n1: { x: 0, y: 0 }, n2: { x: 0, y: 100 } }, types);
  assert.deepEqual(
    plan.boundaryInputs.map((item) => item.name),
    ['task', 'task_2'],
  );
  // n1 没有跨边界输出；n2 的输出也未接到外部，因此只有输入端口。
  assert.equal(plan.boundaryOutputs.length, 0);
  const built = buildModuleValue(plan, {
    name: '冲突',
    inputNames: ['left', 'right'],
    outputNames: [],
    nestedLayout: { 'n1/sub': { x: 1, y: 2 } },
  });
  assert.deepEqual(graphEndpoints(built.value.graph), {
    inputs: { left: 'String', right: 'String' },
    outputs: {},
  });
  assert.deepEqual(built.layout['n1/sub'], { x: 1, y: 2 });
  const nested = selectionNestedLayout(
    { name: 'draft', graph, layout: { 'n1/sub': { x: 1, y: 2 }, n2: { x: 0, y: 100 } } },
    [],
    ['n1'],
  );
  assert.deepEqual(nested, { 'n1/sub': { x: 1, y: 2 } });
});

test('跨边界控制边、反馈边与带条件输出边明确阻止封装', () => {
  const types = catalog();
  const base = mergeGraph();
  const withControl: Graph = {
    ...base,
    edges: [...base.edges, { kind: 'control', from: 'in', to: 'n1' }],
  };
  const controlPlan = planEncapsulation(
    withControl,
    ['n1', 'n2'],
    { n1: { x: 0, y: 0 }, n2: { x: 1, y: 0 } },
    types,
  );
  assert.equal(controlPlan.canApply, false);
  assert.ok(controlPlan.blockers.some((message) => /控制连线/.test(message)));
  assert.throws(
    () => buildModuleValue(controlPlan, { name: 'x', inputNames: [], outputNames: [] }),
    /控制连线/,
  );
  const conditional: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { value: 'Boolean' } } },
      { id: 'cond', type: 'condition', config: { inputs: { value: 'Boolean' } } },
      { id: 'out', type: 'end', config: { inputs: { result: 'Boolean' } } },
    ],
    edges: [
      data(['in', 'value'], ['cond', 'value']),
      { kind: 'data', from: ['cond', 'result'], to: ['out', 'result'], when: true },
    ],
  };
  const conditionalPlan = planEncapsulation(conditional, ['cond'], { cond: { x: 0, y: 0 } }, {
    nodes: [],
    operators: [],
    tools: [],
  } as NodeCatalog);
  assert.equal(conditionalPlan.canApply, false);
  assert.ok(conditionalPlan.blockers.some((message) => /条件/.test(message)));
});

test('开始/结束节点不能封装，端口名表单校验拒绝空值与重复', () => {
  const graph = mergeGraph();
  assert.match(selectionProblem(graph, ['in']) ?? '', /开始\/结束节点不能封装/);
  assert.match(selectionProblem(graph, []) ?? '', /请先选择/);
  assert.equal(selectionProblem(graph, ['n1']), undefined);
  const errors = encapsulationFormErrors('', ['x', 'x'], ['bad name']);
  assert.ok(errors.some((message) => /模块名称/.test(message)));
  assert.ok(errors.some((message) => /重复/.test(message)));
  assert.ok(errors.some((message) => /只能包含/.test(message)));
  assert.deepEqual(encapsulationFormErrors('m', ['a', 'b'], ['c']), []);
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

test('复制与封装只保留选区内部的记忆授权', () => {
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
  assert.deepEqual(draft.graph.edges[1], { kind: 'memory', from: [pool, 'readwrite'], to: [agent, 'memory'] });

  const split = planEncapsulation(graph, ['agent'], positions, catalog());
  assert.ok(split.blockers.some((reason) => reason.includes('记忆授权')));
  const complete = planEncapsulation(graph, ['pool', 'agent'], positions, catalog());
  const built = buildModuleValue(complete, { name: '双节点模块', inputNames: [], outputNames: [] });
  assert.deepEqual(built.value.graph?.edges, graph.edges);
});
