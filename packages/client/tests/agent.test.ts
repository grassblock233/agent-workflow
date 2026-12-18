import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentDefinition, Node, Resource } from '@weave/core/public';
import type { NodeCatalog } from '../src/api/index';
import {
  AGENT_TOOL_GROUPS,
  agentFormErrors,
  agentToForm,
  blankAgentForm,
  formatAgentDefaultValue,
  formToAgent,
  newContextRow,
  newInputRow,
  newOutputRow,
  parseAgentDefaultValue,
  toggleToolGroup,
  toolGroupState,
  ungroupedTools,
  type AgentForm,
} from '../src/library/agentLogic';
import { nodeTitle, ports } from '../src/workflow/graph';

const fallback = { inputs: { task: 'String' }, outputs: { text: 'String', data: 'JSON' } };

function catalog(agents: Resource<AgentDefinition>[] = []): NodeCatalog {
  return {
    nodes: [
      {
        type: 'agent',
        name: 'agent',
        title: 'Agent',
        version: 1,
        inputs: { task: 'String' },
        outputs: { text: 'String', data: 'JSON' },
      },
    ],
    operators: [],
    tools: [],
    agents,
  };
}

function agentNode(config: Record<string, unknown>): Node {
  return { id: 'agent-1', type: 'agent', config };
}

test('Agent 节点按定义推导端口：默认回退、自定义输入输出与上下文', () => {
  // Missing template or inline definition without ports keeps the legacy defaults.
  assert.deepEqual(ports(agentNode({ template: 'missing' }), catalog()), fallback);
  assert.deepEqual(
    ports(agentNode({ definition: { name: '临时角色', systemPrompt: '完成' } }), catalog()),
    fallback,
  );
  assert.deepEqual(
    ports(
      agentNode({
        definition: { name: '临时角色', systemPrompt: '完成', inputs: [], outputs: [] },
      }),
      catalog(),
    ),
    fallback,
  );
  // The execution (task-agent) branch keeps its dedicated ports.
  assert.deepEqual(ports(agentNode({ execution: true, template: 'reviewer' }), catalog()), {
    inputs: { work: 'JSON' },
    outputs: { submission: 'JSON' },
  });

  const definition: AgentDefinition = {
    name: '只读审查者',
    systemPrompt: '审查',
    inputs: [
      { name: 'task', type: 'String' },
      { name: 'diff', type: 'String', required: false },
      { name: 'budget', type: 'Number', defaultValue: 3 },
      { name: 'source', type: 'File' },
    ],
    outputs: [
      { name: 'verdict', type: 'JSON' },
      { name: 'note', type: 'String', required: false },
      { name: 'files', type: 'JSON', kind: 'files' },
    ],
    contexts: [{ name: 'project', access: 'read' }],
  };
  const shape = ports(
    agentNode({ template: 'reviewer' }),
    catalog([{ id: 'reviewer', version: 2, value: definition }]),
  );
  assert.deepEqual(shape, {
    inputs: {
      task: 'String',
      diff: 'String?',
      budget: 'Number?',
      source: 'File',
      project: 'ContextRead?',
    },
    outputs: {
      text: 'String',
      verdict: 'JSON',
      note: 'String?',
      files: 'JSON',
    },
  });
  assert.equal(nodeTitle(agentNode({ template: 'reviewer' }), catalog()), 'Agent');
  assert.equal(
    nodeTitle(
      agentNode({ template: 'reviewer' }),
      catalog([{ id: 'reviewer', version: 2, value: definition }]),
    ),
    '只读审查者',
  );
});

