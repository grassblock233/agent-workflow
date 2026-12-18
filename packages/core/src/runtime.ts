import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import {
  advance,
  cancel,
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
import { Conflict } from '@weave/dao';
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
  define,
  schema,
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
  slots,
  type Run,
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
  ContextEntry,
  ContextEntrySource,
  ContextRunPool,
  ContextScope,
  Interaction,
  Operation,
  ProjectContext,
  Resource,
  Workspace,
  Workflow,
  Trace,
  ShellPolicy,
  RerunOrigin,
} from './public';
import { Library, item, resolveModel, builtins } from './catalog';
import {
  capability,
  CONTEXT_DEFAULTS,
  contextAddEntry,
  contextAppendEntries,
  contextDeleteEntry,
  contextFromConfig,
  contextPoolFromValue,
  contextProjectPath,
  contextUpdateEntry,
  normalizeContextNodeConfig,
  readContextAt,
  saveContextAt,
  type ContextPoolConfig as RuntimeContextPoolConfig,
  type ContextGrant,
  type ContextRef,
} from './contexts';
import type { Events } from './events';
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
  workflowVersion: number;
  workspaceId: string;
  catalog: Catalog;
  interactions: Record<string, Interaction>;
  agents: Record<string, Instance>;
  operations: Record<string, Operation>;
  trace: Trace[];
  title: string;
  startInputs?: Values;
  shellPolicy?: ShellPolicy;
  handoff?: import('./public').Snapshot['handoff'];
  cleanup?: string[];
  contexts?: Record<string, ContextRunPool>;
  contextConfig?: Record<string, RuntimeContextPoolConfig>;
  teams?: Record<string, TeamState>;
  teamSerial?: number;
  rerunOf?: RerunOrigin;
};
export type Config = {
  library: Library;
  events: Events;
  client?: (model: Model) => Client;
  limit: Limiter;
  shutdown: AbortSignal;
  locks: WriteCoordinator;
  worktrees?: string;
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
export const allSlots = (job: Job) => [...frames(job.run.root)].flatMap((f) => [...slots(f), ...f.history]);
export function getWorkspace(job: Job) {
  return item(job.catalog, 'workspaces', job.workspaceId).value;
}
export function modelFor(c: Catalog, d: AgentDefinition) {
  const m = item(c, 'models', d.model ?? 'default').value;
  return resolveModel(m, item(c, 'providers', m.providerId).value);
}
export function definition(c: Catalog, config: Values): AgentDefinition {
  const row = config.template
    ? config.version == null
      ? item(c, 'agent-templates', String(config.template))
      : c['agent-templates'].find((r) => r.id === config.template && r.version === config.version)
    : undefined;
  if (config.template && !row) throw Error('VERSION_UNAVAILABLE ' + config.template);

  const def = structuredClone((row?.value ?? config.definition) as AgentDefinition);
  if (!def) throw Error('MISSING_AGENT');
  for (const key of [
    'tools',
    'model',
    'temperature',
    'maxOutput',
    'context',
    'maxSteps',
    'enableFinishTask',
    'resultBudget',
    'parallel',
  ] as const)
    if (Object.hasOwn(config, key)) Object.assign(def, { [key]: config[key] });
  return def;
}
function paths(intent: Values) {
  return (intent.paths ?? []) as string[];
}
export function evidence(op: Operation, workspace: Workspace): Finished | undefined {
  if (op.kind === 'shell' && op.exit?.confirmed && op.exit.process_id === op.intent.process_id) {
    if (op.intent.background)
      return ok({ process_id: op.exit.process_id, cwd: op.exit.cwd, status: 'exited', exit: op.exit });
    return op.exit.reason === 'exit' && op.exit.code === 0
      ? ok(op.exit)
      : fail(op.exit.reason === 'timeout' ? 'TIMEOUT' : 'COMMAND_FAILED', op.exit);
  }
  if (op.kind !== 'files') return;
  const changes = op.intent.changes as { path: string; dest: string; before?: string; after?: string }[];
  const inspect = (path: string) => {
    try {
      if (realpathSync(path) !== path) return 'UNKNOWN';
      return digest(readFileSync(path));
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'UNKNOWN';
    }
  };
  const roots = [workspace.path, ...(workspace.roots?.map((r) => r.path) ?? [])];
  const rows = changes.map((c) => {
    if (
      ![c.path, c.dest].every((p) =>
        roots.some((root) => p.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))),
      )
    )
      return 'unknown';
    const current = inspect(c.path),
      dest = inspect(c.dest);
    if (dest === c.after && (c.path === c.dest || current === undefined)) return 'changed';
    if (current === c.before && (c.path === c.dest || dest === undefined)) return 'absent';
    return 'unknown';
  });
  if (rows.includes('unknown')) return;
  return rows.every((x) => x === 'changed')
    ? ok({ verified: rows })
    : fail(rows.every((x) => x === 'absent') ? 'NOT_APPLIED' : 'PARTIAL', rows);
}
type AgentOptions = {
  nodeMemory?: boolean;
  key: string;
  task: string;
  definition: AgentDefinition;
  cwd?: string;
  extra?: (agent: Instance, inv: Invocation) => Tool[];
  settle?: (wait: Wait) => Finished | undefined;
  blocked?: () => string | undefined;
  reuse?: string;
  publicSpeaker?: { discussion: string; topic: string };
  contexts?: ContextGrant[];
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
    const w = this.config.library.current('workspaces', this.job.workspaceId).value;
    if (w.path !== this.ws.path || realpathSync(w.path) !== w.path) throw Error('WORKSPACE_REVOKED');
    return w;
  }
  private contextProjectPath() {
    return contextProjectPath(this.job.workspaceId, this.ws.path);
  }
  private contextMaps() {
    this.job.contexts ??= {};
    this.job.contextConfig ??= {};
    return { pools: this.job.contexts, configs: this.job.contextConfig };
  }
  private poolConfig(
    value: ProjectContext,
    id: string,
    persistent: boolean,
    frameId?: string,
  ): RuntimeContextPoolConfig {
    return {
      id,
      name: value.name,
      scope: value.scope,
      capacity: value.capacity,
      rules: structuredClone(value.rules),
      ...(value.compression ? { compression: structuredClone(value.compression) } : {}),
      ...(value.workflowId ? { workflowId: value.workflowId } : {}),
      persistent,
      ...(frameId !== undefined ? { frameId } : {}),
    };
  }
  private poolValue(config: RuntimeContextPoolConfig, state?: ContextRunPool): ProjectContext {
    const pool = state ?? this.job.contexts?.[config.id];
    return {
      name: config.name,
      scope: config.scope,
      capacity: config.capacity,
      rules: structuredClone(config.rules),
      ...(config.compression ? { compression: structuredClone(config.compression) } : {}),
      ...(config.workflowId ? { workflowId: config.workflowId } : {}),
      entries: structuredClone(pool?.entries ?? []),
      ...(pool?.warning !== undefined ? { warning: pool.warning } : {}),
      ...(pool?.updatedAt !== undefined ? { updatedAt: pool.updatedAt } : {}),
    };
  }
  private setJobPool(poolId: string, value: ProjectContext) {
    const { pools } = this.contextMaps();
    pools[poolId] = contextPoolFromValue(poolId, value);
  }
  private contextPoolState(poolId: string, scope: ContextScope): {
    config: RuntimeContextPoolConfig;
    value: ProjectContext;
    resource?: Resource<ProjectContext>;
    mirrorChanged: boolean;
  } {
    const path = this.contextProjectPath();
    const { pools, configs } = this.contextMaps();
    const before = pools[poolId] ? JSON.stringify(pools[poolId]) : '';
    let config = configs[poolId];
    if (!config) {
      const resource = path ? readContextAt(path, poolId) : undefined;
      if (resource) {
        const persistent =
          !!path && (resource.value.scope === 'project' || resource.value.scope === 'workflow');
        config = this.poolConfig(resource.value, poolId, persistent);
        configs[poolId] = config;
        if (persistent) this.setJobPool(poolId, resource.value);
        else if (!pools[poolId]) this.setJobPool(poolId, resource.value);
        else {
          pools[poolId].name = resource.value.name;
          pools[poolId].capacity = resource.value.capacity;
          pools[poolId].scope = resource.value.scope;
        }
      } else {
        const value = contextFromConfig({
          poolId,
          name: poolId,
          scope,
          capacity: CONTEXT_DEFAULTS.capacity,
          rules: structuredClone(CONTEXT_DEFAULTS.rules),
        });
        config = this.poolConfig(value, poolId, false);
        configs[poolId] = config;
        if (!pools[poolId]) this.setJobPool(poolId, value);
      }
    }
    if (config.persistent && path) {
      const resource = readContextAt(path, poolId);
      if (resource) {
        const next = this.poolConfig(resource.value, poolId, true, config.frameId);
        configs[poolId] = next;
        this.setJobPool(poolId, resource.value);
        return {
          config: next,
          value: resource.value,
          resource,
          mirrorChanged: before !== JSON.stringify(pools[poolId]),
        };
      }
    }
    const pool = pools[poolId] ?? contextPoolFromValue(poolId, this.poolValue(config));
    pools[poolId] ??= pool;
    return {
      config,
      value: this.poolValue(config, pool),
      mirrorChanged: before !== JSON.stringify(pools[poolId]),
    };
  }
  private contextCommit(
    config: RuntimeContextPoolConfig,
    state: { resource?: Resource<ProjectContext> },
    value: ProjectContext,
  ): ProjectContext {
    const path = this.contextProjectPath();
    if (config.persistent && path) {
      const saved = saveContextAt(path, config.id, value, {
        ...(state.resource ? { expectedVersion: state.resource.version } : {}),
      });
      const next = this.poolConfig(saved.value, config.id, true, config.frameId);
      this.contextMaps().configs[config.id] = next;
      this.setJobPool(config.id, saved.value);
      return saved.value;
    }
    const { configs } = this.contextMaps();
    const next: RuntimeContextPoolConfig = {
      ...config,
      name: value.name,
      scope: value.scope,
      capacity: value.capacity,
      rules: structuredClone(value.rules),
      ...(value.compression ? { compression: structuredClone(value.compression) } : {}),
      ...(value.workflowId ? { workflowId: value.workflowId } : {}),
    };
    configs[config.id] = next;
    this.setJobPool(config.id, value);
    return value;
  }
  contextNode(ctx: Execution, node: Node): { read: ContextRef; write: ContextRef; readwrite: ContextRef } {
    const config = normalizeContextNodeConfig(node.config, node.label);
    const poolId = config.poolId;
    const path = this.contextProjectPath();
    const existing = path ? readContextAt(path, poolId) : undefined;
    const scope: ContextScope = existing?.value.scope ?? config.scope;
    const runtimeKey =
      (scope === 'run' || scope === 'subgraph') && ctx.frame !== this.job.run.root
        ? `${ctx.frame.id}:${poolId}`
        : poolId;
    let value: ProjectContext;
    let persistent = false;
    if (scope === 'project' || scope === 'workflow') {
      if (path) {
        if (existing) {
          value = existing.value;
          if (scope === 'workflow' && !value.workflowId) {
            value = saveContextAt(
              path,
              poolId,
              { ...value, workflowId: this.job.workflowId },
              { expectedVersion: existing.version },
            ).value;
          }
        } else {
          value = saveContextAt(
            path,
            poolId,
            contextFromConfig({ ...config, scope }, this.job.workflowId),
            { expectedVersion: 0, note: '来自工作流上下文节点' },
          ).value;
        }
        persistent = true;
      } else {
        value = contextFromConfig({ ...config, scope }, this.job.workflowId);
      }
    } else {
      value = existing
        ? existing.value
        : contextFromConfig({ ...config, scope }, this.job.workflowId);
    }
    const { pools, configs } = this.contextMaps();
    const previous = configs[runtimeKey];
    const nextConfig = this.poolConfig(
      value,
      runtimeKey,
      persistent,
      scope === 'subgraph' ? ctx.frame.id : undefined,
    );
    configs[runtimeKey] = nextConfig;
    if (persistent) {
      this.setJobPool(runtimeKey, value);
    } else {
      const reset =
        scope === 'subgraph' ? previous?.frameId !== ctx.frame.id : !pools[runtimeKey];
      if (reset) this.setJobPool(runtimeKey, value);
      else {
        pools[runtimeKey].name = value.name;
        pools[runtimeKey].capacity = value.capacity;
        pools[runtimeKey].scope = scope;
      }
      if (scope === 'subgraph') nextConfig.frameId = ctx.frame.id;
    }
    return {
      read: { pool: runtimeKey, access: 'read', scope },
      write: { pool: runtimeKey, access: 'write', scope },
      readwrite: { pool: runtimeKey, access: 'readwrite', scope },
    };
  }
  private contextBeforePrepare(agent: Instance, inv: Invocation, grants: ContextGrant[]) {
    for (const grant of grants) {
      if (!capability(grant.access).read) continue;
      const state = this.contextPoolState(grant.pool, grant.scope);
      const rule = state.config.rules.read;
      if (rule === 'manual') continue;
      if (rule === 'first' && inv.steps !== 0) continue;
      const source = 'context:' + this.redact.text(state.value.name);
      for (const entry of state.value.entries) {
        enqueue(agent, {
          id: `context:${inv.id}:${grant.pool}:${entry.id}:${entry.version}`,
          source,
          poolId: grant.pool,
          text: this.redact.text(`[${entry.writer} · ${entry.source}] ${entry.text}`),
        });
      }
    }
  }
  private contextRecord(ctx: Execution, agent: Instance, inv: Invocation, grants: ContextGrant[]) {
    if (!grants.length) return;
    const writes = grants.filter((grant) => capability(grant.access).write);
    if (!writes.length) return;
    const writer = agent.definition.name;
    const candidates: {
      key?: string;
      text: string;
      writer: string;
      source: ContextEntrySource;
    }[] = [
      { key: `user:${inv.id}`, text: inv.input, writer: '用户输入', source: 'user_input' },
    ];
    const business = inv.requests.filter((step) => step.kind === 'business');
    const last = business.at(-1);
    for (const step of business) {
      const reply = step.reply;
      if (!reply || reply.status !== 'completed' || !reply.text.trim()) continue;
      const final = inv.status === 'completed' && step === last;
      candidates.push({
        key: final ? `reply:${inv.id}:final` : `reply:${inv.id}:${step.requestId}:intermediate`,
        text: reply.text,
        writer,
        source: final ? 'final_reply' : 'intermediate_reply',
      });
    }
    for (const step of inv.requests)
      for (const entry of step.batch?.entries ?? []) {
        const args = JSON.stringify(entry.call.arguments ?? {});
        candidates.push({
          key: `tool:${inv.id}:${entry.key}:call`,
          text: `工具调用 ${entry.call.name}：${args}`,
          writer,
          source: 'tool_call',
        });
        const result = entry.result;
        if (!result || result.status === 'waiting' || result.status === 'cancelled') continue;
        const content =
          entry.modelContent ??
          ('modelContent' in result ? result.modelContent : JSON.stringify(result));
        candidates.push({
          key: `tool:${inv.id}:${entry.key}:result`,
          text: `工具结果 ${entry.call.name}：${content}`,
          writer,
          source: 'tool_result',
        });
      }
    let changed = false;
    for (const grant of writes) {
      const state = this.contextPoolState(grant.pool, grant.scope);
      const rules = state.value.rules.write;
      const selected = candidates.filter((candidate) =>
        (rules as readonly string[]).includes(candidate.source),
      );
      if (!selected.length) {
        if (state.mirrorChanged) changed = true;
        continue;
      }
      const appended = contextAppendEntries(
        state.value,
        selected.map((candidate) => ({
          text: this.redact.text(candidate.text),
          writer: candidate.writer,
          source: candidate.source,
          ...(candidate.key ? { key: candidate.key } : {}),
        })),
      );
      if (appended.added.length) {
        this.contextCommit(state.config, state, appended.value);
        changed = true;
      } else if (state.mirrorChanged) changed = true;
    }
    if (changed) ctx.save('context.updated');
  }
  private contextTools(agent: Instance, inv: Invocation, grants: ContextGrant[]): Tool[] {
    if (!grants.length || agent.model.tools === false) return [];
    const reads = grants.filter((grant) => capability(grant.access).read);
    const writes = grants.filter((grant) => capability(grant.access).write);
    const pick = (eligible: ContextGrant[], requested: unknown): ContextGrant | Finished => {
      if (requested !== undefined) {
        if (typeof requested !== 'string' || !requested.trim()) return fail('INVALID_ARGUMENTS');
        const name = requested.trim();
        const matches = grants.filter((grant) => grant.name === name || grant.pool === name);
        if (!matches.length) return fail('CONTEXT_NOT_FOUND ' + name);
        return matches.find((grant) => eligible.includes(grant)) ?? fail('FORBIDDEN');
      }
      if (eligible.length === 1) return eligible[0];
      return fail('CONTEXT_REQUIRED');
    };
    const params = (
      eligible: ContextGrant[],
      properties: Record<string, unknown>,
      required: string[],
    ) =>
      schema(
        {
          context: {
            type: 'string',
            minLength: 1,
            description:
              '上下文接口名：' +
              eligible.map((grant) => grant.name).join('、') +
              (eligible.length > 1 ? '（多接口时必须指定）' : '（单接口时可省略）'),
          },
          ...properties,
        },
        eligible.length > 1 ? ['context', ...required] : required,
      );
    const toolError = (error: unknown): Finished => {
      if (error instanceof Conflict)
        return fail('VERSION_CONFLICT', { currentVersion: error.currentVersion });
      const message = error instanceof Error ? error.message : String(error);
      return fail(message.split(' ')[0] || 'CONTEXT_ERROR', { message });
    };
    const clean = (data: unknown) => this.redact.clean(data);
    const tools: Tool[] = [];
    if (reads.length) {
      tools.push(
        define<{ query: string; limit?: number; context?: string }>(
          'context_search',
          '在已授权的上下文池条目中搜索关键词，返回匹配条目。',
          params(
            reads,
            {
              query: { type: 'string', minLength: 1 },
              limit: { type: 'integer', minimum: 1 },
            },
            ['query'],
          ),
          (input) => {
            const grant = pick(reads, input.context);
            if ('status' in grant) return grant;
            try {
              const needle = input.query.trim().toLowerCase();
              if (!needle) return fail('INVALID_ARGUMENTS');
              const state = this.contextPoolState(grant.pool, grant.scope);
              const matched = state.value.entries.filter((entry) =>
                [entry.text, entry.writer, entry.source, entry.key ?? ''].some((text) =>
                  text.toLowerCase().includes(needle),
                ),
              );
              const data = clean({ entries: matched.slice(0, input.limit ?? 20) });
              return ok(data, JSON.stringify(data));
            } catch (error) {
              return toolError(error);
            }
          },
          { concurrency: 'parallel' },
        ),
        define<{ ids?: string[]; limit?: number; context?: string }>(
          'context_read',
          '读取已授权的上下文池条目，可用 ids 指定条目，limit 限制返回数量。',
          params(
            reads,
            {
              ids: { type: 'array', items: { type: 'string', minLength: 1 } },
              limit: { type: 'integer', minimum: 1 },
            },
            [],
          ),
          (input) => {
            const grant = pick(reads, input.context);
            if ('status' in grant) return grant;
            try {
              const state = this.contextPoolState(grant.pool, grant.scope);
              const limit = input.limit ?? 50;
              let entries: ContextEntry[];
              if (input.ids) {
                const byId = new Map(state.value.entries.map((entry) => [entry.id, entry]));
                entries = input.ids
                  .map((id) => byId.get(id))
                  .filter((entry): entry is ContextEntry => !!entry);
              } else {
                entries = state.value.entries.slice(-limit);
              }
              const data = clean({ entries: entries.slice(0, limit) });
              return ok(data, JSON.stringify(data));
            } catch (error) {
              return toolError(error);
            }
          },
          { concurrency: 'parallel' },
        ),
      );
    }
    if (writes.length) {
      tools.push(
        define<{ text: string; pinned?: boolean; context?: string }>(
          'context_add',
          '向已授权的上下文池追加一条内容；pinned 为 true 时固定保留。',
          params(
            writes,
            {
              text: { type: 'string', minLength: 1 },
              pinned: { type: 'boolean' },
            },
            ['text'],
          ),
          (input, tool) => {
            const grant = pick(writes, input.context);
            if ('status' in grant) return grant;
            try {
              if (!input.text.trim()) return fail('INVALID_TEXT');
              const state = this.contextPoolState(grant.pool, grant.scope);
              const result = contextAddEntry(state.value, {
                text: this.redact.text(input.text),
                ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
                key: `tool:${inv.id}:${tool.key}`,
                writer: agent.definition.name,
                source: 'tool_call',
              });
              if (result.added) this.contextCommit(state.config, state, result.value);
              const entry = clean(result.entry);
              return ok({ entry }, JSON.stringify({ entry }));
            } catch (error) {
              return toolError(error);
            }
          },
        ),
        define<{ id: string; text: string; expectedVersion: number; pinned?: boolean; context?: string }>(
          'context_update',
          '按 id 与 expectedVersion 更新上下文池条目。',
          params(
            writes,
            {
              id: { type: 'string', minLength: 1 },
              text: { type: 'string', minLength: 1 },
              expectedVersion: { type: 'integer', minimum: 1 },
              pinned: { type: 'boolean' },
            },
            ['id', 'text', 'expectedVersion'],
          ),
          (input) => {
            const grant = pick(writes, input.context);
            if ('status' in grant) return grant;
            try {
              if (!input.text.trim()) return fail('INVALID_TEXT');
              const state = this.contextPoolState(grant.pool, grant.scope);
              const result = contextUpdateEntry(state.value, input.id, {
                text: this.redact.text(input.text),
                ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
                expectedVersion: input.expectedVersion,
              });
              this.contextCommit(state.config, state, result.value);
              const entry = clean(result.entry);
              return ok({ entry }, JSON.stringify({ entry }));
            } catch (error) {
              return toolError(error);
            }
          },
        ),
        define<{ id: string; expectedVersion?: number; context?: string }>(
          'context_delete',
          '按 id 删除上下文池条目，可带 expectedVersion 校验。',
          params(
            writes,
            {
              id: { type: 'string', minLength: 1 },
              expectedVersion: { type: 'integer', minimum: 1 },
            },
            ['id'],
          ),
          (input) => {
            const grant = pick(writes, input.context);
            if ('status' in grant) return grant;
            try {
              const state = this.contextPoolState(grant.pool, grant.scope);
              const result = contextDeleteEntry(state.value, input.id, input.expectedVersion);
              this.contextCommit(state.config, state, result.value);
              const data = { removed: input.id };
              return ok(data, JSON.stringify(data));
            } catch (error) {
              return toolError(error);
            }
          },
        ),
      );
    }
    return tools;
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
      for (const wait of waits(last))
        if (wait.kind === 'interaction') waiting.push(wait.id);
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
    const current = this.config.library.current('providers', id).value;
    if (current.baseURL !== provider.baseURL || current.protocol !== provider.protocol)
      throw Error('PROVIDER_REVOKED');
    if (!this.config.client && !this.config.library.credential(id, provider))
      throw Error('MISSING_CREDENTIAL ' + id);
  }
  private tools(ctx: Execution, cwd: string, agent?: Instance, extra: Tool[] = []) {
    const current = this.current();
    const roots =
      cwd !== this.ws.path
        ? []
        : this.ws.roots?.filter((r) =>
            current.roots?.some((x) => x.path === r.path && (!r.write || x.write)),
          );
    const key = agent?.id ?? ctx.slot.id;
    let shell = this.shells.get(key);
    if (!shell) {
      shell = createShellTools({
        cwd,
        stream: this.redact.stream,
        onExit: (exit) => {
          const op = Object.values(this.job.operations).find(
            (o) => o.kind === 'shell' && o.intent.process_id === exit.process_id,
          );
          if (!op) return;
          op.exit = { ...exit };
          if (op.intent.background && exit.confirmed && op.evidence) op.status = 'confirmed';
          op.version++;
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
      { cwd, roots, writable: this.ws.write !== false && current.write !== false },
      this.config.locks,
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
  private proof(op: Operation, cwd: string) {
    const ws = this.current();
    if (cwd === ws.path) return evidence(op, ws);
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
    return evidence(op, { ...ws, path: cwd, roots: [] });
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
        this.prompt(ctx.slot, id, {
          ...choose('reconciliation', '外部操作结果未知', ['提交核对依据', '终止'], op),
          questions: [
            ...choose('reconciliation', '如何处理？', ['提交核对依据', '终止']).questions,
            { question: '核对依据', type: 'text', required: false },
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
      if (question?.status === 'Answered') {
        const answer = consume(question);
        if (answer[0][0] === '终止') throw Error('UNRESOLVED_EFFECT');
        if (answer[1]?.[0]?.trim()) (op.remarks ??= []).push(this.redact.text(answer[1][0].trim()));
        op.version++;
      }
      const result = this.proof(op, cwd);
      if (result) {
        op.status =
          result.status === 'success' ? 'confirmed' : result.code === 'NOT_APPLIED' ? 'absent' : 'partial';
        op.evidence = result;
        op.version++;
        entry.result = result;
        ctx.save('operation.reconciled');
        this.config.locks.clear(paths(op.intent));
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
      emit: (payload) =>
        this.config.events.publish({
          runId: this.job.run.id,
          type: 'stream.delta',
          payload: filter.clean({ invocationId, payload }),
        }),
      settle: (wait, entry) => settle?.(wait) ?? this.settle(ctx, wait, entry, cwd),
      save: (entry) => {
        if (entry?.intent !== undefined) {
          const intent = entry.intent as Values;
          const op = (this.job.operations[entry.key] ??= {
            id: entry.key,
            source: ctx.slot.id,
            cwd,
            kind: String(intent.kind),
            intent,
            status: 'unknown',
            version: 1,
          });
          if (
            entry.result &&
            entry.result.status !== 'waiting' &&
            entry.result.status !== 'cancelled' &&
            op.status === 'unknown'
          ) {
            op.status =
              entry.result.status === 'success'
                ? 'confirmed'
                : entry.result.code === 'SPAWN_FAILED'
                  ? 'absent'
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
  async independent(ctx: Execution): Promise<Outcome> {
    const state = ctx.slot.state as { batch?: Batch };
    const name = String(ctx.node.config.name);
    const cwd = this.ws.path;
    const registry = this.tools(ctx, cwd).bind([name]);
    const args = { ...(ctx.node.config.arguments as Values), ...ctx.input };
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
    return { status: 'completed', output: { result: first.result.data, text: first.modelContent ?? '' } };
  }
  document(ctx: Execution, doc: import('@weave/workflow-modules/shared').Document) {
    if (ctx.signal.aborted) throw Error('CANCELLED');
    ctx.slot.state.document = doc;
    ctx.save('document.published');
    delete ctx.slot.state.document;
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
    this.checkModel(model);
    if (model.tools === false) throw Error('TOOLS_NOT_SUPPORTED');
    if (!d.name?.trim() || !d.systemPrompt?.trim()) throw Error('INVALID_ROLE');
    for (const name of d.tools ?? [])
      if (!builtins.includes(name) || this.policy(name) === 'deny') throw Error('TOOL_REVOKED ' + name);
  }
  role(template: string) {
    const d = definition(this.job.catalog, { template });
    const model = modelFor(this.job.catalog, d);
    this.checkModel(model);
    if (model.tools === false) throw Error('TOOLS_NOT_SUPPORTED');
    return d;
  }
  createRole(slot: Slot, d: AgentDefinition, env?: string[]) {
    const model = modelFor(this.job.catalog, d);
    this.checkModel(model);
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
    const map = (state.calls ??= {}) as Record<string, { id: string; invocation: string }>;
    let ref = map[o.key];
    const cwd = o.cwd ?? this.ws.path;
    if (!ref) {
      const model = modelFor(this.job.catalog, o.definition);
      this.checkModel(model);
      const env = [process.platform, cwd];
      if (o.definition.tools?.includes('shell')) env.push(interpreter());
      const a = o.reuse ? this.job.agents[o.reuse] : createInstance(ctx.slot.id, o.definition, model, env);
      if (!a || a.scope !== ctx.slot.id) throw Error('FOREIGN_INSTANCE');
      this.job.agents[a.id] = a;
      const inv = invoke(a, o.task);
      ref = map[o.key] = { id: a.id, invocation: inv.id };
      ctx.save('agent.created');
    }
    const agent = this.job.agents[ref.id];
    if (agent.scope !== ctx.slot.id) throw Error('FOREIGN_INSTANCE');
    const inv = agent.invocations.find((i) => i.id === ref.invocation)!;
    const grants = o.contexts ?? [];
    const wasEnded = ended(inv);
    let paused = false;
    const memberWaits: string[] = [];
    if (!wasEnded) {
      const memory = !o.nodeMemory || agent.model.tools === false ? [] : memoryTools(
        this.job, ctx, inv.id, agent.definition.name, this.redact.text,
      );
      const extra = [
        ...(o.extra?.(agent, inv) ?? []),
        ...this.contextTools(agent, inv, grants),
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
      host.policy = (call) =>
        (inv.commits.result || inv.commits.blocker || inv.commits.review) &&
        ['shell', 'write_file', 'apply_patch'].includes(call.name)
          ? 'deny'
          : policy(call);
      const streams = new Map<string, ReturnType<Runtime['redact']['stream']>>();
      const publish = (requestId: string, type: string, text: string) => {
        const speaker = o.publicSpeaker && type === 'text' &&
          inv.requests.some((s) => s.requestId === requestId && s.kind === 'business')
          ? { ...o.publicSpeaker, role: agent.definition.name, nodeInvocationId: ctx.slot.id }
          : undefined;
        host.emit?.({ requestId, type, text, ...(speaker && { publicSpeaker: speaker }) });
      };
      const progress = (step: Step, type: string, text: string) => {
        const key = step.requestId + '/' + type;
        let stream = streams.get(key);
        if (!stream) {
          stream = this.redact.stream();
          streams.set(key, stream);
        }
        const value = stream.write(text);
        if (value) publish(step.requestId, type, value);
      };
      const advanceOnce = async () => {
        const result = await advance(agent, inv.id, {
          client: this.client(agent.model),
          tools,
          additionalTools: extra.map((t) => t.definition.name),
          environment: memory.length
            ? this.redact.clean(memoryEnvironment(memoryGrants(ctx.frame.graph, ctx.node.id)))
            : undefined,
          host,
          save: ctx.save,
          blocked: o.blocked,
          beforePrepare: () => this.contextBeforePrepare(agent, inv, grants),
          beforeRequest: () => {
            this.current();
            for (const name of agent.definition.tools ?? [])
              if (this.policy(name) === 'deny') throw Error('TOOL_REVOKED ' + name);
          },
          progress: (e, s) => {
            if (e.type === 'text' || e.type === 'reasoning-summary') progress(s, e.type, e.text);
          },
          decide: (control) => {
            const response = this.result(ctx.slot, control.id, control.prompt);
            const answer = response?.[0][0];
            const output = response?.[1]?.[0];
            if (answer === '重新请求' && output) return { output: Number(output) };
            return !answer
              ? undefined
              : answer === '增加 10 步'
                ? { add: 10 }
                : answer === '解除本次限制'
                  ? 'unlimited'
                  : answer === '重新请求'
                    ? 'retry'
                    : 'end';
          },
        });
        this.contextRecord(ctx, agent, inv, grants);
        return result;
      };
      for (;;) {
        await advanceOnce();
        if (
          waits(inv).some(
            (w) => w.kind === 'reconciliation' && this.proof(this.job.operations[w.id], cwd),
          )
        )
          await advanceOnce();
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
      for (const [key, s] of streams) {
        const text = s.end();
        if (text) {
          const [requestId, type] = key.split('/');
          publish(requestId, type, text);
        }
      }
    } else if (grants.length) {
      this.contextRecord(ctx, agent, inv, grants);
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
    return dispose(a, scope, this.shells.get(a.id)?.close);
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
