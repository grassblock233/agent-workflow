import { AGENT_TOOL_GROUPS, type AgentToolGroup } from './agentTools';
export { AGENT_TOOL_GROUPS, type AgentToolGroup };
import type { AgentDefinition } from '../api/library';
const groupedToolNames = new Set(AGENT_TOOL_GROUPS.flatMap((group) => group.tools));

export type AgentToolGroupState = 'none' | 'partial' | 'all';

export function toolGroupState(tools: string[] | undefined, group: AgentToolGroup): AgentToolGroupState {
  const current = new Set(Array.isArray(tools) ? tools : []);
  const present = group.tools.filter((name) => current.has(name)).length;
  if (!present) return 'none';
  return present === group.tools.length ? 'all' : 'partial';
}

export function toggleToolGroup(
  tools: string[] | undefined,
  group: AgentToolGroup,
  enabled: boolean,
): string[] {
  const current = Array.isArray(tools) ? [...tools] : [];
  const next = enabled
    ? [...current, ...group.tools.filter((name) => !current.includes(name))]
    : current.filter((name) => !group.tools.includes(name));
  return [...new Set(next)];
}

/** Existing tools that do not belong to any grouped capability; they must be preserved. */
export function ungroupedTools(tools: string[] | undefined): string[] {
  return (Array.isArray(tools) ? tools : []).filter((name) => !groupedToolNames.has(name));
}

export type AgentForm = {
  name: string;
  description: string;
  model: string;
  maxSteps: string;
  systemPrompt: string;
  agentManage: boolean;
  tools: string[];
};

export function blankAgentForm(): AgentForm {
  return {
    name: '新 Agent',
    description: '',
    model: '',
    maxSteps: '',
    systemPrompt: '',
    agentManage: false,
    tools: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function agentToForm(definition: AgentDefinition): AgentForm {
  const source = definition as unknown as Record<string, unknown>;
  return {
    name: typeof source.name === 'string' ? source.name : '',
    description: typeof source.description === 'string' ? source.description : '',
    model: typeof source.model === 'string' ? source.model : '',
    maxSteps:
      typeof source.maxSteps === 'number' && Number.isFinite(source.maxSteps) ? String(source.maxSteps) : '',
    systemPrompt: typeof source.systemPrompt === 'string' ? source.systemPrompt : '',
    agentManage: source.agentManage === true,
    tools: Array.isArray(source.tools)
      ? source.tools.filter((name): name is string => typeof name === 'string')
      : [],
  };
}

export function formToAgent(form: AgentForm, base: AgentDefinition): AgentDefinition {
  const next = structuredClone(base) as AgentDefinition;
  next.name = form.name.trim();
  if (form.description.trim()) next.description = form.description;
  else delete next.description;
  next.systemPrompt = form.systemPrompt;
  if (form.model.trim()) next.model = form.model.trim();
  else delete next.model;
  if (form.maxSteps.trim() === '') delete next.maxSteps;
  else next.maxSteps = Number(form.maxSteps);
  if (form.tools.length || base.tools !== undefined) next.tools = [...form.tools];
  else delete next.tools;
  if (form.agentManage || base.agentManage !== undefined) next.agentManage = form.agentManage;
  else delete next.agentManage;
  return next;
}

export function agentFormErrors(form: AgentForm): string[] {
  const errors: string[] = [];
  if (!form.name.trim()) errors.push('请输入 Agent 名称。');
  if (!form.systemPrompt.trim()) errors.push('请输入系统提示词。');
  if (form.maxSteps.trim() !== '') {
    const steps = Number(form.maxSteps);
    if (!Number.isSafeInteger(steps) || steps < 1) errors.push('最大步骤需要是大于 0 的整数，或留空。');
  }
  return errors;
}

export type AgentResourceLike = { id: string; version: number; value: AgentDefinition };

/**
 * Resolve the role definition referenced by an Agent node config (inline or template).
 * A legacy fixed-version field in old configs is ignored: nodes always use the current role
 * definition, matching the single-current-resource contract.
 */
export function resolveAgentDefinition(
  config: Record<string, unknown>,
  agents?: readonly AgentResourceLike[],
): AgentDefinition | undefined {
  const inline = config.definition;
  if (isRecord(inline)) return inline as AgentDefinition;
  const template = config.template;
  if (typeof template !== 'string' || !template) return undefined;
  const list = (agents ?? []).filter((row) => row && row.id === template && isRecord(row.value));
  if (!list.length) return undefined;
  return list.reduce((latest, row) => (row.version > latest.version ? row : latest)).value;
}
