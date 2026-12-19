import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ProjectTemplates, TEMPLATE_FORMAT } from '@weave/projects';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave templates '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, value: unknown) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    return path;
  };
  return { root, write };
}

function graph(nodes: number) {
  return {
    nodes: Array.from({ length: nodes }, (_, index) => ({
      id: `n${index + 1}`,
      type: index === 0 ? 'start' : 'end',
      config: {},
    })),
    edges: [],
  };
}

const agent = (name: string, systemPrompt = '提示') => ({ name, systemPrompt, tools: ['read_file'] });
const workflow = (name: string, nodes: number) => ({ name, graph: graph(nodes) });

function writeAlpha(write: (file: string, value: unknown) => string) {
  write('projects/alpha.json', {
    format: TEMPLATE_FORMAT,
    id: 'alpha',
    name: '  Alpha 工程  ',
    description: '综合模板',
    version: 2,
    defaultWorkflow: 'flat',
    prerequisites: ['model', 'credential', 42, null, 'git'],
    handoffs: [
      { from: 'inline-flow', output: 'result', to: 'flow-dir', input: 'task' },
      { from: 'x', output: 'y' },
      null,
      'bad',
      { from: 'a', output: 7, to: 'b', input: 'in' },
      { from: 'flow-dir', output: 'out', to: 'flat', input: 'in', extra: 'ignored' },
    ],
    agents: [
      { id: 'inline', value: { name: '内联角色', systemPrompt: '内联提示', tools: [] } },
      { id: 'analyst', ref: 'analyst' },
      { id: 'external', ref: 'external.json' },
      { id: 'unnamed', ref: 'unnamed' },
      { id: 'inline-unnamed', value: { systemPrompt: '无名字内联' } },
      { id: 'both', value: { name: '内联优先', systemPrompt: '优先' }, ref: 'not-there' },
      { id: 'inline', value: { name: '重复角色', systemPrompt: '不应出现' } },
      { id: 7, value: { name: '非法 ID', systemPrompt: 'x' } },
      null,
      'bad',
      { id: 'array-value', value: [] },
    ],
    workflows: [
      { id: 'inline-flow', value: { name: '内联流程', graph: graph(3) } },
      { id: 'flow-dir', ref: 'flow-dir' },
      { id: 'flat', ref: 'flat.json' },
      { id: 'nested', ref: 'workflows/nested/nested.json' },
      { id: 'both', value: { name: '内联优先流程', graph: graph(1) }, ref: 'not-there' },
      { id: 'no-name', value: { graph: graph(2) } },
      { id: 'no-graph', value: { name: '无图流程' } },
      { id: 'inline-flow', value: { name: '重复流程', graph: graph(9) } },
      { id: 8, value: { name: '非法流程', graph: graph(1) } },
      null,
      { id: 'array-value', value: [] },
    ],
  });
  write('agents/analyst.json', agent('分析者', '分析指令'));
  write('agents/external.json', { name: '外部角色', systemPrompt: '外部指令' });
  write('agents/unnamed.json', { systemPrompt: '无名字引用' });
  write('workflows/flow-dir/workflow.json', workflow('目录流程', 2));
  write('workflows/flat.json', workflow('扁平流程', 4));
  write('workflows/nested/nested.json', workflow('层级流程', 5));
}