test('模板与固定版本解析：缺省取最新版本，缺失版本或模板回退默认端口', () => {
  const v1: AgentDefinition = {
    name: '审查者',
    systemPrompt: 'v1',
    inputs: [{ name: 'old', type: 'String' }],
    outputs: [{ name: 'result', type: 'String' }],
  };
  const v2: AgentDefinition = {
    name: '审查者',
    systemPrompt: 'v2',
    inputs: [{ name: 'latest', type: 'String' }],
    outputs: [{ name: 'verdict', type: 'JSON' }],
  };
  const agents: Resource<AgentDefinition>[] = [
    { id: 'reviewer', version: 1, value: v1 },
    { id: 'reviewer', version: 2, value: v2 },
  ];
  assert.deepEqual(ports(agentNode({ template: 'reviewer' }), catalog(agents)).inputs, {
    latest: 'String',
  });
  assert.deepEqual(ports(agentNode({ template: 'reviewer', version: 1 }), catalog(agents)), {
    inputs: { old: 'String' },
    outputs: { text: 'String', result: 'String' },
  });
  // A pinned version must not silently use another version.
  assert.deepEqual(ports(agentNode({ template: 'reviewer', version: 9 }), catalog(agents)), fallback);
  assert.deepEqual(ports(agentNode({ template: 'reviewer', version: 1 }), catalog([agents[1]])), fallback);
  // Inline definitions take precedence over a template reference.
  assert.deepEqual(
    ports(
      agentNode({
        template: 'reviewer',
        definition: { name: '内联', systemPrompt: 'x', inputs: [{ name: 'inline', type: 'String' }] },
      }),
      catalog(agents),
    ),
    { inputs: { inline: 'String' }, outputs: { text: 'String', data: 'JSON' } },
  );
});

test('工具组与 tools 映射，保留未归组工具并单独处理 agentManage', () => {
  const search = AGENT_TOOL_GROUPS.find((group) => group.id === 'search')!;
  const shell = AGENT_TOOL_GROUPS.find((group) => group.id === 'shell')!;
  assert.equal(toolGroupState([], search), 'none');
  assert.equal(toolGroupState(['glob'], search), 'partial');
  assert.equal(toolGroupState(['glob', 'grep'], search), 'all');
  assert.deepEqual(toggleToolGroup([], search, true), ['glob', 'grep']);
  assert.deepEqual(toggleToolGroup(['custom_tool'], search, true), ['custom_tool', 'glob', 'grep']);
  assert.deepEqual(toggleToolGroup(['read_file', 'glob', 'grep'], search, false), ['read_file']);
  assert.deepEqual(toggleToolGroup(['read_file'], search, false), ['read_file']);
  assert.deepEqual(toggleToolGroup([], shell, true), ['shell', 'shell_stop']);
  assert.deepEqual(ungroupedTools(['custom_tool', 'read_file', 'shell_stop']), ['custom_tool']);
  assert.ok(!AGENT_TOOL_GROUPS.some((group) => group.tools.includes('agentManage')));
});

