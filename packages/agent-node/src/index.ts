import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assemblePrompt } from '@weave/system-prompt';
import {
  sourceOf,
  type Model,
  type Client,
  type Request,
  type Reply,
  type Message,
  type Progress,
} from '@weave/llm-api';
import {
  memory,
  task,
  accept,
  prepare,
  inject,
  budget,
  type Policy,
  type Memory,
  type Prepared,
  type Injection,
} from '@weave/context';
import {
  Registry,
  batch,
  choose,
  dispatch,
  ok,
  fail,
  schema,
  implement,
  type Batch,
  type Host,
  type Prompt,
  type Wait,
  type Finished,
} from '@weave/tool';
export type AgentInputField = {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
  defaultValue?: unknown;
};
export type AgentOutputField = {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
  kind?: 'reply' | 'text' | 'json' | 'files' | 'plan' | 'worktree';
};
export type AgentOutputs = { text: string; data?: unknown; [key: string]: unknown };
export type SkillMode = 'auto' | 'always' | 'manual';
export type SkillBinding = {
  id: string;
  source: string;
  mode: SkillMode;
  required?: boolean;
};
export type McpLoading = 'direct' | 'on-demand';
export type McpBinding = {
  serverId: string;
  tools: string[];
  loading?: McpLoading;
  required?: boolean;
};
export type AgentDefinition = {
  /** Project editor positions, keyed by the stable ID of each role component. */
  layout?: Record<string, { x: number; y: number }>;
  name: string;
  description?: string;
  tags?: string[];
  systemPrompt: string;
  model?: string;
  tools?: string[];
  optionalTools?: string[];
  /** Skills explicitly bound to this role. Missing means no skill access. */
  skills?: SkillBinding[];
  /** MCP tool selections bound to this role. Missing means no MCP access. */
  mcp?: McpBinding[];
  enableFinishTask?: boolean;
  maxOutput?: number;
  temperature?: number;
  context?: Policy;
  resultBudget?: number;
  parallel?: number;
  inputs?: AgentInputField[];
  outputs?: AgentOutputField[];
  agentManage?: boolean;
  graphEdit?: boolean;
};
export type AgentSource =
  | { type: 'temporary'; definition: AgentDefinition }
  | { type: 'template'; templateId: string; overrides?: Partial<AgentDefinition> };
export function resolveDefinition(
  source: AgentSource,
  catalog: Record<string, AgentDefinition>,
): AgentDefinition {
  if (source.type === 'temporary') return structuredClone(source.definition);
  if (!Object.hasOwn(catalog, source.templateId)) throw Error('UNKNOWN_AGENT_TEMPLATE');
  return structuredClone({ ...catalog[source.templateId], ...source.overrides });
}
export type Step = {
  requestId: string;
  kind: 'business' | 'summary';
  step?: number;
  retryOf?: string;
  maxOutput?: number;
  startedAt: string;
  endedAt?: string;
  firstEventMs?: number;
  firstTextTokenMs?: number;
  retries: Progress[];
  reply?: Reply;
  batch?: Batch;
  estimate?: Prepared['estimate'];
  promptSections?: string[];
  injections?: Injection[];
  compression?: Prepared['compression'];
  segment?: unknown;
  accepted?: boolean;
  /** Extra tool names bound for this step; omitted for legacy checkpoints. */
  toolNames?: string[];
};
type Control = { id: string; prompt: Prompt };
export type Decision = 'retry' | 'end' | { output: number };
export type Invocation = {
  finalizing?: boolean;
  id: string;
  input: string;
  steps: number;
  requests: Step[];
  status: 'running' | 'waiting' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'blocked';
  pending?: { requestId: string; request: Prepared };
  control?: Control;
  force?: boolean;
  exceeded?: boolean;
  retryOf?: string;
  retryOutput?: number;
  output?: { text: string; data?: unknown };
  reason?: string;
  completion?: 'natural' | 'explicit';
  commits: Record<string, { key: string; value: unknown }>;
};
export type Instance = {
  id: string;
  scope: string;
  definition: AgentDefinition;
  model: Model;
  memory: Memory;
  invocations: Invocation[];
  state: 'idle' | 'busy' | 'faulted' | 'disposed';
  injections: Injection[];
  /** Capability loader state persisted with the instance (loaded skills and MCP tools). */
  capabilities?: Record<string, unknown>;
};
export type Bindings = {
  requireFinalText?: boolean;
  recoverContext?: boolean;
  client: Client;
  tools: Registry;
  additionalTools?: string[];
  environment?: readonly string[];
  host?: Host;
  save?: () => void;
  stream?: boolean;
  decide?: (control: Control) => Decision | undefined;
  progress?: (event: Progress, step: Step) => void;
  afterRequest?: (step: Step) => void;
  beforeRequest?: () => void;
  beforePrepare?: () => void | Promise<void>;
  close?: () => Promise<boolean>;
  blocked?: () => string | undefined;
  /** Resolve additional tool names for one step; replaces additionalTools when present. */
  toolNames?: (agent: Instance, invocation: Invocation, step?: Step) => string[] | undefined;
};
const agentFieldTypes = ['String', 'Number', 'Boolean', 'JSON', 'File', 'Directory'] as const;
const outputKinds = ['reply', 'text', 'json', 'files', 'plan', 'worktree'] as const;
const portName = /^[\p{L}\p{N}_:.-]+$/u;
const validPortName = (name: unknown): name is string =>
  typeof name === 'string' && portName.test(name) && !Object.hasOwn(Object.prototype, name);
