import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { inspectGit, verifyTree, type Tree } from '@weave/workflow-modules/task-execution';
import { ok, fail, Registry, type Finished, type Host, type Policy } from '@weave/tool';
import {
  advance,
  agentOutputs,
  binding,
  createInstance,
  dispose,
  invoke,
  waits,
  validateAgentDefinition,
  type AgentDefinition,
  type Instance,
  type Invocation,
} from '@weave/agent-node';
import { askUser } from '@weave/tool-ask-user';
import { createShellTools } from '@weave/tool-shell';
import { Documents } from './documents';
import type { Document, Ref } from '@weave/workflow-modules/shared';
import { Database, Conflict } from '@weave/dao';
import {
  createWorkflow,
  executionEdges,
  source as edgeSource,
  target as edgeTarget,
  endpoints,
  prepareRun,
  terminal,
  frames,
  slots,
  validate,
  shape,
  checkValues,
  baseType,
  type Graph,
  type Slot,
  type Frame,
  type Values,
  checkValue,
} from '@weave/workflow';
import { invalidate, submit, choose, consume, type Answer } from '@weave/tool';
import { createFileTools, WriteCoordinator } from '@weave/tool-file';
import { redactor } from '@weave/log';
import { createClient, message, validateModel, type Client, type Model } from '@weave/llm-api';
import { Library, builtins, defaultGrants, item, resolveModel } from './catalog';
import {
  Runtime,
  Limiter,
  allSlots,
  definition as nodeDefinition,
  evidence,
  getWorkspace,
  modelFor,
  type Config,
  type Job,
} from './runtime';
import { handlers, checkGraphMode, type Extensions } from './handlers';
import { canReconcile, summary, trace, snapshot } from './projection';
import { Events } from './events';
import { Repositories } from './repositories';
import { install, business } from './templates';
import { LocalState } from './local-state';
import { Projects } from './projects';
import { applyAttachments } from './attachments';
import { agentTask } from './agent-helpers';
import { checkWorkflowRecursion } from './calls';
import { promptPreview } from './tool-library';
import {
  applyCompression,
  compressionPrompt,
  compressionTargets,
  contextPoolFromValue,
  readContextAt,
} from './contexts';
import type {
  AgentTestReply,
  AgentTestRequest,
  AgentTestResult,
  AgentTestTool,
  Catalog,
  ContextCompressResult,
  ModelResource,
  Operation,
  ProjectRunStart,
  ProviderTest,
  ProviderTestResult,
  PromptPreviewRequest,
  Resource,
  RerunOptions,
  RerunOrigin,
  RerunPreview,
  RerunPreviewIssue,
  RerunPreviewInput,
  RerunPreviewNode,
  RerunPreviewOperation,
  RerunRequest,
  Summary,
  Handoff,
  Trace,
  Workspace,
  ShellPolicy,
  ShellDecision,
} from './public';

