import type { AgentDefinition } from '@weave/agent-node';
import { Documents } from './documents';
import type { Document } from '@weave/workflow-modules/shared';
import { Database, Conflict, type Versioned } from '@weave/dao';
import {
  createWorkflow,
  kinds,
  operators,
  runInputs,
  terminal,
  slots,
  validate,
  type Graph,
  type Slot,
  type Frame,
  type Values,
} from '@weave/workflow';
import { invalidate, choose, type Answer } from '@weave/tool';
import { WriteCoordinator } from '@weave/tool-file';
import { redactor } from '@weave/log';
import { Library, collections, defaultGrants, type Collection } from './catalog';
import {
  handlers,
  checkGraphMode,
  types,
  toolLibrary,
  checkWorkflowRecursion,
  modulePortsOf,
  builtins,
  type Extensions,
} from '@weave/runtime';
import {
  Runtime,
  Limiter,
  allSlots,
  summary,
  type Config,
  type Job,
} from '@weave/runtime/host';
import { Events } from './events';
import { Repositories } from './repositories';
import { install, business } from './templates';
import { LocalState, Projects, type BuiltinModule } from '@weave/projects';
import { executeLegacyCommand, type LegacyRequest } from './legacy-commands';
import {
  control as controlCommand,
  setShellPolicy as setShellPolicyCommand,
  answer as answerCommand,
  prepareReconciliation as prepareReconciliationCommand,
} from './commands';
import { previewRerun, executeRerun } from './runs/rerun';
import { completeHandoff } from './runs/handoff';
import {
  prepareStartJob,
  resolveStartInputs,
  prepareProjectStart,
  type StartInput as Start,
  type Prepared,
} from './runs/start';
import { testProvider as runProviderTest } from './providers';
import {
  previewPrompt as buildPromptPreview,
  runSnapshot,
  runTrace,
  projectRunView as queryProjectRunView,
  projectRunTrace as queryProjectRunTrace,
} from './queries';
import type {
  Catalog,
  ModelResource,
  ProjectRunStart,
  ProviderTest,
  ProviderTestResult,
  PromptPreviewRequest,
  RerunOptions,
  RerunPreview,
  RerunRequest,
  Summary,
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
          if (file) {
            const snapshot = file.snapshot as Partial<Job> | null;
            if (snapshot && typeof snapshot === 'object' && snapshot.workspaceId === file.projectId)
              return snapshot as Job;
          }
          throw error;
        }
      },
      (id) => this.events.publish({ runId: id, type: 'delivery.changed', payload: {} }),
    );
    this.config = {
      library: {
        secrets: () => this.library.secrets(),
        workspace: (id) => this.library.current('workspaces', id),
        provider: (id) => this.library.current('providers', id),
        credential: (id, provider) => this.library.credential(id, provider),
      },
      notify: (notice) => this.events.publish(notice),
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
      db: this.db,
      store: {
        workspace: (id) => {
          const row = this.db.resource<Workspace>('workspaces', id);
          return row && !row.deleted ? row : undefined;
        },
        catalog: () => this.library.catalog(),
        publishWorkspace: (value, id, expected) =>
          this.library.publish('workspaces', value, id, expected) as Versioned<Workspace>,
        publishAgentTemplate: (value, id, expected) =>
          this.library.publish('agent-templates', value, id, expected) as Versioned<AgentDefinition>,
        credentialAvailable: (providerId, provider) =>
          !!this.library.credential(providerId, provider),
      },
      local: this.local,
      templates: options.templates,
      defaultGrants,
      builtins,
      log: options.log,
      form: (catalog, graph) => runInputs(graph, handlers(catalog, this.ext)),
      builtinModules: () => {
        const modules: Record<string, BuiltinModule> = {};
        for (const [id, handler] of Object.entries(this.ext.modules?.() ?? {}))
          modules[id] = {
            ...(typeof handler.title === 'string' ? { title: handler.title } : {}),
            version: handler.version,
            ...(handler.form ? { form: handler.form } : {}),
            ...(handler.ports ? { ports: handler.ports } : {}),
          };
        return modules;
      },
      modulePorts: (value) => modulePortsOf(value),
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
  toolCatalog() {
    return toolLibrary();
  }
  nodeCatalog() {
    return { kinds, operators, nodes: types(this.ext), tools: builtins };
  }
  resourceCollections(): readonly Collection[] {
    return collections;
  }
  resourceRows(key: Collection) {
    return this.library.catalog()[key];
  }
  resourceItem(key: Collection, id: string, version?: number) {
    const item = this.db.resource(key, id, version);
    if (!item || item.deleted) throw Error('RESOURCE_NOT_FOUND');
    return item;
  }
  runSummaries(): Summary[] {
    return this.db.runs<Summary>();
  }
  artifacts() {
    return this.db.list('artifacts');
  }
  specifications(workspaceId: string) {
    return this.documents.designs(workspaceId);
  }
  specification(workspaceId: string, id: string, version: number) {
    return this.documents.read(workspaceId, { id, version });
  }
  legacyCommand(request: LegacyRequest) {
    return executeLegacyCommand(this, request);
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
      if (event === 'run.completed')
        completeHandoff(job, {
          design: (workspaceId, ref) => this.documents.design(workspaceId, ref),
          projectCatalog: (projectId) =>
            this.projects.isProjectWorkspace(projectId)
              ? this.projectCatalog(projectId)
              : undefined,
          savepoint: (fn) => this.db.savepoint(fn),
          start: (input, catalog, protectedRoles) => this.start(input, catalog, protectedRoles),
        });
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
        this.projects.writeRun(
          next.workspaceId,
          { id: next.run.id, createdAt: next.createdAt, updatedAt: next.updatedAt },
          savedSummary,
          next,
        );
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
    return row.snapshot;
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
    const { job, graph } = prepareStartJob(input, explicit, protectedRoles, prepared, {
      catalog: () => this.library.catalog(),
      pinRoles: (catalog, graph, protect) => this.library.pinRoles(catalog, graph, protect),
      format,
    });
    const session = this.build(job);
    session.rt.current();
    const inputs = resolveStartInputs(input, prepared, graph, job, {
      design: (workspaceId, ref) => this.documents.design(workspaceId, ref),
      readDocument: (workspaceId, ref) => this.documents.read(workspaceId, ref),
    });
    job.run = session.engine.create(graph, inputs);
    this.persist(job, 'run.created');
    this.db.afterCommit(() => {
      this.live.set(job.run.id, session);
      this.schedule(job.run.id);
    });
    return { ...summary(job), runId: job.run.id };
  }
  startProject(projectId: string, input: ProjectRunStart) {
    const { catalog, protectedRoles, prepared, handoff } = prepareProjectStart(projectId, input, {
      projectCatalog: (id) => this.projectCatalog(id),
      manifest: (id) => this.projects.manifest(id),
      ensureWorkspace: (id) => this.projects.ensureWorkspace(id),
      describe: (catalog) => handlers(catalog, this.ext),
      records: this.permissiveRecords(),
    });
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
  private findProjectRun(
    projectId: string,
    runId: string,
  ): { job: Job; version: number; live: boolean } | undefined {
    this.projects.locate(projectId);
    const row = this.db.load<Job>(runId);
    if (row && row.snapshot.workspaceId === projectId)
      return { job: row.snapshot, version: row.version, live: true };
    const file = this.projects.readRun(projectId, runId);
    if (file && file.projectId === projectId) {
      const snapshot = file.snapshot as Partial<Job> | null;
      if (snapshot && typeof snapshot === 'object' && snapshot.workspaceId === projectId)
        return {
          job: snapshot as Job,
          version: file.summary.version ?? (snapshot as Job).version,
          live: false,
        };
    }
    return undefined;
  }
  private loadProjectRun(projectId: string, runId: string): { job: Job; version: number } {
    const found = this.findProjectRun(projectId, runId);
    if (!found) throw Error('RUN_NOT_FOUND');
    if (found.job.format !== format) throw Error('INCOMPATIBLE_CHECKPOINT');
    return { job: found.job, version: found.version };
  }
  private launchRun(next: Job) {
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
  private rerunPlanDeps() {
    return {
      workspace: (projectId: string) => this.library.current('workspaces', projectId),
      workflowVersion: (projectId: string, workflowId: string) =>
        this.projects.workflow(projectId, workflowId).version,
      describe: (catalog: Catalog) => handlers(catalog, this.ext),
      records: this.ext.records,
    };
  }
  rerunPreview(projectId: string, runId: string, input: RerunOptions): RerunPreview {
    return previewRerun(projectId, runId, input, {
      ...this.rerunPlanDeps(),
      load: (projectId, runId) => this.loadProjectRun(projectId, runId),
      clean: (value) => this.filter.clean(value),
    });
  }
  rerunFrom(projectId: string, runId: string, input: RerunRequest): Summary & { runId: string } {
    return executeRerun(projectId, runId, input, {
      ...this.rerunPlanDeps(),
      load: (projectId, runId) => this.loadProjectRun(projectId, runId),
      launch: (job) => this.launchRun(job),
    });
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
    return runProviderTest(id, input, {
      provider: (providerId) => this.library.current('providers', providerId).value,
      model: (modelId) => {
        const row = this.db.resource<ModelResource>('models', modelId);
        return row && !row.deleted ? row.value : undefined;
      },
      credential: (providerId, provider) => this.library.credential(providerId, provider),
      client: this.options.client,
    });
  }
  previewPrompt(projectId: string, input: PromptPreviewRequest) {
    return buildPromptPreview(projectId, input, {
      catalog: (id) => this.projects.catalog(id),
      defaultModelId: (id) => this.projects.manifest(id).defaultModelId,
    });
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
  snapshot(id: string) {
    return runSnapshot(id, {
      load: (runId) => this.load(runId),
      workspace: (workspaceId) => this.db.resource<Workspace>('workspaces', workspaceId),
      artifacts: () => this.db.list<Values>('artifacts'),
      clean: (value) => this.filter.clean(value),
    });
  }
  trace(id: string, after = 0, limit = 100, slot?: string, invocation?: string, evidenceRef?: string) {
    return runTrace(id, after, limit, slot, invocation, evidenceRef, {
      load: (runId) => this.load(runId),
      clean: (value) => this.filter.clean(value),
    });
  }
  /** Project run detail: live database snapshot first, otherwise the project mirror file. */
  projectRunView(projectId: string, runId: string) {
    return queryProjectRunView(projectId, runId, {
      findProjectRun: (project, run) => this.findProjectRun(project, run),
      snapshot: (id) => this.snapshot(id),
    });
  }
  /** Trace of a live project run or a mirror-only historical run. */
  projectRunTrace(
    projectId: string,
    runId: string,
    after = 0,
    limit = 100,
    node?: string,
    invocation?: string,
    evidenceRef?: string,
  ) {
    return queryProjectRunTrace(projectId, runId, after, limit, node, invocation, evidenceRef, {
      findProjectRun: (project, run) => this.findProjectRun(project, run),
      trace: (id, after, limit, node, invocation, evidenceRef) =>
        this.trace(id, after, limit, node, invocation, evidenceRef),
      clean: (value) => this.filter.clean(value),
    });
  }
  removeProjectRun(projectId: string, runId: string) {
    this.projects.locate(projectId);
    const row = this.db.load<Job>(runId);
    if (row && row.snapshot.workspaceId === projectId) return this.remove(runId, row.version);
    const file = this.projects.readRun(projectId, runId);
    if (!file) throw Error('RUN_NOT_FOUND');
    this.projects.removeRunFile(projectId, runId);
    return { id: runId, deleted: true };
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
    return controlCommand(id, expected, action, {
      change: (runId, fn) => this.change(runId, fn),
      afterCommit: (fn) => this.db.afterCommit(fn),
      schedule: (runId) => this.schedule(runId),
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
    return setShellPolicyCommand(id, expected, mode, {
      change: (runId, fn) => this.change(runId, fn),
      persist: (job, event) => this.persist(job, event),
    });
  }
  answer(id: string, expected: number, answer: Answer, draft = false, decision?: ShellDecision) {
    return answerCommand(id, expected, answer, draft, decision, {
      change: (runId, fn) => this.change(runId, fn),
      lookupInteraction: (interactionId) => this.db.lookup('interaction', interactionId),
      persist: (job, event, slot) => this.persist(job, event, slot),
      afterCommit: (fn) => this.db.afterCommit(fn),
      schedule: (runId) => this.schedule(runId),
      clean: (value) => this.filter.clean(value),
    });
  }
  async prepareReconciliation(id: string, opId: string, expected: number, remark?: unknown) {
    return prepareReconciliationCommand(id, opId, expected, remark, {
      load: (runId) => this.load(runId),
      sanitize: (text) => this.filter.text(text),
      workspace: (workspaceId) => this.library.current('workspaces', workspaceId),
      current: (job) => new Runtime(job, this.config).current(),
      afterCommit: (fn) => this.db.afterCommit(fn),
      clearLocks: (paths) => this.config.locks.clear(paths),
      liveDelete: (runId) => this.live.delete(runId),
      change: (runId, fn) => this.change(runId, fn),
      persist: (job, event) => this.persist(job, event),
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
    const found = this.findProjectRun(projectId, runId);
    if (!found) throw Error('RUN_NOT_FOUND');
    const job = found.job;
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
