import type { Ports, Shape } from '@weave/core/public';
import type {
  AgentContextAccess,
  AgentContextDefinition,
  AgentDefinition,
  AgentInputDefinition,
  AgentOutputDefinition,
  AgentOutputKind,
} from '../api/library';

export const AGENT_INPUT_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: 'String', label: 'String · 文本' },
  { value: 'Number', label: 'Number · 数字' },
  { value: 'Boolean', label: 'Boolean · 布尔' },
  { value: 'JSON', label: 'JSON · 结构化数据' },
  { value: 'File', label: 'File · 文件路径' },
  { value: 'Directory', label: 'Directory · 目录路径' },
];

export const AGENT_OUTPUT_KIND_OPTIONS: { value: AgentOutputKind; label: string }[] = [
  { value: 'reply', label: 'reply · 回复文本' },
  { value: 'text', label: 'text · 文本' },
  { value: 'json', label: 'json · JSON 数据' },
  { value: 'files', label: 'files · 文件清单' },
  { value: 'plan', label: 'plan · 任务计划' },
  { value: 'worktree', label: 'worktree · 工作树' },
];

const outputKindValues = new Set<string>(AGENT_OUTPUT_KIND_OPTIONS.map((item) => item.value));
const fieldTypeValues = new Set<string>(AGENT_INPUT_TYPE_OPTIONS.map((item) => item.value));
const portNamePattern = /^[\p{L}\p{N}_:.-]+$/u;
const reservedPortNames = new Set(Object.getOwnPropertyNames(Object.prototype));

function portNameProblem(name: string): string | undefined {
  if (!portNamePattern.test(name) || reservedPortNames.has(name))
    return '只能包含字母、数字、下划线、冒号、点和连字符，且不能是保留字';
  return undefined;
}

export const AGENT_CONTEXT_ACCESS_OPTIONS: { value: AgentContextAccess; label: string }[] = [
  { value: 'read', label: '只读' },
  { value: 'write', label: '只写' },
  { value: 'readwrite', label: '读写' },
];

export type AgentToolGroup = {
  id: string;
  label: string;
  description: string;
  tools: string[];
};

/** UI tool groups mirror the tool names stored in AgentDefinition.tools. */
export const AGENT_TOOL_GROUPS: AgentToolGroup[] = [
  {
    id: 'read',
    label: '读取文件',
    description: 'read_file：读取已授权工作区中的文件内容。',
    tools: ['read_file'],
  },
  {
    id: 'search',
    label: '搜索文件',
    description: 'glob、grep：按文件名或内容搜索工作区。',
    tools: ['glob', 'grep'],
  },
  {
    id: 'create',
    label: '创建文件',
    description: 'write_file：创建新文件。',
    tools: ['write_file'],
  },
  {
    id: 'patch',
    label: '修改文件',
    description: 'apply_patch：按补丁修改已有文件。',
    tools: ['apply_patch'],
  },
  {
    id: 'shell',
    label: 'Shell 命令',
    description: 'shell、shell_stop：执行终端命令，并可停止后台命令。',
    tools: ['shell', 'shell_stop'],
  },
  {
    id: 'ask',
    label: '用户提问',
    description: 'ask_user：需要用户决定时发起提问。',
    tools: ['ask_user'],
  },
];

const groupedToolNames = new Set(AGENT_TOOL_GROUPS.flatMap((group) => group.tools));

/** Resource ports are connection-only and cannot be filled with literal constants. */
export const RESOURCE_PORT_TYPES = new Set([
  'Context',
  'ContextRead',
  'ContextWrite',
  'ContextReadWrite',
  'Model',
  'Tool',
  'Agent',
  'Subgraph',
  'GitWorktree',
]);

export function portBaseType(type: unknown): string {
  return String(type ?? 'String').replace(/\?$/, '');
}

export function isResourcePortType(type: unknown): boolean {
  return RESOURCE_PORT_TYPES.has(portBaseType(type));
}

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

export type AgentInputFormRow = {
  key: string;
  name: string;
  type: string;
  required: boolean;
  description: string;
  /** Number/JSON/text values are edited as strings; Boolean is a checkbox value. */
  defaultValue: string | boolean | undefined;
};

export type AgentOutputFormRow = {
  key: string;
  name: string;
  type: string;
  required: boolean;
  kind: string;
  description: string;
};