test('模板加载：内联与引用角色/工作流、handoff/prerequisites、list 摘要与 get', (t) => {
  const { root, write } = setup(t);
  writeAlpha(write);
  const templates = new ProjectTemplates(root);

  assert.deepEqual(templates.list(), [
    {
      id: 'alpha',
      name: 'Alpha 工程',
      description: '综合模板',
      workflows: [
        { id: 'inline-flow', name: '内联流程', nodes: 3 },
        { id: 'flow-dir', name: '目录流程', nodes: 2 },
        { id: 'flat', name: '扁平流程', nodes: 4 },
        { id: 'nested', name: '层级流程', nodes: 5 },
        { id: 'both', name: '内联优先流程', nodes: 1 },
        { id: 'no-name', name: 'no-name', nodes: 2 },
        { id: 'no-graph', name: '无图流程', nodes: 0 },
      ],
      agents: [
        { id: 'inline', name: '内联角色' },
        { id: 'analyst', name: '分析者' },
        { id: 'external', name: '外部角色' },
        { id: 'unnamed', name: 'unnamed' },
        { id: 'inline-unnamed', name: 'inline-unnamed' },
        { id: 'both', name: '内联优先' },
      ],
      prerequisites: ['model', 'credential', 'git'],
      defaultWorkflow: 'flat',
    },
  ]);

  const alpha = templates.get('alpha');
  assert.ok(alpha);
  assert.equal(alpha.id, 'alpha');
  assert.equal(alpha.name, 'Alpha 工程');
  assert.equal(alpha.description, '综合模板');
  assert.equal(alpha.version, 2);
  assert.equal(alpha.defaultWorkflow, 'flat');
  assert.deepEqual(alpha.prerequisites, ['model', 'credential', 'git']);
  assert.deepEqual(alpha.handoffs, [
    { from: 'inline-flow', output: 'result', to: 'flow-dir', input: 'task' },
    { from: 'flow-dir', output: 'out', to: 'flat', input: 'in' },
  ]);
  assert.deepEqual(alpha.agents, [
    { id: 'inline', value: { name: '内联角色', systemPrompt: '内联提示', tools: [] } },
    { id: 'analyst', value: { name: '分析者', systemPrompt: '分析指令', tools: ['read_file'] } },
    { id: 'external', value: { name: '外部角色', systemPrompt: '外部指令' } },
    { id: 'unnamed', value: { name: 'unnamed', systemPrompt: '无名字引用' } },
    { id: 'inline-unnamed', value: { name: 'inline-unnamed', systemPrompt: '无名字内联' } },
    { id: 'both', value: { name: '内联优先', systemPrompt: '优先' } },
  ]);
  assert.deepEqual(alpha.workflows, [
    { id: 'inline-flow', value: { name: '内联流程', graph: graph(3) } },
    { id: 'flow-dir', value: { name: '目录流程', graph: graph(2) } },
    { id: 'flat', value: { name: '扁平流程', graph: graph(4) } },
    { id: 'nested', value: { name: '层级流程', graph: graph(5) } },
    { id: 'both', value: { name: '内联优先流程', graph: graph(1) } },
    { id: 'no-name', value: { name: 'no-name', graph: graph(2) } },
    { id: 'no-graph', value: { name: '无图流程' } },
  ]);
  assert.equal(templates.get('missing'), undefined);
});

test('模板元数据缺省与默认工作流回退', (t) => {
  const { root, write } = setup(t);
  write('projects/beta.json', { format: TEMPLATE_FORMAT, id: 'beta' });
  write('projects/gamma.json', {
    format: TEMPLATE_FORMAT,
    id: 'gamma',
    name: '   ',
    description: 7,
    version: '3',
    defaultWorkflow: '',
    prerequisites: 'model',
    handoffs: {},
    workflows: [
      { id: 'zeta', value: { name: '', graph: graph(1) } },
      { id: 'alpha', value: { name: '甲', graph: graph(2) } },
    ],
  });
  write('projects/delta.json', {
    format: TEMPLATE_FORMAT,
    id: 'delta',
    name: '增量',
    version: 0,
    defaultWorkflow: 5,
    workflows: [
      { id: 'first', value: { name: '第一', graph: graph(1) } },
      { id: 'second', value: { name: '第二', graph: graph(2) } },
    ],
  });
  const templates = new ProjectTemplates(root);
  const listed = templates.list();
  assert.deepEqual(
    listed.map((row) => row.id),
    ['beta', 'delta', 'gamma'],
  );
  assert.deepEqual(listed[0], {
    id: 'beta',
    name: 'beta',
    description: '',
    workflows: [],
    agents: [],
    prerequisites: [],
    defaultWorkflow: '',
  });
  assert.deepEqual(listed[1], {
    id: 'delta',
    name: '增量',
    description: '',
    workflows: [
      { id: 'first', name: '第一', nodes: 1 },
      { id: 'second', name: '第二', nodes: 2 },
    ],
    agents: [],
    prerequisites: [],
    defaultWorkflow: 'first',
  });
  assert.deepEqual(listed[2], {
    id: 'gamma',
    name: 'gamma',
    description: '',
    workflows: [
      { id: 'zeta', name: 'zeta', nodes: 1 },
      { id: 'alpha', name: '甲', nodes: 2 },
    ],
    agents: [],
    prerequisites: [],
    defaultWorkflow: 'zeta',
  });

  const beta = templates.get('beta');
  assert.ok(beta);
  assert.equal(beta.name, 'beta');
  assert.equal(beta.description, '');
  assert.equal(beta.version, 1);
  assert.equal(beta.defaultWorkflow, '');
  assert.deepEqual(beta.workflows, []);
  assert.deepEqual(beta.agents, []);
  assert.deepEqual(beta.prerequisites, []);
  assert.deepEqual(beta.handoffs, []);

  const gamma = templates.get('gamma');
  assert.ok(gamma);
  assert.equal(gamma.name, 'gamma');
  assert.equal(gamma.description, '');
  assert.equal(gamma.version, 1);
  assert.equal(gamma.defaultWorkflow, 'zeta');
  assert.equal(gamma.workflows[0].value.name, 'zeta');
  assert.deepEqual(gamma.prerequisites, []);
  assert.deepEqual(gamma.handoffs, []);

  const delta = templates.get('delta');
  assert.ok(delta);
  assert.equal(delta.version, 1);
  assert.equal(delta.defaultWorkflow, 'first');

  // 未配置模板根目录或目录缺失时返回空列表。
  assert.deepEqual(new ProjectTemplates().list(), []);
  assert.equal(new ProjectTemplates().get('beta'), undefined);
  assert.deepEqual(new ProjectTemplates(join(root, 'missing')).list(), []);
  assert.equal(new ProjectTemplates(join(root, 'missing')).get('beta'), undefined);
});