test('定义与表单值转换：保留未知字段、optionalTools 与默认值类型', () => {
  const definition = {
    name: '只读审查者',
    description: '只读',
    systemPrompt: '审查',
    model: 'deepseek-flash',
    maxSteps: 12,
    tools: ['read_file', 'custom_tool'],
    optionalTools: ['glob'],
    agentManage: true,
    temperature: 0.2,
    tags: ['review'],
    futureField: { keep: true },
    inputs: [
      { name: 'task', type: 'String' },
      { name: 'count', type: 'Number', required: false },
      { name: 'ratio', type: 'Number', defaultValue: 0.5 },
      { name: 'strict', type: 'Boolean', defaultValue: false },
      { name: 'meta', type: 'JSON', defaultValue: { a: [1, 2] } },
      { name: 'source', type: 'File', defaultValue: '/tmp/input.txt' },
      { name: 'flag', type: 'Boolean', required: false, futureInputField: 'kept' },
    ],
    outputs: [
      { name: 'verdict', type: 'JSON', required: true, kind: 'json', description: '结论' },
      { name: 'report', type: 'File', required: false, kind: 'files' },
      { name: 'note', type: 'String', futureOutputField: 'kept' },
    ],
    contexts: [
      { name: 'project', access: 'readwrite', description: '项目上下文' },
      { name: 'scratch', access: 'write' },
    ],
  } as AgentDefinition & { futureField?: unknown };
  const form = agentToForm(definition);
  assert.equal(form.name, '只读审查者');
  assert.equal(form.maxSteps, '12');
  assert.equal(form.agentManage, true);
  assert.deepEqual(form.tools, ['read_file', 'custom_tool']);
  assert.equal(form.inputs[1].required, false);
  assert.equal(form.inputs[2].defaultValue, '0.5');
  assert.equal(form.inputs[3].defaultValue, false);
  assert.equal(form.inputs[4].defaultValue, JSON.stringify({ a: [1, 2] }, null, 2));
  assert.equal(form.inputs[5].defaultValue, '/tmp/input.txt');
  assert.equal(form.outputs[0].kind, 'json');
  assert.equal(form.outputs[1].required, false);
  assert.equal(form.outputs[2].kind, '');
  assert.equal(form.contexts[0].access, 'readwrite');
  assert.equal(form.contexts[1].access, 'write');
  assert.deepEqual(agentFormErrors(form), []);

  const roundtrip = formToAgent(form, definition);
  assert.equal(roundtrip.name, '只读审查者');
  assert.equal(roundtrip.maxSteps, 12);
  assert.deepEqual(roundtrip.tools, ['read_file', 'custom_tool']);
  assert.deepEqual(roundtrip.optionalTools, ['glob']);
  assert.equal(roundtrip.agentManage, true);
  assert.equal(roundtrip.temperature, 0.2);
  assert.deepEqual(roundtrip.tags, ['review']);
  assert.deepEqual((roundtrip as AgentDefinition & { futureField?: unknown }).futureField, {
    keep: true,
  });
  const inputs = roundtrip.inputs!;
  assert.deepEqual(inputs[2], { name: 'ratio', type: 'Number', required: true, defaultValue: 0.5 });
  assert.deepEqual(inputs[3], { name: 'strict', type: 'Boolean', required: true, defaultValue: false });
  assert.deepEqual(inputs[4].defaultValue, { a: [1, 2] });
  assert.equal(inputs[6].required, false);
  assert.equal((inputs[6] as { futureInputField?: string }).futureInputField, 'kept');
  const outputs = roundtrip.outputs!;
  assert.deepEqual(outputs[0], {
    name: 'verdict',
    type: 'JSON',
    required: true,
    kind: 'json',
    description: '结论',
  });
  assert.equal(outputs[1].required, false);
  assert.equal((outputs[2] as { futureOutputField?: string }).futureOutputField, 'kept');
  assert.deepEqual(roundtrip.contexts, [
    { name: 'project', access: 'readwrite', description: '项目上下文' },
    { name: 'scratch', access: 'write' },
  ]);

  // Clearing a default removes the field and makes the input required again.
  const cleared: AgentForm = {
    ...form,
    inputs: form.inputs.map((row) => (row.name === 'ratio' ? { ...row, defaultValue: undefined } : row)),
  };
  const withoutDefault = formToAgent(cleared, definition);
  assert.equal(withoutDefault.inputs![2].defaultValue, undefined);
  assert.equal(Object.hasOwn(withoutDefault.inputs![2], 'defaultValue'), false);
  assert.equal(withoutDefault.outputs![0].kind, 'json');

  // Removing all custom inputs/outputs falls back to default port behavior.
  const empty = formToAgent({ ...form, inputs: [], outputs: [], contexts: [] }, {
    name: '空',
    systemPrompt: 'x',
    futureField: 1,
  } as AgentDefinition);
  assert.equal('inputs' in empty, false);
  assert.equal('outputs' in empty, false);
  assert.equal('contexts' in empty, false);
  assert.equal((empty as AgentDefinition & { futureField?: number }).futureField, 1);
});

test('默认值按类型解析与格式化', () => {
  assert.equal(parseAgentDefaultValue('String', '文本'), '文本');
  assert.equal(parseAgentDefaultValue('Number', '4.5'), 4.5);
  assert.equal(parseAgentDefaultValue('Boolean', true), true);
  assert.equal(parseAgentDefaultValue('Boolean', 'false'), false);
  assert.equal(parseAgentDefaultValue('Boolean', ''), undefined);
  assert.deepEqual(parseAgentDefaultValue('JSON', '{"a":1}'), { a: 1 });
  assert.equal(parseAgentDefaultValue('String', ''), undefined);
  assert.equal(parseAgentDefaultValue('JSON', '  '), undefined);
  assert.throws(() => parseAgentDefaultValue('Number', 'abc'), /数字/);
  assert.throws(() => parseAgentDefaultValue('JSON', '{bad'), /JSON/);
  assert.equal(formatAgentDefaultValue('Boolean', false), false);
  assert.equal(formatAgentDefaultValue('Number', 4.5), '4.5');
  assert.equal(formatAgentDefaultValue('JSON', { a: 1 }), JSON.stringify({ a: 1 }, null, 2));
  assert.equal(formatAgentDefaultValue('String', undefined), undefined);
});

