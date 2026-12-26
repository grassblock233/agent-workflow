import { randomUUID } from 'node:crypto';
import { actions, choices, conflict, legacyFailure, manualResult, missingShellExit, observation, summary, type Action } from './reconciliation';
import { judgeRequest, decision } from './judge';
import { readFileSync, realpathSync } from 'node:fs';
import {
  advance,
  cancel,
  capabilityEscalation,
  createInstance,
  dispose,
  enqueue,
  invoke,
  terminal as ended,
  waits,
  type AgentDefinition,
  type Instance,
  type Invocation,
  type Step,
} from '@weave/agent-node';
import { createClient, validateModel, type Model, type Client, type Request } from '@weave/llm-api';
import { redactor } from '@weave/log';
import {
  Registry,
  interaction,
  invalidate,
  consume,
  labels,
  choose,
  ok,
  fail,
  batch,
  dispatch,
  type Host,
  type Batch,
  type Entry,
  type Tool,
  type Prompt,
  type Wait,
  type Finished,
  type Settlement,
} from '@weave/tool';
import { agentTeam, type TeamMemberView, type TeamScope } from '@weave/tool-agent-manage';
import { askUser } from '@weave/tool-ask-user';
import { createShellTools, interpreter } from '@weave/tool-shell';
import { createFileTools, digest, WriteCoordinator } from '@weave/tool-file';
import {
  frames,
  binaryOutput,
  slots,
  type Run,
  addPauseReason,
  type Frame,
  type Slot,
  type Execution,
  type Node,
  type Values,
  type Outcome,
  type FramePolicy,
  type Graph,
  type GraphEditOperation,
  type GraphEditRecord,
} from '@weave/workflow';
import type {
  Catalog,
  Interaction,
  Operation,
  Provider,
  Snapshot,
  Workspace,
  Workflow,
  Trace,
  ShellPolicy,
} from '@weave/contracts';
import type { CapabilityHost } from './capabilities';
import { item, resolveModel, builtins } from './catalog';
import { graphEditingTools } from './graph-tools';
import { memoryEnvironment, memoryGrants } from './memory/authorization';
import { memoryTools, type MemoryState } from './memory/tools';

