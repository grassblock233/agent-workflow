import type { AgentDefinition } from '@weave/agent-node';
import { Documents, Repositories, type ReviewedRun } from '@weave/delivery';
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
import { choose, type Answer } from '@weave/tool';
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
  reviewedDelivery,
  getWorkspace,
  definition,
  summary,
  type Config,
  type Job,
} from '@weave/runtime/host';
import { Events } from './events';
import { install, business } from './templates';
import { Capabilities, mirrorCapabilityJob } from './capabilities';
import { publicToolName } from '@weave/mcp-client';
import { skillKey } from '@weave/skill';
import { targetFingerprint } from '@weave/mcp-manager';
import {
  LocalState,
  Projects,
  type BuiltinModule,
  type ProjectLeaseRegistry,
} from '@weave/projects';
import { executeLegacyCommand, type LegacyRequest } from './legacy-commands';
import {
  control as controlCommand,
  setShellPolicy as setShellPolicyCommand,
  answer as answerCommand,
  prepareReconciliation as prepareReconciliationCommand,
} from './commands';
import { previewRerun, executeRerun } from './runs/rerun';
import { persistCheckpoint } from './runs/persistence';
import { recoverRuns } from './runs/recovery';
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
  MissingDependency,
  ModelResource,
  ProjectInfo,
  ProjectRunStart,
  ProviderTest,
  ProviderTestResult,
  PromptPreviewRequest,
  ProjectRecoveryPending,
  RerunOptions,
  RerunPreview,
  RerunRequest,
  Summary,
  TemplateUpgradeOptions,
  TemplateUpgradePreview,
  TemplateUpgradeResult,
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
  /** 可注入的工程锁注册表，供桌面 Host 共享或测试使用假时钟。 */
  leases?: ProjectLeaseRegistry;
};
export type QuitProjectSummary = { projectId: string; name?: string };
export type QuitRunSummary = {
  projectId: string;
  runId: string;
  status: 'running' | 'waiting' | 'pausing' | 'paused' | 'cancelling';
  pendingApprovals: number;
  pendingInteractions: number;
  backgroundProcesses: number;
};
/**
 * 退出风险摘要。`activeRuns` 是非终态根运行总数（含暂停），其余分类与它重叠，不能相加。
 * 所有计数都由当前内存记录与检查点计算；读取失败时抛出错误，由调用方转为未知。
 */
export type QuitSummary = {
  activeRuns: number;
  pausedRuns: number;
  pendingApprovals: number;
  pendingInteractions: number;
  backgroundProcesses: number;
  projects: QuitProjectSummary[];
  runs: QuitRunSummary[];
  revision: number;
};
export type HostNoticeKind = 'approval-pending' | 'run-completed' | 'run-failed';
/**
 * 业务状态提交后的通知意图。只在本次进程内、提交之后产生，不持久化；
 * 历史恢复、回放与重连不补发已完成或已存在的待办。
 */