test('非法模板文件、损坏引用与损坏条目被跳过，其余模板仍可加载', (t) => {
  const { root, write } = setup(t);
  write('projects/good.json', {
    format: TEMPLATE_FORMAT,
    id: 'good',
    name: '正常',
    workflows: [{ id: 'flow', value: workflow('流程', 1) }],
  });
  write('projects/partial.json', {
    format: TEMPLATE_FORMAT,
    id: 'partial',
    name: '部分',
    agents: [
      { id: 'bad-shape', ref: 'array-agent' },
      { id: 'ok', value: { name: '好角色', systemPrompt: 'x' } },
      { id: 7, value: { name: '非法', systemPrompt: 'x' } },
    ],
    workflows: [
      { id: 'ok-flow', value: workflow('好流程', 2) },
      { id: 9, value: workflow('非法流程', 1) },
      { id: 'array-value', value: [] },
    ],
  });
  write('agents/array-agent.json', []);
  write('projects/wrong-format.json', {
    format: 'weave.project-template/0',
    id: 'wrong-format',
  });
  write('projects/broken.json', '{not json');
  write('projects/array.json', []);
  write('projects/no-id.json', { format: TEMPLATE_FORMAT, name: '缺 ID' });
  write('projects/numeric-id.json', { format: TEMPLATE_FORMAT, id: 7, name: '数字 ID' });
  write('projects/unsafe-id.json', { format: TEMPLATE_FORMAT, id: '../escape', name: '逃逸 ID' });
  write('projects/bad-agent-id.json', {
    format: TEMPLATE_FORMAT,
    id: 'bad-agent-id',
    agents: [{ id: '../escape', value: { name: 'x', systemPrompt: 'y' } }],
  });
  write('projects/missing-ref.json', {
    format: TEMPLATE_FORMAT,
    id: 'missing-ref',
    agents: [{ id: 'ok', ref: 'not-there' }],
  });
  write('projects/broken-workflow-ref.json', {
    format: TEMPLATE_FORMAT,
    id: 'broken-workflow-ref',
    workflows: [{ id: 'flow', ref: 'broken-workflow' }],
  });
  write('workflows/broken-workflow/workflow.json', '{bad');
  write('projects/.hidden.json', { format: TEMPLATE_FORMAT, id: 'hidden' });
  write('projects/notes.txt', 'ignored');

  const templates = new ProjectTemplates(root);
  assert.deepEqual(
    templates.list().map((row) => row.id),
    ['good', 'partial'],
  );
  for (const id of [
    'wrong-format',
    'broken',
    'array',
    'no-id',
    'numeric-id',
    'unsafe-id',
    'bad-agent-id',
    'missing-ref',
    'broken-workflow-ref',
    'hidden',
  ])
    assert.equal(templates.get(id), undefined);

  const good = templates.get('good');
  assert.ok(good);
  assert.deepEqual(good.workflows, [{ id: 'flow', value: workflow('流程', 1) }]);
  const partial = templates.get('partial');
  assert.ok(partial);
  assert.deepEqual(partial.agents, [{ id: 'ok', value: { name: '好角色', systemPrompt: 'x' } }]);
  assert.deepEqual(partial.workflows, [{ id: 'ok-flow', value: workflow('好流程', 2) }]);
});