export type Job = MemoryState & {
  format: string;
  version: number;
  seq: number;
  createdAt: string;
  updatedAt: string;
  run: Run;
  workflowId: string;
  workflow: Workflow;
  workspaceId: string;
  catalog: Catalog;
  interactions: Record<string, Interaction>;
  agents: Record<string, Instance>;
  operations: Record<string, Operation>;
  trace: Trace[];
  title: string;
  shellPolicy?: ShellPolicy;
  repository?: { root: string; branch: string | null; sha: string; common: string };
  cleanup?: string[];
  teams?: Record<string, TeamState>;
  teamSerial?: number;
  boards?: import('@weave/workflow-modules').ExecutionBoard[];
  /** Fixed capability metadata for this run (bound skill snapshots, MCP bindings and selections). */
  capabilities?: Record<string, unknown>;
  /** 归档时固化的公开轨迹与统计，释放私有实例上下文后历史仍可读取。 */
  frozenTrace?: Trace[];
  /** 本机侧卡独占。以业务请求 ID 关联，生成工程镜像前移除。 */
  localThoughts?: Record<string, { reasoning?: string; summary?: string }>;
  frozenUsage?: Snapshot['usage'];
  frozenCapabilityState?: Snapshot['capabilityState'];
  privateReleased?: boolean;
  archiveError?: string;
};
export type RuntimeLibrary = {
  secrets(): string[];
  workspace(id: string): { value: Workspace };
  provider(id: string): { value: Provider };
  credential(id: string, provider: Provider): string | undefined;
};
export type RuntimeNotice = { runId: string; type: 'stream.delta'; payload: unknown };
export type Config = {
  library: RuntimeLibrary;
  notify: (notice: RuntimeNotice) => void;
  client?: (model: Model) => Client;
  limit: Limiter;
  shutdown: AbortSignal;
  locks: WriteCoordinator;
  worktrees?: string;
  capabilities?: CapabilityHost;
};
type TeamAssignment = {
  id: string;
  task: string;
  status: 'pending' | 'running' | 'completed' | 'stopped' | 'failed';
  waitId?: string;
  createdAt: string;
  endedAt?: string;
  invocationId?: string;
  text?: string;
  data?: unknown;
  error?: string;
};
type TeamMember = {
  id: string;
  role: string;
  template?: string;
  definition: AgentDefinition;
  instanceId: string;
  status: 'idle' | 'running' | 'released';
  tools: string[];
  model?: string;
  assignments: TeamAssignment[];
  createdAt: string;
};
type TeamState = {
  scope: string;
  frameId: string;
  owner: string;
  limits: { members: number; depth: number; templates?: string[]; models?: string[] };
  serial: number;
  members: TeamMember[];
};
const READ_ONLY_TOOLS = ['read_file', 'glob', 'grep'];
const WRITE_SHELL_TOOLS = ['write_file', 'apply_patch', 'shell', 'shell_stop'];
const ENDPOINT_NODE_TYPES = ['start', 'end', 'input', 'file', 'directory'];
const MANAGEMENT_FLAGS = ['agentManage', 'graphEdit'] as const;
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown) => {
  const message = errorMessage(error);
  return /^[A-Z][A-Z0-9_]*/.exec(message)?.[0] ?? (message.split(' ')[0] || 'ERROR');
};
/** 模型、凭据或供应商目标暂时不可用时可安全暂停，条件恢复后从原调用继续。 */
const modelPauseCode = (error: unknown) => {
  const message = errorMessage(error);
  const match = /^(MISSING_CREDENTIAL|PROVIDER_REVOKED|PROVIDER_NOT_FOUND|MODEL_NOT_FOUND)\b/.exec(message);
  if (match) return match[1]!;
  if (/^RESOURCE_NOT_FOUND models\//.test(message)) return 'MODEL_NOT_FOUND';
  if (/^RESOURCE_NOT_FOUND providers\//.test(message)) return 'PROVIDER_NOT_FOUND';
  return undefined;
};
const statusOfMember = (member: TeamMember) => member.status;
const statusOfAssignment = (assignment: TeamAssignment) => assignment.status;
export class Limiter {
  private queue: (() => void)[] = [];
  private used = 0;
  constructor(readonly max = 4) {
    if (max < 1 || !Number.isSafeInteger(max)) throw Error('INVALID_LIMIT');
  }
  async call<T>(fn: () => Promise<T>) {
    if (this.used >= this.max) await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.used++;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.used--;
    }
  }
}
function nodeLocation(frame: Frame, target: Frame, id: string): string | undefined {
  if (frame === target) return id;
  for (const slot of slots(frame)) {
    if (!slot.child) continue;
    const child = nodeLocation(slot.child, target, id);
    if (child) return slot.node + '/' + child;
  }
}
export const allSlots = (job: Job) => [...frames(job.run.root)].flatMap((f) => [...slots(f), ...f.history]);
export function getWorkspace(job: Job) {
  return item(job.catalog, 'workspaces', job.workspaceId).value;
}
export function modelFor(c: Catalog, d: AgentDefinition) {
  const m = item(c, 'models', d.model ?? c.defaultModelId ?? 'default').value;
  return resolveModel(m, item(c, 'providers', m.providerId).value);
}
export function definition(c: Catalog, config: Values): AgentDefinition {
  if (config.version !== undefined) throw Error('INVALID_VERSION');
  const row = config.template ? item(c, 'agent-templates', String(config.template)) : undefined;
  if (config.template && !row) throw Error('AGENT_NOT_FOUND ' + config.template);

  const def = structuredClone((row?.value ?? config.definition) as AgentDefinition);
  if (!def) throw Error('MISSING_AGENT');
  Reflect.deleteProperty(def, 'maxSteps');
  for (const key of [
    'tools',
    'model',
    'temperature',
    'maxOutput',
    'context',
    'enableFinishTask',
    'resultBudget',
    'parallel',
  ] as const)
    if (Object.hasOwn(config, key)) Object.assign(def, { [key]: config[key] });
  if (config.mode === 'normal') {
    delete def.inputs;
    delete def.outputs;
    if (config.model === undefined && config.followRole !== true) delete def.model;
    if (typeof config.prompt === 'string') def.systemPrompt = config.prompt;
    def.agentManage = false;
    def.graphEdit = false;
  }
  return def;
}
function paths(intent: Values) {
  return (intent.paths ?? []) as string[];
}
export function evidence(op: Operation, workspace: Workspace): Finished | undefined {
  if (op.kind === 'shell' && op.exit?.confirmed === true && op.intent.process_id && op.exit.process_id === op.intent.process_id) {
    if (op.intent.background)
      return ok({ process_id: op.exit.process_id, cwd: op.exit.cwd, status: 'exited', exit: op.exit });
    return op.exit.reason === 'exit' && op.exit.code === 0
      ? ok(op.exit)
      : fail(op.exit.reason === 'timeout' ? 'TIMEOUT' : 'COMMAND_FAILED', op.exit);
  }
  if (op.kind !== 'files') return;
  const rows = fileStates(op, workspace);
  if (!rows?.length || rows.includes('unknown') || rows.includes('copied')) return;
  return rows.every((x) => x === 'changed')
    ? ok({ verified: rows })
    : fail(rows.every((x) => x === 'absent') ? 'NOT_APPLIED' : 'PARTIAL', rows);
}
function fileStates(op: Operation, workspace: Workspace) {
  const changes = op.intent.changes as { path: string; dest: string; before?: string; after?: string }[];
  if (!Array.isArray(changes)) return;
  const inspect = (path: string) => {
    try {
      if (realpathSync(path) !== path) return 'UNKNOWN';
      return digest(readFileSync(path));
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'UNKNOWN';
    }
  };
  const prefix = workspace.path + (process.platform === 'win32' ? '\\' : '/');
  return changes.map((c) => {
    if (!c.path.startsWith(prefix) || !c.dest.startsWith(prefix)) return 'unknown';
    const current = inspect(c.path),
      dest = inspect(c.dest);
    if (dest === c.after && (c.path === c.dest || current === undefined)) return 'changed';
    if (c.path !== c.dest && c.after && dest === c.after && current === c.before && c.before) return 'copied';
    if (current === c.before && (c.path === c.dest || dest === undefined)) return 'absent';
    return 'unknown';
  });
}
type AgentOptions = {
  requireFinalText?: boolean;
  recoverContext?: boolean;
  nodeMemory?: boolean;
  key: string;
  task: string;
  definition: AgentDefinition;
  cwd?: string;
  extra?: (agent: Instance, inv: Invocation) => Tool[];
  settle?: (wait: Wait) => Finished | undefined;
  blocked?: () => string | undefined;
  reuse?: string;
  frameOwner?: string;
  beforePrepare?: (agent: Instance, inv: Invocation) => void;
  grantedTools?: string[];
  permitted?: (name:string, args:unknown)=>boolean;
  publicSpeaker?: { discussion: string; topic: string; round?: number };
  /** Management scope for member tools; defaults to the current frame. */
  scope?: string;
  /** Limits used when the management scope is created. */
  policy?: FramePolicy;
  /** Set to false to withhold graph editing tools from this call. */
  graph?: boolean;
  signal?: AbortSignal;
};
export class Runtime {
  private shells = new Map<string, ReturnType<typeof createShellTools>>();
  private flush?: () => void;
  private graphEditor?: (
    frame: Frame,
    operations: GraphEditOperation,
    info: { by: string; nodeInvocationId: string; reason?: string },
  ) => GraphEditRecord;
  private graphValidator?: (graph: Graph) => void;
  private memberRuns = new Map<string, { controller: AbortController; scope: string; memberId: string }>();
  private wake?: (id: string) => boolean;
  constructor(
    readonly job: Job,
    readonly config: Config,
  ) {}
  setSave(fn: () => void) {
    this.flush = fn;
  }
  setGraphEditor(
    fn: (
      frame: Frame,
      operations: GraphEditOperation,
      info: { by: string; nodeInvocationId: string; reason?: string },
    ) => GraphEditRecord,
  ) {
    this.graphEditor = fn;
  }
  setGraphValidator(fn: (graph: Graph) => void) {
    this.graphValidator = fn;
  }
  setWake(fn: (id: string) => boolean) {
    this.wake = fn;
  }
  validateGraph(graph: Graph) {
    if (!this.graphValidator) throw Error('GRAPH_VALIDATION_UNAVAILABLE');
    this.graphValidator(graph);
  }
  team(scope: string): TeamMemberView[] {
    const state = this.job.teams?.[scope];
    return state ? this.teamView(state) : [];
  }
  teams(): Record<string, TeamMemberView[]> {
    return Object.fromEntries(
      Object.entries(this.job.teams ?? {}).map(([scope, state]) => [scope, this.teamView(state)]),
    );
  }
  private teamView(state: TeamState): TeamMemberView[] {
    return state.members.map((member) => {
      const latest = member.assignments.at(-1);
      return {
        id: member.id,
        role: member.role,
        ...(member.template ? { template: member.template } : {}),
        status: member.status,
        tools: [...member.tools],
        ...(member.model ? { model: member.model } : {}),
        ...(latest
          ? {
              latest: {
                id: latest.id,
                task: latest.task,
                status: latest.status,
                ...(latest.text !== undefined ? { text: latest.text } : {}),
                ...(latest.error !== undefined ? { error: latest.error } : {}),
              },
            }
          : {}),
      };
    });
  }
  get redact() {
    return redactor(this.config.library.secrets());
  }
  get ws() {
    return getWorkspace(this.job);
  }
  current() {
    const w = this.config.library.workspace(this.job.workspaceId).value;
    if (w.path !== this.ws.path || realpathSync(w.path) !== w.path) throw Error('WORKSPACE_REVOKED');
    return w;
  }
  private ensureScope(ctx: Execution, scopeId: string, policy?: FramePolicy): TeamState {
    const map = (this.job.teams ??= {});
    if (map[scopeId]) return map[scopeId];
    const hash = scopeId.lastIndexOf('#');
    if (hash > 0) {
      const parent = this.ensureScope(ctx, scopeId.slice(0, hash));
      const member = parent.members.find((item) => item.id === scopeId.slice(hash + 1));
      map[scopeId] = {
        scope: scopeId,
        frameId: ctx.frame.id,
        owner: member?.instanceId ?? '',
        limits: { ...parent.limits, depth: Math.max(0, parent.limits.depth - 1) },
        serial: 0,
        members: [],
      };
      return map[scopeId];
    }
    const base = policy ?? ctx.frame.policy ?? {};
    map[scopeId] = {
      scope: scopeId,
      frameId: ctx.frame.id,
      owner: '',
      limits: {
        members: base.members ?? 8,
        depth: base.depth ?? 0,
        ...(base.templates ? { templates: [...base.templates] } : {}),
        ...(base.models ? { models: [...base.models] } : {}),
      },
      serial: 0,
      members: [],
    };
    return map[scopeId];
  }
  private memberAt(state: TeamState, id: string): TeamMember | undefined {
    return state.members.find((member) => member.id === id);
  }
  private rosterError(state: TeamState, id: string): Finished {
    if (id === state.owner) return fail('MEMBER_FORBIDDEN', { reason: 'SELF', id });
    const owner = Object.values(this.job.teams ?? {}).find((scope) =>
      scope.members.some((member) => member.id === id),
    );
    if (owner && owner.scope !== state.scope)
      return fail('MEMBER_FORBIDDEN', { reason: 'CROSS_SCOPE', id, scope: state.scope });
    return fail('MEMBER_NOT_FOUND', { id, scope: state.scope });
  }
  private teamScope(ctx: Execution, agent: Instance, scopeId: string, policy?: FramePolicy): TeamScope {
    const state = this.ensureScope(ctx, scopeId, policy);
    return {
      owner: state.owner,
      list: () => this.teamView(state),
      create: (input) => this.createMember(ctx, agent, state, input),
      assign: (input, call) => this.assignMember(ctx, state, input, call),
      collect: (input) => this.collectMember(state, input.id),
      stop: async (input) => await this.stopMember(ctx, state, input.id),
      remove: async (input) => await this.removeMember(ctx, state, input.id),
    };
  }
  private createMember(
    ctx: Execution,
    manager: Instance,
    state: TeamState,
    input: { template?: string; role?: string },
  ): Finished {
    if (!!input.template === !!input.role) return fail('INVALID_ARGUMENTS');
    const active = state.members.filter((member) => member.status !== 'released').length;
    if (active >= state.limits.members)
      return fail('MEMBER_LIMIT', { max: state.limits.members, active });
    let definition: AgentDefinition;
    let template: string | undefined;
    if (input.template) {
      template = input.template;
      const allowed = state.limits.templates ?? this.roles();
      if (!allowed.includes(template))
        return fail('TEMPLATE_FORBIDDEN', { template, allowed: [...allowed] });
      try {
        definition = this.role(template);
      } catch (error) {
        return fail('TEMPLATE_UNAVAILABLE', {
          template,
          message: errorMessage(error),
        });
      }
    } else {
      const role = input.role?.trim() ?? '';
      if (!role || role.length > 200) return fail('INVALID_ARGUMENTS');
      const tools = READ_ONLY_TOOLS.filter((name) => this.policy(name) !== 'deny');
      definition = {
        name: role,
        systemPrompt:
          '你是管理员分派的临时成员，只完成分派给你的任务。直接给出可核对的结论；需要查看文件时使用获准的只读工具。角色职责：' +
          role,
        model: manager.model.id,
        tools,
      };
    }
    if (definition.agentManage === true || definition.graphEdit === true) {
      if (state.limits.depth < 1)
        return fail('NESTED_MANAGE_DISABLED', {
          template: template ?? definition.name,
          depth: state.limits.depth,
        });
      if (definition.graphEdit === true && manager.definition.graphEdit !== true)
        return fail('CAPABILITY_ESCALATION', {
          capability: 'graphEdit',
          template: template ?? definition.name,
        });
    }
    const grantable = this.grantable(manager);
    for (const tool of [...(definition.tools ?? []), ...(definition.optionalTools ?? [])]) {
      if (WRITE_SHELL_TOOLS.includes(tool) && !grantable.has(tool))
        return fail('TOOL_FORBIDDEN', {
          tool,
          reason: 'BEYOND_MANAGER',
          template: template ?? definition.name,
        });
      if (this.policy(tool) === 'deny')
        return fail('TOOL_FORBIDDEN', {
          tool,
          reason: 'PROJECT_GRANT',
          template: template ?? definition.name,
        });
    }
    if (definition.skills) {
      const managerSkills = new Map(
        (manager.definition.skills ?? []).map((skill) => [skill.source + '/' + skill.id, skill]),
      );
      const kept: NonNullable<AgentDefinition['skills']> = [];
      for (const skill of definition.skills) {
        if (managerSkills.has(skill.source + '/' + skill.id)) kept.push(skill);
        else if (skill.required)
          return fail('CAPABILITY_ESCALATION', {
            capability: 'skill',
            skill: skill.source + '/' + skill.id,
            template: template ?? definition.name,
          });
      }
      if (kept.length) definition = { ...definition, skills: kept };
      else {
        const { skills: _skills, ...rest } = definition;
        definition = rest;
      }
    }
    if (definition.mcp) {
      const managerMcp = new Map(
        (manager.definition.mcp ?? []).map((binding) => [
          binding.serverId,
          new Set(binding.tools),
        ]),
      );
      const kept: NonNullable<AgentDefinition['mcp']> = [];
      for (const binding of definition.mcp) {
        const allowed = managerMcp.get(binding.serverId);
        if (!allowed) {
          if (binding.required)
            return fail('CAPABILITY_ESCALATION', {
              capability: 'mcp',
              serverId: binding.serverId,
              template: template ?? definition.name,
            });
          continue;
        }
        const tools = binding.tools.filter((tool) => allowed.has(tool));
        const removed = binding.tools.length - tools.length;
        if (removed > 0 && binding.required)
          return fail('CAPABILITY_ESCALATION', {
            capability: 'mcp',
            serverId: binding.serverId,
            template: template ?? definition.name,
          });
        if (!tools.length) continue;
        kept.push({ ...binding, tools });
      }
      if (kept.length) definition = { ...definition, mcp: kept };
      else {
        const { mcp: _mcp, ...rest } = definition;
        definition = rest;
      }
    }
    let model: Model;
    try {
      model = modelFor(this.job.catalog, definition);
    } catch (error) {
      return fail(errorCode(error), { message: errorMessage(error) });
    }
    const allowedModels = state.limits.models ?? [manager.model.id];
    if (!allowedModels.includes(model.id))
      return fail('MODEL_FORBIDDEN', {
        model: model.id,
        allowed: [...allowedModels],
        template: template ?? definition.name,
      });
    try {
      this.checkRole(definition);
    } catch (error) {
      return fail(errorCode(error), { message: errorMessage(error) });
    }
    let instanceId: string;
    try {
      instanceId = this.createRole(ctx.slot, definition, [
        process.platform,
        this.ws.path,
        ...(definition.tools?.includes('shell') ? [interpreter()] : []),
      ]);
    } catch (error) {
      return fail(errorCode(error), { message: errorMessage(error) });
    }
    const id = 'M' + (this.job.teamSerial = (this.job.teamSerial ?? 0) + 1);
    state.members.push({
      id,
      role: definition.name,
      ...(template ? { template } : {}),
      definition: structuredClone(definition),
      instanceId,
      status: 'idle',
      tools: [...(definition.tools ?? [])],
      model: model.id,
      assignments: [],
      createdAt: new Date().toISOString(),
    });
    const data = { id, role: definition.name, tools: [...(definition.tools ?? [])], model: model.id };
    this.log(ctx.slot, 'team.created', { scope: state.scope, ...data, ...(template ? { template } : {}) });
    return ok(data);
  }
  private grantable(manager: Instance): Set<string> {
    return new Set([
      ...READ_ONLY_TOOLS,
      'ask_user',
      ...(manager.definition.tools ?? []),
      ...(manager.definition.optionalTools ?? []),
    ]);
  }
  private assignMember(
    ctx: Execution,
    state: TeamState,
    input: { id: string; task: string },
    call: { key: string },
  ) {
    const member = this.memberAt(state, input.id);
    if (!member) return this.rosterError(state, input.id);
    if (member.status === 'released') return fail('RELEASED', { id: member.id });
    const busy = member.assignments.find((item) => item.status === 'pending' || item.status === 'running');
    if (busy) return fail('MEMBER_BUSY', { id: member.id, assignment: busy.id, status: busy.status });
    const task = input.task.trim();
    if (!task) return fail('INVALID_ARGUMENTS');
    const assignment: TeamAssignment = {
      id: randomUUID(),
      task,
      status: 'pending',
      waitId: call.key,
      createdAt: new Date().toISOString(),
    };
    member.assignments.push(assignment);
    this.log(ctx.slot, 'team.assigned', {
      scope: state.scope,
      member: member.id,
      assignment: assignment.id,
      role: member.role,
      task,
    });
    return {
      status: 'waiting' as const,
      wait: { kind: 'childInvocation' as const, next: 'settle' as const, id: call.key },
    };
  }
  private collectMember(state: TeamState, id: string): Finished {
    const member = this.memberAt(state, id);
    if (!member) return this.rosterError(state, id);
    const latest = member.assignments.at(-1);
    if (!latest) return fail('NO_ASSIGNMENT', { id: member.id });
    const data = {
      id: member.id,
      role: member.role,
      assignment: latest.id,
      status: latest.status,
      ...(latest.text !== undefined ? { text: latest.text } : {}),
      ...(latest.data !== undefined ? { data: latest.data } : {}),
      ...(latest.error !== undefined ? { error: latest.error } : {}),
    };
    return ok(data);
  }
  private interactionId(wait: Wait) {
    if (wait.kind === 'interaction') return wait.id;
    const op = wait.kind === 'reconciliation' && this.job.operations[wait.id];
    return op ? op.id + '-' + op.version : undefined;
  }
  private stopAssignments(
    state: TeamState,
    member: TeamMember,
    error: string,
  ): string[] {
    const stopped: string[] = [];
    const waiting: string[] = [];
    const instance = this.job.agents[member.instanceId];
    const last = instance?.invocations.at(-1);
    if (last)
      for (const wait of waits(last)) {
        const id = this.interactionId(wait);
        if (id) waiting.push(id);
      }
    for (const assignment of member.assignments) {
      const status = statusOfAssignment(assignment);
      if (status !== 'pending' && status !== 'running') continue;
      assignment.status = 'stopped';
      assignment.error = error;
      assignment.endedAt = new Date().toISOString();
      stopped.push(assignment.id);
    }
    for (const assignment of member.assignments) {
      if (statusOfAssignment(assignment) !== 'stopped') continue;
      const run = this.memberRuns.get(assignment.id);
      if (run) run.controller.abort();
    }
    if (instance) cancel(instance);
    for (const id of waiting) {
      const item = this.job.interactions[id];
      if (item) invalidate(item, true);
      this.wake?.(id);
    }
    return stopped;
  }
  private stopMember(ctx: Execution, state: TeamState, id: string): Finished {
    const member = this.memberAt(state, id);
    if (!member) return this.rosterError(state, id);
    if (statusOfMember(member) === 'released') return fail('RELEASED', { id: member.id });
    const stopped = this.stopAssignments(state, member, 'MEMBER_STOPPED');
    member.status = 'idle';
    if (stopped.length) {
      ctx.save('team.stopped');
      this.log(ctx.slot, 'team.stopped', { scope: state.scope, member: member.id, assignments: stopped });
    }
    return ok({ id: member.id, stopped });
  }
  private async removeMember(ctx: Execution, state: TeamState, id: string): Promise<Finished> {
    const member = this.memberAt(state, id);
    if (!member) return this.rosterError(state, id);
    if (statusOfMember(member) === 'released')
      return ok({ id: member.id, released: true, stopped: [] });
    const stopped = this.stopAssignments(state, member, 'MEMBER_REMOVED');
    try {
      const instance = this.job.agents[member.instanceId];
      await this.releaseRole(member.instanceId, instance?.scope ?? ctx.slot.id);
    } catch (error) {
      if (statusOfMember(member) !== 'released') member.status = 'idle';
      return fail(errorCode(error), { message: errorMessage(error) });
    }
    member.status = 'released';
    ctx.save('team.removed');
    this.log(ctx.slot, 'team.removed', {
      scope: state.scope,
      member: member.id,
      role: member.role,
      assignments: stopped,
    });
    return ok({ id: member.id, released: true, stopped });
  }
  private findAssignment(waitId: string) {
    for (const state of Object.values(this.job.teams ?? {})) {
      for (const member of state.members) {
        const assignment = member.assignments.find((item) => item.waitId === waitId);
        if (assignment) return { state, member, assignment };
      }
    }
  }
  private settleAssignment(wait: Wait): Finished | undefined {
    if (wait.kind !== 'childInvocation') return;
    const found = this.findAssignment(wait.id);
    if (!found) return;
    const { member, assignment } = found;
    const status = statusOfAssignment(assignment);
    if (status === 'pending' || status === 'running') return;
    if (status === 'completed')
      return ok({
        id: member.id,
        role: member.role,
        assignment: assignment.id,
        text: assignment.text ?? '',
        data: assignment.data ?? {},
      });
    return fail(
      assignment.error ?? (status === 'stopped' ? 'MEMBER_STOPPED' : 'MEMBER_FAILED'),
      {
        id: member.id,
        role: member.role,
        assignment: assignment.id,
        status: assignment.status,
        ...(assignment.error ? { error: assignment.error } : {}),
      },
    );
  }
  private async runAssignment(
    ctx: Execution,
    state: TeamState,
    member: TeamMember,
    assignment: TeamAssignment,
  ): Promise<{ out?: Outcome }> {
    const initial = statusOfAssignment(assignment);
    if (initial !== 'pending' && initial !== 'running') return {};
    if (statusOfMember(member) === 'released') {
      assignment.status = 'failed';
      assignment.error = 'MEMBER_REMOVED';
      assignment.endedAt = new Date().toISOString();
      ctx.save('team.released');
      return {};
    }
    const controller = new AbortController();
    this.memberRuns.set(assignment.id, { controller, scope: state.scope, memberId: member.id });
    if (statusOfAssignment(assignment) === 'pending') {
      assignment.status = 'running';
      member.status = 'running';
      ctx.save('team.running');
    }
    try {
      const partner = await this.agent(ctx, {
        key: 'member:' + assignment.id,
        task: assignment.task,
        definition: member.definition,
        reuse: member.instanceId,
        scope: state.scope + '#' + member.id,
        signal: controller.signal,
      });
      const { outcome, inv } = partner;
      if (outcome.status === 'completed') {
        assignment.status = 'completed';
        assignment.invocationId = inv.id;
        assignment.text = String(outcome.output.text ?? '');
        assignment.data = outcome.output.data ?? {};
        assignment.endedAt = new Date().toISOString();
        if (statusOfMember(member) !== 'released') member.status = 'idle';
        ctx.save('team.completed');
        this.log(ctx.slot, 'team.completed', {
          scope: state.scope,
          member: member.id,
          assignment: assignment.id,
          role: member.role,
          text: assignment.text,
        });
        return {};
      }
      if (outcome.status === 'waiting') {
        this.log(ctx.slot, 'team.waiting', {
          scope: state.scope,
          member: member.id,
          assignment: assignment.id,
          waits: outcome.waits,
        });
        return { out: outcome };
      }
      if (outcome.status === 'paused') return { out: outcome };
      if (statusOfAssignment(assignment) === 'stopped' || controller.signal.aborted) {
        assignment.error =
          statusOfMember(member) === 'released' ? 'MEMBER_REMOVED' : (assignment.error ?? 'MEMBER_STOPPED');
        if (statusOfAssignment(assignment) !== 'stopped') {
          assignment.status = 'failed';
          assignment.endedAt = new Date().toISOString();
        }
        if (statusOfMember(member) !== 'released') member.status = 'idle';
        ctx.save('team.stopped');
        return {};
      }
      assignment.status = 'failed';
      assignment.error =
        outcome.status === 'cancelled'
          ? 'CANCELLED'
          : 'reason' in outcome
            ? outcome.reason
            : outcome.status;
      assignment.endedAt = new Date().toISOString();
      if (statusOfMember(member) !== 'released') member.status = 'idle';
      ctx.save('team.failed');
      this.log(ctx.slot, 'team.failed', {
        scope: state.scope,
        member: member.id,
        assignment: assignment.id,
        reason: assignment.error,
      });
      return {};
    } catch (error) {
      if (statusOfAssignment(assignment) !== 'stopped') {
        assignment.status = 'failed';
        assignment.endedAt = new Date().toISOString();
      }
      assignment.error = errorCode(error);
      if (statusOfMember(member) !== 'released') member.status = 'idle';
      ctx.save('team.failed');
      return {};
    } finally {
      this.memberRuns.delete(assignment.id);
    }
  }
  private editFrameGraph(
    ctx: Execution,
    agent: Instance,
    operations: GraphEditOperation,
    reason?: string,
  ): GraphEditRecord {
    if (!this.graphEditor) throw Error('GRAPH_EDIT_UNAVAILABLE');
    if (Array.isArray(operations.addEdges) && operations.addEdges.some((edge) => edge?.kind === 'memory'))
      throw Error('CAPABILITY_ESCALATION memory');
    const editor = agent.definition;
    const allowed = this.grantable(agent);
    const prior = new Map(ctx.frame.graph.nodes.map((node) => [node.id, node]));
    const checkNode = (node: Node, before: Node | undefined, configChanged: boolean) => {
      if (ENDPOINT_NODE_TYPES.includes(node.type))
        throw Error('ENDPOINT_NODE_FORBIDDEN ' + node.type);
      if (node.type === 'module' || node.type === 'call' || node.type === 'subgraph') {
        if (!before || configChanged) throw Error('NODE_EDIT_FORBIDDEN ' + node.type);
        return;
      }
      if (node.type === 'tool' && (!before || configChanged)) {
        const name = String((node.config as Values)?.name ?? '');
        if (WRITE_SHELL_TOOLS.includes(name) && !allowed.has(name))
          throw Error('CAPABILITY_ESCALATION ' + name);
        return;
      }
      if (node.type === 'agent' && (!before || configChanged)) {
        let after: AgentDefinition;
        try {
          after = definition(this.job.catalog, node.config);
        } catch (error) {
          throw Error(errorMessage(error));
        }
        let previous: AgentDefinition | undefined;
        if (before) {
          try {
            previous = definition(this.job.catalog, before.config);
          } catch {
            previous = undefined;
          }
        }
        for (const flag of MANAGEMENT_FLAGS)
          if (after[flag] === true && previous?.[flag] !== true)
            throw Error('CAPABILITY_ESCALATION ' + flag);
        for (const tool of [...(after.tools ?? []), ...(after.optionalTools ?? [])])
          if (WRITE_SHELL_TOOLS.includes(tool) && !allowed.has(tool))
            throw Error('CAPABILITY_ESCALATION ' + tool);
        const capability = capabilityEscalation(after, editor);
        if (capability) throw Error('CAPABILITY_ESCALATION ' + capability);
      }
    };
    for (const raw of operations.addNodes ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      checkNode(raw as Node, undefined, true);
    }
    for (const raw of operations.updateNodes ?? []) {
      if (!raw || typeof raw !== 'object' || typeof (raw as { id?: unknown }).id !== 'string') continue;
      const patch = raw as { id: string; config?: unknown };
      const before = prior.get(patch.id);
      if (!before) continue;
      if (ENDPOINT_NODE_TYPES.includes(before.type))
        throw Error('ENDPOINT_NODE_FORBIDDEN ' + before.type);
      if (patch.config === undefined) continue;
      if (!patch.config || typeof patch.config !== 'object' || Array.isArray(patch.config)) continue;
      const after = structuredClone(before);
      after.config = structuredClone(patch.config as Values);
      checkNode(after, before, true);
    }
    for (const id of operations.removeNodes ?? []) {
      if (typeof id !== 'string') continue;
      const before = prior.get(id);
      if (before && ENDPOINT_NODE_TYPES.includes(before.type))
        throw Error('ENDPOINT_NODE_FORBIDDEN ' + before.type);
    }
    const record = this.graphEditor(ctx.frame, operations, {
      by: editor.name,
      nodeInvocationId: ctx.slot.id,
      ...(reason ? { reason } : {}),
    });
    this.log(ctx.slot, 'graph.edit', { frame: ctx.frame.id, edit: record });
    return record;
  }
  shellPolicy() {
    const current = this.current().grants.shell ?? 'ask';
    const override = this.job.shellPolicy ?? 'workspace';
    return {
      override,
      effective: current === 'deny' ? 'deny' as const : override === 'workspace' ? current : override,
    };
  }
  policy(name: string) {
    if (name === 'shell') return this.shellPolicy().effective;
    if (!builtins.includes(name)) return 'allow';
    if (
      ['write_file', 'apply_patch'].includes(name) &&
      (this.current().write === false || this.ws.write === false)
    )
      return 'deny';
    const a = this.ws.grants[name] ?? 'deny',
      b = this.current().grants[name] ?? 'deny';
    return a === 'deny' || b === 'deny' ? 'deny' : a === 'ask' || b === 'ask' ? 'ask' : 'allow';
  }
  private client(model: Model) {
    const id = model.credential!;
    const provider = item(this.job.catalog, 'providers', id).value;
    const fixture = this.config.client?.(model);
    const run = (r: Request, stream: boolean) =>
      this.config.limit.call(async () => {
        this.checkModel(model);
        const client =
          fixture ?? createClient(model, { apiKey: this.config.library.credential(id, provider) });
        const stop = this.config.shutdown;
        const signal = r.signal ? AbortSignal.any([r.signal, stop]) : stop;
        const reply = await client[stream ? 'stream' : 'complete']({ ...r, signal });
        if (stop.aborted && !r.signal?.aborted && reply.status === 'cancelled')
          return { ...reply, status: 'incomplete' as const, code: 'SERVICE_STOPPED' };
        return reply;
      });
    return { model, stream: (r: Request) => run(r, true), complete: (r: Request) => run(r, false) };
  }
  checkModel(m: Model) {
    validateModel(m);
    const id = m.credential!;
    const provider = item(this.job.catalog, 'providers', id).value;
    const current = this.config.library.provider(id).value;
    if (current.baseURL !== provider.baseURL || current.protocol !== provider.protocol)
      throw Error('PROVIDER_REVOKED');
    if (this.config.library.credential(id, provider)) return;
    // 测试注入的模型替身不要求真实凭据；但启动时已有凭据的供应商在凭据丢失时仍按系统暂停处理。
    const availableAtStart = (provider as { available?: unknown }).available === true;
    if (!this.config.client || availableAtStart) throw Error('MISSING_CREDENTIAL ' + id);
  }
  /**
   * 节点校验阶段使用：启动前要求模型、供应商与凭据完整；运行中若仅有凭据或目标临时不可用，
   * 交给实际调用模型前的核对转为系统暂停，不在调度校验处直接判为节点失败。
   */
  checkModelForValidation(m: Model) {
    if (!this.job.run) {
      this.checkModel(m);
      return;
    }
    validateModel(m);
    item(this.job.catalog, 'providers', m.credential!).value;
  }
  /** 解析与结构检查；凭据与临时可用性在真正调用模型前由 agent() 核对并转为系统暂停。 */
  private checkModelShape(m: Model) {
    validateModel(m);
    item(this.job.catalog, 'providers', m.credential!).value;
  }
  /** 暂停发生在模型请求尚未收到回复时撤回该临时步骤，恢复后重新准备同一调用。 */
  private rollbackPendingRequest(inv: Invocation) {
    const pendingId = inv.pending?.requestId;
    if (!pendingId) return;
    const index = inv.requests.findIndex((step) => step.requestId === pendingId);
    if (index >= 0) {
      const step = inv.requests[index]!;
      if (!step.reply) {
        inv.requests.splice(index, 1);
        if (step.kind === 'business' || step.kind === 'summary')
          inv.steps = Math.max(0, inv.steps - 1);
      }
    }
    delete inv.pending;
  }
  private pauseModel(ctx: Execution, error: unknown, model?: Model) {
    const message = errorMessage(error);
    const code = modelPauseCode(error) ?? 'MODEL_UNAVAILABLE';
    const id = model?.credential ?? model?.id ?? message.split(' ').slice(1).join(' ');
    const run = this.job.run;
    if (ctx.signal.aborted || run.status === 'cancelling') return { status: 'cancelled' as const };
    run.status = 'pausing';
    if (code === 'MODEL_UNAVAILABLE') {
      const failure = /^[A-Z][A-Z0-9_]{1,63}$/.test(message) ? message : 'MODEL_REQUEST_FAILED';
      addPauseReason(run, 'MODEL_REQUEST_FAILED ' + failure);
      ctx.slot.reason = failure;
    } else addPauseReason(run, 'MODEL_UNAVAILABLE ' + code + ' ' + (id || ''));
    try {
      ctx.save('model.unavailable');
    } catch {
      // 保存失败时由正常检查点失败路径处理。
    }
    return { status: 'paused' as const };
  }
  private tools(ctx: Execution, cwd: string, agent?: Instance, extra: Tool[] = []) {
    const current = this.current();
    const key = agent?.id ?? ctx.slot.id;
    let shell = this.shells.get(key);
    if (!shell) {
      shell = createShellTools({
        cwd,
        restrictCwd: cwd !== this.ws.path,
        stream: this.redact.stream,
        onExit: (exit) => {
          const op = Object.values(this.job.operations).find(
            (o) => o.kind === 'shell' && o.intent.process_id === exit.process_id,
          );
          if (!op) return;
          op.exit = { ...exit };
          if (op.intent.background && exit.confirmed && op.evidence) op.status = 'confirmed';
          // Keep an open question addressable until settlement checks the new evidence.
          const pending = this.job.interactions[op.id + '-' + op.version];
          if (!pending || !['Pending', 'Answered'].includes(pending.status)) op.version++;
          if (!op.intent.background) this.recordExit();
        },
        owner: agent
          ? {
              id: agent.id,
              notify: (exit) => {
                if (agent.state === 'disposed') return;
                enqueue(agent, { id: exit.process_id!, source: 'shell.exit', text: JSON.stringify(exit) });
                this.recordExit();
              },
            }
          : undefined,
      });
      this.shells.set(key, shell);
    }
    const files = createFileTools(
      { cwd, writable: this.ws.write !== false && current.write !== false },
      this.config.locks,
      agent ? 'agent' : 'workflow',
    );
    return new Registry([...files, askUser(), ...shell.tools, ...extra]);
  }
  private recordExit() {
    // An exit event runs outside dispatch. Keep the in-memory evidence for the next checkpoint on I/O failure.
    try {
      this.flush?.();
    } catch {
      this.job.cleanup = [...new Set([...(this.job.cleanup ?? []), 'EXIT_CHECKPOINT_FAILED'])];
    }
  }
  private proofWorkspace(op: Operation, cwd: string) {
    const ws = this.current();
    if (cwd === ws.path) return ws;
    if (
      cwd !== op.cwd ||
      !Object.values(this.job.operations).some(
        (x) =>
          x.kind === 'git' &&
          x.status === 'confirmed' &&
          x.intent.step === 'create' &&
          (x.intent.tree as Values)?.path === cwd,
      )
    )
      return;
    return { ...ws, path: cwd };
  }
  private proof(op: Operation, cwd: string) {
    const ws = this.proofWorkspace(op, cwd);
    if (!ws) return;
    if (op.kind !== 'stop') return evidence(op, ws);
    const id = op.intent.process_id;
    if (!id) return;
    const shell = Object.values(this.job.operations).find(o =>
      o.kind === 'shell' && o.intent.background === true && o.intent.process_id === id &&
      o.intent.owner === op.intent.owner && o.cwd === op.cwd);
    const exit = shell?.exit;
    if (exit?.confirmed === true && exit.process_id === id)
      return ok({ process_id: id, reason: exit.reason, code: exit.code });
  }
  private observe(op: Operation) {
    const ws = op.kind === 'files' && this.proofWorkspace(op, op.cwd ?? this.ws.path);
    return observation(op, ws ? fileStates(op, ws) : undefined);
  }
  log(slot: Slot, type: string, detail: unknown) {
    this.job.trace.push({
      id: randomUUID(),
      nodeInvocationId: slot.id,
      time: new Date().toISOString(),
      type,
      detail: this.redact.clean(detail),
    });
  }
  prompt(slot: Slot, id: string, prompt: Prompt) {
    const map = this.job.interactions;
    if (!Object.hasOwn(map, id)) map[id] = interaction(slot.id, this.redact.clean(prompt), id);
    const item = map[id];
    if (
      item.source !== slot.id ||
      item.kind !== prompt.kind ||
      ['Invalidated', 'Cancelled'].includes(item.status)
    )
      throw Error('STALE_INTERACTION');
    return item;
  }
  result(slot: Slot, id: string, prompt: Prompt) {
    const item = this.prompt(slot, id, prompt);
    if (item.status === 'Pending') return;
    if (item.status === 'Consumed') return labels(item);
    return consume(item);
  }
  waiting(ctx: Execution, items: Wait[], role?: string): Outcome {
    const ids: string[] = [];
    for (const wait of items) {
      if (wait.kind === 'childInvocation') {
        ids.push(wait.id);
        continue;
      }
      if (wait.kind === 'interaction') {
        const prompt = wait.prompt.kind === 'shell_approval' ? {
          ...wait.prompt,
          details: {
            ...(wait.prompt.details as Values),
            node: ctx.node.id,
            role,
          },
        } : wait.prompt;
        this.prompt(ctx.slot, wait.id, prompt);
        ids.push(wait.id);
      } else {
        const op = this.job.operations[wait.id];
        if (!op) throw Error('MISSING_INTENT');
        const id = op.id + '-' + op.version;
        const agent = role !== undefined && ['shell', 'stop', 'files', 'mcp'].includes(op.kind);
        const options = agent ? choices(op).map(key => actions[key]) : ['提交核对依据', '终止'];
        const prior = op.retryOf && this.job.operations[op.retryOf]?.decisions?.at(-1);
        const last = op.decisions?.at(-1);
        const observed = agent ? this.observe(op) : '';
        const details = agent ? {
          operationId: op.id, version: op.version,
          stage: ctx.node?.label ?? ctx.node?.id ?? ctx.slot.id, role,
          summary: this.redact.text(summary(op)).slice(0, 500), failure: op.failure, observed,
          process: op.intent.process_id,
          exitReason: op.exit?.reason, exitCode: op.exit?.code,
          change: last && (last.observation === observed ? '证据无变化' : '证据已变化'),
          attempt: op.attempt ?? 1,
          previous: prior && { action: actions[prior.action], note: prior.note },
        } : op;
        this.prompt(ctx.slot, id, {
          kind: 'reconciliation',
          title: '外部操作结果未知',
          details,
          questions: [
            ...choose('reconciliation', '如何处理？', options).questions,
            { question: agent ? '补充说明' : '核对依据', type: 'text', required: false },
          ],
        });
        ids.push(id);
      }
    }
    return { status: 'waiting', waits: ids, reason: items[0]?.kind };
  }
  private settle(ctx: Execution, wait: Wait, entry: Entry, cwd: string): Settlement | undefined {
    if (wait.kind === 'childInvocation') return;
    if (wait.kind === 'reconciliation') {
      const op = this.job.operations[wait.id];
      const question = this.job.interactions[op.id + '-' + op.version];
      if (entry.key !== op.id || (op.source && op.source !== ctx.slot.id) ||
          (question && (question.source !== ctx.slot.id || question.kind !== 'reconciliation')))
        throw Error('STALE_INTERACTION');
      let result = this.proof(op, cwd);
      if (question?.status === 'Answered') {
        const answer = consume(question);
        const selected = answer[0][0];
        const note = this.redact.text(answer[1]?.[0]?.trim() ?? '');
        if (note) (op.remarks ??= []).push(note);
        const action = (Object.keys(actions) as Action[]).find(key => actions[key] === selected);
        const details = question.details as Values | undefined;
        if (action && details?.operationId === op.id && details.version === op.version) {
          const allowed = choices(op).includes(action);
          (op.decisions ??= []).push({
            version: op.version, action, ...(note ? { note } : {}),
            observation: String(details.observed),
            outcome: result ? 'verified' : allowed ? 'unknown' : 'restricted',
          });
          if (!result && allowed && (action === 'skip' || action === 'retry'))
            result = manualResult(op, action, note || undefined);
        } else if (!result && selected === legacyFailure && missingShellExit(op)) {
          result = fail('SHELL_RESULT_UNKNOWN', {
            process_id: op.intent.process_id,
            hint: '用户确认进程未启动或已结束，退出结果未知。请先核查已有影响，勿自动重试原命令。',
          });
        }
        op.version++;
        if (!result && selected === '终止') throw Error('UNRESOLVED_EFFECT');
      } else if (result && question) invalidate(question);
      if (result) {
        op.status =
          result.status === 'success' ? 'confirmed' : result.code === 'NOT_APPLIED' ? 'absent' :
            op.kind === 'mcp' && result.code === 'OPERATION_SKIPPED' ? 'unknown' : 'partial';
        // The user's direction is delivered through the tool entry. Keep external evidence intact.
        if (result.status === 'success' || !['OPERATION_SKIPPED', 'AGENT_RETRY_REQUESTED'].includes(result.code))
          op.evidence = result;
        op.version++;
        entry.result = result;
        ctx.save('operation.reconciled');
        if (op.kind === 'files') this.config.locks.clear(paths(op.intent));
      }
      return result;
    }
    const item = this.prompt(ctx.slot, wait.id, wait.prompt);
    if (item.status === 'Pending') return;
    const answers = item.status === 'Consumed' ? labels(item) : consume(item);
    if (wait.next === 'authorize') return { approved: answers[0][0] === '允许' };
    return ok(
      item.answer,
      item.questions.map((q, i) => q.question + ' ' + (answers[i].join('、') || '已跳过')).join('\n'),
    );
  }
  private host(
    ctx: Execution,
    cwd: string,
    invocationId: string,
    settle?: AgentOptions['settle'],
    signal?: AbortSignal,
  ): Host {
    const filter = this.redact;
    return {
      cwd,
      signal: signal ?? ctx.signal,
      paused: ctx.paused,
      policy: (call) => this.policy(call.name),
      beforeIntent: settle ? intent => conflict(Object.values(this.job.operations), intent as Values) : undefined,
      emit: (payload) =>
        this.config.notify({
          runId: this.job.run.id,
          type: 'stream.delta',
          payload: filter.clean({ invocationId, payload }),
        }),
      settle: (wait, entry) => settle?.(wait) ?? this.settle(ctx, wait, entry, cwd),
      save: (entry) => {
        if (entry?.intent !== undefined) {
          const intent = entry.intent as Values;
          const op: Operation = (this.job.operations[entry.key] ??= {
            id: entry.key,
            invocationId,
            source: ctx.slot.id,
            cwd,
            kind: String(intent.kind),
            intent,
            status: 'unknown',
            version: 1,
          });
          if (entry.result?.status === 'waiting' && entry.result.wait.kind === 'reconciliation') {
            op.invocationId ??= invocationId;
            op.failure ??= entry.result.wait.failure ?? (op.exit ? 'EXIT_UNCONFIRMED' : 'RESULT_MISSING');
          }
          if (!op.attempt && settle && op.kind === 'shell' && !intent.background) {
            const operations = Object.values(this.job.operations);
            const prior = operations.findLast(other => other.invocationId === invocationId &&
              other.decisions?.at(-1)?.action === 'retry' && other.decisions.at(-1)?.outcome === 'unknown' &&
              !operations.some(next => next.retryOf === other.id));
            if (prior) op.retryOf = prior.id;
            op.attempt = (prior ? prior.attempt ?? 1 : 0) + 1;
          }
          if (
            entry.result &&
            entry.result.status !== 'waiting' &&
            entry.result.status !== 'cancelled' &&
            !op.decisions?.some(d => d.action === 'skip' && d.outcome === 'unknown') &&
            op.status === 'unknown'
          ) {
            op.status =
              entry.result.status === 'success'
                ? 'confirmed'
                : entry.result.code === 'SPAWN_FAILED' ||
                    (op.kind === 'mcp' && entry.result.code === 'MCP_NOT_SENT')
                  ? 'absent'
                  : op.kind === 'mcp' && entry.result.code === 'MCP_TOOL_ERROR'
                    ? 'confirmed'
                    : 'partial';
            if (
              op.kind === 'shell' &&
              op.intent.background &&
              entry.result.status === 'success' &&
              !op.exit?.confirmed
            )
              op.status = 'unknown';
            op.evidence = entry.result;
            op.version++;
          }
        }
        ctx.save(entry?.intent !== undefined && !entry.result ? 'operation.intent' : 'tool.checkpoint');
      },
    };
  }
  async judge(ctx: Execution, model: Model): Promise<Outcome> {
    const state = ctx.slot.state as { result?: boolean | null; invalid?: number };
    const config = ctx.node.config;
    const retries = Number(config.retries ?? 1);
    while (state.result === undefined) {
      if (ctx.paused()) return { status: 'paused' };
      const request = judgeRequest(ctx, model);
      let reply;
      try {
        reply = await this.client(model).complete(request);
      } catch (error) {
        return this.pauseModel(ctx, error, model);
      }
      if (ctx.signal.aborted || reply.status === 'cancelled') return { status: 'cancelled' };
      if (this.config.shutdown.aborted) return { status: 'paused' };
      if (reply.status === 'failed') return this.pauseModel(ctx, Error(reply.code), model);
      const result = decision(reply);
      if (result !== undefined) state.result = result;
      else {
        state.invalid = (state.invalid ?? 0) + 1;
        if (state.invalid > retries) state.result = null;
      }
      ctx.save('judge.replied');
    }
    if (state.result === null) {
      const id = ctx.slot.id + ':judge';
      const prompt = choose('judge_unresolved', String(config.question), ['是','否','终止'], { materials: ctx.input });
      const answer = this.result(ctx.slot, id, prompt);
      if (!answer) return this.waiting(ctx,[{kind:'interaction',id,next:'settle',prompt}]);
      if (answer[0][0] === '终止') return {status:'cancelled'};
      state.result = answer[0][0] === '是';
      ctx.save('judge.resolved');
    }
    return {status:'completed',output:binaryOutput(ctx.input,String(config.passThrough),state.result)};
  }
  async independent(ctx: Execution, args: Values): Promise<Outcome> {
    const state = ctx.slot.state as { batch?: Batch };
    const name = String(ctx.node.config.name);
    const cwd = this.ws.path;
    const registry = this.tools(ctx, cwd).bind([name]);
    const b = (state.batch ??= batch(registry, [{ id: ctx.slot.id, name, arguments: args }], null));
    const host = this.host(ctx, cwd, ctx.slot.id);
    let status = await dispatch(b, registry, host);
    const first = b.entries[0];
    if (first.result?.status === 'waiting' && first.result.wait.kind === 'reconciliation')
      status = await dispatch(b, registry, host);
    if (status === 'waiting' && first.result?.status === 'waiting')
      return this.waiting(ctx, [first.result.wait]);
    if (status === 'paused') return { status };
    if (first.result?.status !== 'success')
      return {
        status: 'failed',
        reason: first.result?.status === 'error' ? first.result.code : 'CANCELLED',
      };
    return { status: 'completed', output: { text: first.result.modelContent } };
  }
  canClean(path: string) {
    return !Object.values(this.job.operations).some(
      (o) =>
        o.status === 'unknown' &&
        (o.cwd === path ||
          (o.kind === 'git' && o.intent.step !== 'remove' && (o.intent.tree as Values)?.path === path)),
    );
  }
  get worktrees() {
    return this.config.worktrees;
  }
  workspace() {
    const w = this.current();
    if (w.write === false || this.ws.write === false) throw Error('WORKSPACE_READ_ONLY');
    return w.path;
  }
  operation(key: string, value?: import('@weave/workflow-modules/shared').Effect) {
    if (value)
      this.job.operations[key] = {
        id: key,
        version: (this.job.operations[key]?.version ?? 0) + 1,
        ...value,
      };
    return this.job.operations[key];
  }
  async invalidate(ids: string[]) {
    for (const q of Object.values(this.job.interactions)) if (ids.includes(q.source)) invalidate(q);
    for (const a of Object.values(this.job.agents))
      if (ids.includes(a.scope)) await this.releaseRole(a.id, a.scope);
  }
  roles() {
    return [...new Set(this.job.catalog['agent-templates'].map((r) => r.id))];
  }
  checkRole(d: AgentDefinition) {
    const model = modelFor(this.job.catalog, d);
    this.checkModelShape(model);
    if (model.tools === false) throw Error('TOOLS_NOT_SUPPORTED');
    if (!d.name?.trim() || !d.systemPrompt?.trim()) throw Error('INVALID_ROLE');
    for (const name of d.tools ?? [])
      if (!builtins.includes(name) || this.policy(name) === 'deny') throw Error('TOOL_REVOKED ' + name);
  }
  role(template: string, override?: { model?: string }) {
    const d = definition(this.job.catalog, { template });
    if (override) d.model = override.model;
    const model = modelFor(this.job.catalog, d);
    this.checkModelShape(model);
    if (model.tools === false) throw Error('TOOLS_NOT_SUPPORTED');
    return d;
  }
  createRole(slot: Slot, d: AgentDefinition, env?: string[]) {
    const model = modelFor(this.job.catalog, d);
    this.checkModelShape(model);
    const agent = createInstance(slot.id, d, model, env ?? [process.platform, this.ws.path]);
    this.job.agents[agent.id] = agent;
    return agent.id;
  }
  async releaseRole(id: string, scope: string) {
    const a = this.job.agents[id];
    if (!a || !(await this.release(a, scope))) throw Error('CLEANUP_UNCONFIRMED');
  }
  async agent(
    ctx: Execution,
    o: AgentOptions,
  ): Promise<{ agent: Instance; inv: Invocation; outcome: Outcome }> {
    const state = ctx.slot.state;
    const scope = o.frameOwner===undefined ? ctx.slot.id : JSON.stringify([ctx.run.id,ctx.frame.id,o.frameOwner]);
    if (o.frameOwner !== undefined && o.frameOwner !== ctx.node.id) throw Error('FOREIGN_INSTANCE');
    const map = (state.calls ??= {}) as Record<string, { id: string; invocation: string }>;
    let ref = map[o.key];
    const cwd = o.cwd ?? this.ws.path;
    if (!ref) {
      const existing = o.reuse ? this.job.agents[o.reuse] : undefined;
      if (o.reuse && existing?.scope !== scope) throw Error('FOREIGN_INSTANCE');
      let definition = existing?.definition ?? o.definition;
      if (definition.optionalTools?.length) {
        const optionalTools = definition.optionalTools.filter(
          (name) => !['skill', 'read_skill_resource'].includes(name) && !name.startsWith('mcp__'),
        );
        definition = { ...definition, optionalTools };
      }
      let preparedCapabilities: Record<string, unknown> | undefined;
      if (!o.reuse && this.config.capabilities) {
        const prepared = await this.config.capabilities.prepare({
          job: this.job,
          workspaceId: this.job.workspaceId,
          runId: this.job.run.id,
          slotId: ctx.slot.id,
          nodeId: nodeLocation(ctx.run.root,ctx.frame,ctx.node.id) ?? ctx.node.id,
          workspace: this.current(),
          definition,
        });
        if (prepared?.definition) definition = prepared.definition;
        preparedCapabilities = prepared?.capabilities;
      }
      let model: Model;
      try {
        model = existing?.model ?? modelFor(this.job.catalog, definition);
        this.checkModel(model);
      } catch (error) {
        if (modelPauseCode(error)) {
          const paused = this.pauseModel(ctx, error) as { status: 'paused' };
          return {
            agent: undefined as unknown as Instance,
            inv: undefined as unknown as Invocation,
            outcome: paused,
          };
        }
        throw error;
      }
      const env = [process.platform, cwd];
      if (definition.tools?.includes('shell')) env.push(interpreter());
      const a = existing ?? createInstance(scope, definition, model, env);
      if (!a || a.scope !== scope) throw Error('FOREIGN_INSTANCE');
      if (!o.reuse && preparedCapabilities) a.capabilities = preparedCapabilities;
      this.job.agents[a.id] = a;
      const inv = invoke(a, o.task);
      ref = map[o.key] = { id: a.id, invocation: inv.id };
      ctx.save('agent.created');
    }
    const agent = this.job.agents[ref.id];
    if (agent.scope !== scope) throw Error('FOREIGN_INSTANCE');
    const inv = agent.invocations.find((i) => i.id === ref.invocation)!;
    const wasEnded = ended(inv);
    let paused = false;
    const memberWaits: string[] = [];
    if (!wasEnded) {
      const memory = !o.nodeMemory || agent.model.tools === false ? [] : memoryTools(
        this.job, ctx, inv.id, agent.definition.name, this.redact.text,
      );
      const runtime = this;
      const capabilityContext = {
        job: this.job,
        workspaceId: this.job.workspaceId,
        runId: this.job.run.id,
        slotId: ctx.slot.id,
        nodeId: nodeLocation(ctx.run.root,ctx.frame,ctx.node.id) ?? ctx.node.id,
        get workspace() {
          return runtime.current();
        },
        definition: agent.definition,
        agent,
        invocation: inv,
        log: (type: string, detail: unknown) => this.log(ctx.slot, type, detail),
      };
      const capabilityTools = this.config.capabilities?.tools(capabilityContext) ?? [];
      const capabilityNames = new Set(capabilityTools.map((tool) => tool.definition.name));
      const extra = [
        ...(o.extra?.(agent, inv) ?? []),
        ...capabilityTools,
        ...memory,
      ];
      if (agent.definition.agentManage === true)
        extra.push(
          ...agentTeam(
            this.teamScope(ctx, agent, o.scope ?? ctx.frame.id, o.policy),
          ),
        );
      if (agent.definition.graphEdit === true && o.graph !== false)
        extra.push(
          ...graphEditingTools({
            view: () => ({
              frame: ctx.frame.id,
              graph: ctx.frame.graph,
              editable: ctx.frame.graph.nodes
                .filter((node) => {
                  const slot = ctx.frame.slots[node.id];
                  return !slot || slot.status === 'pending';
                })
                .map((node) => node.id),
              active: Object.values(ctx.frame.slots)
                .filter((slot) => !['pending', 'skipped'].includes(slot.status))
                .map((slot) => ({ node: slot.node, status: slot.status })),
            }),
            edit: (operations, reason) => this.editFrameGraph(ctx, agent, operations, reason),
          }),
        );
      const staticNames = extra
        .map((tool) => tool.definition.name)
        .filter((name) => !capabilityNames.has(name));
      if(o.grantedTools) staticNames.push(...o.grantedTools);
      const tools = this.tools(ctx, cwd, agent, extra);
      const signal = o.signal ? AbortSignal.any([ctx.signal, o.signal]) : ctx.signal;
      const host = this.host(
        ctx,
        cwd,
        inv.id,
        (wait) => this.settleAssignment(wait) ?? o.settle?.(wait),
        signal,
      );
      const policy = host.policy!;
      host.policy = (call) => {
        if(o.permitted && !o.permitted(call.name,call.arguments))return 'deny';
        if(call.name==='candidate_diff')return this.policy('read_file');
        if (
          (inv.commits.result || inv.commits.blocker || inv.commits.review) &&
          (['shell', 'write_file', 'apply_patch'].includes(call.name) ||
            call.name.startsWith('mcp__'))
        )
          return 'deny';
        const capabilityPolicy = this.config.capabilities?.policy(
          { ...capabilityContext, step: inv.requests.at(-1) },
          call,
        );
        return capabilityPolicy ?? policy(call);
      };
      const streams = new Map<string, ReturnType<Runtime['redact']['stream']>>();
      let thought: { reasoning?: string; summary?: string } = {};
      const publish = (requestId: string, type: string, text: string) => {
        if (type === 'reasoning') thought.reasoning = (thought.reasoning ?? '') + text;
        if (type === 'reasoning-summary') thought.summary = (thought.summary ?? '') + text;
        const speaker = o.publicSpeaker && type === 'text' &&
          inv.requests.some((s) => s.requestId === requestId && s.kind === 'business')
          ? { ...o.publicSpeaker, role: agent.definition.name, nodeInvocationId: ctx.slot.id }
          : undefined;
        host.emit?.({
          requestId, type, text, nodeInvocationId: ctx.slot.id, instance: agent.id, role: agent.definition.name,
          ...(speaker && { publicSpeaker: speaker }),
        });
      };
      const progress = (step: Step, type: string, text: string) => {
        let stream = streams.get(type);
        if (!stream) {
          stream = this.redact.stream();
          streams.set(type, stream);
        }
        const value = stream.write(text);
        if (value) publish(step.requestId, type, value);
      };
      const advanceOnce = async () => {
        const result = await advance(agent, inv.id, {
          requireFinalText: o.requireFinalText,
          recoverContext: o.recoverContext,
          client: this.client(agent.model),
          tools,
          additionalTools: staticNames,
          ...(this.config.capabilities
            ? {
                toolNames: (_agent: Instance, _inv: Invocation, step?: import('@weave/agent-node').Step) => [
                  ...staticNames,
                  ...(this.config.capabilities!.visible(
                    { ...capabilityContext, agent: _agent, invocation: _inv, step },
                    step,
                  ) ?? []),
                ],
              }
            : {}),
          environment: memory.length
            ? this.redact.clean(memoryEnvironment(memoryGrants(ctx.frame.graph, ctx.node.id)))
            : undefined,
          host,
          save: ctx.save,
          blocked: o.blocked,
          beforePrepare: () => o.beforePrepare?.(agent,inv),
          beforeRequest: () => {
            this.current();
            for (const name of agent.definition.tools ?? [])
              if (this.policy(name) === 'deny') throw Error('TOOL_REVOKED ' + name);
          },
          afterRequest: (step) => {
            // Keep unfinished lines isolated across interleaved channels until the request ends.
            for (const [type, stream] of streams) {
              const tail = stream.end();
              if (tail) publish(step.requestId, type, tail);
            }
            streams.clear();
            if (step.kind === 'business') {
              const summary = step.reply?.blocks.map(b => b.type === 'reasoning-summary' ? b.text : '').join('');
              if (summary) thought.summary = this.redact.text(summary);
              if (thought.reasoning || thought.summary)
                (this.job.localThoughts ??= {})[step.requestId] = thought;
            }
            thought = {};
          },
          progress: (e, s) => {
            if (s.kind === 'business' && (e.type === 'text' || e.type === 'reasoning' || e.type === 'reasoning-summary')) progress(s, e.type, e.text);
          },
          decide: (control) => {
            const response = this.result(ctx.slot, control.id, control.prompt);
            const answer = response?.[0][0];
            const output = response?.[1]?.[0];
            if (answer === '重新请求' && output) return { output: Number(output) };
            if (!answer) return undefined;
            if (control.prompt.kind === 'step_limit') return answer === '结束调用' ? 'end' : 'retry';
            return answer === '重新请求' ? 'retry' : 'end';
          },
        });
        return result;
      };
      for (;;) {
        try {
          await advanceOnce();
        } catch (error) {
          if (!ctx.signal.aborted && modelPauseCode(error)) {
            this.rollbackPendingRequest(inv);
            return { agent, inv, outcome: this.pauseModel(ctx, error, agent.model) };
          }
          throw error;
        }
        if (
          waits(inv).some(
            (w) => w.kind === 'reconciliation' && this.proof(this.job.operations[w.id], cwd),
          )
        ) {
          try {
            await advanceOnce();
          } catch (error) {
            if (!ctx.signal.aborted && modelPauseCode(error)) {
              this.rollbackPendingRequest(inv);
              return { agent, inv, outcome: this.pauseModel(ctx, error, agent.model) };
            }
            throw error;
          }
        }
        if (ctx.signal.aborted || inv.status !== 'waiting') break;
        if (ctx.paused()) {
          paused = true;
          break;
        }
        const pending = waits(inv).flatMap((w) => {
          if (w.kind !== 'childInvocation') return [];
          const found = this.findAssignment(w.id);
          return found ? [found] : [];
        });
        if (!pending.length) break;
        const results = await Promise.all(
          pending.map((found) =>
            this.runAssignment(ctx, found.state, found.member, found.assignment),
          ),
        );
        for (const result of results) {
          if (result.out?.status === 'waiting') memberWaits.push(...result.out.waits);
          if (result.out?.status === 'paused') paused = true;
        }
        if (ctx.signal.aborted) break;
        if (ctx.paused()) paused = true;
        if (memberWaits.length || paused) break;
      }
    }
    let outcome: Outcome;
    if (inv.status === 'waiting' && memberWaits.length)
      outcome = { status: 'waiting', waits: memberWaits, reason: 'agent' };
    else if (inv.status === 'waiting' && paused) outcome = { status: 'paused' };
    else if (inv.status === 'completed')
      outcome = { status: 'completed', output: { text: inv.output!.text, data: inv.output!.data ?? {} } };
    else if (inv.status === 'waiting') outcome = this.waiting(ctx, waits(inv), agent.definition.name);
    else if (inv.status === 'paused') outcome = { status: 'paused' };
    else
      outcome = {
        status: inv.status === 'blocked' ? 'blocked' : 'failed',
        reason: inv.reason ?? inv.status,
      };
    return { agent, inv, outcome };
  }
  async release(a: Instance, scope: string) {
    const released = await dispose(a, scope, this.shells.get(a.id)?.close);
    if (this.config.capabilities?.release && a.invocations.length) {
      try {
        await this.config.capabilities.release({
          job: this.job,
          workspaceId: this.job.workspaceId,
          runId: this.job.run.id,
          slotId: scope,
          nodeId: '',
          workspace: this.current(),
          definition: a.definition,
          agent: a,
          invocation: a.invocations.at(-1)!,
        });
      } catch {
        // Capability cleanup is best effort; process ownership and checkpoints stay authoritative.
      }
    }
    return released;
  }
  async stopCall(id:string,scope:string) {
    const agent=this.job.agents[id];
    if(!agent || agent.scope!==scope)throw Error('FOREIGN_INSTANCE');
    const inv=agent.invocations.at(-1);
    if(inv)for(const wait of waits(inv)){
      const key = this.interactionId(wait);
      const pending = key && this.job.interactions[key];
      if(pending)invalidate(pending,true);
    }
    cancel(agent);
    await this.closeTools(id);
  }
  async closeTools(id: string) {
    const shell = this.shells.get(id);
    if (shell && !(await shell.close())) throw Error('CLEANUP_UNCONFIRMED');
    this.shells.delete(id);
  }
  async stopProcesses() {
    await Promise.all([...this.shells.values()].map((s) => s.close()));
  }
  async close(final: boolean) {
    const failed: string[] = [];
    for (const [key, s] of this.shells) if (!(await s.close())) failed.push(key);
    if (final) {
      for (const a of Object.values(this.job.agents))
        if (!(await this.release(a, a.scope))) failed.push(a.id);
    }
    return failed;
  }
}