export type HostNoticeIntent = {
  kind: HostNoticeKind;
  projectId: string;
  projectName?: string;
  runId: string;
  eventKey: string;
  interactionId?: string;
  terminalSeq?: number;
  summary: string;
  reasonCode?: string;
  seq: number;
  revision: number;
};
const NON_TERMINAL_RUN_STATUSES = new Set([
  'running',
  'waiting',
  'pausing',
  'paused',
  'cancelling',
]);
const APPROVAL_KINDS = new Set(['shell_approval', 'approval']);
function isApprovalKind(kind: string): boolean {
  return APPROVAL_KINDS.has(kind);
}
function reasonCodeOf(reason: string | undefined): string | undefined {
  const match = /^[A-Z][A-Z0-9_]{2,63}/.exec(reason ?? '');
  return match ? match[0] : undefined;
}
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
  readonly capabilities: Capabilities;
  private config: Config;
  private live = new Map<string, Session>();
  private pending = new Set<string>();
  private active = new Map<string, Promise<void>>();
  private stopping = false;
  private externalWritesFrozen = false;
  private broken = new WeakSet<Job>();
  private shutdown = new AbortController();
  private runLeases = new Map<string, string>();
  private recoveryPendingMap = new Map<string, ProjectRecoveryPending>();
  private recoveredRuns = new Set<string>();
  private recoveryDocLeases: string[] = [];
  private capabilitySubscribers = new Set<{ send(event: unknown): void; close(): void }>();
  private capabilityRevision = 0;
  private noticeListeners = new Set<(notice: HostNoticeIntent) => void>();
  private notifiedApprovals = new Set<string>();
  private notifiedTerminals = new Set<string>();
  private recovering = false;
  private quitRevision = 0;
  constructor(private options: Options = {}) {
    this.db = new Database(options.filename);
    this.local = new LocalState(options.stateDir);
    this.library = new Library(this.db, options.defaults, this.local);
    this.library.onWorkspacePublished = (id) => this.workspacePolicyChanged(id);
    this.capabilities = new Capabilities({
      local: this.local,
      workspace: (id) => this.library.current('workspaces', id).value,
      templates: options.templates,
      stateDir: options.stateDir,
      log: options.log,
      onChange: (event) => this.publishCapability(event),
      skillReferences: (workspaceId, source, id) => this.skillReferenceCount(workspaceId, source, id),
      catalog: (workspaceId) => this.projects.catalog(workspaceId),
    });
    this.ext = options.extensions ?? (options.templates ? business : {});
    if (options.templates) install(this.db, options.templates);
    this.events = new Events(this.db, options.log);
    this.repositories = new Repositories(
      this.db,
      (id) => this.library.current('workspaces', id),
      (id) => this.reviewedRun(id),
      (id) => this.events.publish({ runId: id, type: 'delivery.changed', payload: {} }),
      (workspaceId, run) => this.guardWorkspaceWrite(workspaceId, run),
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
      capabilities: this.capabilities,
    };
    this.documents = new Documents(
      this.db,
      (id) => this.library.current('workspaces', id),
      this.config.locks,
      (runId) => this.events.publish({ runId, type: 'artifact.changed', payload: {} }),
      (workspaceId, run) => this.guardWorkspaceWrite(workspaceId, run),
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
      leases: options.leases,
    });
  }
  get hasClientFixture() {
    return !!this.options.client;
  }
  private guardWorkspaceWrite<T>(workspaceId: string, run: () => Promise<T>): Promise<T> {
    const cls = this.projects.classifyWorkspace(workspaceId);
    if (cls.kind === 'legacy') return Promise.resolve().then(run);
    if (cls.kind === 'unavailable')
      return Promise.reject(Error(cls.code + ' ' + cls.message));
    return this.projects.withWritableAsync(workspaceId, run);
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
    persistCheckpoint(job, event, slot, {
      isBroken: (run) => this.broken.has(run),
      promptFeedback: (runId, waiting) =>
        this.live
          .get(runId)!
          .rt.prompt(waiting, waiting.id, choose('feedback_limit', '已达到反馈轮次上限', ['增加额度', '终止'])),
      clean: (value) => this.filter.clean(value),
      transaction: (fn) => this.db.transaction(fn),
      save: (write) => this.db.save(write),
      afterCommit: (fn) => this.db.afterCommit(fn),
      registerDocument: (run, document) =>
        this.documents.register({
          workspaceId: run.workspaceId,
          runId: run.run.id,
          workspace: getWorkspace(run),
          document,
        }),
      onCompleted: (run) =>
        completeHandoff(run, {
          design: (workspaceId, ref) => this.documents.design(workspaceId, ref),
          projectCatalog: (projectId) =>
            this.projects.isProjectWorkspace(projectId)
              ? this.projectCatalog(projectId)
              : undefined,
          savepoint: (fn) => this.db.savepoint(fn),
          start: (input, catalog, protectedRoles) => this.start(input, catalog, protectedRoles),
        }),
      publish: (notice) => {
        this.events.publish(notice);
        this.onCheckpointCommitted(job);
      },
      log: (name, fields) => this.options.log?.(name, fields),
      writeMirror: (run, saved) => {
        try {
          this.projects.writeRun(
            run.workspaceId,
            { id: run.run.id, createdAt: run.createdAt, updatedAt: run.updatedAt },
            saved,
            mirrorCapabilityJob(run),
          );
        } catch (error) {
          this.options.log?.('project.run.mirror_failed', {
            run: run.run.id,
            code: String((error as Error)?.message ?? error).slice(0, 120),
          });
        } finally {
          if (
            terminal(run.run.status) &&
            !Object.values(run.operations).some((operation) => operation.status === 'unknown')
          )
            this.releaseRunLease(run.run.id);
        }
      },
    });
  }
  private releaseRunLease(runId: string) {
    const handle = this.runLeases.get(runId);
    if (!handle) return;
    this.runLeases.delete(runId);
    this.projects.releaseLease(handle);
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
    // 恢复或首次载入的运行已经存在的待办不产生通知；只有之后新进入待处理的审批才通知。
    for (const item of Object.values(job.interactions))
      if (item.status === 'Pending' && isApprovalKind(item.kind))
        this.notifiedApprovals.add(job.run.id + '\0' + item.id);
    const s = this.build(job);
    if (!terminal(job.run.status)) s.engine.restore(job.run);
    this.live.set(id, s);
    return s;
  }
  private deliveryRun(id: string): Job {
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
  }
  private reviewedRun(id: string): ReviewedRun {
    const job = this.deliveryRun(id);
    return { version: job.version, workspaceId: job.workspaceId, delivery: reviewedDelivery(job) };
  }
  requireRun(id: string): void {
    if (!this.db.hasRun(id)) throw Error('RUN_NOT_FOUND');
  }
  load(id: string) {
    const row = this.db.load<Job>(id);
    if (!row) throw Error('RUN_NOT_FOUND');
    return row.snapshot;
  }
  recover() {
    this.recoveryGuard(() => this.runRecovery());
  }

  /** 恢复期间产生的检查点属于历史核对，不触发通知意图；完成后更新退出摘要修订号。 */
  private recoveryGuard<T>(fn: () => T): T {
    const previous = this.recovering;
    this.recovering = true;
    try {
      return fn();
    } finally {
      this.recovering = previous;
      this.quitRevision++;
    }
  }

  /** 本机待处理工程列表：被占用、路径失效或清单不匹配，等待解除后重试恢复。 */
  recoveryPending(): ProjectRecoveryPending[] {
    return [...this.recoveryPendingMap.values()].map((entry) => ({ ...entry }));
  }

  retryRecovery(projectId?: string): ProjectRecoveryPending[] {
    if (projectId !== undefined) {
      if (this.recoveryPendingMap.has(projectId))
        this.recoveryGuard(() => this.runRecovery(new Set([projectId])));
    } else if (this.recoveryPendingMap.size) {
      this.recoveryGuard(() => this.runRecovery(new Set([...this.recoveryPendingMap.keys()])));
    }
    return this.recoveryPending();
  }

  private runRecovery(only?: Set<string>) {
    const rows = this.db.runs<Summary>();
    const artifacts = this.db.list<{ workspaceId?: string; status?: string }>('artifacts');
    const workspaceIds = new Set<string>();
    for (const row of rows) if (row.workspaceId) workspaceIds.add(row.workspaceId);
    for (const artifact of artifacts)
      if (artifact.value?.workspaceId) workspaceIds.add(artifact.value.workspaceId);
    const docWork = new Set<string>();
    for (const artifact of artifacts)
      if (
        artifact.value?.workspaceId &&
        ['queued', 'writing'].includes(String(artifact.value.status))
      )
        docWork.add(artifact.value.workspaceId);
    const scoped = new Set<string>();
    for (const id of workspaceIds) if (!only || only.has(id)) scoped.add(id);
    if (only) for (const id of only) scoped.add(id);
    const blocked = new Set<string>();
    const acquired = new Map<string, string>();
    for (const workspaceId of scoped) {
      const cls = this.projects.classifyWorkspace(workspaceId);
      if (cls.kind === 'legacy') continue;
      const needs = this.needsRecovery(workspaceId, rows, docWork);
      if (cls.kind === 'unavailable') {
        if (needs || this.recoveryPendingMap.has(workspaceId))
          this.recoveryPendingMap.set(workspaceId, {
            projectId: workspaceId,
            ...(cls.path ? { path: cls.path } : {}),
            code: cls.code,
            message: cls.message,
          });
        blocked.add(workspaceId);
        continue;
      }
      if (!needs) {
        this.recoveryPendingMap.delete(workspaceId);
        continue;
      }
      try {
        const handle = this.projects.acquireProjectLease(
          workspaceId,
          'recovery',
          'recovery:' + workspaceId,
        );
        acquired.set(workspaceId, handle);
        this.recoveryPendingMap.delete(workspaceId);
      } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        const code = /^[A-Z_]{3,}/.exec(message)?.[0] ?? 'PROJECT_UNAVAILABLE';
        this.recoveryPendingMap.set(workspaceId, {
          projectId: workspaceId,
          name: cls.manifest.name,
          path: cls.path,
          code,
          message,
        });
        blocked.add(workspaceId);
      }
    }
    const allowed = (workspaceId: string) => {
      if (blocked.has(workspaceId)) return false;
      if (only && !only.has(workspaceId)) return false;
      return true;
    };
    try {
      recoverRuns({
        runs: () => rows,
        load: (id) => this.load(id),
        allowed,
        processed: (id) => this.recoveredRuns.has(id),
        markProcessed: (id) => this.recoveredRuns.add(id),
        holdLocks: (paths) => this.config.locks.hold(paths),
        recoverDocuments: () => {
          if (only) {
            for (const id of scoped) if (!blocked.has(id)) this.documents.recover(id);
          } else {
            this.documents.recoverExcluding(blocked);
          }
        },
        session: (id) => this.session(id),
        persist: (job, event) => this.persist(job, event),
        liveDelete: (id) => this.live.delete(id),
        schedule: (id) => this.schedule(id),
        retainRun: (runId, workspaceId) => {
          if (this.runLeases.has(runId)) return;
          const recoveryHandle = acquired.get(workspaceId);
          if (!recoveryHandle) return;
          this.runLeases.set(
            runId,
            this.projects.retainLease(recoveryHandle, 'run', 'run:' + runId),
          );
        },
      });
    } finally {
      for (const [workspaceId, handle] of acquired) {
        if (docWork.has(workspaceId) && !blocked.has(workspaceId)) {
          this.recoveryDocLeases.push(handle);
        } else {
          this.projects.releaseLease(handle);
        }
      }
      if (this.recoveryDocLeases.length) {
        const handles = [...this.recoveryDocLeases];
        const release = () => {
          for (const handle of handles) this.projects.releaseLease(handle);
          this.recoveryDocLeases = this.recoveryDocLeases.filter((item) => !handles.includes(item));
        };
        void this.documents.idle().then(release, release);
      }
    }
  }

  private needsRecovery(
    workspaceId: string,
    rows: Summary[],
    docWork: Set<string>,
  ): boolean {
    if (docWork.has(workspaceId)) return true;
    const related = rows.filter((row) => row.workspaceId === workspaceId);
    if (related.some((row) => !terminal(row.status))) return true;
    for (const row of related) {
      if (this.recoveredRuns.has(row.id)) continue;
      try {
        const job = this.load(row.id);
        if (
          Object.values(job.operations).some(
            (operation) => operation.kind === 'files' && operation.status === 'unknown',
          )
        )
          return true;
      } catch {
        // Unreadable checkpoints are handled by the existing recovery path when they need writes.
      }
    }
    return false;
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
  async augmentProjectInfo(info: ProjectInfo) {
    const missing: MissingDependency[] = [...info.missing];
    const keys = new Set(missing.map((entry) => entry.kind + '|' + entry.id));
    let currentNodeId: string | undefined;
    const add = (entry: MissingDependency) => {
      const key = entry.kind + '|' + entry.id;
      if (keys.has(key)) return;
      keys.add(key);
      missing.push(
        currentNodeId !== undefined && entry.nodeId === undefined
          ? { ...entry, nodeId: currentNodeId }
          : entry,
      );
    };
    const roles = new Map<
      string,
      { roleId: string; definition: AgentDefinition; nodeId?: string }
    >();
    for (const agent of info.agents)
      roles.set('agent:' + agent.id, { roleId: agent.id, definition: agent.value });
    const catalog = this.projects.catalog(info.id);
    const visit = (graph: unknown) => {
      if (!graph || typeof graph !== 'object') return;
      for (const raw of (graph as { nodes?: unknown[] }).nodes ?? []) {
        const node = raw as {
          id?: unknown;
          type?: unknown;
          config?: Record<string, unknown>;
        };
        if (!node?.config) continue;
        if (node.config.graph) visit(node.config.graph);
        if (node.type !== 'agent') continue;
        try {
          if (node.config.template) {
            const template = String(node.config.template);
            const def = definition(catalog, node.config);
            roles.set('template:' + template + ':' + String(node.id), {
              roleId: template,
              definition: def,
              ...(typeof node.id === 'string' ? { nodeId: node.id } : {}),
            });
          } else if (node.config.definition) {
            roles.set('inline:' + String(node.id), {
              roleId: typeof node.id === 'string' ? node.id : 'inline',
              definition: node.config.definition as AgentDefinition,
              ...(typeof node.id === 'string' ? { nodeId: node.id } : {}),
            });
          }
        } catch {
          // Unresolvable templates are reported by role/module validation.
        }
      }
    };
    for (const workflow of info.workflows) visit(workflow.value?.graph);
    let skillList: Awaited<ReturnType<Capabilities['skills']>> | undefined;
    for (const role of roles.values()) {
      const agent = { id: role.roleId, value: role.definition };
      currentNodeId = role.nodeId;
      const definition = agent.value;
      if (!definition.skills?.length && !definition.mcp?.length) continue;
      for (const binding of definition.skills ?? []) {
        if (!skillList) skillList = await this.capabilities.skills(info.id);
        const item = skillList.items.find(
          (entry) => entry.source === binding.source && entry.id === binding.id,
        );
        const ref = { source: binding.source, id: binding.id };
        if (!item)
          add({
            kind: 'skill',
            type: 'skill',
            id: binding.source + '/' + binding.id,
            roleId: agent.id,
            ref,
            required: binding.required === true,
            reason: 'SKILL_NOT_FOUND',
          });
        else if (!item.enabled && binding.required === true)
          add({
            kind: 'skill',
            type: 'skill',
            id: binding.source + '/' + binding.id,
            roleId: agent.id,
            ref,
            required: true,
            reason: 'SKILL_DISABLED',
          });
        else if ((binding.mode === 'auto' || binding.mode === 'always') && !item.modelInvocable)
          add({
            kind: 'skill',
            type: 'skill',
            id: binding.source + '/' + binding.id,
            roleId: agent.id,
            ref,
            required: binding.required === true,
            reason: 'SKILL_NOT_MODEL_INVOCABLE',
          });
        else if (binding.mode === 'manual' && !item.userInvocable)
          add({
            kind: 'skill',
            type: 'skill',
            id: binding.source + '/' + binding.id,
            roleId: agent.id,
            ref,
            required: binding.required === true,
            reason: 'SKILL_NOT_USER_INVOCABLE',
          });
      }
      for (const binding of definition.mcp ?? []) {
        const workspace = this.library.current('workspaces', info.id).value;
        const bound = workspace.mcpBindings?.[binding.serverId];
        if (!bound) {
          add({
            kind: 'mcp',
            type: 'mcp',
            id: binding.serverId,
            roleId: agent.id,
            ref: { serverId: binding.serverId },
            required: binding.required === true,
            reason: 'MCP_SERVER_NOT_BOUND',
          });
          continue;
        }
        const config = this.capabilities.mcpConfig(bound.connectionId);
        if (!config) {
          add({
            kind: 'mcp',
            type: 'mcp',
            id: binding.serverId,
            roleId: agent.id,
            ref: { serverId: binding.serverId },
            required: binding.required === true,
            reason: 'MCP_SERVER_NOT_FOUND',
          });
          continue;
        }
        const fingerprint = targetFingerprint(config);
        if (bound.targetDigest !== fingerprint) {
          add({
            kind: 'mcp',
            type: 'mcp',
            id: binding.serverId,
            roleId: agent.id,
            ref: { serverId: binding.serverId },
            required: binding.required === true,
            reason: 'TARGET_CHANGED',
          });
        }
        if (!config.enabled) {
          add({
            kind: 'mcp',
            type: 'mcp',
            id: binding.serverId,
            roleId: agent.id,
            ref: { serverId: binding.serverId },
            required: binding.required === true,
            reason: 'MCP_DISABLED',
          });
        }
        const exception = (workspace.readOnlyMcpExceptions ?? []).some(
          (entry) => entry.serverId === binding.serverId && entry.targetDigest === fingerprint,
        );
        if (workspace.write === false && !exception) {
          add({
            kind: 'mcp',
            type: 'mcp',
            id: binding.serverId,
            roleId: agent.id,
            ref: { serverId: binding.serverId },
            required: binding.required === true,
            reason: 'MCP_FORBIDDEN',
          });
        }
        const catalog = this.capabilities.mcpCatalog(bound.connectionId)?.catalog;
        for (const tool of binding.tools) {
          const exists = catalog?.tools.some((entry) => entry.rawName === tool);
          const grant = workspace.mcpGrants?.[binding.serverId]?.[tool] ?? 'deny';
          if (!exists || grant === 'deny')
            add({
              kind: 'mcpTool',
              type: 'mcpTool',
              id: binding.serverId + '/' + tool,
              roleId: agent.id,
              ref: { serverId: binding.serverId, tool },
              required: binding.required === true,
              reason: !exists ? 'MCP_TOOL_NOT_FOUND' : 'MCP_FORBIDDEN',
            });
        }
        const refs = this.capabilityCredentialRefs(config.transport);
        for (const ref of refs) {
          if (this.capabilities.mcpCredentials().some((entry) => entry.ref === ref && entry.configured))
            continue;
          add({
            kind: 'credential',
            type: 'capability',
            id: 'mcp:' + ref,
            roleId: agent.id,
            ref: { serverId: binding.serverId },
            required: binding.required === true,
            reason: 'MCP_CREDENTIALS_MISSING',
          });
        }
      }
    }
    return { ...info, missing };
  }

  /** 只读比较工程副本、当前模板与旧模板快照；升级写入由 Projects 在工程锁内完成。 */
  templateUpgradePreview(projectId: string): TemplateUpgradePreview {
    return this.projects.templateUpgradePreview(projectId);
  }

  applyTemplateUpgrade(
    projectId: string,
    options: TemplateUpgradeOptions = {},
  ): TemplateUpgradeResult {
    return this.projects.applyTemplateUpgrade(projectId, options);
  }

  private capabilityCredentialRefs(transport: unknown) {
    const value = transport as { env?: Record<string, string>; headers?: Record<string, string> };
    const fields =
      value?.env && typeof value.env === 'object'
        ? Object.values(value.env)
        : value?.headers && typeof value.headers === 'object'
          ? Object.values(value.headers)
          : [];
    const refs = new Set<string>();
    for (const field of fields)
      if (typeof field === 'string')
        for (const match of field.matchAll(/\$\{credential:([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}/g))
          refs.add(match[1]!);
    return [...refs];
  }
  publishCapability(event: { type: string; workspaceId?: string; connectionId?: string }) {
    this.capabilityRevision++;
    const record = { ...event, revision: this.capabilityRevision };
    for (const subscriber of [...this.capabilitySubscribers]) {
      try {
        subscriber.send(record);
      } catch {
        subscriber.close();
      }
    }
  }
  listenCapabilities(onEvent: (event: unknown) => void, onClose: () => void) {
    const subscription = {
      send: onEvent,
      close: () => {
        if (!this.capabilitySubscribers.delete(subscription)) return;
        try {
          onClose();
        } catch {
          // Closing a client connection must not break other subscribers.
        }
      },
    };
    this.capabilitySubscribers.add(subscription);
    return () => void this.capabilitySubscribers.delete(subscription);
  }
  private skillReferenceCount(projectId: string, source: string, id: string) {
    try {
      const catalog = this.projects.catalog(projectId);
      for (const workflow of catalog.projectWorkflows ?? [])
        this.library.pinRoles(catalog, workflow.value?.graph);
      let count = 0;
      const roles = new Set<string>();
      for (const row of catalog['agent-templates']) {
        if (row.value.skills?.some((entry) => entry.source === source && entry.id === id)) {
          count++;
          roles.add(row.id);
        }
      }
      for (const workflow of catalog.projectWorkflows ?? []) {
        const visit = (graph: Graph | undefined) => {
          if (!graph || !Array.isArray(graph.nodes)) return;
          for (const node of graph.nodes) {
            if (node?.type === 'subgraph' && node.config?.graph) visit(node.config.graph as Graph);
            if (
              node?.type === 'agent' &&
              ((typeof node.config?.template === 'string' && roles.has(node.config.template)) ||
                (node.config?.definition &&
                  (node.config.definition as AgentDefinition).skills?.some(
                    (entry) => entry.source === source && entry.id === id,
                  )))
            )
              count++;
          }
        };
        visit(workflow.value?.graph);
      }
      for (const row of this.db.runs<Summary>()) {
        if (terminal(row.status)) continue;
        try {
          const job = this.load(row.id);
          const snapshot = (
            job.capabilities as
              | { snapshot?: { skills?: Record<string, unknown> } }
              | undefined
          )?.snapshot;
          if (
            snapshot?.skills?.[source + '|' + id] !== undefined ||
            Object.values(job.agents).some((agent) =>
              agent.definition.skills?.some((entry) => entry.source === source && entry.id === id),
            )
          )
            count++;
        } catch {
          // Ignore unreadable checkpoints in the fast reference count.
        }
      }
      return count;
    } catch {
      return 0;
    }
  }
  async preflightRunCapabilities(
    projectId: string,
    workflowId: string,
    skillSelections: { nodeId: string; source: string; id: string }[] = [],
  ) {
    const catalog = this.projects.catalog(projectId);
    const workflow = this.projects.workflow(projectId, workflowId).value;
    const issues: {
      code: string;
      message: string;
      nodeId: string;
      role: string;
      required: boolean;
    }[] = [];
    const warnings: string[] = [];
    for (const node of workflow.graph.nodes) {
      if (node.type !== 'agent') continue;
      const def = node.config?.template
        ? definition(catalog, node.config)
        : (node.config?.definition as AgentDefinition | undefined);
      if (!def?.skills?.length && !def?.mcp?.length) continue;
      const result = await this.capabilities.preflight(def, projectId, node.id, skillSelections);
      if (!result.ok)
        issues.push({
          code: result.code,
          message: result.message,
          nodeId: node.id,
          role: def.name,
          required: true,
        });
      for (const warning of result.warnings) warnings.push(node.id + ' ' + warning);
    }
    return { valid: issues.length === 0, issues, warnings };
  }
  async validateProjectCapabilities(
    projectId: string,
    graph: Graph,
    mode: 'run' | 'draft' = 'run',
    workflowId?: string,
  ) {
    this.validateProject(projectId, graph, mode, workflowId);
    const catalog = this.projects.catalog(projectId);
    const issues: {
      code: string;
      message: string;
      nodeId: string;
      role: string;
      required: boolean;
    }[] = [];
    const warnings: string[] = [];
    for (const node of graph.nodes) {
      if (node.type !== 'agent') continue;
      const def = node.config?.template
        ? definition(catalog, node.config)
        : (node.config?.definition as AgentDefinition | undefined);
      if (!def?.skills?.length && !def?.mcp?.length) continue;
      const result = await this.capabilities.preflight(def, projectId, node.id, []);
      if (!result.ok) {
        if (mode === 'run' || result.code.startsWith('SKILL_NOT_FOUND'))
          issues.push({
            code: result.code,
            message: result.message,
            nodeId: node.id,
            role: def.name,
            required: true,
          });
      }
      for (const warning of result.warnings) warnings.push(node.id + ' ' + warning);
    }
    return issues.length || warnings.length
      ? { valid: issues.length === 0, issues, warnings }
      : { valid: true };
  }
  async skillReferences(projectId: string, source: string, id: string) {
    const catalog = this.projects.catalog(projectId);
    for (const workflow of catalog.projectWorkflows ?? [])
      this.library.pinRoles(catalog, workflow.value?.graph);
    const roleVersions: { agentId: string; version: number; name: string }[] = [];
    for (const row of catalog['agent-templates']) {
      if (row.value.skills?.some((entry) => entry.source === source && entry.id === id))
        roleVersions.push({ agentId: row.id, version: row.version, name: row.value.name });
    }
    const nodes: { workflowId: string; nodeId: string; template?: string; version?: number }[] = [];
    for (const workflow of catalog.projectWorkflows ?? []) {
      const visit = (graph: Graph | undefined) => {
        if (!graph || !Array.isArray(graph.nodes)) return;
        for (const node of graph.nodes) {
          if (node?.type === 'subgraph' && node.config?.graph) visit(node.config.graph as Graph);
          if (node?.type === 'agent' && typeof node.config?.template === 'string') {
            if (roleVersions.some((role) => role.agentId === node.config?.template))
              nodes.push({
                workflowId: workflow.id,
                nodeId: node.id,
                template: String(node.config.template),
                version:
                  node.config?.version != null && Number.isSafeInteger(Number(node.config.version))
                    ? Number(node.config.version)
                    : undefined,
              });
          }
          if (
            node?.type === 'agent' &&
            node.config?.definition &&
            typeof node.config.definition === 'object' &&
            (node.config.definition as AgentDefinition).skills?.some(
              (entry) => entry.source === source && entry.id === id,
            )
          )
            nodes.push({ workflowId: workflow.id, nodeId: node.id });
        }
      };
      visit(workflow.value?.graph);
    }
    let activeRuns = 0;
    for (const row of this.db.runs<Summary>()) {
      if (terminal(row.status)) continue;
      try {
        const job = this.load(row.id);
        const snapshot = (
          job.capabilities as
            | { snapshot?: { skills?: Record<string, unknown> } }
            | undefined
        )?.snapshot;
        if (
          snapshot?.skills?.[source + '|' + id] !== undefined ||
          Object.values(job.agents).some((agent) =>
            agent.definition.skills?.some((entry) => entry.source === source && entry.id === id),
          )
        )
          activeRuns++;
      } catch {
        // Unreadable checkpoints are counted only when their run snapshot proves usage.
      }
    }
    return { source, id, scope: 'current-project', roleVersions, nodes, activeRuns };
  }
  private validateSkillSelections(job: Job, graph: Graph) {
    const selections = job.capabilities?.skillSelections as
      | { nodeId: string; source: string; id: string }[]
      | undefined;
    if (!selections?.length) return;
    const seen = new Set<string>();
    for (const selection of selections) {
      if (
        !selection ||
        typeof selection.nodeId !== 'string' ||
        typeof selection.source !== 'string' ||
        typeof selection.id !== 'string' ||
        !selection.nodeId.trim() ||
        !selection.source.trim() ||
        !selection.id.trim()
      )
        throw Error('INVALID_SELECTION');
      const key = selection.nodeId + '\u0000' + selection.source + '/' + selection.id;
      if (seen.has(key)) throw Error('INVALID_SELECTION');
      seen.add(key);
      const node = graph.nodes.find((entry) => entry.id === selection.nodeId);
      if (!node || node.type !== 'agent') throw Error('INVALID_SELECTION');
      const def = node.config.template
        ? definition(job.catalog, node.config)
        : (node.config.definition as AgentDefinition | undefined);
      if (!def?.skills?.some((item) => item.source === selection.source && item.id === selection.id))
        throw Error('INVALID_SELECTION');
    }
  }
  start(
    input: Start,
    explicit?: Catalog,
    protectedRoles?: Set<string>,
    prepared?: Prepared,
    providedLease?: string,
  ) {
    let lease = providedLease;
    if (!lease) {
      const cls = this.projects.classifyWorkspace(input.workspaceId);
      if (cls.kind === 'unavailable') throw Error(cls.code + ' ' + cls.message);
      if (cls.kind === 'project')
        lease = this.projects.acquireProjectLease(
          input.workspaceId,
          'run',
          'run:start:' + input.workspaceId,
        );
    }
    try {
      const { job, graph } = prepareStartJob(input, explicit, protectedRoles, prepared, {
        catalog: () => this.library.catalog(),
        pinRoles: (catalog, graph, protect) => this.library.pinRoles(catalog, graph, protect),
        format,
      });
      this.validateSkillSelections(job, graph);
      const session = this.build(job);
      session.rt.current();
      const inputs = resolveStartInputs(input, prepared, graph, job, {
        design: (workspaceId, ref) => this.documents.design(workspaceId, ref),
        readDocument: (workspaceId, ref) => this.documents.read(workspaceId, ref),
      });
      job.run = session.engine.create(graph, inputs);
      this.capabilities.primeRun(job);
      this.persist(job, 'run.created');
      if (lease) this.runLeases.set(job.run.id, lease);
      this.db.afterCommit(() => {
        this.live.set(job.run.id, session);
        this.schedule(job.run.id);
      });
      return { ...summary(job), runId: job.run.id };
    } catch (error) {
      if (lease) this.projects.releaseLease(lease);
      throw error;
    }
  }
  startProject(projectId: string, input: ProjectRunStart) {
    const lease = this.projects.acquireProjectLease(projectId, 'run', 'run:start:' + projectId);
    try {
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
          ...(input.skillSelections ? { skillSelections: input.skillSelections } : {}),
          ...(handoff ? { handoff } : {}),
        },
        catalog,
        protectedRoles,
        prepared,
        lease,
      );
    } catch (error) {
      this.projects.releaseLease(lease);
      throw error;
    }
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
    const cls = this.projects.classifyWorkspace(next.workspaceId);
    if (cls.kind === 'unavailable') throw Error(cls.code + ' ' + cls.message);
    const lease =
      cls.kind === 'project'
        ? this.projects.acquireProjectLease(next.workspaceId, 'run', 'run:' + next.run.id)
        : undefined;
    try {
      const session = this.build(next);
      session.rt.current();
      session.engine.restore(next.run);
      this.capabilities.primeRun(next);
      this.persist(next, 'run.created');
      if (lease) this.runLeases.set(next.run.id, lease);
      this.db.afterCommit(() => {
        this.live.set(next.run.id, session);
        this.schedule(next.run.id);
      });
      return { ...summary(next), runId: next.run.id };
    } catch (error) {
      if (lease) this.projects.releaseLease(lease);
      throw error;
    }
  }
  private rerunPlanDeps() {
    return {
      workspace: (projectId: string) => this.library.current('workspaces', projectId),
      workflowVersion: (projectId: string, workflowId: string) =>
        this.projects.workflow(projectId, workflowId).version,
      describe: (catalog: Catalog) => handlers(catalog, this.ext),
      records: this.ext.records,
      mcpTools: (projectId: string, job: Job) => this.mcpToolChanges(projectId, job),
    };
  }

  /** Compare the original run's fixed MCP tool definitions with the current catalog and workspace. */
  private mcpToolChanges(projectId: string, job: Job) {
    const workspace = this.library.current('workspaces', projectId).value;
    const old = new Map<
      string,
      { serverId: string; rawName: string; digest: string; loading?: string }
    >();
    const snapshot = (
      job.capabilities as
        | {
            snapshot?: {
              mcp?: Record<string, { tools?: { rawName: string; digest: string }[] }>;
            };
          }
        | undefined
    )?.snapshot;
    for (const [serverId, entry] of Object.entries(snapshot?.mcp ?? {})) {
      for (const tool of entry.tools ?? []) {
        old.set(serverId + '/' + tool.rawName, {
          serverId,
          rawName: tool.rawName,
          digest: tool.digest,
        });
      }
    }
    for (const agent of Object.values(job.agents)) {
      const state = agent.capabilities as
        | {
            mcp?: {
              serverId: string;
              tools?: { rawName: string; digest: string; loading?: string }[];
            }[];
          }
        | undefined;
      for (const entry of state?.mcp ?? []) {
        for (const tool of entry.tools ?? []) {
          old.set(entry.serverId + '/' + tool.rawName, {
            serverId: entry.serverId,
            rawName: tool.rawName,
            digest: tool.digest,
            ...(tool.loading ? { loading: tool.loading } : {}),
          });
        }
      }
    }
    if (!old.size) return [];
    const currentModes = new Map<string, Set<string>>();
    const collectDefinitions = (definition: AgentDefinition) => {
      for (const binding of definition.mcp ?? []) {
        const bound = workspace.mcpBindings?.[binding.serverId];
        const config = bound ? this.capabilities.mcpConfig(bound.connectionId) : undefined;
        const loading =
          binding.loading ?? (config?.toolLoading === 'on-demand' ? 'on-demand' : 'direct');
        for (const rawName of binding.tools ?? []) {
          const key = binding.serverId + '/' + rawName;
          const set = currentModes.get(key) ?? new Set<string>();
          set.add(loading);
          currentModes.set(key, set);
        }
      }
    };
    const visit = (graph: unknown) => {
      if (!graph || typeof graph !== 'object') return;
      for (const node of (graph as { nodes?: unknown[] }).nodes ?? []) {
        const config = (node as { config?: Record<string, unknown> })?.config;
        if (config?.definition) collectDefinitions(config.definition as AgentDefinition);
        if (config?.graph) visit(config.graph);
      }
    };
    const catalog = this.projects.catalog(projectId);
    for (const row of catalog['agent-templates'] ?? []) collectDefinitions(row.value);
    for (const row of catalog.projectWorkflows ?? []) visit(row.value?.graph);
    const changes: string[] = [];
    for (const [key, tool] of old) {
      const bound = workspace.mcpBindings?.[tool.serverId];
      const config = bound ? this.capabilities.mcpConfig(bound.connectionId) : undefined;
      if (
        !bound ||
        !config ||
        !config.enabled ||
        targetFingerprint(config) !== bound.targetDigest
      ) {
        changes.push(key);
        continue;
      }
      const cached = this.capabilities.mcpCatalog(bound.connectionId);
      const descriptor = cached?.catalog.tools.find((item) => item.rawName === tool.rawName);
      if (!descriptor || descriptor.digest !== tool.digest) {
        changes.push(key);
        continue;
      }
      const modes = currentModes.get(key);
      if (tool.loading && modes && !modes.has(tool.loading)) changes.push(key);
    }
    return changes;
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
  async previewPrompt(projectId: string, input: PromptPreviewRequest) {
    const preview = buildPromptPreview(projectId, input, {
      catalog: (id) => this.projects.catalog(id),
      defaultModelId: (id) => this.projects.manifest(id).defaultModelId,
    });
    const definition = input?.definition as AgentDefinition | undefined;
    if (!definition || Array.isArray(definition) || typeof definition !== 'object') return preview;
    const catalog = this.projects.catalog(projectId);
    const workspace = catalog.workspaces.find((row) => row.id === projectId)?.value;
    const warnings = preview.warnings;
    const initial = new Set(preview.tools.map((tool) => tool.name));
    const fixedSkills: { source: string; id: string; digest: string; content: string }[] = [];
    const selectedSkills = new Set(
      (input.skillSelections ?? []).map((entry) => entry.source + '/' + entry.id),
    );
    let skillCatalog: unknown = { items: [], complete: true, diagnostics: [], revision: '' };
    if (definition.skills?.length) {
      const listed = await this.capabilities.skills(projectId);
      skillCatalog = listed;
      const byKey = new Map(
        listed.items.map((item) => [item.source + '/' + item.id, item]),
      );
      for (const binding of definition.skills) {
        const key = binding.source + '/' + binding.id;
        const item = byKey.get(key);
        if (!item) {
          warnings.push('技能缺失：' + key);
          continue;
        }
        if (!item.enabled) {
          warnings.push('技能已禁用：' + binding.id);
          continue;
        }
        const selected = selectedSkills.has(key);
        if ((binding.mode === 'manual' || selected) && !item.userInvocable) {
          warnings.push('技能未允许用户调用：' + binding.id);
          continue;
        }
        if ((binding.mode === 'auto' || binding.mode === 'always') && !item.modelInvocable) {
          warnings.push('技能未允许模型调用：' + binding.id);
          continue;
        }
        if (binding.mode === 'manual' && binding.required === true && !selected) {
          warnings.push('必需的手动技能需要在运行表单中选择：' + binding.id);
          continue;
        }
        if (binding.mode === 'auto' && item.modelInvocable) initial.add('skill');
        if (binding.mode === 'always' || selected) {
          const detail = await this.capabilities.skill(
            projectId,
            skillKey(binding.source, binding.id),
          );
          fixedSkills.push({
            source: detail.source,
            id: detail.id,
            digest: detail.digest,
            content: detail.content,
          });
          if (detail.files.some((file) => file.path !== 'SKILL.md') && item.modelInvocable)
            initial.add('read_skill_resource');
        }
      }
    }
    const mcpCatalog: { serverId: string; connectionId?: string; enabled: boolean; tools: unknown[]; diagnostics: string[] }[] = [];
    for (const binding of definition.mcp ?? []) {
      const bound = workspace?.mcpBindings?.[binding.serverId];
      const config = bound ? this.capabilities.mcpConfig(bound.connectionId) : undefined;
      const cached = bound ? this.capabilities.mcpCatalog(bound.connectionId) : undefined;
      const diagnostics: string[] = [];
      if (!bound) diagnostics.push('服务未在工程中绑定');
      if (bound && !config) diagnostics.push('本机缺少服务配置');
      if (config && !config.enabled) diagnostics.push('服务已停用');
      const fingerprint = config ? targetFingerprint(config) : '';
      const targetOk = !!bound && !!config && bound.targetDigest === fingerprint;
      if (bound && config && !targetOk) diagnostics.push('工程绑定目标与本机配置不一致');
      const exception = (workspace?.readOnlyMcpExceptions ?? []).some(
        (entry) => entry.serverId === binding.serverId && entry.targetDigest === fingerprint,
      );
      const readOnlyAllowed = workspace?.write !== false || exception;
      if (!readOnlyAllowed) diagnostics.push('只读工程未允许外部 MCP 调用');
      if (bound && config) {
        const catalogTools = cached?.catalog.tools ?? [];
        const loading = binding.loading ?? (config.toolLoading === 'on-demand' ? 'on-demand' : 'direct');
        const tools = binding.tools.map((rawName) => {
          const tool = catalogTools.find((entry) => entry.rawName === rawName);
          const grant = workspace?.mcpGrants?.[binding.serverId]?.[rawName] ?? 'deny';
          if (!tool) diagnostics.push('工具不在最新目录：' + rawName);
          if (grant === 'deny') diagnostics.push('工具未授权：' + rawName);
          let publicName = '';
          try {
            publicName = publicToolName(binding.serverId, rawName);
          } catch {
            diagnostics.push('工具名无法规范化：' + rawName);
          }
          return {
            rawName,
            publicName,
            available: !!tool && !!config?.enabled && targetOk && readOnlyAllowed,
            loading,
            grant,
            selected: true,
          };
        });
        for (const tool of tools)
          if (tool.available && tool.grant !== 'deny' && tool.publicName && loading === 'direct')
            initial.add(tool.publicName);
        if (
          tools.some(
            (tool) =>
              tool.available && tool.grant !== 'deny' && tool.publicName && loading === 'on-demand',
          )
        )
          initial.add(`mcp__${binding.serverId}__load_tools`);
        mcpCatalog.push({
          serverId: binding.serverId,
          connectionId: bound.connectionId,
          enabled: !!config?.enabled,
          tools,
          diagnostics,
        });
      } else {
        mcpCatalog.push({
          serverId: binding.serverId,
          ...(bound ? { connectionId: bound.connectionId } : {}),
          enabled: false,
          tools: binding.tools.map((rawName) => {
            let publicName = '';
            try {
              publicName = publicToolName(binding.serverId, rawName);
            } catch {
              diagnostics.push('工具名无法规范化：' + rawName);
            }
            return {
              rawName,
              publicName,
              available: false,
              selected: true,
            };
          }),
          diagnostics,
        });
      }
      for (const diagnostic of diagnostics) warnings.push(binding.serverId + '：' + diagnostic);
    }
    if (
      warnings.some(
        (warning) =>
          warning.includes('技能缺失') ||
          warning.includes('技能已禁用') ||
          warning.includes('未授权') ||
          warning.includes('手工') ||
          warning.includes('手动技能') ||
          warning.includes('未允许') ||
          warning.includes('只读工程') ||
          warning.includes('不一致') ||
          warning.includes('不在最新目录') ||
          warning.includes('工具名无法规范化'),
      )
    )
      warnings.push('运行前请补齐必需的能力依赖。');
    const revision =
      (skillCatalog as { revision?: string }).revision ?? '';
    return {
      ...preview,
      skillCatalog,
      mcpCatalog,
      initialTools: [...initial],
      ...(fixedSkills.length ? { fixedSkills } : {}),
      catalogRevision: revision,
      estimatedInput: Math.ceil(
        (preview.system.length + JSON.stringify(preview.tools).length + preview.environment.join('').length) / 4,
      ),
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
    if (this.recoveryDocLeases.length) {
      const handles = this.recoveryDocLeases;
      this.recoveryDocLeases = [];
      for (const handle of handles) this.projects.releaseLease(handle);
    }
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
    if (action === 'resume') {
      let job: Job | undefined;
      try {
        job = this.load(id);
      } catch {
        job = this.live.get(id)?.job;
      }
      if (job && this.requiredSkillDisabled(job)) throw Error('SKILL_DISABLED');
    }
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
      this.pauseAffectedRuns(id);
    });
  }

  private requiredSkillDisabled(job: Job) {
    let workspace;
    try {
      workspace = this.library.current('workspaces', job.workspaceId).value;
    } catch {
      return false;
    }
    const disabled = new Set(
      (workspace.disabledSkills ?? []).map((entry) => entry.source + '/' + entry.id),
    );
    if (!disabled.size) return false;
    const fromAgents = Object.values(job.agents).some((agent) => {
      const state = agent.capabilities as
        | { skills?: { bound?: { source: string; id: string; required?: boolean }[] } }
        | undefined;
      return state?.skills?.bound?.some(
        (skill) => skill.required === true && disabled.has(skill.source + '/' + skill.id),
      );
    });
    if (fromAgents) return true;
    const visit = (graph: unknown): boolean => {
      if (!graph || typeof graph !== 'object') return false;
      for (const raw of (graph as { nodes?: unknown[] }).nodes ?? []) {
        const node = raw as {
          type?: unknown;
          config?: Record<string, unknown>;
        };
        if (node?.type === 'agent') {
          try {
            const def = node.config?.template
              ? definition(job.catalog, node.config)
              : (node.config?.definition as AgentDefinition | undefined);
            if (
              def?.skills?.some(
                (skill) => skill.required === true && disabled.has(skill.source + '/' + skill.id),
              )
            )
              return true;
          } catch {
            // Unresolvable templates are reported by the normal execution path.
          }
        }
        if (node?.type === 'subgraph' && node.config?.graph && visit(node.config.graph))
          return true;
      }
      return false;
    };
    return visit(job.workflow?.graph) || visit(job.run.root.graph);
  }

  /** Pause active runs whose required skill binding has just been disabled. */
  private pauseAffectedRuns(workspaceId: string) {
    for (const { job } of [...this.live.values()]) {
      if (job.workspaceId !== workspaceId || terminal(job.run.status)) continue;
      if (['pausing', 'paused', 'cancelling'].includes(job.run.status)) continue;
      if (!this.requiredSkillDisabled(job)) continue;
      try {
        this.control(job.run.id, job.version, 'pause');
      } catch {
        // A concurrent control or terminal transition already settled the run.
      }
    }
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
      this.quitRevision++;
      this.live.delete(id);
      this.projects.removeRunFile(job.workspaceId, id);
      this.releaseRunLease(id);
    });
    return { id, deleted: true };
  }
  /** 订阅业务状态提交后的通知意图；返回取消订阅函数。同一个 Service 可有多个订阅者。 */
  subscribeNotices(listener: (notice: HostNoticeIntent) => void): () => void {
    this.noticeListeners.add(listener);
    return () => {
      this.noticeListeners.delete(listener);
    };
  }

  private onCheckpointCommitted(job: Job): void {
    this.quitRevision++;
    this.emitNotices(job);
  }

  private emitNotices(job: Job): void {
    if (this.recovering) return;
    const runId = job.run.id;
    const projectId = job.workspaceId;
    const projectName = this.cleanLabel(this.projectNameOf(job, projectId), 120);
    const pendingApprovals = new Set<string>();
    for (const item of Object.values(job.interactions)) {
      if (item.status !== 'Pending' || !isApprovalKind(item.kind)) continue;
      const key = runId + '\0' + item.id;
      pendingApprovals.add(key);
      if (this.notifiedApprovals.has(key)) continue;
      this.notifiedApprovals.add(key);
      this.emitNotice({
        kind: 'approval-pending',
        projectId,
        ...(projectName ? { projectName } : {}),
        runId,
        eventKey: 'approval-pending:' + item.id,
        interactionId: item.id,
        summary: this.summaryText(item.title, '操作等待审批'),
        seq: job.seq,
        revision: job.version,
      });
    }
    const prefix = runId + '\0';
    for (const key of [...this.notifiedApprovals])
      if (key.startsWith(prefix) && !pendingApprovals.has(key)) this.notifiedApprovals.delete(key);
    if (!terminal(job.run.status)) return;
    const kind: HostNoticeKind | null =
      job.run.status === 'completed'
        ? 'run-completed'
        : job.run.status === 'failed' || job.run.status === 'blocked'
          ? 'run-failed'
          : null;
    if (!kind || this.notifiedTerminals.has(runId)) return;
    this.notifiedTerminals.add(runId);
    const reasonCode = reasonCodeOf(job.run.reason);
    this.emitNotice({
      kind,
      projectId,
      ...(projectName ? { projectName } : {}),
      runId,
      eventKey: kind + ':' + job.seq,
      terminalSeq: job.seq,
      summary: this.summaryText(
        job.title,
        kind === 'run-completed' ? '工作流已完成' : '工作流执行失败',
      ),
      ...(reasonCode ? { reasonCode } : {}),
      seq: job.seq,
      revision: job.version,
    });
  }

  private emitNotice(notice: HostNoticeIntent): void {
    for (const listener of [...this.noticeListeners]) {
      try {
        listener(notice);
      } catch {
        try {
          this.options.log?.('notice.listener_failed', {
            run: notice.runId,
            kind: notice.kind,
          });
        } catch {
          // 通知订阅失败不能影响已经提交的状态与其他订阅者。
        }
      }
    }
  }

  private cleanLabel(value: unknown, max: number): string | undefined {
    if (typeof value !== 'string') return undefined;
    let text = value;
    try {
      text = this.filter.text(text);
    } catch {
      // 脱敏器不可用时仍通过空白折叠与长度截断限制摘要。
    }
    text = text.replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, max) : undefined;
  }

  private summaryText(value: unknown, fallback: string): string {
    return this.cleanLabel(value, 160) ?? fallback;
  }

  private projectNameOf(job: Job, workspaceId: string): string | undefined {
    const fromCatalog = job.catalog.workspaces?.find((row) => row.id === workspaceId)?.value;
    if (typeof fromCatalog?.name === 'string' && fromCatalog.name) return fromCatalog.name;
    try {
      const current = this.library.current('workspaces', workspaceId)?.value;
      if (typeof current?.name === 'string' && current.name) return current.name;
    } catch {
      // 旧版本地工作区或已删除记录可能没有工作区行，摘要只缺少工程名称。
    }
    return undefined;
  }

  /**
   * 退出风险摘要。统计全部非终态根运行，包括因工程被占用或路径失效而尚未载入内存的运行；
   * 分类可重叠：`activeRuns` 是总数，`pausedRuns`、待审批、待办与后台进程是其中的子集。
   */
  quitSummary(): QuitSummary {
    const rows = this.runSummaries();
    const projects = new Map<string, string | undefined>();
    const runs: QuitRunSummary[] = [];
    let pausedRuns = 0;
    let pendingApprovals = 0;
    let pendingInteractions = 0;
    let backgroundProcesses = 0;
    for (const row of rows) {
      if (!NON_TERMINAL_RUN_STATUSES.has(row.status)) continue;
      const job = this.live.get(row.id)?.job ?? this.load(row.id);
      if (terminal(job.run.status)) continue;
      const projectId = job.workspaceId || row.workspaceId;
      if (!projects.has(projectId)) projects.set(projectId, this.projectNameOf(job, projectId));
      let runApprovals = 0;
      let runInteractions = 0;
      let runBackground = 0;
      if (job.run.status === 'paused' || job.run.status === 'pausing') pausedRuns++;
      for (const interaction of Object.values(job.interactions)) {
        if (interaction.status !== 'Pending') continue;
        runInteractions++;
        if (isApprovalKind(interaction.kind)) runApprovals++;
      }
      for (const operation of Object.values(job.operations)) {
        if (operation.kind !== 'shell' || !operation.intent?.background) continue;
        if (!operation.exit?.confirmed) runBackground++;
      }
      pendingApprovals += runApprovals;
      pendingInteractions += runInteractions;
      backgroundProcesses += runBackground;
      runs.push({
        projectId,
        runId: job.run.id,
        status: job.run.status as QuitRunSummary['status'],
        pendingApprovals: runApprovals,
        pendingInteractions: runInteractions,
        backgroundProcesses: runBackground,
      });
    }
    runs.sort(
      (a, b) => a.projectId.localeCompare(b.projectId) || a.runId.localeCompare(b.runId),
    );
    return {
      activeRuns: runs.length,
      pausedRuns,
      pendingApprovals,
      pendingInteractions,
      backgroundProcesses,
      projects: [...projects]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([projectId, name]) => ({ projectId, ...(name ? { name } : {}) })),
      runs,
      revision: this.quitRevision,
    };
  }

  /** Stop accepting new external writes while the desktop quit confirmation is open. */
  freezeExternalWrites(frozen = true) {
    this.externalWritesFrozen = frozen;
  }

  externalWritesAccepted() {
    return !this.externalWritesFrozen;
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
    for (const handle of this.runLeases.values()) this.projects.releaseLease(handle);
    this.runLeases.clear();
    this.projects.closeAllLeases();
    for (const subscriber of [...this.capabilitySubscribers]) subscriber.close();
    this.capabilitySubscribers.clear();
    this.noticeListeners.clear();
    await this.capabilities.close();
    this.db.close();
  }
}