test('重复 ID：模板内角色/工作流先出现者胜；重复模板文件当前两者都加载', (t) => {
  const { root, write } = setup(t);
  write('projects/dup-a.json', {
    format: TEMPLATE_FORMAT,
    id: 'dup',
    name: '先加载',
    agents: [
      { id: 'same', value: { name: '先出现的角色', systemPrompt: 'first' } },
      { id: 'same', value: { name: '后出现的角色', systemPrompt: 'second' } },
    ],
    workflows: [
      { id: 'same-flow', value: { name: '先出现的流程', graph: graph(1) } },
      { id: 'same-flow', value: { name: '后出现的流程', graph: graph(2) } },
    ],
  });
  write('projects/dup-b.json', {
    format: TEMPLATE_FORMAT,
    id: 'dup',
    name: '后加载',
    agents: [{ id: 'only-b', value: { name: '乙角色', systemPrompt: 'b' } }],
    workflows: [{ id: 'only-b-flow', value: { name: '乙流程', graph: graph(3) } }],
  });
  const templates = new ProjectTemplates(root);
  const listed = templates.list();
  // 当前实现不按模板 ID 去重：不同文件同 ID 两条都进入列表，get 取文件名排序先加载者。
  assert.deepEqual(
    listed.map((row) => [row.id, row.name]),
    [
      ['dup', '先加载'],
      ['dup', '后加载'],
    ],
  );
  assert.deepEqual(listed[0].agents, [{ id: 'same', name: '先出现的角色' }]);
  assert.deepEqual(listed[0].workflows, [{ id: 'same-flow', name: '先出现的流程', nodes: 1 }]);

  const first = templates.get('dup');
  assert.ok(first);
  assert.equal(first.name, '先加载');
  assert.deepEqual(first.agents, [
    { id: 'same', value: { name: '先出现的角色', systemPrompt: 'first' } },
  ]);
  assert.deepEqual(first.workflows, [
    { id: 'same-flow', value: { name: '先出现的流程', graph: graph(1) } },
  ]);
});

test('legacy：按版本读取自包含旧快照，不进入当前模板列表', (t) => {
  const { root, write } = setup(t);
  write('projects/alpha.json', {
    format: TEMPLATE_FORMAT,
    id: 'alpha',
    name: 'Alpha 工程',
    version: 2,
    agents: [{ id: 'role', ref: 'role' }],
    workflows: [{ id: 'flow', ref: 'flow' }],
  });
  write('agents/role.json', agent('新角色', '新提示'));
  write('workflows/flow/workflow.json', workflow('新流程', 1));
  write('projects/legacy/1/projects/alpha.json', {
    format: TEMPLATE_FORMAT,
    id: 'alpha',
    name: 'Alpha 工程',
    version: 1,
    agents: [{ id: 'role', ref: 'role' }],
    workflows: [{ id: 'flow', ref: 'flow' }],
  });
  write('projects/legacy/1/agents/role.json', agent('旧角色', '旧提示'));
  write('projects/legacy/1/workflows/flow/workflow.json', workflow('旧流程', 2));

  const templates = new ProjectTemplates(root);
  assert.deepEqual(
    templates.list().map((row) => row.id),
    ['alpha'],
  );
  const legacy = templates.legacy('alpha', 1);
  assert.ok(legacy);
  assert.equal(legacy.version, 1);
  assert.deepEqual(legacy.agents, [{ id: 'role', value: agent('旧角色', '旧提示') }]);
  assert.deepEqual(legacy.workflows, [{ id: 'flow', value: workflow('旧流程', 2) }]);
  assert.equal(templates.legacy('alpha', 2), undefined);
  assert.equal(templates.legacy('missing', 1), undefined);
  assert.equal(templates.legacy('alpha', 0), undefined);
});