export type AgentContextFormRow = {
  key: string;
  name: string;
  access: AgentContextAccess;
  description: string;
};

export type AgentForm = {
  name: string;
  description: string;
  model: string;
  maxSteps: string;
  systemPrompt: string;
  agentManage: boolean;
  graphEdit: boolean;
  tools: string[];
  inputs: AgentInputFormRow[];
  outputs: AgentOutputFormRow[];
  contexts: AgentContextFormRow[];
};

export function nextRowKey(rows: { key: string }[], prefix: string): string {
  const used = new Set(rows.map((row) => row.key));
  let index = rows.length + 1;
  while (used.has(prefix + '-' + index)) index++;
  return prefix + '-' + index;
}

export function newInputRow(key: string): AgentInputFormRow {
  return { key, name: '', type: 'String', required: true, description: '', defaultValue: undefined };
}

export function newOutputRow(key: string): AgentOutputFormRow {
  return { key, name: '', type: 'String', required: true, kind: '', description: '' };
}

export function newContextRow(key: string): AgentContextFormRow {
  return { key, name: '', access: 'read', description: '' };
}

export function blankAgentForm(): AgentForm {
  return {
    name: '新 Agent',
    description: '',
    model: '',
    maxSteps: '',
    systemPrompt: '',
    agentManage: false,
    graphEdit: false,
    tools: [],
    inputs: [],
    outputs: [],
    contexts: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isKnownOutputKind(value: unknown): value is AgentOutputKind {
  return typeof value === 'string' && outputKindValues.has(value);
}

export function formatAgentDefaultValue(type: string, value: unknown): string | boolean | undefined {
  if (value === undefined) return undefined;
  const base = portBaseType(type);
  if (base === 'Boolean') return value === true || value === 'true';
  if (base === 'Number') {
    if (typeof value === 'number' || typeof value === 'string') return String(value);
    return JSON.stringify(value);
  }
  if (base === 'JSON' || !['String', 'File', 'Directory'].includes(base)) {
    return JSON.stringify(value, null, 2) ?? String(value);
  }
  return typeof value === 'string' ? value : String(value);
}

export function parseAgentDefaultValue(type: string, raw: string | boolean | undefined): unknown {
  const base = portBaseType(type);
  if (raw === undefined) return undefined;
  if (base === 'Boolean') {
    if (typeof raw === 'boolean') return raw;
    if (raw === '') return undefined;
    return raw === 'true';
  }
  if (typeof raw === 'boolean') return undefined;
  if (raw === '') return undefined;
  if (raw.trim() === '' && !['String', 'File', 'Directory'].includes(base)) return undefined;
  if (base === 'Number') {
    const number = Number(raw);
    if (!Number.isFinite(number)) throw Error('默认值需要是数字');
    return number;
  }
  if (base === 'JSON' || !['String', 'File', 'Directory'].includes(base)) {
    try {
      return JSON.parse(raw);
    } catch {
      throw Error('默认值需要是合法 JSON');
    }
  }
  return raw;
}

export function agentToForm(definition: AgentDefinition): AgentForm {
  const source = definition as unknown as Record<string, unknown>;
  const inputs: unknown[] = Array.isArray(source.inputs) ? source.inputs : [];
  const outputs: unknown[] = Array.isArray(source.outputs) ? source.outputs : [];
  const contexts: unknown[] = Array.isArray(source.contexts) ? source.contexts : [];
  return {
    name: typeof source.name === 'string' ? source.name : '',
    description: typeof source.description === 'string' ? source.description : '',
    model: typeof source.model === 'string' ? source.model : '',
    maxSteps:
      typeof source.maxSteps === 'number' && Number.isFinite(source.maxSteps)
        ? String(source.maxSteps)
        : '',
    systemPrompt: typeof source.systemPrompt === 'string' ? source.systemPrompt : '',
    agentManage: source.agentManage === true,
    graphEdit: source.graphEdit === true,
    tools: Array.isArray(source.tools)
      ? source.tools.filter((name): name is string => typeof name === 'string')
      : [],
    inputs: inputs.map((row, index) => {
      const item = isRecord(row) ? row : {};
      const type = typeof item.type === 'string' && item.type ? item.type : 'String';
      return {
        key: 'input-' + (index + 1),
        name: typeof item.name === 'string' ? item.name : '',
        type,
        required: item.required !== false,
        description: typeof item.description === 'string' ? item.description : '',
        defaultValue: formatAgentDefaultValue(type, item.defaultValue),
      };
    }),
    outputs: outputs.map((row, index) => {
      const item = isRecord(row) ? row : {};
      return {
        key: 'output-' + (index + 1),
        name: typeof item.name === 'string' ? item.name : '',
        type: typeof item.type === 'string' && item.type ? item.type : 'String',
        required: item.required !== false,
        kind: isKnownOutputKind(item.kind) ? item.kind : '',
        description: typeof item.description === 'string' ? item.description : '',
      };
    }),
    contexts: contexts.map((row, index) => {
      const item = isRecord(row) ? row : {};
      const access =
        item.access === 'write' || item.access === 'readwrite' ? item.access : ('read' as const);
      return {
        key: 'context-' + (index + 1),
        name: typeof item.name === 'string' ? item.name : '',
        access,
        description: typeof item.description === 'string' ? item.description : '',
      };
    }),
  };
}

function baseRow<T extends Record<string, unknown>>(rows: unknown, name: string): Partial<T> {
  if (!Array.isArray(rows)) return {};
  const match = rows.find((row) => isRecord(row) && row.name === name);
  return isRecord(match) ? (structuredClone(match) as Partial<T>) : {};
}

/**
 * Apply the structured form over the last applied definition. Unknown fields (at the
 * top level and on individual rows) are preserved for the advanced JSON editor.
 */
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
  if (form.graphEdit || base.graphEdit !== undefined) next.graphEdit = form.graphEdit;
  else delete next.graphEdit;

  const inputs: AgentInputDefinition[] = [];
  for (const row of form.inputs) {
    const name = row.name.trim();
    const item = baseRow<AgentInputDefinition>(base.inputs, name) as AgentInputDefinition;
    item.name = name;
    item.type = row.type || 'String';
    item.required = row.required;
    if (row.description.trim()) item.description = row.description;
    else delete item.description;
    const defaultValue = parseAgentDefaultValue(row.type, row.defaultValue);
    if (defaultValue !== undefined) item.defaultValue = defaultValue;
    else delete item.defaultValue;
    inputs.push(item);
  }
  if (inputs.length) next.inputs = inputs;
  else delete next.inputs;

  const outputs: AgentOutputDefinition[] = [];
  for (const row of form.outputs) {
    const name = row.name.trim();
    const item = baseRow<AgentOutputDefinition>(base.outputs, name) as AgentOutputDefinition;
    item.name = name;
    item.type = row.type || 'String';
    item.required = row.required;
    if (row.kind && isKnownOutputKind(row.kind)) item.kind = row.kind;
    else delete item.kind;
    if (row.description.trim()) item.description = row.description;
    else delete item.description;
    outputs.push(item);
  }
  if (outputs.length) next.outputs = outputs;
  else delete next.outputs;

  const contexts: AgentContextDefinition[] = [];
  for (const row of form.contexts) {
    const name = row.name.trim();
    const item = baseRow<AgentContextDefinition>(base.contexts, name) as AgentContextDefinition;
    item.name = name;
    item.access = row.access;
    if (row.description.trim()) item.description = row.description;
    else delete item.description;
    contexts.push(item);
  }
  if (contexts.length) next.contexts = contexts;
  else delete next.contexts;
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
  const inputNames = new Set<string>();
  form.inputs.forEach((row, index) => {
    const name = row.name.trim();
    const label = name ? `输入“${name}”` : `第 ${index + 1} 个输入`;
    if (!name) errors.push(`第 ${index + 1} 个输入缺少名称。`);
    else if (inputNames.has(name)) errors.push(`输入名称“${name}”重复。`);
    else {
      const problem = portNameProblem(name);
      if (problem) errors.push(`输入名称“${name}”${problem}。`);
    }
    if (name) inputNames.add(name);
    if (!row.type.trim()) errors.push(`${label}缺少类型。`);
    else if (!fieldTypeValues.has(row.type.trim()))
      errors.push(`${label}的类型无效，请选择 String、Number、Boolean、JSON、File 或 Directory。`);
    try {
      parseAgentDefaultValue(row.type, row.defaultValue);
    } catch (error) {
      errors.push(`${label}的${(error as Error).message}。`);
    }
  });
  const outputNames = new Set<string>();
  form.outputs.forEach((row, index) => {
    const name = row.name.trim();
    const label = name ? `输出“${name}”` : `第 ${index + 1} 个输出`;
    if (!name) errors.push(`第 ${index + 1} 个输出缺少名称。`);
    else if (name === 'text') errors.push('输出名称 text 已被最终回复占用，请换一个名称。');
    else if (name === 'data') errors.push('输出名称 data 已被通用输出占用，请换一个名称。');
    else if (outputNames.has(name)) errors.push(`输出名称“${name}”重复。`);
    else {
      const problem = portNameProblem(name);
      if (problem) errors.push(`输出名称“${name}”${problem}。`);
    }
    if (name) outputNames.add(name);
    if (!row.type.trim()) errors.push(`${label}缺少类型。`);
    else if (!fieldTypeValues.has(row.type.trim()))
      errors.push(`${label}的类型无效，请选择 String、Number、Boolean、JSON、File 或 Directory。`);
    if (row.kind && !outputKindValues.has(row.kind)) errors.push(`${label}的输出种类无效。`);
  });
  const contextNames = new Set<string>();
  const contextTaken = new Set<string>(form.inputs.length ? inputNames : ['task']);
  form.contexts.forEach((row, index) => {
    const name = row.name.trim();
    const label = name ? `上下文“${name}”` : `第 ${index + 1} 个上下文`;
    if (!name) errors.push(`第 ${index + 1} 个上下文缺少名称。`);
    else if (contextNames.has(name)) errors.push(`上下文名称“${name}”重复。`);
    else if (contextTaken.has(name))
      errors.push(
        `上下文名称“${name}”与${inputNames.has(name) ? '输入' : '默认 task 输入'}同名，端口会冲突。`,
      );
    else {
      const problem = portNameProblem(name);
      if (problem) errors.push(`上下文名称“${name}”${problem}。`);
    }
    if (name) contextNames.add(name);
    if (name) contextTaken.add(name);
    if (!['read', 'write', 'readwrite'].includes(row.access)) errors.push(`${label}的访问权限无效。`);
  });
  return errors;
}

function agentInputOptional(input: AgentInputDefinition): boolean {
  return input.required === false || input.defaultValue !== undefined;
}

export function agentInputPorts(definition: AgentDefinition): Ports {
  const custom = Array.isArray(definition.inputs) ? definition.inputs : [];
  const rows = custom.length ? custom : [{ name: 'task', type: 'String' }];
  const ports: Ports = {};
  for (const row of rows) {
    const type = typeof row.type === 'string' && row.type ? row.type : 'String';
    ports[row.name] = type + (agentInputOptional(row) ? '?' : '');
  }
  for (const context of Array.isArray(definition.contexts) ? definition.contexts : []) {
    const access = context.access === 'read' ? 'read' : context.access === 'write' ? 'write' : 'readwrite';
    ports[context.name] =
      access === 'read' ? 'ContextRead?' : access === 'write' ? 'ContextWrite?' : 'ContextReadWrite?';
  }
  return ports;
}

export function agentOutputPorts(definition: AgentDefinition): Ports {
  const custom = Array.isArray(definition.outputs) ? definition.outputs : [];
  if (!custom.length) return { text: 'String', data: 'JSON' };
  const ports: Ports = { text: 'String' };
  for (const row of custom) {
    const type = typeof row.type === 'string' && row.type ? row.type : 'String';
    ports[row.name] = type + (row.required === false ? '?' : '');
  }
  return ports;
}

export function agentPortsFromDefinition(definition: AgentDefinition): Shape {
  return { inputs: agentInputPorts(definition), outputs: agentOutputPorts(definition) };
}

export type AgentResourceLike = { id: string; version: number; value: AgentDefinition };

/** Resolve the role definition referenced by an Agent node config (inline, template, pinned). */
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
  const rawVersion = config.version;
  if (rawVersion !== undefined && rawVersion !== null) {
    const version = Number(rawVersion);
    if (!Number.isFinite(version)) return undefined;
    return list.find((row) => row.version === version)?.value;
  }
  return list.reduce((latest, row) => (row.version > latest.version ? row : latest)).value;
}

export function agentPortsFromConfig(
  config: Record<string, unknown>,
  agents?: readonly AgentResourceLike[],
): Shape | undefined {
  const definition = resolveAgentDefinition(config, agents);
  return definition ? agentPortsFromDefinition(definition) : undefined;
}