function serializable(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  let ok: boolean;
  if (Array.isArray(value)) {
    ok = true;
    for (const item of value)
      if (!serializable(item, seen)) {
        ok = false;
        break;
      }
  } else {
    const proto = Object.getPrototypeOf(value);
    ok =
      (proto === Object.prototype || proto === null) &&
      Object.values(value as Record<string, unknown>).every((item) => serializable(item, seen));
  }
  seen.delete(value);
  return ok;
}
function validField(field: unknown): field is Record<string, unknown> {
  return !!field && typeof field === 'object' && !Array.isArray(field);
}
function validType(type: unknown): type is string {
  return typeof type === 'string' && (agentFieldTypes as readonly string[]).includes(type);
}
/**
 * Returns the first capability binding in `child` that is not covered by the manager's
 * bindings. Callers use this to enforce delegation and graph-edit upper bounds.
 */
export function capabilityEscalation(
  child: AgentDefinition,
  manager: AgentDefinition,
): string | undefined {
  const managerSkills = new Set(
    (manager.skills ?? []).map((skill) => skill.source + '/' + skill.id),
  );
  for (const skill of child.skills ?? []) {
    const key = skill.source + '/' + skill.id;
    if (!managerSkills.has(key)) return 'skill ' + key;
  }
  const managerMcp = new Map(
    (manager.mcp ?? []).map((binding) => [binding.serverId, new Set(binding.tools)]),
  );
  for (const binding of child.mcp ?? []) {
    const allowed = managerMcp.get(binding.serverId);
    if (!allowed) return 'mcp ' + binding.serverId;
    for (const tool of binding.tools) {
      if (!allowed.has(tool)) return 'mcp ' + binding.serverId + '/' + tool;
    }
  }
  return undefined;
}