export type Options = {
  filename?: string;
  templates?: string;
  stateDir?: string;
  worktrees?: string;
  defaults?: ConstructorParameters<typeof Library>[1];
  client?: Config['client'];
  extensions?: Extensions;
  active?: number;
  nodes?: number;
  models?: number;
  feedbackLimit?: number;
  log?: (event: string, fields: Record<string, string | number>) => void;
};
type Session = { job: Job; rt: Runtime; engine: ReturnType<typeof createWorkflow> };
type Prepared = { graph: Graph; input: Values; resolved: Values };
type Start = {
  handoff?: Handoff;
  workflowId: string;
  workspaceId: string;
  version?: number;
  inputs: Values;
  title?: string;
};
const format = 'weave/1;engine/1;agent/1;tool/1;presenters/lines-v1,search-v1,shell-v1';
function findInvocation(root: Frame, id: string): Slot | undefined {
  const visit = (frame: Frame): Slot | undefined => {
    for (const slot of [...slots(frame), ...frame.history]) {
      if (slot.id === id) return slot;
      if (slot.child) {
        const found = visit(slot.child);
        if (found) return found;
      }
      for (const past of slot.past ?? []) {
        const found = visit(past);
        if (found) return found;
      }
    }
    return undefined;
  };
  return visit(root);
}
type GraphNode = Graph['nodes'][number];
type RerunPlan = {
  job: Job;
  target: Slot;
  node: GraphNode;
  label?: string;
  only: boolean;
  reset: Set<string>;
  reusable: Set<string>;
  onlySkipped: Set<string>;
  converted: Set<string>;
  candidateInput: Values;
  currentWorkspace?: Resource<Workspace>;
  copiedOperations: Record<string, Operation>;
  preview: RerunPreview;
};
const REUSABLE_SLOT = new Set(['completed', 'skipped']);
const CONVERTIBLE_SLOT = new Set(['failed', 'blocked', 'cancelled']);
function nodeLabel(node: GraphNode | undefined) {
  const label = typeof node?.label === 'string' ? node.label.trim() : '';
  return label || undefined;
}
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((value, index) => sameJson(value, other[index]));
  }
  const left = a as Values,
    right = b as Values;
  const keys = Object.keys(left).sort();
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}
function collectFrame(frame: Frame, into: Slot[]) {
  for (const slot of Object.values(frame.slots)) {
    into.push(slot);
    if (slot.child) collectFrame(slot.child, into);
    for (const prior of slot.past ?? []) collectFrame(prior, into);
  }
  for (const slot of frame.history) {
    into.push(slot);
    if (slot.child) collectFrame(slot.child, into);
    for (const prior of slot.past ?? []) collectFrame(prior, into);
  }
}
function slotSubtree(slot: Slot): Slot[] {
  const out: Slot[] = [slot];
  if (slot.child) collectFrame(slot.child, out);
  for (const prior of slot.past ?? []) collectFrame(prior, out);
  return out;
}
function slotInSubtree(slot: Slot, slotId: string): boolean {
  return slotSubtree(slot).some((item) => item.id === slotId);
}
function reachable(start: string, links: Map<string, string[]>) {
  const seen = new Set<string>();
  const pending = [start];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of links.get(id) ?? []) pending.push(next);
  }
  return seen;
}
const providerMessages: Record<string, string> = {
  MISSING_CREDENTIAL: '缺少凭据',
  AUTH_FAILED: '认证失败',
  MODEL_OR_ADDRESS_NOT_FOUND: '模型或地址不存在',
  ADDRESS_UNREACHABLE: '无法连接供应商地址',
  CAPABILITY_MISMATCH: '模型能力不匹配',
  PROVIDER_ERROR: '供应商返回错误',
};
function providerError(code: string, status = 400) {
  return Object.assign(Error(code), { status });
}
function classifyProviderCode(code: string | undefined): string {
  if (code === 'HTTP_401' || code === 'HTTP_403') return 'AUTH_FAILED';
  if (code === 'HTTP_404') return 'MODEL_OR_ADDRESS_NOT_FOUND';
  if (
    code === 'REQUEST_FAILED' ||
    code === 'TIMEOUT' ||
    code === 'DISCONNECTED' ||
    (typeof code === 'string' &&
      (/^(E[A-Z0-9_]+|UND_ERR_[A-Z_]+)$/.test(code) ||
        /CONNECT|UNREACHABLE|NETWORK|DNS|SOCKET/i.test(code)))
  )
    return 'ADDRESS_UNREACHABLE';
  if (code === 'CONTEXT_LENGTH_EXCEEDED' || code === 'TOOLS_NOT_SUPPORTED') return 'CAPABILITY_MISMATCH';
  return 'PROVIDER_ERROR';
}
function classifyProviderFailure(error: unknown): string {
  if (!error || typeof error !== 'object') return 'PROVIDER_ERROR';
  const failure = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  if (typeof failure.status === 'number') return classifyProviderCode('HTTP_' + failure.status);
  if (typeof failure.code === 'string') {
    const mapped = classifyProviderCode(failure.code);
    if (mapped !== 'PROVIDER_ERROR') return mapped;
  }
  const text = typeof failure.message === 'string' ? failure.message : '';
  const http = /^HTTP_(\d{3})/.exec(text);
  if (http) return classifyProviderCode('HTTP_' + http[1]);
  const token =
    /\b(REQUEST_FAILED|TIMEOUT|DISCONNECTED|CONTEXT_LENGTH_EXCEEDED|TOOLS_NOT_SUPPORTED|HTTP_\d{3})\b/.exec(
      text,
    )?.[1];
  if (token) return classifyProviderCode(token);
  if (failure.name === 'TimeoutError' || /timeout|timed out/i.test(text)) return 'ADDRESS_UNREACHABLE';
  if (/fetch failed|disconnect|ECONN|ENOTFOUND|EAI_AGAIN|network|socket/i.test(text))
    return 'ADDRESS_UNREACHABLE';
  return 'PROVIDER_ERROR';
}
export class Service {
  readonly db: Database;
  readonly repositories: Repositories;
  readonly library: Library;
  readonly events: Events;
  readonly documents: Documents;
  readonly ext: Extensions;
  readonly local: LocalState;
  readonly projects: Projects;
  private config: Config;
  private live = new Map<string, Session>();
  private pending = new Set<string>();
  private active = new Map<string, Promise<void>>();
  private stopping = false;
  private broken = new WeakSet<Job>();
  private shutdown = new AbortController();
  constructor(private options: Options = {}) {
    this.db = new Database(options.filename);
    this.local = new LocalState(options.stateDir);
    this.library = new Library(this.db, options.defaults, this.local);
    this.ext = options.extensions ?? (options.templates ? business : {});
    if (options.templates) install(this.db, options.templates);
    this.events = new Events(this.db);
    this.repositories = new Repositories(
      this.library,
      (id) => {
        try {
          return this.load(id);
        } catch (error) {
          const file = this.projects?.readRunAnywhere(id);
          if (file) return file.job;
          throw error;
        }
      },
      (id) => this.events.publish({ runId: id, type: 'delivery.changed', payload: {} }),
    );
    this.config = {
      library: this.library,
      events: this.events,
      shutdown: this.shutdown.signal,
      limit: new Limiter(options.models),
      client: options.client,
      locks: new WriteCoordinator(),
      worktrees: options.worktrees,
    };
    this.documents = new Documents(this.db, this.library, this.config.locks, (runId) =>
      this.events.publish({ runId, type: 'artifact.changed', payload: {} }),
    );
    this.projects = new Projects({
      library: this.library,
      db: this.db,
      local: this.local,
      templates: options.templates,
      extensions: this.ext,
      log: options.log,
      hasClientFixture: () => !!options.client,
      validate: (projectId, graph, mode) => {
        this.validateProject(projectId, graph, mode);
      },
      workspacePolicyChanged: (id) => this.workspacePolicyChanged(id),
    });
  }
  get hasClientFixture() {
    return !!this.options.client;
  }
  get filter() {
    return redactor(this.library.secrets());
  }
  private persist(job: Job, event: string, slot?: Slot) {
    if (this.broken.has(job)) throw Error('CHECKPOINT_FAILED');
    const { run } = job;
    if (slot?.reason === 'feedback_limit' && slot.status === 'waiting' && !job.interactions[slot.id]) {
      this.live
        .get(run.id)!
        .rt.prompt(slot, slot.id, choose('feedback_limit', '已达到反馈轮次上限', ['增加额度', '终止']));
    }
    if (terminal(run.status))
      for (const item of Object.values(job.interactions)) invalidate(item, run.status === 'cancelled');
    const before = job.version;
    const updatedAt = new Date().toISOString();
    const next = { ...job, version: before + 1, seq: job.seq + 1, updatedAt };
    const ready = terminal(run.status)
      ? []
      : allSlots(job)
          .filter((s) => s.status === 'pending' || s.status === 'running')
          .map((s) => s.id + '/' + s.revision);
    if (['running', 'pausing', 'cancelling'].includes(run.status)) ready.push('root');
    for (const item of Object.values(job.interactions)) if (item.status === 'Answered') ready.push(item.id);
    const links: [string, string][] = [
      ...Object.keys(job.interactions).map((id) => ['interaction', id] as [string, string]),
      ...Object.keys(job.operations).map((id) => ['operation', id] as [string, string]),
    ];
    const savedSummary = this.filter.clean(summary(next));
    const result = this.db.transaction(() => {
      if (event === 'document.published' && slot?.state.document)
        this.documents.register(job, slot.state.document as Document);
      const handoff = job.handoff;
      if (event === 'run.completed' && handoff && !handoff.runId && !handoff.error) {
        const source = job.run.root.output?.[handoff.output] as Ref | undefined;
        try {
          if (!source) throw Error('MISSING_DESIGN');
          this.documents.design(job.workspaceId, source);
          const project = this.projects.isProjectWorkspace(job.workspaceId);
          const explicit = project ? this.projectCatalog(job.workspaceId) : undefined;
          handoff.runId = this.db.savepoint(
            () =>
              this.start(
                {
                  workflowId: handoff.workflowId,
                  workspaceId: job.workspaceId,
                  version: handoff.version,
                  title: job.title + ' · 执行',
                  inputs: { [handoff.input]: { id: source.id, version: source.version } },
                },
                explicit?.catalog,
                explicit?.protectedRoles,
              ).id,
          );
        } catch (e) {
          handoff.error = (e as Error).message;
        }
      }
      return this.db.save({
        id: run.id,
        expectedVersion: before,
        status: run.status,
        summary: savedSummary,
        snapshot: next,
        links,
        ready,
        type: event,
        payload: { nodeInvocationId: slot?.id, version: next.version, status: run.status },
      });
    });
    job.version = result.version;
    job.seq = result.event.seq;
    job.updatedAt = updatedAt;
    this.db.afterCommit(() => {
      this.events.publish(result.event);
      this.options.log?.(event, { run: run.id, seq: job.seq, status: run.status });
      try {
        this.projects.writeRun(next, savedSummary);
      } catch (error) {
        this.options.log?.('project.run.mirror_failed', {
          run: run.id,
          code: String((error as Error)?.message ?? error).slice(0, 120),
        });
      }
    });
  }
  private build(job: Job) {
    const rt = new Runtime(job, this.config);
    const registry = handlers(job.catalog, this.ext, rt);
    const engine = createWorkflow({
      handlers: registry,
      records: this.ext.records,
      concurrency: this.options.nodes,
      feedbackLimit: this.options.feedbackLimit,
      stopping: () => this.stopping,
      afterCommit: (fn) => this.db.afterCommit(fn),
      store: { save: (_, event, s) => this.persist(job, event, s) },
      onCheckpointFailure: () => this.broken.add(job),
      onEnd: async () => {
        job.cleanup = await rt.close(true);
      },
    });
    rt.setSave(() => this.persist(job, 'agent.injection'));
    rt.setGraphEditor((frame, operations, info) =>
      engine.editGraph(job.run, frame.id, operations, info),
    );
    rt.setGraphValidator((graph) => validate(graph, registry, this.ext.records));
    rt.setWake((id) => engine.wake(job.run, id));
    return { rt, job, engine };
  }
  private session(id: string) {
    const live = this.live.get(id);
    if (live) return live;
    const job = this.load(id);
    if (job.format !== format) throw Error('INCOMPATIBLE_CHECKPOINT');
    const s = this.build(job);
    if (!terminal(job.run.status)) s.engine.restore(job.run);
    this.live.set(id, s);
    return s;
  }
  load(id: string) {
    const row = this.db.load<Job>(id);
    if (!row) throw Error('RUN_NOT_FOUND');
    return this.refreshJobContexts(row.snapshot);
  }
  recover() {
    const rows = this.db.runs<Summary>();
    for (const { id } of rows) {
      const j = this.load(id);
      for (const op of Object.values(j.operations))
        if (op.status === 'unknown' && op.kind === 'files')
          this.config.locks.hold(op.intent.paths as string[]);
    }
    this.documents.recover();
    for (const row of rows) {
      if (terminal(row.status)) continue;
      try {
        const { job, engine } = this.session(row.id);
        if (
          Object.values(job.operations).some(
            (o) =>
              o.kind === 'shell' &&
              o.intent.background &&
              o.status === 'unknown' &&
              (o.evidence as Values)?.status === 'success',
          )
        ) {
          job.run.status = 'failed';
          job.run.reason = 'BACKGROUND_EXIT_UNKNOWN';
          this.persist(job, 'run.failed');
          this.live.delete(row.id);
          continue;
        }
        for (const q of Object.values(job.interactions))
          if (q.status === 'Answered') engine.wake(job.run, q.id);
        if (job.run.status !== 'paused' && job.run.status !== 'waiting') this.schedule(row.id);
      } catch (e) {
        const job = this.load(row.id);
        job.run.status = 'failed';
        const cause = (e as Error).message;
        job.run.reason = /REVOKED|MISSING_CREDENTIAL|RESOURCE_NOT_FOUND/.test(cause)
          ? cause
          : 'INCOMPATIBLE_CHECKPOINT ' + cause;
        this.persist(job, 'run.failed');
      }
    }
  }
  private projectCatalog(projectId: string) {
    return {
      catalog: this.projects.catalog(projectId),
      protectedRoles: this.projects.roleIds(projectId),
    };
  }
  private permissiveRecords() {
    return Object.fromEntries(Object.keys(this.ext.records ?? {}).map((key) => [key, () => true] as const));
  }
  start(input: Start, explicit?: Catalog, protectedRoles?: Set<string>, prepared?: Prepared) {
    const catalog = explicit ?? this.library.catalog();
    const workspace = item(catalog, 'workspaces', input.workspaceId);
    const workflow = item(catalog, 'workflows', input.workflowId);
    this.library.pinRoles(catalog, workflow.value.graph, protectedRoles);
    if (input.version != null && input.version !== workflow.version)
      throw new Conflict('VERSION_CONFLICT', workflow.version);
    const graph = prepared?.graph ?? workflow.value.graph;
    checkWorkflowRecursion(catalog, {
      id: input.workflowId,
      name: workflow.value.name,
      version: workflow.version,
      graph,
    });
    const now = new Date().toISOString();
    const titleInputs = prepared ? prepared.resolved : input.inputs;
    const title = String(input.title || titleInputs?.task || titleInputs?.brief || workflow.value.name)
      .trim()
      .slice(0, 160);
    const job: Job = {
      format,
      workflowId: workflow.id,
      workflowVersion: workflow.version,
      workflow: prepared ? { ...workflow.value, graph } : workflow.value,
      workspaceId: workspace.id,
      version: 0,
      seq: 0,
      interactions: {},
      agents: {},
      operations: {},
      trace: [],
      startInputs: structuredClone(prepared ? prepared.resolved : (input.inputs ?? {})),
      catalog,
      createdAt: now,
      updatedAt: now,
      title,
      run: undefined!,
    };
    if (input.handoff) {
      const { workflowId, version, input: port, output } = input.handoff;
      const target = item(catalog, 'workflows', workflowId);
      const shape = endpoints(target.value.graph);
      if (
        target.version !== version ||
        endpoints(graph).outputs[output] !== 'DesignSpec' ||
        shape.inputs[port] !== 'DesignSpec' ||
        Object.entries(shape.inputs).some(([k, t]) => k !== port && !t.endsWith('?'))
      )
        throw Error('INVALID_HANDOFF');
      job.handoff = { workflowId, version, input: port, output };
    }
    const s = this.build(job);
    s.rt.current();
    const inputs = structuredClone(prepared ? prepared.input : (input.inputs ?? {}));
    const fields = graph.nodes.find((n) => n.type === 'start')?.config.outputs as Record<string, string>;
    for (const [name, type] of Object.entries(fields ?? {})) {
      if (['RepositoryBase', 'TaskPlan'].includes(type.replace(/\?$/, '')) && inputs[name] != null)
        throw Error('INTERNAL_PORT');
      if (type.replace(/\?$/, '') === 'DesignSpec' && inputs[name] != null)
        inputs[name] = this.documents.design(input.workspaceId, inputs[name] as Ref);
      if (type.replace(/\?$/, '') === 'RequirementSpec' && inputs[name] != null) {
        const doc = this.documents.read(input.workspaceId, inputs[name] as Ref);
        if (doc.kind !== 'requirement') throw Error('INVALID_REQUIREMENT');
        inputs[name] = doc.value;
      }
    }
    job.run = s.engine.create(graph, inputs);
    this.persist(job, 'run.created');
    this.db.afterCommit(() => {
      this.live.set(job.run.id, s);
      this.schedule(job.run.id);
    });
    return { ...summary(job), runId: job.run.id };
  }
  startProject(projectId: string, input: ProjectRunStart) {
    const workspace = this.projects.ensureWorkspace(projectId).value;
    const { catalog, protectedRoles } = this.projectCatalog(projectId);
    const workflow = item(catalog, 'workflows', input.workflowId);
    if (input.version != null && input.version !== workflow.version)
      throw new Conflict('VERSION_CONFLICT', workflow.version);
    const manifest = this.projects.manifest(projectId);
    const prepared = applyAttachments(
      prepareRun(
        workflow.value.graph,
        handlers(catalog, this.ext),
        this.permissiveRecords(),
        input.inputs ?? {},
      ),
      workspace,
    );
    const handoffRow = manifest.handoffs.find((handoff) => handoff.from === input.workflowId);
    let handoff: Handoff | undefined;
    if (handoffRow) {
      const target = catalog.workflows.find((row) => row.id === handoffRow.to);
      if (!target) throw Error('INVALID_HANDOFF');
      handoff = {
        workflowId: handoffRow.to,
        version: target.version,
        input: handoffRow.input,
        output: handoffRow.output,
      };
    }
    return this.start(
      {
        workflowId: input.workflowId,
        version: input.version,
        workspaceId: projectId,
        inputs: input.inputs ?? {},
        title: input.title,
        ...(handoff ? { handoff } : {}),
      },
      catalog,
      protectedRoles,
      prepared,
    );
  }
  private loadProjectRun(projectId: string, runId: string): { job: Job; version: number } {
    this.projects.locate(projectId);
    const row = this.db.load<Job>(runId);
    let job: Job | undefined;
    let version: number | undefined;
    if (row && row.snapshot.workspaceId === projectId) {
      job = row.snapshot;
      version = row.version;
    } else {
      const file = this.projects.readRun(projectId, runId);
      if (file && file.projectId === projectId) {
        const snapshot = file.snapshot as Partial<Job> | null;
        if (snapshot && typeof snapshot === 'object' && snapshot.workspaceId === projectId) {
          job = snapshot as Job;
          version = file.summary.version ?? job.version;
        }
      }
    }
    if (!job) throw Error('RUN_NOT_FOUND');
    if (job.format !== format) throw Error('INCOMPATIBLE_CHECKPOINT');
    return { job, version: version ?? job.version };
  }
  private rerunOptions(input: unknown, needsVersion: boolean) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw Error('INVALID_REQUEST');
    const body = input as Record<string, unknown>;
    if (typeof body.slotId !== 'string' || !body.slotId.trim()) throw Error('INVALID_REQUEST');
    if (body.only !== undefined && typeof body.only !== 'boolean') throw Error('INVALID_REQUEST');
    if (
      body.inputs !== undefined &&
      (!body.inputs || typeof body.inputs !== 'object' || Array.isArray(body.inputs))
    )
      throw Error('INVALID_INPUTS');
    if (
      needsVersion &&
      (typeof body.expectedVersion !== 'number' ||
        !Number.isSafeInteger(body.expectedVersion) ||
        body.expectedVersion < 0)
    )
      throw Error('INVALID_VERSION');
    return {
      slotId: body.slotId.trim(),
      only: body.only === true,
      inputs: body.inputs === undefined ? {} : structuredClone(body.inputs as Values),
      expectedVersion: body.expectedVersion as number | undefined,
    };
  }
  private planRerun(
    projectId: string,
    job: Job,
    slotId: string,
    only: boolean,
    overrides: Values,
  ): RerunPlan {
    const root = job.run.root;
    const target = Object.values(root.slots).find((slot) => slot.id === slotId);
    if (!target) {
      if (root.history.some((slot) => slotInSubtree(slot, slotId)))
        throw Error('UNSUPPORTED_FRAME');
      if (Object.values(root.slots).some((slot) => slotInSubtree(slot, slotId)))
        throw Error('SLOT_NOT_IN_ROOT');
      throw Error('SLOT_NOT_FOUND');
    }
    const node = root.graph.nodes.find((item) => item.id === target.node);
    if (!node) throw Error('UNSUPPORTED_FRAME');
    if (node.type === 'memory') throw Error('RERUN_CONFIGURATION_NODE');
    const label = nodeLabel(node);
    const nodes = new Map(root.graph.nodes.map((item) => [item.id, item]));
    const ordered = Object.values(root.slots);
    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    for (const edge of executionEdges(root.graph)) {
      const from = edgeSource(edge),
        to = edgeTarget(edge);
      outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
      incoming.set(to, [...(incoming.get(to) ?? []), from]);
    }
    const descendants = reachable(target.node, outgoing);
    const reset = only ? new Set([target.node]) : descendants;
    const onlySkipped = only
      ? new Set([...descendants].filter((id) => id !== target.node))
      : new Set<string>();
    const upstream = reachable(target.node, incoming);
    upstream.delete(target.node);
    const reusable = new Set<string>();
    const converted = new Set<string>();
    const skippedNodes = new Set<string>();
    const active: Slot[] = [];
    for (const slot of ordered) {
      if (reset.has(slot.node)) continue;
      if (onlySkipped.has(slot.node)) {
        skippedNodes.add(slot.node);
        continue;
      }
      if (REUSABLE_SLOT.has(slot.status)) {
        reusable.add(slot.node);
        continue;
      }
      if (CONVERTIBLE_SLOT.has(slot.status)) {
        converted.add(slot.node);
        skippedNodes.add(slot.node);
        continue;
      }
      active.push(slot);
    }
    const issues: RerunPreviewIssue[] = [];
    if (!terminal(job.run.status) && !active.length)
      issues.push({
        code: 'RUN_ACTIVE',
        message: '原运行仍在执行或等待，请先结束或暂停后再重跑',
      });
    for (const slot of active)
      issues.push({
        code: 'RUN_ACTIVE',
        message: `节点 ${slot.node} 仍处于 ${slot.status}，请先结束或暂停原运行后再重跑`,
        node: slot.node,
      });
    const originalWorkspace = getWorkspace(job);
    let currentWorkspace: Resource<Workspace> | undefined;
    try {
      currentWorkspace = this.library.current('workspaces', projectId);
    } catch {
      // The workspace grant may have been removed; reported below.
    }
    if (!currentWorkspace) {
      issues.push({
        code: 'WORKSPACE_REVOKED',
        message: '当前工程工作区授权已失效，请重新授权后再重跑',
      });
    } else {
      try {
        const real = realpathSync(currentWorkspace.value.path);
        if (real !== currentWorkspace.value.path)
          issues.push({
            code: 'WORKSPACE_REVOKED',
            message: `工作区目录已变化：${currentWorkspace.value.path}；请重新授权工作区`,
          });
        else if (!statSync(real).isDirectory())
          issues.push({
            code: 'INVALID_DIRECTORY',
            message: `工作区路径不是目录：${currentWorkspace.value.path}`,
          });
      } catch {
        issues.push({
          code: 'INVALID_DIRECTORY',
          message: `工作区目录不存在或不可访问：${currentWorkspace.value.path}`,
        });
      }
    }
    let workflowCurrent: number | undefined;
    try {
      workflowCurrent = this.projects.workflow(projectId, job.workflowId).version;
    } catch {
      // A removed workflow is only a change hint; the original graph is still reused.
    }
    const changes: RerunPreview['changes'] = {
      workflowVersion: {
        original: job.workflowVersion,
        ...(workflowCurrent !== undefined ? { current: workflowCurrent } : {}),
        changed: workflowCurrent !== job.workflowVersion,
      },
    };
    if (currentWorkspace) {
      const current = currentWorkspace.value;
      const workspaceChanged: string[] = [];
      if (current.path !== originalWorkspace.path) workspaceChanged.push('path');
      if (!sameJson(current.grants, originalWorkspace.grants)) workspaceChanged.push('grants');
      const writeChanged = (current.write !== false) !== (originalWorkspace.write !== false);
      if (writeChanged) workspaceChanged.push('write');
      const rootsChanged = !sameJson(current.roots ?? [], originalWorkspace.roots ?? []);
      if (rootsChanged) workspaceChanged.push('roots');
      if (workspaceChanged.length) changes.workspace = workspaceChanged;
      const grantChanges = new Set<string>();
      for (const key of new Set([
        ...Object.keys(originalWorkspace.grants),
        ...Object.keys(current.grants),
      ])) {
        if ((originalWorkspace.grants[key] ?? 'deny') !== (current.grants[key] ?? 'deny'))
          grantChanges.add(key);
      }
      if (writeChanged) grantChanges.add('write');
      if (rootsChanged) grantChanges.add('roots');
      if (grantChanges.size) changes.grants = [...grantChanges].sort();
    }
    const registry = handlers(job.catalog, this.ext);
    const targetShape = shape(node, registry);
    const candidate: Values = {};
    const sources = new Map<string, RerunPreviewInput['source']>();
    if (target.input !== undefined) {
      for (const [port, value] of Object.entries(structuredClone(target.input))) {
        candidate[port] = value;
        sources.set(port, 'original');
      }
    } else {
      const constants = node.config.constants;
      if (constants && typeof constants === 'object' && !Array.isArray(constants)) {
        for (const [port, value] of Object.entries(constants as Values)) {
          candidate[port] = structuredClone(value);
          sources.set(port, 'constant');
        }
      }
      for (const edge of root.graph.edges) {
        if (edge.kind !== 'data' || edgeTarget(edge) !== node.id) continue;
        const parent = root.slots[edgeSource(edge)];
        if (!parent || reset.has(parent.node) || parent.status !== 'completed') continue;
        if (edge.when !== undefined && parent.output?.result !== edge.when) continue;
        if (edge.case !== undefined && parent.output?.result !== edge.case) continue;
        if (!parent.output || !Object.hasOwn(parent.output, edge.from[1])) continue;
        const port = edge.to[1];
        candidate[port] = structuredClone(parent.output[edge.from[1]]);
        sources.set(port, 'upstream');
      }
    }
    for (const [port, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete candidate[port];
        sources.delete(port);
      } else {
        candidate[port] = structuredClone(value);
        sources.set(port, 'override');
      }
    }
    const inputPorts: RerunPreviewInput[] = Object.entries(targetShape.inputs).map(
      ([port, type]) => {
        const supplied = Object.hasOwn(candidate, port) && candidate[port] !== undefined;
        return {
          port,
          type,
          required: !type.endsWith('?'),
          supplied,
          ...(supplied && sources.has(port) ? { source: sources.get(port)! } : {}),
        };
      },
    );
    const missing = inputPorts
      .filter((port) => port.required && !port.supplied)
      .map((port) => port.port);
    if (missing.length)
      issues.push({
        code: 'MISSING_INPUT',
        message: `目标节点缺少必填输入：${missing.join('、')}；可在 inputs 中补充后重试`,
        node: node.id,
        ports: missing,
      });
    const records = this.ext.records ?? {};
    const invalid: string[] = [];
    const extra = Object.keys(candidate).filter((port) => !Object.hasOwn(targetShape.inputs, port));
    if (extra.length) invalid.push('UNDECLARED_PORT ' + extra.join(', '));
    for (const [port, type] of Object.entries(targetShape.inputs)) {
      if (!Object.hasOwn(candidate, port) || candidate[port] === undefined) continue;
      try {
        checkValue(port, type, candidate[port], records);
      } catch (error) {
        invalid.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (!missing.length && !extra.length) {
      try {
        checkValues(targetShape.inputs, candidate, false, records);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!invalid.includes(message)) invalid.push(message);
      }
    }
    if (invalid.length)
      issues.push({ code: 'INVALID_INPUTS', message: invalid.join('; '), node: node.id });
    const workspacePath = currentWorkspace?.value.path ?? originalWorkspace.path;
    const missingFile = (value: unknown, nodeId: string, port: string, type: string) => {
      if (typeof value !== 'string' || !value.trim()) return;
      const kind = baseType(type);
      if (kind !== 'File' && kind !== 'Directory') return;
      const path = isAbsolute(value) ? value : resolve(workspacePath, value);
      let readable = false;
      try {
        const real = realpathSync(path);
        accessSync(real, fsConstants.R_OK);
        statSync(real);
        readable = true;
      } catch {
        // Missing or unreadable paths are reported below.
      }
      if (!readable)
        issues.push({
          code: 'MISSING_FILE',
          message: `文件或目录不存在或不可读：${value}；可在 inputs 中覆盖目标输入，或改从上游节点重跑`,
          node: nodeId,
          port,
          path: value,
        });
    };
    for (const [port, type] of Object.entries(targetShape.inputs))
      if (Object.hasOwn(candidate, port))
        missingFile(candidate[port], node.id, port, type);
    for (const slot of ordered) {
      if (!reusable.has(slot.node)) continue;
      const outputNode = nodes.get(slot.node);
      if (!outputNode || !slot.output) continue;
      for (const [port, type] of Object.entries(shape(outputNode, registry).outputs)) {
        if (Object.hasOwn(slot.output, port))
          missingFile(slot.output[port], slot.node, port, type);
      }
    }
    const resetSlotRoot = new Map<string, string>();
    const resetSlotActual = new Map<string, string>();
    for (const slot of ordered) {
      if (!reset.has(slot.node)) continue;
      for (const item of slotSubtree(slot)) {
        resetSlotRoot.set(item.id, slot.node);
        resetSlotActual.set(item.id, item.node);
      }
    }
    for (const slot of root.history) {
      if (!reset.has(slot.node)) continue;
      for (const item of slotSubtree(slot)) {
        resetSlotRoot.set(item.id, slot.node);
        resetSlotActual.set(item.id, item.node);
      }
    }
    const preserved = new Set<string>();
    for (const slot of ordered) {
      if (reset.has(slot.node) || onlySkipped.has(slot.node)) continue;
      if (reusable.has(slot.node))
        for (const item of slotSubtree(slot)) preserved.add(item.id);
      else if (converted.has(slot.node)) preserved.add(slot.id);
    }
    const unresolved: RerunPreviewOperation[] = [];
    const repeated: RerunPreviewOperation[] = [];
    const copiedOperations: Record<string, Operation> = {};
    for (const operation of Object.values(job.operations)) {
      const source =
        typeof operation.source === 'string'
          ? operation.source
          : typeof operation.intent?.source === 'string'
            ? operation.intent.source
            : undefined;
      if (!source) continue;
      if (resetSlotRoot.has(source)) {
        const rootNode = resetSlotRoot.get(source)!;
        const sourceNode = resetSlotActual.get(source)!;
        const entry: RerunPreviewOperation = {
          id: operation.id,
          kind: operation.kind,
          node: rootNode,
          ...(sourceNode !== rootNode ? { sourceNode } : {}),
          status: operation.status,
        };
        if (operation.status === 'confirmed') repeated.push(entry);
        else if (operation.status !== 'absent') {
          unresolved.push(entry);
          issues.push({
            code: 'UNRESOLVED_OPERATION',
            message: `外部操作 ${operation.id}（${operation.kind}）状态为 ${operation.status}，请先核对后再重跑`,
            node: rootNode,
            ...(sourceNode !== rootNode ? { sourceNode } : {}),
            operation: operation.id,
            kind: operation.kind,
            status: operation.status,
          });
        }
      } else if (preserved.has(source)) {
        copiedOperations[operation.id] = structuredClone(operation);
      }
    }
    for (const edge of root.graph.edges) {
      if (edge.kind !== 'feedback') continue;
      if (reset.has(edge.from) && !reset.has(edge.to))
        issues.push({
          code: 'FEEDBACK_PARTIAL_RERUN',
          message: `反馈边 ${edge.from} → ${edge.to} 的源节点在重置集合内、目标节点不在；请改为从反馈环上游重跑或包含整环`,
          node: edge.from,
        });
    }
    const previewNode = (slot: Slot): RerunPreviewNode => {
      const item = nodes.get(slot.node);
      const itemLabel = nodeLabel(item);
      return {
        node: slot.node,
        ...(itemLabel ? { label: itemLabel } : {}),
        status: slot.status,
      };
    };
    const preview: RerunPreview = {
      projectId,
      runId: job.run.id,
      slotId: target.id,
      node: node.id,
      ...(label ? { label } : {}),
      only,
      reusable: ordered.filter((slot) => reusable.has(slot.node)).map(previewNode),
      reset: ordered.filter((slot) => reset.has(slot.node)).map(previewNode),
      skipped: ordered.filter((slot) => skippedNodes.has(slot.node)).map(previewNode),
      upstream: ordered.filter((slot) => upstream.has(slot.node)).map(previewNode),
      inputs: inputPorts,
      input: structuredClone(candidate),
      issues,
      changes,
      operations: { unresolved, repeated },
      executable: issues.length === 0,
    };
    return {
      job,
      target,
      node,
      ...(label ? { label } : {}),
      only,
      reset,
      reusable,
      onlySkipped,
      converted,
      candidateInput: candidate,
      ...(currentWorkspace ? { currentWorkspace } : {}),
      copiedOperations,
      preview,
    };
  }
  private rerunJob(plan: RerunPlan): Job {
    const {
      job,
      target,
      node,
      label,
      only,
      reset,
      reusable,
      onlySkipped,
      converted,
      candidateInput,
      currentWorkspace,
      copiedOperations,
    } = plan;
    if (!currentWorkspace) throw Error('WORKSPACE_REVOKED');
    const oldRoot = job.run.root;
    const now = new Date().toISOString();
    const slots: Record<string, Slot> = {};
    for (const [key, slot] of Object.entries(oldRoot.slots)) {
      if (reset.has(slot.node)) {
        slots[key] = {
          id: randomUUID(),
          node: slot.node,
          status: 'pending',
          revision: 0,
          round: 1,
          state: {},
          ...(slot.node === target.node ? { input: structuredClone(candidateInput) } : {}),
        };
      } else if (onlySkipped.has(slot.node)) {
        slots[key] = {
          id: randomUUID(),
          node: slot.node,
          status: 'skipped',
          revision: 0,
          round: 1,
          state: {},
        };
      } else if (reusable.has(slot.node)) {
        slots[key] = structuredClone(slot);
      } else if (converted.has(slot.node)) {
        const next = structuredClone(slot);
        next.status = 'skipped';
        delete next.waits;
        delete next.child;
        delete next.past;
        slots[key] = next;
      } else {
        throw Error('RUN_ACTIVE');
      }
    }
    const root: Frame = {
      id: oldRoot.id,
      graph: structuredClone(oldRoot.graph),
      input: structuredClone(oldRoot.input),
      slots,
      history: [],
      iteration: 0,
      status: 'running',
      ...(oldRoot.limit !== undefined ? { limit: oldRoot.limit } : {}),
      ...(oldRoot.policy ? { policy: structuredClone(oldRoot.policy) } : {}),
      ...(oldRoot.edits?.length ? { edits: structuredClone(oldRoot.edits) } : {}),
    };
    const run: Job['run'] = {
      id: randomUUID(),
      revision: 0,
      root,
      status: 'running',
      feedbackLimit: job.run.feedbackLimit ?? 100,
    };
    const catalog = structuredClone(job.catalog);
    const workspace = currentWorkspace;
    const index = catalog.workspaces.findIndex((row) => row.id === job.workspaceId);
    const refreshed: Resource<Workspace> = {
      id: workspace.id,
      version: workspace.version,
      value: structuredClone(workspace.value),
    };
    if (index >= 0) catalog.workspaces[index] = refreshed;
    else catalog.workspaces.push(refreshed);
    const descriptor = label ?? node.id;
    const suffix = only ? ' · 试跑「' + descriptor + '」' : ' · 从「' + descriptor + '」重跑';
    const title = ((job.title || job.workflow.name || job.workflowId) + suffix).slice(0, 160);
    const rerunOf: RerunOrigin = {
      runId: job.run.id,
      slotId: target.id,
      node: node.id,
      ...(label ? { label } : {}),
      ...(only ? { only: true } : {}),
    };
    const newTarget = slots[node.id];
    const entry: Trace = {
      id: randomUUID(),
      nodeInvocationId: newTarget.id,
      time: now,
      type: 'rerun.created',
      detail: {
        runId: job.run.id,
        slotId: target.id,
        newSlotId: newTarget.id,
        node: node.id,
        ...(label ? { label } : {}),
        only,
        reusable: plan.preview.reusable.map((item) => item.node),
        reset: plan.preview.reset.map((item) => item.node),
        skipped: plan.preview.skipped.map((item) => item.node),
      },
    };
    return {
      format: job.format,
      workflowId: job.workflowId,
      workflowVersion: job.workflowVersion,
      workflow: structuredClone(job.workflow),
      workspaceId: job.workspaceId,
      version: 0,
      seq: 0,
      createdAt: now,
      updatedAt: now,
      run,
      catalog,
      interactions: {},
      agents: {},
      operations: structuredClone(copiedOperations),
      trace: [entry],
      title,
      ...(job.startInputs !== undefined ? { startInputs: structuredClone(job.startInputs) } : {}),
      ...(job.shellPolicy !== undefined ? { shellPolicy: job.shellPolicy } : {}),
      ...(job.handoff !== undefined ? { handoff: structuredClone(job.handoff) } : {}),
      rerunOf,
    };
  }
  rerunPreview(projectId: string, runId: string, input: RerunOptions): RerunPreview {
    const options = this.rerunOptions(input, false);
    const { job } = this.loadProjectRun(projectId, runId);
    const plan = this.planRerun(projectId, job, options.slotId, options.only, options.inputs);
    return this.filter.clean(plan.preview);
  }
  rerunFrom(projectId: string, runId: string, input: RerunRequest): Summary & { runId: string } {
    const options = this.rerunOptions(input, true);
    const { job, version } = this.loadProjectRun(projectId, runId);
    if (options.expectedVersion !== version) throw new Conflict('VERSION_CONFLICT', version);
    const plan = this.planRerun(projectId, job, options.slotId, options.only, options.inputs);
    if (plan.preview.issues.length) {
      const issue = plan.preview.issues[0];
      throw Error(issue.code + (issue.message ? ': ' + issue.message : ''));
    }
    const next = this.rerunJob(plan);
    const session = this.build(next);
    session.rt.current();
    session.engine.restore(next.run);
    this.persist(next, 'run.created');
    this.db.afterCommit(() => {
      this.live.set(next.run.id, session);
      this.schedule(next.run.id);
    });
    return { ...summary(next), runId: next.run.id };
  }
  rerun(id: string, expected: number) {
    const job = this.load(id);
    if (job.version !== expected) throw new Conflict('VERSION_CONFLICT', job.version);
    if (
      job.run.status !== 'failed' ||
      !job.startInputs ||
      job.cleanup?.length ||
      Object.values(job.operations).some((op) => op.status === 'unknown')
    )
      throw Error('RERUN_UNAVAILABLE');
    if (this.projects.isProjectWorkspace(job.workspaceId))
      return this.startProject(job.workspaceId, {
        workflowId: job.workflowId,
        inputs: job.startInputs,
        title: job.title,
      });
    return this.start({
      workflowId: job.workflowId,
      workspaceId: job.workspaceId,
      inputs: job.startInputs,
      title: job.title,
      handoff: job.handoff && {
        workflowId: job.handoff.workflowId,
        version: job.handoff.version,
        output: job.handoff.output,
        input: job.handoff.input,
      },
    });
  }
  validate(graph: Graph, catalog?: Catalog, mode: 'run' | 'draft' = 'run') {
    const target = catalog ?? this.library.catalog();
    this.library.pinRoles(target, graph);
    checkGraphMode(target, graph, this.ext, undefined, mode);
    return { valid: true };
  }
  validateProject(
    projectId: string,
    graph: Graph,
    mode: 'run' | 'draft' = 'run',
    workflowId?: string,
  ) {
    const catalog = this.projects.catalog(projectId);
    this.library.pinRoles(catalog, graph, this.projects.roleIds(projectId));
    checkGraphMode(catalog, graph, this.ext, undefined, mode);
    if (mode === 'run' && typeof workflowId === 'string' && workflowId.trim()) {
      const id = workflowId.trim();
      const root = (catalog.projectWorkflows ?? [])
        .filter((row) => row.id === id)
        .sort((a, b) => b.version - a.version)[0];
      checkWorkflowRecursion(catalog, {
        id,
        name: root?.value?.name ?? id,
        ...(root ? { version: root.version } : {}),
        graph,
      });
    }
    return { valid: true };
  }
  async testProvider(id: string, input: ProviderTest = {}): Promise<ProviderTestResult> {
    const started = Date.now();
    const provider = this.library.current('providers', id).value;
    let model: ModelResource;
    if (input?.modelId !== undefined) {
      const modelId = input.modelId;
      if (typeof modelId !== 'string' || !modelId.trim()) throw providerError('MODEL_NOT_FOUND');
      const row = this.db.resource<ModelResource>('models', modelId);
      if (!row || row.deleted) throw providerError('MODEL_NOT_FOUND ' + modelId);
      if (row.value.providerId !== id) throw providerError('INVALID_MODEL');
      model = row.value;
    } else if (input?.model !== undefined) {
      const candidate = input.model;
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
        throw providerError('INVALID_MODEL');
      if (candidate.providerId !== id) throw providerError('INVALID_MODEL');
      model = candidate;
    } else {
      throw providerError('INVALID_MODEL');
    }
    let resolved: Model;
    try {
      resolved = resolveModel(model, provider);
      validateModel(resolved);
    } catch {
      throw providerError('INVALID_MODEL');
    }
    const fixture = this.options.client;
    const key = this.library.credential(id, provider);
    if (!key) {
      return {
        ok: false,
        code: 'MISSING_CREDENTIAL',
        message: providerMessages.MISSING_CREDENTIAL,
        requestSent: false,
      };
    }
    let requestSent = false;
    try {
      const client = fixture ? fixture(resolved) : createClient(resolved, { apiKey: key });
      requestSent = true;
      const reply = await client.complete({
        messages: [message('ping')],
        maxOutput: Math.min(128, resolved.maxOutput),
      });
      const durationMs = Date.now() - started;
      if (reply.status === 'completed') return { ok: true, message: '连接成功', requestSent, durationMs };
      const code = classifyProviderCode(reply.code);
      return {
        ok: false,
        code,
        message: providerMessages[code] ?? providerMessages.PROVIDER_ERROR,
        requestSent,
        durationMs,
      };
    } catch (error) {
      const code = classifyProviderFailure(error);
      return {
        ok: false,
        code,
        message: providerMessages[code] ?? providerMessages.PROVIDER_ERROR,
        requestSent,
        durationMs: Date.now() - started,
      };
    }
  }
  previewPrompt(projectId: string, input: PromptPreviewRequest) {
    const catalog = this.projects.catalog(projectId);
    const { defaultModelId } = this.projects.manifest(projectId);
    return promptPreview(input, (draft, config) => {
      const definition = config
        ? nodeDefinition(catalog, { ...config, template: undefined, version: undefined, definition: draft })
        : draft;
      return { definition, model: modelFor(catalog, { ...definition, model: definition.model || defaultModelId }) };
    });
  }
  async testAgent(projectId: string, input: AgentTestRequest = {}): Promise<AgentTestResult> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_AGENT_TEST');
    const catalog = this.projects.catalog(projectId);
    let def: AgentDefinition;
    if (input.definition !== undefined) {
      validateAgentDefinition(input.definition);
      def = structuredClone(input.definition);
    } else {
      const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
      if (!agentId) throw Error('INVALID_AGENT_SOURCE');
      const version = input.version;
      if (version !== undefined && (!Number.isSafeInteger(version) || version < 1))
        throw Error('INVALID_VERSION');
      let stored: AgentDefinition;
      if (this.projects.roleIds(projectId).has(agentId)) {
        stored = this.projects.agent(projectId, agentId, version).value;
      } else {
        const row = this.db.resource<AgentDefinition>('agent-templates', agentId, version);
        if (!row || row.deleted)
          throw Error(
            'RESOURCE_NOT_FOUND agent-templates/' +
              agentId +
              (version !== undefined ? '@' + version : ''),
          );
        stored = row.value;
      }
      validateAgentDefinition(stored);
      def = structuredClone(stored);
    }
    // A draft (or a built-in/global role tested inside a project) uses the project's
    // default model when it does not pin one, matching the editor's "工程默认模型".
    if (!def.model) {
      const manifest = this.projects.manifest(projectId);
      if (manifest.defaultModelId) def.model = manifest.defaultModelId;
    }
    const inputs = input.inputs ?? {};
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw Error('INVALID_VALUES');
    const { task, values } = agentTask(def, inputs);
    const model = modelFor(catalog, def);
    validateModel(model);
    const providerId = model.credential!;
    const provider = item(catalog, 'providers', providerId).value;
    const current = this.library.current('providers', providerId).value;
    if (current.baseURL !== provider.baseURL || current.protocol !== provider.protocol)
      throw Error('PROVIDER_REVOKED');
    const credential = this.library.credential(providerId, provider);
    if (!this.options.client && !credential) throw Error('MISSING_CREDENTIAL ' + providerId);
    const checkModel = () => {
      validateModel(model);
      const live = this.library.current('providers', providerId).value;
      if (live.baseURL !== provider.baseURL || live.protocol !== provider.protocol)
        throw Error('PROVIDER_REVOKED');
      if (!this.options.client && !this.library.credential(providerId, provider))
        throw Error('MISSING_CREDENTIAL ' + providerId);
    };
    const workspace = this.projects.ensureWorkspace(projectId).value;
    const runtimeDef: AgentDefinition = { ...def, maxSteps: def.maxSteps ?? 20 };
    const scope = 'test:' + randomUUID();
    const shell = createShellTools({
      cwd: workspace.path,
      stream: this.filter.stream,
      owner: { id: 'test', notify() {} },
    });
    const tools = new Registry([
      ...createFileTools(
        { cwd: workspace.path, roots: workspace.roots, writable: workspace.write !== false },
        this.config.locks,
      ),
      askUser(),
      ...shell.tools,
    ]);
    binding(def, model, tools);
    const raw = this.options.client?.(model) ?? createClient(model, { apiKey: credential });
    const client: Client = {
      model,
      stream: (request) =>
        this.config.limit.call(() => {
          checkModel();
          return raw.stream(request);
        }),
      complete: (request) =>
        this.config.limit.call(() => {
          checkModel();
          return raw.complete(request);
        }),
    };
    const policy = (name: string): Policy => {
      if (name === 'shell') return workspace.grants.shell ?? 'ask';
      if ((name === 'write_file' || name === 'apply_patch') && workspace.write === false)
        return 'deny';
      if (!builtins.includes(name)) return 'allow';
      return workspace.grants[name] ?? defaultGrants[name] ?? 'deny';
    };
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]);
    const host: Host = {
      cwd: workspace.path,
      signal,
      policy: (call) => policy(call.name),
      settle: (wait) =>
        wait.next === 'authorize' ? { approved: false } : fail('TEST_INTERACTION_REQUIRED'),
      save: () => {},
      emit: () => {},
    };
    let agent: Instance | undefined;
    let inv: Invocation | undefined;
    let status: string = 'failed';
    let reason: string | undefined;
    let failure: string | undefined;
    let completion: 'natural' | 'explicit' | undefined;
    let controlCode: string | undefined;
    let cleanup = true;
    try {
      agent = createInstance(scope, runtimeDef, model, [process.platform, workspace.path]);
      inv = invoke(agent, task);
      const cap = runtimeDef.maxSteps ?? 20;
      for (let round = 0; round < cap * 4 + 10; round++) {
        await advance(agent, inv.id, { client, tools, host });
        if (inv.status === 'waiting' && !inv.control && waits(inv).length) continue;
        break;
      }
      status = inv.status;
      reason = inv.reason;
      completion = inv.completion;
      const control = inv.control?.prompt.details as { code?: unknown } | undefined;
      if (typeof control?.code === 'string') controlCode = control.code;
      if (inv.status === 'waiting' && !inv.control && waits(inv).length) {
        failure = 'TEST_ADVANCE_LIMIT';
        reason ??= failure;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      status = 'failed';
      reason = failure;
      const control = inv?.control?.prompt.details as { code?: unknown } | undefined;
      if (typeof control?.code === 'string') controlCode = control.code;
    } finally {
      if (agent) {
        try {
          cleanup = await dispose(agent, scope, shell.close);
        } catch {
          cleanup = false;
        }
      } else {
        try {
          cleanup = await shell.close();
        } catch {
          cleanup = false;
        }
      }
      if (!cleanup) {
        try {
          await shell.close();
        } catch {
          // The cleanup failure is reported below.
        }
      }
    }
    const rawData = inv?.output?.data;
    const data: Record<string, unknown> =
      rawData && typeof rawData === 'object' && !Array.isArray(rawData)
        ? (rawData as Record<string, unknown>)
        : Object.fromEntries(
            Object.entries(inv?.commits ?? {}).map(([key, entry]) => [key, entry.value]),
          );
    const text = inv?.output?.text ?? '';
    const outputs = agentOutputs(def, text, data);
    const missing = (def.outputs ?? [])
      .filter((field) => field.required !== false && !Object.hasOwn(data, 'output:' + field.name))
      .map((field) => field.name);
    const errors: string[] = [];
    for (const field of def.outputs ?? []) {
      const key = 'output:' + field.name;
      if (!Object.hasOwn(data, key)) continue;
      try {
        checkValue(field.name, field.type, data[key]);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (failure && !errors.includes(failure)) errors.push(failure);
    if (status === 'waiting' && controlCode && !errors.includes(controlCode))
      errors.push(controlCode);
    if (['failed', 'blocked', 'cancelled'].includes(status) && reason && !errors.includes(reason))
      errors.push(reason);
    if (!cleanup && !errors.includes('CLEANUP_UNCONFIRMED')) errors.push('CLEANUP_UNCONFIRMED');
    const toolRows: AgentTestTool[] = [];
    for (const step of inv?.requests ?? []) {
      for (const entry of step.batch?.entries ?? []) {
        const result = entry.result;
        const state =
          !result || result.status === 'waiting'
            ? 'waiting'
            : result.status === 'success'
              ? 'success'
              : 'error';
        const code =
          result?.status === 'error'
            ? result.code
            : result?.status === 'cancelled'
              ? 'CANCELLED'
              : undefined;
        const toolText =
          entry.modelContent ?? (result && 'modelContent' in result ? result.modelContent : undefined);
        toolRows.push({
          name: entry.call.name,
          arguments: entry.call.arguments,
          status: state,
          ...(code !== undefined ? { code } : {}),
          ...(result?.status === 'success' ? { data: result.data } : {}),
          ...(toolText !== undefined ? { text: toolText } : {}),
        });
      }
    }
    const replies: AgentTestReply[] = [];
    for (const step of inv?.requests ?? []) {
      const reply = step.reply;
      if (!reply) continue;
      replies.push({
        step: step.step ?? 0,
        kind: step.kind,
        text: reply.text,
        status: reply.status,
        ...(reply.status !== 'completed' ? { code: reply.code } : {}),
        ...(reply.usage !== undefined ? { usage: reply.usage } : {}),
      });
    }
    const ok = status === 'completed' && missing.length === 0 && errors.length === 0;
    const result: AgentTestResult = {
      ok,
      status,
      ...(status !== 'completed' && reason !== undefined ? { reason } : {}),
      ...(status === 'completed' && completion !== undefined ? { completion } : {}),
      text,
      outputs,
      missing,
      errors,
      input: { task, values },
      tools: toolRows,
      replies,
      steps: inv?.steps ?? 0,
      model: model.id,
      agent: def.name,
    };
    return this.filter.clean(result);
  }
  contexts(projectId: string) {
    return this.filter.clean(this.projects.contexts(projectId));
  }
  context(projectId: string, contextId: string, version?: number) {
    return this.filter.clean(this.projects.context(projectId, contextId, version));
  }
  upsertContext(
    projectId: string,
    contextId: string,
    input: { value?: unknown; expectedVersion?: number },
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_CONTEXT');
    if (
      input.expectedVersion !== undefined &&
      (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
    )
      throw Error('INVALID_VERSION');
    const value = input.value === undefined ? undefined : this.filter.clean(input.value);
    return this.filter.clean(
      this.projects.upsertContext(projectId, contextId, value, input.expectedVersion),
    );
  }
  addContextEntry(projectId: string, contextId: string, input: Record<string, unknown>) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_CONTEXT');
    return this.filter.clean(
      this.projects.addContextEntry(projectId, contextId, this.filter.clean(input)),
    );
  }
  updateContextEntry(
    projectId: string,
    contextId: string,
    entryId: string,
    input: Record<string, unknown>,
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_CONTEXT');
    return this.filter.clean(
      this.projects.updateContextEntry(projectId, contextId, entryId, this.filter.clean(input)),
    );
  }
  deleteContextEntry(
    projectId: string,
    contextId: string,
    entryId: string,
    expectedVersion?: number,
  ) {
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    )
      throw Error('INVALID_VERSION');
    return this.filter.clean(
      this.projects.deleteContextEntry(projectId, contextId, entryId, expectedVersion),
    );
  }
  clearContext(projectId: string, contextId: string, input: { confirm?: unknown; scope?: unknown }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_CONTEXT');
    return this.filter.clean(this.projects.clearContext(projectId, contextId, input));
  }
  previewContext(projectId: string, contextId: string) {
    return this.filter.clean(this.projects.previewContext(projectId, contextId));
  }
  async compressContext(
    projectId: string,
    contextId: string,
    input: { model?: unknown; prompt?: unknown } = {},
  ): Promise<ContextCompressResult> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_CONTEXT');
    const resource = this.projects.context(projectId, contextId);
    const value = resource.value;
    const targets = compressionTargets(value);
    if (!targets.length) {
      return {
        context: this.filter.clean(resource),
        compressed: false,
        removed: [],
        ...(value.warning !== undefined ? { warning: value.warning } : {}),
        message: 'NO_COMPRESSIBLE_ENTRIES',
      };
    }
    const removed = targets.map((entry) => entry.id);
    let summaryText: string;
    try {
      const modelId =
        typeof input.model === 'string' && input.model.trim()
          ? input.model.trim()
          : value.compression?.model ?? 'default';
      const customPrompt =
        typeof input.prompt === 'string' ? input.prompt : value.compression?.prompt;
      const prompt = compressionPrompt(
        targets.map((entry) => ({ ...entry, text: this.filter.text(entry.text) })),
        customPrompt ? this.filter.text(customPrompt) : undefined,
      );
      const catalog = this.projects.catalog(projectId);
      const model = modelFor(catalog, { model: modelId } as AgentDefinition);
      validateModel(model);
      const providerId = model.credential!;
      const provider = item(catalog, 'providers', providerId).value;
      const current = this.library.current('providers', providerId).value;
      if (current.baseURL !== provider.baseURL || current.protocol !== provider.protocol)
        throw Error('PROVIDER_REVOKED');
      const credential = this.library.credential(providerId, provider);
      if (!this.options.client && !credential) throw Error('MISSING_CREDENTIAL ' + providerId);
      const raw = this.options.client?.(model) ?? createClient(model, { apiKey: credential });
      const reply = await this.config.limit.call(() =>
        raw.complete({
          messages: [message(prompt.system, 'system'), message(prompt.material)],
          maxOutput: Math.min(model.maxOutput, 8192),
          signal: this.shutdown.signal,
        }),
      );
      if (
        reply.status !== 'completed' ||
        !reply.text.trim() ||
        reply.blocks.some((block) => block.type === 'tool-call')
      )
        throw Error('COMPRESSION_FAILED');
      summaryText = this.filter.text(reply.text.trim());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const latest = this.projects.context(projectId, contextId);
      const failed = this.projects.saveContextValue(
        projectId,
        contextId,
        { ...latest.value, warning: 'COMPRESSION_FAILED', updatedAt: new Date().toISOString() },
        latest.version,
      );
      return {
        context: this.filter.clean(failed),
        compressed: false,
        removed: [],
        warning: 'COMPRESSION_FAILED',
        message: this.filter.text(reason),
      };
    }
    const applied = applyCompression(value, removed, summaryText);
    const saved = this.projects.saveContextValue(
      projectId,
      contextId,
      applied.value,
      resource.version,
    );
    return {
      context: this.filter.clean(saved),
      compressed: true,
      removed,
      summary: this.filter.clean(applied.summary),
    };
  }
  private schedule(id: string) {
    if (this.stopping) return;
    this.pending.add(id);
    setImmediate(() => this.drain());
  }
  private drain() {
    if (this.stopping) return;
    for (const id of this.pending) {
      if (this.active.size >= (this.options.active ?? 4)) return;
      if (this.active.has(id)) continue;
      this.pending.delete(id);
      const current = this.live.get(id);
      if (!current) continue;
      const { job, engine } = current;
      const task = engine
        .pump(job.run)
        .then(() => {
          if (terminal(job.run.status)) this.live.delete(id);
          else if (job.run.status === 'waiting') {
            for (const q of Object.values(job.interactions))
              if (q.status === 'Answered' && engine.wake(job.run, q.id)) this.schedule(id);
          }
        })
        .catch(async (error) => {
          this.broken.add(job);
          await current.rt.close(false);
          this.options.log?.('scheduler.error', { run: id, code: String((error as Error).message) });
          this.live.delete(id);
        })
        .finally(() => {
          this.active.delete(id);
          this.drain();
        });
      this.active.set(id, task);
    }
  }
  async idle() {
    while (this.pending.size || this.active.size) {
      this.drain();
      await Promise.all(this.active.values());
    }
    await this.documents.idle();
  }
  private refreshJobContexts(job: Job) {
    if (!job.contextConfig) return job;
    let path: string;
    try {
      path = this.projects.locate(job.workspaceId).path;
    } catch {
      return job;
    }
    for (const [poolId, config] of Object.entries(job.contextConfig)) {
      if (!config.persistent) continue;
      const resource = readContextAt(path, poolId);
      if (!resource) continue;
      job.contexts ??= {};
      job.contexts[poolId] = contextPoolFromValue(poolId, resource.value);
      job.contextConfig[poolId] = {
        ...config,
        name: resource.value.name,
        scope: resource.value.scope,
        capacity: resource.value.capacity,
        rules: structuredClone(resource.value.rules),
        ...(resource.value.compression
          ? { compression: structuredClone(resource.value.compression) }
          : {}),
        ...(resource.value.workflowId ? { workflowId: resource.value.workflowId } : {}),
      };
    }
    return job;
  }
  snapshot(id: string) {
    const job = this.load(id);
    const live = this.live.get(id);
    if (live) this.refreshJobContexts(live.job);
    this.refreshJobContexts(job);
    const view = snapshot(job);
    const workspace = this.db.resource<Workspace>('workspaces', job.workspaceId);
    const mode =
      !workspace || workspace.deleted || workspace.value.path !== view.workspace.path
        ? 'deny'
        : (workspace.value.grants.shell ?? 'ask');
    const override = job.shellPolicy ?? 'workspace';
    view.shell = {
      override,
      effective: !terminal(job.run.status) && mode !== 'deny' && override !== 'workspace' ? override : mode,
    };
    view.artifacts = this.db.list<Values>('artifacts').filter((a) => a.value.runId === id);
    return this.filter.clean(view);
  }
  trace(id: string, after = 0, limit = 100, slot?: string, invocation?: string, evidenceRef?: string) {
    const all = trace(this.load(id)).filter(
      (r) =>
        (!slot || r.nodeInvocationId === slot) &&
        (!evidenceRef ||
          ((r.detail as Values)?.tools as Values[] | undefined)?.some(
            (t) => t.evidenceRef === evidenceRef,
          )) &&
        (!invocation || r.id === invocation || (r.detail as Values)?.invocationId === invocation),
    );
    const entries = all.slice(after, after + limit);
    return this.filter.clean({
      entries,
      more: after + entries.length < all.length,
      next: after + entries.length,
    });
  }
  // A command can touch a live slot while an independent branch is awaiting I/O.
  // Restore the same objects on rollback so that those pending callbacks keep valid references.
  private change<T>(id: string, fn: (session: Session) => T) {
    return this.db.transaction(() => {
      const session = this.session(id);
      const { job } = session,
        run = job.run;
      const fields = { version: job.version, seq: job.seq, updatedAt: job.updatedAt };
      const runFields = { status: run.status, revision: run.revision, feedbackLimit: run.feedbackLimit };
      const states = allSlots(job).map((s) => [s, { status: s.status, revision: s.revision }] as const);
      const shellPolicy = job.shellPolicy;
      const interactions = structuredClone(job.interactions);
      const operations = { ...job.operations };
      this.db.afterRollback(() => {
        Object.assign(job, fields, { interactions, operations, shellPolicy });
        Object.assign(run, runFields);
        for (const [s, prev] of states) Object.assign(s, prev);
      });
      return fn(session);
    });
  }
  control(id: string, expected: number, action: 'pause' | 'resume' | 'cancel') {
    return this.change(id, ({ job, engine }) => {
      if (job.version !== expected) throw new Conflict('VERSION_CONFLICT', job.version);
      engine.command(job.run, action);
      this.db.afterCommit(() => this.schedule(id));
      return summary(job);
    });
  }
  workspacePolicyChanged(id: string) {
    this.db.afterCommit(() => {
      for (const { job } of this.live.values()) {
        if (job.workspaceId === id && !terminal(job.run.status))
          this.events.publish({ runId: job.run.id, type: 'workspace.policy', payload: {} });
      }
    });
  }
  setShellPolicy(id: string, expected: number, mode: ShellPolicy) {
    return this.change(id, ({ job, rt }) => {
      if (job.version !== expected) throw new Conflict('VERSION_CONFLICT', job.version);
      if (!['ask', 'allow', 'workspace'].includes(mode)) throw Error('INVALID_SHELL_POLICY');
      if (terminal(job.run.status) || job.run.status === 'cancelling') throw Error('RUN_TERMINAL');
      if (mode === 'allow' && rt.current().grants.shell === 'deny') throw Error('SHELL_FORBIDDEN');
      job.shellPolicy = mode;
      this.persist(job, 'run.updated');
      return { ...summary(job), shell: rt.shellPolicy() };
    });
  }
  answer(id: string, expected: number, answer: Answer, draft = false, decision?: ShellDecision) {
    const runId = this.db.lookup('interaction', id);
    if (!runId) throw Error('INTERACTION_NOT_FOUND');
    return this.change(runId, ({ job, engine, rt }) => {
      const item = job.interactions[id];
      if (
        !item ||
        item.status !== 'Pending' ||
        item.revision !== expected ||
        terminal(job.run.status) ||
        job.run.status === 'cancelling'
      )
        throw new Conflict('INTERACTION_CONFLICT', item?.revision);
      const slot = allSlots(job).find((s) => s.id === item.source);
      const frame = [...frames(job.run.root)].find((f) => slots(f).includes(slot!));
      if (
        !slot ||
        !frame ||
        frame.status !== 'running' ||
        (frame.draining && !frame.draining.includes(slot.node)) ||
        slot.status !== 'waiting' ||
        !slot.waits?.includes(id)
      )
        throw new Conflict('STALE_INTERACTION');
      if (decision !== undefined) {
        if (
          draft ||
          item.kind !== 'shell_approval' ||
          !['approve', 'reject', 'approve_run'].includes(decision)
        )
          throw Error('INVALID_SHELL_DECISION');
        if (decision !== 'reject' && rt.current().grants.shell === 'deny') throw Error('SHELL_FORBIDDEN');
        const question = item.questions[0];
        const option = question.options.find((o) => o.label === (decision === 'reject' ? '拒绝' : '允许'))!;
        answer = { [question.id]: { selected: [option.id] } };
        if (decision === 'approve_run') job.shellPolicy = 'allow';
      } else if (item.kind === 'shell_approval') throw Error('SHELL_DECISION_REQUIRED');
      if (item.kind === 'model_interrupted' && item.questions[1]) {
        const raw = answer?.[item.questions[1].id]?.text?.trim();
        const maximum = Number((item.details as Values)?.maxOutput);
        if (raw && (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > maximum))
          throw Error('INVALID_OUTPUT_LIMIT 1-' + maximum);
      }
      submit(item, expected, answer, draft);
      if (!draft) {
        if (item.kind === 'feedback_limit' && consume(item)[0][0] === '终止')
          engine.command(job.run, 'cancel');
        else engine.wake(job.run, id);
      }
      this.persist(job, draft ? 'interaction.draft' : 'interaction.answered', slot);
      if (!draft) this.db.afterCommit(() => this.schedule(runId));
      return this.filter.clean(item);
    });
  }
  async prepareReconciliation(id: string, opId: string, expected: number, remark?: unknown) {
    const job = this.load(id);
    const op = job.operations[opId];
    if (!op || op.version !== expected || !canReconcile(job, op)) throw new Conflict('INVALID_STATE');
    if (remark !== undefined && (typeof remark !== 'string' || remark.length > 4096))
      throw Error('INVALID_REMARK');
    const note = typeof remark === 'string' ? this.filter.text(remark.trim()) : '';
    const ws = this.library.current('workspaces', job.workspaceId);
    const current = new Runtime(job, this.config).current();
    let proof: Finished | undefined;
    try {
      if (op.kind === 'git') {
        const result = await inspectGit(op.intent, current.path);
        if (result) proof = ok(result);
      } else if (op.kind === 'files' && op.cwd && op.cwd !== current.path) {
        const creation = Object.values(job.operations).find(
          (x) =>
            x.kind === 'git' &&
            x.status === 'confirmed' &&
            x.intent.step === 'create' &&
            (x.intent.tree as Tree)?.path === op.cwd,
        );
        const tree = creation?.intent.tree as Tree | undefined;
        if (tree && tree.repo.root === current.path) {
          await verifyTree(tree);
          proof = evidence(op, { ...current, path: tree.path, roots: [] });
        }
      } else proof = evidence(op, current);
    } catch {
      // Missing or replaced worktrees cannot supply evidence.
    }
    return () =>
      this.change(id, ({ job, rt }) => {
        const next = structuredClone(job.operations[opId]);
        if (!next || next.version !== expected || !canReconcile(job, next))
          throw new Conflict('INVALID_STATE');
        if (this.library.current('workspaces', job.workspaceId).version !== ws.version)
          throw new Conflict('VERSION_CONFLICT');
        rt.current();
        if (!proof && !note) throw Error('INSUFFICIENT_EVIDENCE');
        if (note) (next.remarks ??= []).push(note);
        if (proof) {
          next.status =
            proof.status === 'success' ? 'confirmed' : proof.code === 'NOT_APPLIED' ? 'absent' : 'partial';
          next.evidence = proof;
          if (next.kind === 'files' && Array.isArray(next.intent.paths))
            this.db.afterCommit(() => this.config.locks.clear(next.intent.paths as string[]));
        }
        next.version++;
        job.operations[opId] = next;
        this.persist(job, 'operation.reconciled');
        if (terminal(job.run.status)) this.db.afterCommit(() => this.live.delete(id));
        return { ...next, canReconcile: canReconcile(job, next) };
      });
  }
  saveRunModule(
    projectId: string,
    runId: string,
    input: { name?: unknown; description?: unknown; nodeInvocationId?: unknown },
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_REQUEST');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw Error('INVALID_RESOURCE');
    if (input.description !== undefined && typeof input.description !== 'string')
      throw Error('INVALID_RESOURCE');
    if (input.nodeInvocationId !== undefined && typeof input.nodeInvocationId !== 'string')
      throw Error('INVALID_REQUEST');
    this.projects.locate(projectId);
    const row = this.db.load<Job>(runId);
    let job: Job | undefined;
    if (row && row.snapshot.workspaceId === projectId) job = row.snapshot;
    else {
      const file = this.projects.readRun(projectId, runId);
      if (file && file.projectId === projectId) job = file.snapshot as Job;
    }
    if (!job) throw Error('RUN_NOT_FOUND');
    const invocationId =
      typeof input.nodeInvocationId === 'string' ? input.nodeInvocationId.trim() : '';
    let graph: Graph;
    if (invocationId) {
      const slot = findInvocation(job.run.root, invocationId);
      if (!slot) throw Error('NODE_INVOCATION_NOT_FOUND');
      if (!slot.child) throw Error('NO_CHILD_FRAME');
      graph = slot.child.graph;
    } else graph = job.run.root.graph;
    return this.filter.clean(
      this.projects.createModule(projectId, {
        value: {
          name,
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
          graph,
        },
      }),
    );
  }
  remove(id: string, expected: number) {
    const job = this.load(id);
    const view = this.snapshot(id);
    if (!view.actions.includes('delete')) throw new Conflict('RUN_ACTIVE');
    this.db.remove(id, expected);
    this.db.afterCommit(() => {
      this.live.delete(id);
      this.projects.removeRunFile(job.workspaceId, id);
    });
    return { id, deleted: true };
  }
  async close() {
    this.stopping = true;
    this.events.close();
    this.shutdown.abort();
    this.pending.clear();
    await Promise.all([...this.live.values()].map(({ rt }) => rt.stopProcesses()));
    await Promise.all([...this.active.values()]);
    for (const { rt } of this.live.values()) await rt.close(false);
    await this.documents.idle();
    await this.repositories.close();
    this.db.close();
  }
}
