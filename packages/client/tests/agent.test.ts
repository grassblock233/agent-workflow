import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentDefinition, Node } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import {
  AGENT_TOOL_GROUPS,
  agentFormErrors,
  agentToForm,
  blankAgentForm,
  formToAgent,
  toggleToolGroup,
  toolGroupState,
  ungroupedTools,
} from '../src/library/agentLogic';
import { nodeTitle, ports } from '../src/workflow/graph';
import { copyPart, installPart, connectedDraft, partsFor, placeParts, skillKey } from '../src/library/agentAssembly';

test('接入副本只替换对应工具组或绑定，保留其他节点的后续修改', () => {
  const base: AgentDefinition = {
    name: '审查', systemPrompt: '核对', tools: ['read_file', 'write_file'],
    skills: [{ source: 'project', id: 'review', mode: 'auto' }],
  };
  const form = agentToForm(base);
  const tool = copyPart('create', form, base);
  const skill = copyPart(skillKey(base.skills![0]), form, base);
  const changed = { ...form, systemPrompt: '新的要求', tools: ['grep'] };
  const installed = installPart(changed, base, tool);
  assert.deepEqual(installed.form.tools, ['grep', 'write_file']);
  assert.equal(installed.form.systemPrompt, '新的要求');
  const result = installPart(installed.form, { ...base, skills: [] }, skill);
  assert.deepEqual(result.base.skills, base.skills);
  assert.deepEqual(result.form, installed.form);
});

test('角色画布按节点身份恢复布局，新增节点避开已保存位置', () => {
  const base = { name: '审查', systemPrompt: '核对', tools: ['read_file', 'create_file'] };
  const parts = partsFor(agentToForm(base), base, '');
  const saved = { role: { x: 0, y: -150 }, removed: { x: 42, y: 0 } };
  const layout = placeParts(parts, saved);
  assert.deepEqual(layout.role, saved.role);
  assert.notDeepEqual(layout.prompt, saved.role);
  assert.equal(layout.removed, undefined);
  assert.deepEqual(placeParts([...parts].reverse(), layout), layout);
});

test('角色画布只投影接入项，保留未归组工具和高级字段，重连可还原草稿', () => {
  const base: AgentDefinition = {
    name: '审查', systemPrompt: '核对', model: 'local', agentManage: true,
    tools: ['grep', 'extra'], optionalTools: ['other'], temperature: 0.4,
    skills: [{ source: 'project', id: 'review', mode: 'auto' }, { source: 'global', id: 'review', mode: 'manual' }],
    mcp: [{ serverId: 'docs', tools: ['list'] }],
  };
  const form = agentToForm(base);
  const parts = partsFor(form, base, 'local');
  assert.equal(new Set(parts.map(p => p.id)).size, parts.length);
  const off = new Set(['model', 'manage', 'search', skillKey(base.skills![0]), 'mcp:docs']);
  const active = connectedDraft(form, base, off);
  assert.deepEqual(formToAgent(active.form, active.base), {
    name: '审查', systemPrompt: '核对', agentManage: false, tools: ['extra'],
    optionalTools: ['other'], temperature: 0.4, skills: [base.skills![1]], mcp: [],
  });
  off.add('prompt');
  assert.ok(agentFormErrors(connectedDraft(form, base, off).form).length);
  const restored = connectedDraft(form, base, new Set());
  assert.deepEqual(formToAgent(restored.form, restored.base), base);
});

test('普通 Agent 的端口属于实例，替换或移除角色不改变接线', () => {
  const n: Node = {
    id: 'a',
    type: 'agent',
    config: { mode: 'normal', template: 'reviewer', inputs: [{ id: 'body', label: '材料' }] },
  };
  const types: NodeCatalog = {
    nodes: [],
    operators: [],
    tools: [],
    agents: [{ id: 'reviewer', version: 1, value: { name: '审查员', systemPrompt: '审查' } }],
  };
  const shape = { inputs: { body: 'String' }, outputs: { text: 'String' } };
  assert.equal(nodeTitle(n, types), '审查员');
  assert.deepEqual(ports(n, types), shape);
  assert.deepEqual(ports(n, { ...types, agents: [] }), shape);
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
});

test('角色表单保留可选工具、能力与管理开关，端口只在画布配置', () => {
  const base: AgentDefinition = {
    name: '分析员',
    systemPrompt: '分析',
    agentManage: true,
    optionalTools: ['grep'],
    tools: ['read_file'],
  };
  const form = agentToForm(base);
  assert.deepEqual(formToAgent(form, base), base);
  const legacy = { ...base, maxSteps: 10 };
  assert.deepEqual(formToAgent(agentToForm(legacy), legacy), base);
  assert.ok(!('inputs' in form) && !('outputs' in form) && !('graphEdit' in form));
  assert.deepEqual(agentFormErrors(form), []);
  assert.ok(agentFormErrors(blankAgentForm()).length);
});