export function validateAgentDefinition(def: AgentDefinition) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) throw Error('INVALID_AGENT');
  if (
    typeof def.name !== 'string' ||
    !def.name.trim() ||
    typeof def.systemPrompt !== 'string' ||
    !def.systemPrompt.trim() ||
    [def.tools, def.optionalTools].some(
      (list) =>
        list !== undefined &&
        (!Array.isArray(list) || list.some((k) => typeof k !== 'string' || !k.trim())),
    ) ||
    (def.parallel !== undefined && (!Number.isSafeInteger(def.parallel) || def.parallel < 1)) ||
    (def.resultBudget !== undefined &&
      def.resultBudget !== null &&
      (!Number.isSafeInteger(def.resultBudget) || def.resultBudget < 0)) ||
    (def.temperature !== undefined && !Number.isFinite(def.temperature)) ||
    (def.enableFinishTask !== undefined && typeof def.enableFinishTask !== 'boolean')
  )
    throw Error('INVALID_AGENT');
  if ([...(def.tools ?? []), ...(def.optionalTools ?? [])].some(
    (name) => name === 'memory_read' || name === 'memory_write',
  )) throw Error('MEMORY_TOOL_REQUIRES_CONNECTION');
  if (def.skills !== undefined) {
    if (!Array.isArray(def.skills)) throw Error('INVALID_AGENT');
    const keys = new Set<string>();
    for (const skill of def.skills) {
      if (
        !skill ||
        typeof skill.id !== 'string' ||
        !skill.id.trim() ||
        typeof skill.source !== 'string' ||
        !skill.source.trim() ||
        !['auto', 'always', 'manual'].includes(skill.mode) ||
        (skill.required !== undefined && typeof skill.required !== 'boolean')
      )
        throw Error('INVALID_AGENT');
      const key = skill.source.trim() + '/' + skill.id.trim();
      if (keys.has(key)) throw Error('INVALID_AGENT');
      keys.add(key);
    }
  }
  if (def.mcp !== undefined) {
    if (!Array.isArray(def.mcp)) throw Error('INVALID_AGENT');
    const servers = new Set<string>();
    for (const server of def.mcp) {
      if (
        !server ||
        typeof server.serverId !== 'string' ||
        !server.serverId.trim() ||
        !Array.isArray(server.tools) ||
        !server.tools.length ||
        server.tools.some(
          (name) => typeof name !== 'string' || !name.trim() || name === '*' || /[*?]/.test(name),
        ) ||
        new Set(server.tools).size !== server.tools.length ||
        (server.loading !== undefined && !['direct', 'on-demand'].includes(server.loading)) ||
        (server.required !== undefined && typeof server.required !== 'boolean') ||
        servers.has(server.serverId.trim())
      )
        throw Error('INVALID_AGENT');
      servers.add(server.serverId.trim());
    }
  }
  const inputNames = new Set<string>();
  if (def.inputs !== undefined) {
    if (!Array.isArray(def.inputs)) throw Error('INVALID_AGENT');
    for (const field of def.inputs) {
      if (!validField(field)) throw Error('INVALID_AGENT');
      if (!validPortName(field.name) || inputNames.has(field.name) || !validType(field.type))
        throw Error('INVALID_AGENT');
      if (field.required !== undefined && typeof field.required !== 'boolean')
        throw Error('INVALID_AGENT');
      if (field.description !== undefined && typeof field.description !== 'string')
        throw Error('INVALID_AGENT');
      if (
        Object.hasOwn(field, 'defaultValue') &&
        field.defaultValue !== undefined &&
        !serializable(field.defaultValue)
      )
        throw Error('INVALID_AGENT');
      inputNames.add(field.name);
    }
  }
  if (def.outputs !== undefined) {
    if (!Array.isArray(def.outputs)) throw Error('INVALID_AGENT');
    const names = new Set<string>();
    for (const field of def.outputs) {
      if (!validField(field)) throw Error('INVALID_AGENT');
      if (
        !validPortName(field.name) ||
        names.has(field.name) ||
        field.name === 'text' ||
        field.name === 'data' ||
        !validType(field.type)
      )
        throw Error('INVALID_AGENT');
      if (field.required !== undefined && typeof field.required !== 'boolean')
        throw Error('INVALID_AGENT');
      if (field.description !== undefined && typeof field.description !== 'string')
        throw Error('INVALID_AGENT');
      if (
        field.kind !== undefined &&
        !(outputKinds as readonly string[]).includes(field.kind as string)
      )
        throw Error('INVALID_AGENT');
      names.add(field.name);
    }
  }
  if (def.agentManage !== undefined && typeof def.agentManage !== 'boolean')
    throw Error('INVALID_AGENT');
  if (def.graphEdit !== undefined && typeof def.graphEdit !== 'boolean')
    throw Error('INVALID_AGENT');
}
export function agentPorts(def: AgentDefinition): {
  inputs: Record<string, string>;
  outputs: Record<string, string>;
} {
  const inputs: Record<string, string> = {};
  if (def.inputs?.length) {
    for (const field of def.inputs)
      inputs[field.name] =
        field.type + (field.required === false || field.defaultValue !== undefined ? '?' : '');
  } else inputs.task = 'String';
  const outputs: Record<string, string> = { text: 'String' };
  if (def.outputs?.length)
    for (const field of def.outputs)
      outputs[field.name] = field.type + (field.required === false ? '?' : '');
  else outputs.data = 'JSON';
  return { inputs, outputs };
}
export function agentOutputs(
  def: AgentDefinition,
  text: string | undefined,
  data: unknown,
): AgentOutputs {
  if (!def.outputs?.length) return { text: text as string, data };
  const source =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  const out: AgentOutputs = { text: String(text ?? '') };
  for (const field of def.outputs) {
    const key = 'output:' + field.name;
    if (Object.hasOwn(source, key)) out[field.name] = source[key];
  }
  return out;
}
export function binding(def: AgentDefinition, model: Model, tools: Registry, additional: string[] = []) {
  validateAgentDefinition(def);
  budget(model, def.maxOutput ?? model.maxOutput, def.context);
  const required = [...(def.tools ?? []), ...additional];
  if (model.tools === false && (required.length || def.outputs?.length))
    throw Error('TOOLS_NOT_SUPPORTED');
  if (def.outputs?.some((field) => field.required !== false) && def.enableFinishTask === false)
    throw Error('OUTPUTS_REQUIRE_FINISH_TASK');
  return tools.bind(required, model.tools === false ? [] : def.optionalTools);
}
export function createInstance(
  scope: string,
  definition: AgentDefinition,
  model: Model,
  environment: string[] = [],
): Instance {
  const copy = structuredClone(definition);
  Reflect.deleteProperty(copy, 'maxSteps');
  return {
    id: randomUUID(),
    scope,
    definition: copy,
    model: structuredClone(model),
    state: 'idle',
    memory: memory(definition.systemPrompt, environment),
    invocations: [],
    injections: [],
  };
}
export function enqueue(a: Instance, event: Injection) {
  if (!a.injections.some((e) => e.id === event.id)) {
    a.injections.push(structuredClone(event));
    inject(a.memory, event);
  }
}
export function invoke(a: Instance, input: string, id: string = randomUUID()): Invocation {
  if (a.state !== 'idle') throw Error('INSTANCE_' + a.state.toUpperCase());
  if (!input.trim() || a.invocations.some((i) => i.id === id)) throw Error('INVALID_INVOCATION');
  const inv: Invocation = {
    id,
    input,
    steps: 0,
    requests: [],
    status: 'running',
    commits: {},
  };
  task(a.memory, input);
  a.invocations.push(inv);
  a.state = 'busy';
  return inv;
}
export function commit(inv: Invocation, slot: string, key: string, value: unknown): Finished {
  if (Object.hasOwn(inv.commits, slot)) {
    const prior = inv.commits[slot];
    return prior.key === key ? ok(prior.value) : fail('ALREADY_COMMITTED');
  }
  if (
    inv.status !== 'running' ||
    !(/^[a-zA-Z][\w-]*$/.test(slot) || /^output:[\p{L}\p{N}_:.-]+$/u.test(slot)) ||
    value === undefined
  )
    return fail('INVALID_COMMIT');
  inv.commits[slot] = { key, value: structuredClone(value) };
  return ok(value);
}
export function waits(inv: Invocation): Wait[] {
  if (inv.control) return [{ kind: 'interaction', next: 'settle', ...inv.control }];
  const current = inv.requests.find((s) => s.requestId === inv.pending?.requestId);
  return (
    current?.batch?.entries.flatMap((e) => (e.result?.status === 'waiting' ? [e.result.wait] : [])) ?? []
  );
}
export function terminal(i: Invocation) {
  return ['failed', 'completed', 'cancelled', 'blocked'].includes(i.status);
}
function end(a: Instance, i: Invocation, status: Invocation['status'], reason?: string) {
  i.status = status;
  i.reason = reason;
  delete i.control;
  const unresolved = i.requests.some((s) =>
    s.batch?.entries.some((e) => e.intent !== undefined && (!e.result || e.result.status === 'waiting')),
  );
  a.state =
    unresolved || (!!i.pending && !!i.requests.at(-1)?.batch && !i.requests.at(-1)?.accepted)
      ? 'faulted'
      : 'idle';
  return i;
}
export function cancel(a: Instance) {
  const inv = a.invocations.at(-1);
  if (!inv || terminal(inv)) return;
  const step = inv.requests.at(-1);
  if (step?.batch && step.reply && inv.pending && !step.accepted) {
    for (const e of step.batch.entries) {
      if (!e.result || e.result.status === 'waiting') {
        if (e.intent !== undefined) continue;
        e.result = fail('CANCELLED');
      }
    }
    if (step.batch.entries.every((e) => e.result && e.result.status !== 'waiting')) append(a, inv, step);
  }
  end(a, inv, 'cancelled', 'CANCELLED');
}
export async function dispose(a: Instance, scope: string, close?: Bindings['close']) {
  if (a.scope !== scope) throw Error('FOREIGN_INSTANCE');
  if (a.state === 'disposed') return true;
  cancel(a);
  const confirmed = await (close?.() ?? true);
  a.state = confirmed ? 'disposed' : 'faulted';
  return confirmed;
}
// Keep the original result in the trace, even when a presenter requires the entire body.
function toolPreview(content: string, ref: string, limit: number) {
  if (content.length <= limit && JSON.stringify(content).length <= limit + 2) return content;
  const marker = '[工具结果已截断 ref=' + ref + '，请缩小读取范围]';
  let preview = '', remaining = limit - marker.length;
  for (const char of content) {
    remaining -= JSON.stringify(char).length - 2;
    if (remaining < 0) break;
    preview += char;
  }
  return marker + preview;
}
function append(a: Instance, i: Invocation, step: Step) {
  const input = i.pending!.request.estimate.input;
  const limit = Math.min(32000, Math.floor(input * 2 / (step.batch?.entries.length || 1)));
  const messages: Message[] = step.batch
    ? [
        {
          role: 'tool',
          content: step.batch.entries.map((e) => {
            const status = e.result?.status === 'success' ? 'success' : 'error';
            const content =
              e.modelContent ??
              (e.result && 'modelContent' in e.result ? e.result.modelContent : 'CANCELLED');
            e.modelContent = toolPreview(content, e.key, limit);
            return { type: 'tool-result', callId: e.call.id, status, content: e.modelContent };
          }),
        },
      ]
    : [];
  accept(a.memory, i.pending!.request, a.model, step.requestId, step.reply!, messages);
  step.accepted = true;
  delete i.pending;
}
function control(i: Invocation, kind: string, title: string, options: string[], details?: unknown) {
  i.control = { id: randomUUID(), prompt: choose(kind, title, options, details) };
  i.status = 'waiting';
  i.reason = kind;
  return i;
}
function interrupted(a: Instance, i: Invocation, code: string, step?: Step) {
  const current = i.retryOutput ?? a.definition.maxOutput ?? a.model.maxOutput;
  const budgetLimit = Math.min(a.model.maxOutput, a.definition.maxOutput ?? Infinity);
  control(i, 'model_interrupted', '需要处理模型请求', ['重新请求', '结束调用'], {
    code,
    requestId: step?.requestId,
    fragment: step?.kind === 'business' ? step.reply?.text : undefined,
    stopReason: step?.reply?.stopReason,
    role: a.definition.name,
    model: a.model.id,
    output: current,
    maxOutput: budgetLimit,
    usage: step?.reply?.usage,
  });
  i.control!.prompt.questions.push({
    type: 'text',
    question: '重试的单次输出额度（Token，可选）',
    required: false,
  });
  return i;
}
export function finishDefinition(outputs: AgentOutputField[] = []) {
  return {
    name: 'finish_task',
    description: '确认工具实际结果后，作为本响应唯一的工具调用结束当前任务。可同时发送正文。' +
      (outputs.length ? '已声明的命名输出通过 outputs 按名称提交。' : '本任务没有命名输出，请传 {}，正文直接写在回复中。'),
    parameters: schema({ outputs: { type: 'object', additionalProperties: true } }, []),
  };
}
function registry(a: Instance, i: Invocation, b: Bindings) {
  if (sourceOf(b.client.model) !== sourceOf(a.model)) throw Error('MODEL_CHANGED');
  const tools = binding(
    a.definition,
    a.model,
    b.tools,
    b.additionalTools,
  );
  if (a.definition.enableFinishTask !== false && a.model.tools !== false) {
    const declared = a.definition.outputs ?? [];
    tools.add(
      implement<{ outputs?: Record<string, unknown> }>(
        finishDefinition(declared),
        ({ outputs }, ctx) => {
          const items = i.requests.at(-1)?.batch?.entries;
          if (items?.length !== 1) return fail('FINISH_MUST_BE_ONLY_CALL');
          if (!declared.length) {
            const first = outputs && Object.keys(outputs)[0];
            return first !== undefined ? fail('UNKNOWN_OUTPUT ' + first) : ok({ finished: true });
          }
          if (outputs) {
            const names = new Set(declared.map((field) => field.name));
            for (const name of Object.keys(outputs))
              if (!names.has(name)) return fail('UNKNOWN_OUTPUT ' + name);
            for (const [name, value] of Object.entries(outputs)) {
              const existing = i.commits['output:' + name];
              if (existing) {
                if (!isDeepStrictEqual(existing.value, value))
                  return fail('ALREADY_COMMITTED output:' + name);
                continue;
              }
              const result = commit(i, 'output:' + name, ctx.key + ':' + name, value);
              if (result.status !== 'success') return result;
            }
          }
          for (const field of declared)
            if (field.required !== false && !Object.hasOwn(i.commits, 'output:' + field.name))
              return fail('MISSING_REQUIRED_OUTPUT ' + field.name);
          return ok({ finished: true });
        },
      ),
    );
  }
  return tools;
}
export function finishGuidance(outputs: AgentOutputField[] = []) {
  let delivery = '使用 finish_task 结束任务时，将它作为本响应唯一的工具调用。可在同一响应中发送正文。若提交失败，按返回的问题修正后再提交。';
  if (outputs.length) {
    const fields = outputs.map(({ name, required }) => name + (required === false ? '（可选）' : '（必填）'));
    delivery += ' 在 outputs 中按名称提交：' + fields.join('、') + '。';
  } else delivery += ' 本任务没有命名输出，参数传 {}，不要把正文放入 outputs。';
  return delivery;
}
export function agentPrompt(definition: AgentDefinition, tools: Pick<Registry, 'definitions' | 'guidance'>) {
  const available = new Set(tools.definitions().map(({ name }) => name));
  const delivery = available.has('finish_task') ? finishGuidance(definition.outputs) : '';
  return assemblePrompt(definition.systemPrompt, available, tools.guidance(), delivery);
}
const active = new WeakSet<Instance>();
export async function advance(a: Instance, invocationId: string, b: Bindings): Promise<Invocation> {
  const i = a.invocations.find((inv) => inv.id === invocationId);
  if (!i) throw Error('UNKNOWN_INVOCATION');
  if (terminal(i)) return i;
  if (active.has(a) || a.state !== 'busy' || a.invocations.at(-1) !== i) throw Error('INSTANCE_BUSY');
  active.add(a);
  try {
    return await run(a, i, b);
  } finally {
    active.delete(a);
    b.save?.();
  }
}
async function run(a: Instance, i: Invocation, b: Bindings): Promise<Invocation> {
  const makeTools = (names?: string[]): Registry =>
    i.finalizing ? new Registry() : names === undefined ? registry(a, i, b) : registry(a, i, { ...b, additionalTools: names });
  const baseTools = makeTools();
  const signal = b.host?.signal;
  const stop = () => {
    cancel(a);
    return i;
  };
  const request = async (
    kind: Step['kind'],
    r: Request,
    business?: { prepared: Prepared; sections: string[] },
    segment?: unknown,
    toolNames?: string[],
  ) => {
    b.beforeRequest?.();
    const step: Step = {
      kind,
      requestId: randomUUID(),
      startedAt: new Date().toISOString(),
      retries: [],
      maxOutput: r.maxOutput,
      segment,
      ...(toolNames ? { toolNames } : {}),
    };
    if (business) {
      const { prepared, sections } = business;
      step.step = ++i.steps;
      step.estimate = prepared.estimate;
      step.promptSections = sections;
      step.injections = structuredClone(prepared.injections);
      step.compression = prepared.compression;
      step.retryOf = i.retryOf;
      delete i.retryOf;
      i.pending = { requestId: step.requestId, request: prepared };
    }
    i.requests.push(step);
    b.save?.();
    const start = performance.now();
    try {
      const reply = await b.client[kind === 'summary' || b.stream === false ? 'complete' : 'stream']({
        ...r,
        signal,
        onEvent: (e) => {
          if (e.type === 'retry') step.retries.push(e);
          else if (e.type !== 'usage') {
            step.firstEventMs ??= performance.now() - start;
            if (e.type === 'text') step.firstTextTokenMs ??= performance.now() - start;
          }
          b.progress?.(e, step);
        },
      });
      step.reply = reply;
      return reply;
    } finally {
      step.endedAt = new Date().toISOString();
      b.afterRequest?.(step);
    }
  };
  for (;;) {
    if (signal?.aborted || i.status === 'cancelled') return stop();
    if (b.host?.paused?.()) {
      i.status = 'paused';
      return i;
    }
    if (i.control) {
      const decision = b.decide?.(i.control);
      if (!decision) return i;
      if (decision === 'end')
        return end(a, i, 'failed', (i.control.prompt.details as { code?: string })?.code ?? i.reason);
      if (i.control.prompt.kind === 'step_limit') {
        // Old checkpoints can still have a pending step-limit prompt.
        if (decision !== 'retry') throw Error('INVALID_DECISION');
      } else if (decision === 'retry' || (typeof decision === 'object' && 'output' in decision)) {
        if (typeof decision === 'object') {
          if (decision.output > (a.definition.maxOutput ?? a.model.maxOutput))
            throw Error('INVALID_OUTPUT_LIMIT');
          budget(a.model, decision.output, a.definition.context);
          i.retryOutput = decision.output;
        }
        const prior = i.pending?.requestId ?? i.requests.at(-1)?.requestId;
        if (prior) i.retryOf = prior;
        i.exceeded = false;
        i.force = false;
        delete i.pending;
      } else throw Error('INVALID_DECISION');
      delete i.control;
    }
    i.status = 'running';
    delete i.reason;
    if (!i.pending) {
      let stepTools = i.finalizing ? new Registry() : baseTools;
      let stepNames: string[] | undefined;
      if (b.toolNames && !i.finalizing) {
        stepNames = b.toolNames(a, i) ?? b.additionalTools ?? [];
        stepTools = makeTools(stepNames);
      }
      const definitions = stepTools.definitions();
      const output = i.retryOutput ?? a.definition.maxOutput ?? a.model.maxOutput;
      await b.beforePrepare?.();
      const prompt = agentPrompt(a.definition, stepTools);
      let prepared: Prepared;
      try {
        prepared = await prepare(a.memory, b.client, {
          tools: definitions,
          system: prompt.system,
          environment: b.environment,
          output,
          policy: a.definition.context,
          signal,
          force: i.force,
          summary: (r, trace) => request('summary', r, undefined, trace),
        });
      } catch (e) {
        if (signal?.aborted) return stop();
        if (!(e instanceof Error) || !/^CONTEXT_CAPACITY|^NO_INPUT_BUDGET|^CANCELLED/.test(e.message))
          throw e;
        if (b.requireFinalText && !b.recoverContext) return end(a, i, 'failed', 'INPUT_CONTEXT_EXCEEDED ' + e.message);
        return interrupted(a, i, e.message, i.requests.at(-1));
      }
      if (signal?.aborted) return stop();
      i.force = false;
      if (b.host?.paused?.()) {
        i.status = 'paused';
        return i;
      }
      const reply = await request(
        'business',
        {
          messages: prepared.messages,
          tools: definitions,
          maxOutput: output,
          temperature: a.definition.temperature,
        },
        { prepared, sections: prompt.sections.map(({ id }) => id) },
        undefined,
        stepNames,
      );
      if (signal?.aborted || reply.status === 'cancelled') return stop();
      if (reply.status === 'failed' && reply.code === 'CONTEXT_LENGTH_EXCEEDED') {
        if (i.exceeded) return interrupted(a, i, 'CONTEXT_CAPACITY', i.requests.at(-1));
        i.force = true;
        i.exceeded = true;
        i.retryOf = i.requests.at(-1)!.requestId;
        delete i.pending;
        b.save?.();
        continue;
      }
      if (reply.status === 'failed') return interrupted(a, i, reply.code, i.requests.at(-1));
      if (reply.status === 'completed') {
        i.exceeded = false;
        const calls = reply.blocks.filter((c) => c.type === 'tool-call');
        if (calls.length)
          i.requests.at(-1)!.batch = batch(stepTools, calls, a.definition.resultBudget, a.definition.parallel);
        b.save?.();
      }
    }
    const step = i.requests.at(-1)!;
    const stepTools =
      i.finalizing ? new Registry() : step.toolNames !== undefined ? makeTools(step.toolNames) : baseTools;
    const reply = step.reply;
    if (!reply || reply.status === 'incomplete')
      return interrupted(a, i, reply?.code ?? 'CHECKPOINT_INTERRUPTED', step);
    if (reply.status !== 'completed') return end(a, i, 'failed', reply.code);
    if (i.finalizing && step.batch) return end(a, i, 'failed', 'FINAL_TEXT_MISSING');
    if (step.batch) {
      const status = await dispatch(step.batch, stepTools, {
        ...b.host,
        save: (e) => {
          if (b.host?.save) b.host.save(e);
          else b.save?.();
        },
      });
      if (signal?.aborted || status === 'cancelled') return stop();
      if (status !== 'completed') {
        i.status = status;
        i.reason = waits(i)[0]?.kind;
        return i;
      }
    }
    append(a, i, step);
    const blocked = b.blocked?.();
    if (blocked) return end(a, i, 'blocked', blocked);
    const only = step.batch?.entries[0];
    if (
      !step.batch ||
      (step.batch.entries.length === 1 &&
        only?.call.name === 'finish_task' &&
        only.result?.status === 'success')
    ) {
      i.completion = step.batch ? 'explicit' : 'natural';
      const text = b.requireFinalText
        ? reply.blocks.map(block => block.type === 'text' ? block.text : '').join('')
        : reply.text;
      if (b.requireFinalText && !text.trim()) {
        if (i.finalizing) return end(a, i, 'failed', 'FINAL_TEXT_MISSING');
        i.finalizing = true;
        enqueue(a, {id: i.id + '/final', source: '宿主', text: '根据已有材料补写完整的最终正文。仅输出正文，不调用工具。'});
        b.save?.();
        continue;
      }
      i.output = {
        text,
        data: Object.fromEntries(Object.entries(i.commits).map(([k, v]) => [k, v.value])),
      };
      return end(a, i, 'completed');
    }
    b.save?.();
  }
}