test('graphEdit 默认关闭，表单往返保留显式开关', () => {
  assert.equal(blankAgentForm().graphEdit, false);
  assert.equal(agentToForm({ name: '角色', systemPrompt: 'x' }).graphEdit, false);

  const enabled = { name: '角色', systemPrompt: 'x', graphEdit: true } as AgentDefinition;
  assert.equal(agentToForm(enabled).graphEdit, true);
  assert.equal(formToAgent(agentToForm(enabled), enabled).graphEdit, true);

  const disabled = { name: '角色', systemPrompt: 'x', graphEdit: false } as AgentDefinition;
  assert.equal(agentToForm(disabled).graphEdit, false);
  assert.equal(formToAgent(agentToForm(disabled), disabled).graphEdit, false);
  // Absent on both sides keeps the field out of the saved definition.
  assert.equal(
    Object.hasOwn(
      formToAgent(agentToForm({ name: '角色', systemPrompt: 'x' }), {
        name: '角色',
        systemPrompt: 'x',
      }),
      'graphEdit',
    ),
    false,
  );
  // Explicitly turning graphEdit off overrides a base definition that enabled it.
  assert.equal(
    formToAgent({ ...blankAgentForm(), name: '角色', systemPrompt: 'x', graphEdit: false }, enabled)
      .graphEdit,
    false,
  );
  // The advanced JSON editor keeps the field through the form roundtrip.
  const fromJson = formToAgent(agentToForm({ ...enabled, graphEdit: true }), {
    name: '角色',
    systemPrompt: 'x',
    futureField: 1,
  } as AgentDefinition);
  assert.equal(fromJson.graphEdit, true);
  assert.equal((fromJson as AgentDefinition & { futureField?: number }).futureField, 1);
});

test('表单校验：必填、重名、保留输出名、资源冲突、类型与默认值', () => {
  const valid = agentToForm({
    name: '审查',
    systemPrompt: '检查',
    inputs: [{ name: 'task', type: 'String' }],
    outputs: [{ name: 'verdict', type: 'JSON' }],
    contexts: [{ name: 'project', access: 'read' }],
  });
  assert.deepEqual(agentFormErrors(valid), []);

  const broken: AgentForm = {
    ...blankAgentForm(),
    name: '',
    inputs: [
      { ...newInputRow('input-1'), name: 'bad name!', type: 'String' },
      { ...newInputRow('input-2'), name: 'bad name!', type: 'Unknown' },
      { ...newInputRow('input-3'), name: 'meta', type: 'JSON', defaultValue: '{bad' },
      { ...newInputRow('input-4'), name: 'count', type: 'Number', defaultValue: 'many' },
    ],
    outputs: [
      { ...newOutputRow('output-1'), name: 'text' },
      { ...newOutputRow('output-2'), name: 'data' },
      { ...newOutputRow('output-3'), name: 'verdict', type: 'JSON', kind: 'unknown' },
    ],
    contexts: [{ ...newContextRow('context-1'), name: 'count' }],
    maxSteps: '0',
  };
  const errors = agentFormErrors(broken).join(' ');
  assert.match(errors, /请输入 Agent 名称/);
  assert.match(errors, /请输入系统提示词/);
  assert.match(errors, /最大步骤/);
  assert.match(errors, /输入名称“bad name!”/);
  assert.match(errors, /输入名称“bad name!”重复/);
  assert.match(errors, /类型无效/);
  assert.match(errors, /合法 JSON/);
  assert.match(errors, /默认值需要是数字/);
  assert.match(errors, /输出名称 text/);
  assert.match(errors, /输出名称 data/);
  assert.match(errors, /输出种类无效/);
  assert.match(errors, /上下文名称“count”与输入同名/);

  // With custom inputs, a context named task is allowed unless it duplicates an input.
  assert.deepEqual(
    agentFormErrors({
      ...agentToForm({
        name: '角色',
        systemPrompt: 'x',
        inputs: [{ name: 'prompt', type: 'String' }],
      }),
      contexts: [{ ...newContextRow('context-1'), name: 'task' }],
    }),
    [],
  );
  assert.match(
    agentFormErrors({
      ...valid,
      contexts: [
        { ...newContextRow('context-1'), name: 'project' },
        { ...newContextRow('context-2'), name: 'project' },
      ],
    }).join(' '),
    /上下文名称“project”重复/,
  );
  // Without custom inputs the default task port is taken, so a context cannot reuse it.
  assert.match(
    agentFormErrors({
      ...agentToForm({ name: '角色', systemPrompt: 'x' }),
      contexts: [{ ...newContextRow('context-1'), name: 'task' }],
    }).join(' '),
    /上下文名称“task”与默认 task 输入同名/,
  );
});
