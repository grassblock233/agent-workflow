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
    maxSteps: 10,
  };
  const form = agentToForm(base);
  assert.deepEqual(formToAgent(form, base), base);
  assert.ok(!('inputs' in form) && !('outputs' in form) && !('graphEdit' in form));
  assert.deepEqual(agentFormErrors(form), []);
  assert.ok(agentFormErrors({ ...form, maxSteps: '0' }).length);
  assert.ok(agentFormErrors(blankAgentForm()).length);
});
