import type { AgentDefinition } from '@weave/agent-node';
import { Database, Conflict, type Command, type Versioned } from '@weave/dao';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { TerminalManager, type TerminalManagerOptions } from '@weave/terminal';
import {
  createWorkflow,
  pauseReasons,
  frames,
  operators,
  terminal,
  slots,
  validate,
  type Graph,
  type Slot,
} from '@weave/workflow';
import { choose, invalidate, type Answer, type Interaction } from '@weave/tool';
import { redactor } from '@weave/log';
import { Library, collections, defaultGrants, type Collection } from './catalog';
import {
  handlers,
  checkGraphMode,
  compileWorkflow,
  item,
  types,
  toolLibrary,
  modulePortsOf,
  builtins,
  type Extensions,
} from '@weave/runtime';
import {
  Runtime,
  Limiter,
  allSlots,
  definition,
  summary,
  snapshot as publicSnapshot,
  trace as publicTrace,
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
import { persistCheckpoint } from './runs/persistence';
import { recoverRuns } from './runs/recovery';
import { exitTeams, userMessage } from '@weave/workflow-modules';
import { isDeepStrictEqual } from 'node:util';
import {
  prepareStartJob,
  type StartInput as Start,
} from './runs/start';
import { testProvider as runProviderTest } from './providers';
import {
  previewPrompt as buildPromptPreview,
  runSnapshot,
  runTrace,
  projectRunView as queryProjectRunView,
  projectRunTrace as queryProjectRunTrace,
} from './queries';
import { projectGitChanges, type GitChanges } from './workspace-git';
import type {
  Catalog,
  MissingDependency,
  ModelResource,
  ProjectInfo,
  ProjectRunStart,
  Provider,
  ProviderTest,
  ProviderTestResult,
  PromptPreviewRequest,
  ProjectRecoveryPending,
  Summary,
  Workspace,
  ShellPolicy,
  ShellDecision,
} from './public';

export type Options = {
  filename?: string;
  templates?: string;
  stateDir?: string;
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
  /** 终端宿主选项；测试可注入假 PTY 或缩短清理时限。 */
  terminal?: Omit<TerminalManagerOptions, 'resolveProject'>;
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
const requiredSkillPause = (reason: string | undefined) => !!reason && reason.startsWith('SKILL_DISABLED');
const systemPauseReason = (reason: string | undefined) =>
  !!reason && (reason.startsWith('SKILL_DISABLED') || reason.startsWith('MODEL_UNAVAILABLE'));
function isApprovalKind(kind: string): boolean {
  return APPROVAL_KINDS.has(kind);
}
function reasonCodeOf(reason: string | undefined): string | undefined {
  const match = /^[A-Z][A-Z0-9_]{2,63}/.exec(reason ?? '');
  return match ? match[0] : undefined;
}
type Session = { job: Job; rt: Runtime; engine: ReturnType<typeof createWorkflow> };
const format = 'weave/2;engine/2;agent/1;tool/1;presenters/lines-v1,search-v1,shell-v1';

function projectDirectoryInvalid(): Error & { code: string; status: number } {
  return Object.assign(new Error('PROJECT_DIRECTORY_INVALID 工程目录不可用'), {
    code: 'PROJECT_DIRECTORY_INVALID',
    status: 404,
  });
}

function agentLocations(graph: Graph, prefix=''): Graph['nodes'] {
  return graph.nodes.flatMap(node => {
    const id=prefix+node.id;
    if (node.type==='agent') return [{...node,id}];
    if (node.type==='subgraph' && node.config.graph) return agentLocations(node.config.graph as Graph,id+'/');
    return [];
  });
}

type RollbackNode =
  | { kind: 'value'; value: unknown }
  | { kind: 'array'; original: unknown[]; items: RollbackNode[] }
  | { kind: 'object'; original: Record<string, unknown>; entries: [string, RollbackNode][] };

/**
 * Capture an undo tree that keeps references to the original containers and objects. Rollback
 * restores them in place, so pending team callbacks holding a board/team/assignment reference do
 * not diverge from the persisted state after a failed command.
 */
function rollbackSnapshot(value: unknown): RollbackNode {
  if (Array.isArray(value))
    return { kind: 'array', original: value, items: value.map(rollbackSnapshot) };
  if (value && typeof value === 'object') {
    const original = value as Record<string, unknown>;
    return {
      kind: 'object',
      original,
      entries: Object.entries(original).map(([key, item]) => [key, rollbackSnapshot(item)]),
    };
  }
  return { kind: 'value', value };
}

function restoreRollback(node: RollbackNode): unknown {
  if (node.kind === 'value') return node.value;
  if (node.kind === 'array') {
    node.original.length = 0;
    for (const item of node.items) node.original.push(restoreRollback(item));
    return node.original;
  }
  const keys = new Set(node.entries.map(([key]) => key));
  for (const key of Object.keys(node.original)) if (!keys.has(key)) delete node.original[key];
  for (const [key, item] of node.entries) node.original[key] = restoreRollback(item);
  return node.original;
}

export class Service {
  readonly db: Database;
  readonly terminals: TerminalManager;
  readonly library: Library;
  readonly events: Events;
  readonly ext: Extensions;
  readonly local: LocalState;
  readonly projects: Projects;
  readonly capabilities: Capabilities;
  private config: Config;
  private live = new Map<string, Session>();
  private pending = new Set<string>();
  private active = new Map<string, Promise<void>>();
  private stopping = false;
  private starting = new Set<Promise<unknown>>();
  private externalWritesFrozen = false;
  private broken = new WeakSet<Job>();
  private shutdown = new AbortController();
  private runLeases = new Map<string, string>();
  private recoveryPendingMap = new Map<string, ProjectRecoveryPending>();
  private recoveredRuns = new Set<string>();
  private capabilitySubscribers = new Set<{ send(event: unknown): void; close(): void }>();
  private capabilityRevision = 0;
  private noticeListeners = new Set<(notice: HostNoticeIntent) => void>();
  private notifiedApprovals = new Set<string>();
  private notifiedTerminals = new Set<string>();
  private archiveSkipping = new Set<string>();
  private recovering = false;
  private quitRevision = 0;
  constructor(private options: Options = {}) {
    this.db = new Database(options.filename);
    this.local = new LocalState(options.stateDir);
    this.library = new Library(this.db, options.defaults, this.local);
    this.library.onWorkspacePublished = (id) => this.workspacePolicyChanged(id);
    this.library.onChanged = (key, id) => {
      if (key === 'workspaces') return;
      this.db.afterCommit(() => this.recheckSystemPauses());
    };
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
      capabilities: this.capabilities,
    };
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
    this.terminals = new TerminalManager({
      ...(options.terminal ?? {}),
      resolveProject: (projectId) => ({ path: this.projectDirectory(projectId) }),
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
    const nodes=types(this.ext);
    return { kinds:[...new Set(nodes.map(node=>node.type))], operators, nodes, tools: builtins };
  }
  /**
   * 解析已授权工程的实际目录。工程清单优先；旧版无清单工作区按工作区记录路径核对。
   * 目录缺失、失效或不是目录时给出明确错误，不扩大读取范围。
   */
  private projectDirectory(projectId: string): string {
    if (typeof projectId !== 'string' || !projectId)
      throw Object.assign(new Error('PROJECT_NOT_FOUND'), { code: 'PROJECT_NOT_FOUND' });
    const cls = this.projects.classifyWorkspace(projectId);
    if (cls.kind === 'unavailable') {
      const error = new Error(cls.code + (cls.message ? ' ' + cls.message : '')) as Error & {
        code?: string;
      };
      error.code = cls.code;
      throw error;
    }
    let path: string;
    if (cls.kind === 'project') {
      path = cls.path;
    } else {
      const row = this.db.resource<Workspace>('workspaces', projectId);
      if (!row || row.deleted)
        throw Object.assign(new Error('PROJECT_NOT_FOUND'), { code: 'PROJECT_NOT_FOUND' });
      let real: string;
      try {
        real = realpathSync(row.value.path);
      } catch {
        throw projectDirectoryInvalid();
      }
      if (real !== row.value.path)
        throw Object.assign(new Error('WORKSPACE_REVOKED'), { code: 'WORKSPACE_REVOKED' });
      path = real;
    }
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      throw projectDirectoryInvalid();
    }
    let directory = false;
    try {
      directory = statSync(real).isDirectory();
    } catch {
      directory = false;
    }
    if (!directory) throw projectDirectoryInvalid();
    return real;
  }
  /** 工程目录内文件级 Git 变更清单；只读、不初始化、不返回文件正文。 */
  async workspaceChanges(projectId: string): Promise<GitChanges> {
    const path = this.projectDirectory(projectId);
    return projectGitChanges(projectId, path);
  }
  /** 显式关闭工程：释放编辑引用并结束所属终端，报告未完成清理的会话。 */
  async closeProject(projectId: string, leaseId?: string) {
    const closed = this.projects.close(projectId, leaseId);
    const terminals = await this.terminals.closeProject(projectId);
    return { ...closed, terminals };
  }
  /**
   * 迁移工程目录前结束所属终端；清理未完成时取消迁移并报告残留，
   * 迁移失败时保持工程在原目录并允许重新创建终端。
   */
  async moveProject(projectId: string, target: unknown, expectedVersion: number) {
    // 先核对迁移的阻塞条件，避免因活动运行或目标已有工程而在结束终端后才发现无法迁移。
    const preview = this.projects.movePreview(projectId, target);
    if (preview.activeRuns > 0) throw new Conflict('RUN_ACTIVE');
    // 目标根目录被其他进程或页面占用时优先报告 PROJECT_BUSY，而不是把已有工程当作冲突目标；
    // 探测只短暂持有目标锁，不移动文件，也不结束所属终端。
    let probe: string | undefined;
    try {
      probe = this.projects.leases.acquire(preview.to, 'move-target-probe:' + projectId, {
        projectId: null,
        reason: 'move',
      });
    } finally {
      if (probe) this.projects.leases.release(probe);
    }
    if (preview.target) throw new Conflict('PROJECT_EXISTS ' + preview.target.projectId);
    const cleanup = await this.terminals.closeProject(projectId);
    if (cleanup.failed.length) {
      this.terminals.openProject(projectId);
      const detail = cleanup.failed.map((entry) => entry.id + '：' + entry.message).join('；');
      throw Object.assign(
        new Error('TERMINAL_CLEANUP_INCOMPLETE 终端清理未完成，迁移已取消：' + detail),
        { code: 'TERMINAL_CLEANUP_INCOMPLETE', status: 409 },
      );
    }
    try {
      return this.projects.move(projectId, target, expectedVersion);
    } finally {
      this.terminals.openProject(projectId);
    }
  }
  resourceCollections(): readonly Collection[] {
    return collections;
  }
  resourceRows(key: Collection) {
    const catalog = this.library.catalog();
    if (key === 'providers' || key === 'models') {
      const { text } = this.filter;
      for (const row of catalog.providers) row.id = this.library.publicProviderId(row.id, text);
      for (const { value } of catalog.models)
        value.providerId = this.library.publicProviderId(value.providerId, text);
    }
    return catalog[key];
  }
  resourceItem(key: Collection, id: string) {
    const item = this.db.resource(key, id);
    if (!item || item.deleted) throw Error('RESOURCE_NOT_FOUND');
    return item;
  }
  runSummaries(): Summary[] {
    return this.db.runs<Summary>();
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
          .rt.prompt(waiting, waiting.id, choose('feedback_limit', '已达到反馈轮次上限', ['再执行一轮', '终止'])),
      clean: (value) => this.filter.clean(value),
      transaction: (fn) => this.db.transaction(fn),
      save: (write) => this.db.save(write),
      afterCommit: (fn) => this.db.afterCommit(fn),
      publish: (notice) => {
        this.events.publish(notice);
        this.onCheckpointCommitted(job);
      },
      log: (name, fields) => this.options.log?.(name, fields),
      writeMirror: (run, saved) => this.archiveRun(run, saved),
    });
  }
  /** 公开运行镜像：只保留公开快照、轨迹与统计，不复制私有实例上下文和恢复材料。 */
  private publicJob(job: Job): Job {
    // 先经能力脱敏：技能正文、动态注入文本、MCP 原始参数与结果在冻结轨迹前替换为摘要。
    const sanitized = mirrorCapabilityJob(job) as Job;
    const frozenTrace = sanitized.frozenTrace ?? publicTrace(sanitized);
    const frozenUsage = sanitized.frozenUsage ?? publicSnapshot(sanitized).usage;
    const frozenCapabilityState =
      sanitized.frozenCapabilityState ?? publicSnapshot(sanitized).capabilityState;
    const copy: Job = {
      ...sanitized,
      agents: {},
      frozenTrace,
      frozenUsage,
      ...(frozenCapabilityState ? { frozenCapabilityState } : {}),
      ...(terminal(sanitized.run.status) ? { privateReleased: true } : {}),
    };
    copy.run = { ...copy.run };
    delete copy.run.recoveryInputs;
    delete copy.localThoughts;
    delete copy.capabilities;
    delete copy.teams;
    return copy;
  }
  private archiveReady(job: Job): boolean {
    if (!terminal(job.run.status)) return false;
    if (job.cleanup?.length) return false;
    if (Object.values(job.operations).some((operation) => operation.status === 'unknown')) return false;
    return true;
  }
  private mirrorRun(job: Job, saved: Summary, mirror: Job): boolean {
    try {
      return this.projects.writeRun(
        job.workspaceId,
        { id: job.run.id, createdAt: job.createdAt, updatedAt: job.updatedAt },
        saved,
        this.filter.clean(mirrorCapabilityJob(mirror)),
      );
    } catch (error) {
      this.options.log?.('project.run.mirror_failed', {
        run: job.run.id,
        code: String((error as Error)?.message ?? error).slice(0, 120),
      });
      return false;
    }
  }
  /**
   * 写入公共镜像并管理归档：先确认公共快照可独立读取，再释放私有恢复材料；写入失败时保留
   * 完成归档所需的本机材料并记录原因，由恢复或后续核对重试。
   */
  private archiveRun(run: Job, saved: Summary) {
    if (this.archiveSkipping.delete(run.run.id)) return;
    const mirror = this.publicJob(run);
    const ok = this.mirrorRun(run, saved, mirror);
    if (!terminal(run.run.status)) return;
    if (!ok) {
      if (!run.archiveError) {
        run.archiveError = 'ARCHIVE_WRITE_FAILED';
        run.privateReleased = false;
        this.archiveSkipping.add(run.run.id);
        try {
          this.persist(run, 'run.archive_failed');
        } catch {
          this.archiveSkipping.delete(run.run.id);
        }
      }
      return;
    }
    if (run.archiveError) {
      run.archiveError = undefined;
      this.persist(run, 'run.archive_retry');
      return;
    }
    if (!run.privateReleased && this.archiveReady(run)) this.releasePrivate(run);
    if (
      run.privateReleased &&
      !Object.values(run.operations).some((operation) => operation.status === 'unknown') &&
      !run.cleanup?.length
    )
      this.releaseRunLease(run.run.id);
  }
  private releasePrivate(run: Job) {
    if (run.privateReleased || !this.archiveReady(run)) return;
    const released = this.publicJob(run);
    // Preserve only the redacted display copy in the local database after checkpoint cleanup.
    if (run.localThoughts) released.localThoughts = run.localThoughts;
    delete released.archiveError;
    const cleaned = this.filter.clean(released) as Job;
    // Object.assign 不会删除重建副本里已移除的键；先显式清掉私有字段再合并公开内容。
    delete run.archiveError;
    delete run.capabilities;
    delete run.teams;
    Object.assign(run, cleaned);
    this.persist(run, 'run.archived');
  }
  private scheduleArchive(runId: string) {
    try {
      const job = this.load(runId);
      if (job.privateReleased) return;
      this.archiveRun(job, summary(job));
    } catch {
      // 运行镜像或记录不可读时保持现有检查点，等待下一次恢复核对。
    }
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
      concurrency: this.options.nodes,
      feedbackLimit: this.options.feedbackLimit,
      stopping: () => this.stopping,
      afterCommit: (fn) => this.db.afterCommit(fn),
      store: { save: (_, event, s) => this.persist(job, event, s) },
      onCheckpointFailure: () => this.broken.add(job),
      exitHandler: (frame) => frame.graph.nodes.some(n => n.config.mode === 'supervisor')
        ? (ctx) => exitTeams(rt, ctx) : undefined,
      onEnd: async () => {
        job.cleanup = await rt.close(true);
      },
    });
    rt.setSave(() => this.persist(job, 'agent.injection'));
    rt.setGraphEditor((frame, operations, info) =>
      engine.editGraph(job.run, frame.id, operations, info),
    );
    rt.setGraphValidator((graph) => validate(graph, registry));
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
    const workspaceIds = new Set<string>();
    for (const row of rows) if (row.workspaceId) workspaceIds.add(row.workspaceId);
    const scoped = new Set<string>();
    for (const id of workspaceIds) if (!only || only.has(id)) scoped.add(id);
    if (only) for (const id of only) scoped.add(id);
    const blocked = new Set<string>();
    const acquired = new Map<string, string>();
    for (const workspaceId of scoped) {
      const cls = this.projects.classifyWorkspace(workspaceId);
      if (cls.kind === 'legacy') continue;
      const needs = this.needsRecovery(workspaceId, rows);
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
        session: (id) => this.session(id),
        persist: (job, event) => this.persist(job, event),
        schedule: (id) => this.schedule(id),
        resume: (id) => {
          const job = this.live.get(id)?.job ?? this.load(id);
          this.control(id, job.version, 'resume');
        },
        pauseResolved: (job) => this.systemPauseResolved(job),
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
      for (const row of rows) {
        if (!terminal(row.status) || !allowed(row.workspaceId)) continue;
        try {
          const job = this.load(row.id);
          if (!job.privateReleased) this.archiveRun(job, summary(job));
        } catch {
          // 损坏或不兼容的终态记录保持原件，不影响其他恢复。
        }
      }
    } finally {
      for (const handle of acquired.values()) this.projects.releaseLease(handle);
    }
  }

  private needsRecovery(
    workspaceId: string,
    rows: Summary[],
  ): boolean {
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
  libraryChanged(key: string, id: string) {
    if (key === 'workspaces') this.workspacePolicyChanged(id);
    else this.db.afterCommit(() => this.recheckSystemPauses());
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
    if (/^skills\.|^mcp\./.test(event.type))
      this.db.afterCommit(() => this.recheckSystemPauses(event.workspaceId));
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
      const refs = this.collectSkillReferences(projectId, source, id);
      return refs.roles.length + refs.nodes.length + refs.activeRuns;
    } catch {
      return 0;
    }
  }
  async preflightRunCapabilities(
    projectId: string,
    workflowId: string,
    skillSelections: { nodeId: string; source: string; id: string }[] = [],
    recoveryGraph?: Graph,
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
    const bound = recoveryGraph ?? compileWorkflow(catalog,workflow.graph).graph;
    for (const node of agentLocations(bound)) {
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
    const bound = compileWorkflow(catalog,graph,mode,workflowId).graph;
    for (const node of agentLocations(bound)) {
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
  private collectSkillReferences(projectId: string, source: string, id: string) {
    const project = this.projects.catalog(projectId);
    const projectAgents = this.projects.agents(projectId);
    const roles: { scope: 'project' | 'global' | 'builtin'; agentId: string; name: string }[] = [];
    const seenRoles = new Set<string>();
    const addRole = (scope: 'project' | 'global' | 'builtin', agentId: string, name: string) => {
      const key = scope + '|' + agentId;
      if (seenRoles.has(key)) return;
      seenRoles.add(key);
      roles.push({ scope, agentId, name });
    };
    for (const file of projectAgents) {
      if (file.value.skills?.some((entry) => entry.source === source && entry.id === id))
        addRole('project', file.id, file.value.name || file.id);
    }
    const projectIds = new Set(projectAgents.map((file) => file.id));
    for (const row of project['agent-templates'] ?? []) {
      if (projectIds.has(row.id)) continue;
      if (!row.value.skills?.some((entry) => entry.source === source && entry.id === id)) continue;
      addRole(
        (row.value as { builtIn?: unknown }).builtIn ? 'builtin' : 'global',
        row.id,
        row.value.name || row.id,
      );
    }
    const nodes: {
      workflowId?: string;
      moduleId?: string;
      nodeId: string;
      path?: string[];
      template?: string;
      role?: { scope: 'project' | 'global' | 'builtin'; agentId: string };
    }[] = [];
    const roleOf = (template: string) => roles.find((role) => role.agentId === template);
    const visit = (
      graph: Graph | undefined,
      position: { workflowId?: string; moduleId?: string },
      path: string[],
    ) => {
      if (!graph || !Array.isArray(graph.nodes)) return;
      for (const node of graph.nodes) {
        if ((node?.type === 'subgraph' || node?.config?.kind === 'composite') && node.config?.graph)
          visit(node.config.graph as Graph, position, [...path, node.id]);
        if (node?.type === 'agent' && typeof node.config?.template === 'string') {
          const role = roleOf(String(node.config.template));
          if (role)
            nodes.push({
              ...position,
              nodeId: node.id,
              ...(path.length ? { path } : {}),
              template: String(node.config.template),
              role: { scope: role.scope, agentId: role.agentId },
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
          nodes.push({
            ...position,
            nodeId: node.id,
            ...(path.length ? { path } : {}),
          });
      }
    };
    for (const workflow of project.projectWorkflows ?? [])
      visit(workflow.value?.graph, { workflowId: workflow.id }, []);
    for (const module of project.projectModules ?? [])
      visit(module.value?.graph, { moduleId: module.id }, []);
    let activeRuns = 0;
    for (const row of this.db.runs<Summary>()) {
      if (row.workspaceId !== projectId || terminal(row.status)) continue;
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
    return { source, id, scope: 'current-project' as const, roles, nodes, activeRuns };
  }
  async skillReferences(projectId: string, source: string, id: string) {
    return this.collectSkillReferences(projectId, source, id);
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
      const node = agentLocations(graph).find((entry) => entry.id === selection.nodeId);
      if (!node || node.type !== 'agent') throw Error('INVALID_SELECTION');
      const def = node.config.template
        ? definition(job.catalog, node.config)
        : (node.config.definition as AgentDefinition | undefined);
      if (!def?.skills?.some((item) => item.source === selection.source && item.id === selection.id))
        throw Error('INVALID_SELECTION');
    }
  }
  private activeRun(workspaceId: string, workflowId: string) {
    return this.db
      .runs<Summary>()
      .find(
        (row) =>
          row.workspaceId === workspaceId &&
          row.workflowId === workflowId &&
          !terminal(row.status),
      );
  }
  startProject(projectId: string, input: ProjectRunStart) {
    return this.launch({ ...input, workspaceId: projectId }, true);
  }

  start(input: Start, command?: Command) {
    return this.launch(input, false, command);
  }

  private launch(request: Start, project: boolean, command?: Command, source?: Job) {
    const start = this.createRun(request, project, command, source);
    this.starting.add(start);
    return start.finally(() => this.starting.delete(start));
  }

  private async createRun(request: Start, project: boolean, command?: Command, archived?: Job) {
    if (this.stopping) throw Error('SERVICE_STOPPED');
    const input = structuredClone(request);
    if ('version' in input) throw Error('INVALID_VERSION');
    if ('inputs' in input) throw Error('INVALID_RUN_INPUTS');
    if ('handoff' in input) throw Error('INVALID_HANDOFF');
    const { workspaceId, workflowId } = input;
    type Started = Summary & { runId: string };
    const commit = (create: () => Started) => command
      ? this.db.command(command, () => {
          const reply = create();
          return { reply, owner: 'runs/' + reply.id };
        })
      : this.db.transaction(create);
    const previous = command && this.db.receipt<Started>(command);
    if (previous) return previous;
    const existing = this.activeRun(workspaceId, workflowId);
    if (archived && existing) throw Error('RUN_ALREADY_ACTIVE');
    if (existing) return commit(() => ({ ...existing, runId: existing.id }));
    const cls = this.projects.classifyWorkspace(workspaceId);
    if (cls.kind === 'unavailable') throw Error(cls.code + ' ' + cls.message);
    if (project && cls.kind !== 'project') throw Error('PROJECT_NOT_FOUND');
    const lease = cls.kind === 'project'
      ? this.projects.acquireProjectLease(workspaceId, 'run', 'run:start:' + workspaceId)
      : undefined;
    let retained = false;
    try {
      const binding = () => {
        if (cls.kind !== 'project') return { catalog: this.library.catalog() };
        if (this.projects.locate(workspaceId).path !== cls.path) throw new Conflict('PROJECT_PATH_CHANGED');
        return { catalog: this.projects.catalog(workspaceId) };
      };
      const bound = binding();
      const initial = this.library.current('workspaces', workspaceId);
      if (cls.kind === 'project' && initial.value.path !== cls.path) throw Error('WORKSPACE_REVOKED');
      if (cls.kind === 'project') {
        const result = await this.preflightRunCapabilities(workspaceId, workflowId, input.skillSelections, archived?.run.root.graph);
        if (!result.valid) throw Error(result.issues[0].code + ' ' + result.issues[0].message);
      }
      if (this.stopping) throw Error('SERVICE_STOPPED');
      return commit(() => {
        const running = this.activeRun(workspaceId, workflowId);
        if (archived && running) throw Error('RUN_ALREADY_ACTIVE');
        if (running) return { ...running, runId: running.id };
        const current = binding();
        const workspace = this.library.current('workspaces', workspaceId);
        if (workspace.version !== initial.version || workspace.value.path !== initial.value.path || !isDeepStrictEqual(bound, current))
          throw new Conflict('RUN_BINDING_CHANGED');
        const source = item(current.catalog, 'workflows', workflowId).value.graph;
        const compiled = archived ? { graph: archived.run.root.graph, input: archived.run.root.input }
          : compileWorkflow(current.catalog, source);
        const { job, graph } = prepareStartJob(input, current.catalog, compiled.graph, format);
        this.validateSkillSelections(job, graph);
        const session = this.build(job);
        session.rt.current();
        job.run = session.engine.create(graph, compiled.input);
        if (archived) {
          const original = this.load(archived.run.id);
          if (original.version !== archived.version) throw new Conflict('VERSION_CONFLICT', original.version);
          const target = this.archivedTarget(original);
          if (!target || target.blockers.length) throw Error(target?.blockers[0] ?? 'NODE_NOT_RETRYABLE');
          const id = job.run.id;
          job.run = original.run;
          job.run.id = id;
          job.workflow = original.workflow;
          job.run.status = 'running';
          delete job.run.reason;
          delete job.run.pauseReasons;
          delete job.run.manualHold;
          delete job.run.failures;
          delete job.run.attempts;
          delete job.run.recoveryInputs;
          for (const f of frames(job.run.root)) {
            if (f.status === 'failed') {
              f.status = 'running';
              delete f.reason;
            }
          }
          const s = target.slot;
          s.status = 'pending';
          delete s.reason;
          delete s.waits;
          s.state = s.state.recheckReason ? { recheckReason: s.state.recheckReason } : {};
          job.run.recoveryInputs = { [s.id]: { input: structuredClone(s.input!), initialState: structuredClone(s.state) } };
          job.boards = original.boards?.filter(b => b.frame === target.frame.id && b.owner !== s.node);
          for (const board of job.boards ?? []) {
            board.run = id;
            board.scope = JSON.stringify([id, board.frame, board.owner]);
            board.archivedHandoff = true;
            const team = board.teams.at(-1);
            if (team?.status === 'closed') team.status = 'handed';
          }
          session.engine.restore(job.run);
        }
        this.persist(job, 'run.created');
        this.db.afterCommit(() => {
          if (lease) {
            retained = true;
            this.runLeases.set(job.run.id, lease);
          }
          this.capabilities.primeRun(job);
          this.live.set(job.run.id, session);
          this.schedule(job.run.id);
        });
        return { ...summary(job), runId: job.run.id };
      });
    } finally {
      if (lease && !retained) this.projects.releaseLease(lease);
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
  validate(graph: Graph, catalog?: Catalog, mode: 'run' | 'draft' = 'run') {
    const target = catalog ?? this.library.catalog();
    checkGraphMode(target, compileWorkflow(target, graph, mode).graph, this.ext, undefined, mode);
    return { valid: true };
  }
  validateProject(
    projectId: string,
    graph: Graph,
    mode: 'run' | 'draft' = 'run',
    workflowId?: string,
  ) {
    const catalog = this.projects.catalog(projectId);
    graph = compileWorkflow(catalog, graph, mode, workflowId).graph;
    checkGraphMode(catalog, graph, this.ext, undefined, mode);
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
          warnings.push('启动前需选择必需的手动技能：' + binding.id);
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
  private retryBlockers(job: Job, failureId: string) {
    const id = job.run.id;
    const live = this.live.get(id);
    if (terminal(job.run.status) || job.privateReleased) return ['RUN_READ_ONLY'];
    if (!this.runLeases.has(id) && this.projects.classifyWorkspace(job.workspaceId).kind !== 'legacy')
      return ['PROJECT_RECOVERY_PENDING'];
    if (!live || job.format !== format || this.broken.has(live.job)) return ['INCOMPATIBLE_CHECKPOINT'];
    if (live.job.version !== job.version || this.stopping || this.active.has(id)) return ['INVALID_STATE'];
    if (Object.values(job.operations).some(op => op.status === 'unknown')) return ['RECONCILIATION_REQUIRED'];
    if (this.requiredSkillDisabled(job)) return ['SKILL_DISABLED'];
    try {
      live.engine.retryTarget(job.run, failureId);
    } catch (e) {
      const code = (e as Error).message;
      return [['INVALID_STATE', 'MULTIPLE_FAILURES', 'NODE_NOT_RETRYABLE'].includes(code)
        ? code : 'INCOMPATIBLE_CHECKPOINT'];
    }
    return [];
  }

  private archivedTarget(job: Job) {
    if (job.run.status !== 'failed') return;
    const failed = [...frames(job.run.root)].flatMap(frame =>
      slots(frame).filter(s => s.status === 'failed' && !s.child).map(slot => ({ frame, slot })));
    if (!failed.length) return;
    const { frame, slot } = failed[0];
    const node = frame.graph.nodes.find(n => n.id === slot.node);
    const blockers: string[] = [];
    if (failed.length !== 1) blockers.push('MULTIPLE_FAILURES');
    if (job.format !== format || !slot.input || slot.output !== undefined || frame.edits?.length)
      blockers.push('INCOMPATIBLE_CHECKPOINT');
    try {
      if (!node || (node.type !== 'agent' && node.type !== 'condition' &&
          !(node.type === 'module' && handlers(job.catalog, this.ext)(node).recovery === 'pure')))
        blockers.push('NODE_NOT_RETRYABLE');
    } catch { blockers.push('INCOMPATIBLE_CHECKPOINT'); }
    if ([...frames(job.run.root)].some(f => slots(f).some(s =>
        s.status === 'waiting' || s.status === 'running' || s.status === 'paused')))
      blockers.push('INCOMPLETE_BRANCH');
    if (Object.values(job.operations).some(op => op.status === 'unknown')) blockers.push('RECONCILIATION_REQUIRED');
    if (this.activeRun(job.workspaceId, job.workflowId)) blockers.push('RUN_ALREADY_ACTIVE');
    if (node?.config.stage === 'review' && !job.boards?.some(b => b.frame === frame.id &&
        frame.slots[b.owner]?.id === b.slot && frame.slots[b.owner].status === 'completed' &&
        frame.slots[b.owner].output?.text === (slot.input?.summary ?? slot.input?.candidate) &&
        frame.graph.edges.some(e => e.kind === 'data' && e.from[0] === b.owner && e.from[1] === 'text' &&
          e.to[0] === slot.node && ['summary', 'candidate'].includes(e.to[1])) &&
        ['handed', 'closed'].includes(b.teams.at(-1)?.status ?? ''))) blockers.push('MISSING_HANDOFF');
    try { this.build(job).rt.current(); } catch { blockers.push('WORKSPACE_REVOKED'); }
    return { frame, slot, blockers, failureId: 'archive/' + slot.id };
  }

  retryArchived(id: string, body: Record<string, unknown>, command: Command) {
    const previous = this.db.receipt<Summary & {runId: string}>(command);
    if (previous) return previous;
    const job = this.load(id);
    if (job.version !== body.expectedVersion) throw new Conflict('VERSION_CONFLICT', job.version);
    const target = this.archivedTarget(job);
    if (!target || body.mode !== 'retry-node' || body.failureId !== target.failureId ||
        Object.keys(body).some(k => !['expectedVersion', 'failureId', 'mode'].includes(k)))
      throw Error('INVALID_RETRY');
    if (target.blockers.length) throw Error(target.blockers[0]);
    return this.launch({ workspaceId: job.workspaceId, workflowId: job.workflowId,
      title: '续跑 · ' + job.title }, false, command, job);
  }

  async recovery(id: string) {
    const job = this.load(id);
    const run = job.run;
    const failures = (run.failures ?? []).map(f => ({
      ...f, blockers: f.status === 'pending' ? this.retryBlockers(job, f.failureId) : ['NODE_NOT_RETRYABLE'],
      actions: [] as string[],
    }));
    const archived = this.archivedTarget(job);
    if (archived) {
      const { slot, frame, blockers, failureId } = archived;
      failures.push({ failureId, attemptId: '', frameId: frame.id, slotId: slot.id, nodeId: slot.node,
        round: slot.round, occurredAt: job.updatedAt, phase: 'execute', status: 'pending',
        code: slot.reason ?? run.reason ?? 'EXECUTION_FAILED', blockers, actions: [] });
    }
    let directory: string | undefined;
    try {
      directory = (archived ? this.build(job) : this.live.get(id))?.rt.current().path;
    } catch {
      for (const failure of failures) if (!failure.blockers.length) failure.blockers.push('WORKSPACE_REVOKED');
    }
    const paths = new Map<string, string>();
    function collect(frame: Job['run']['root'], prefix: string) {
      for (const s of slots(frame)) {
        paths.set(s.id, prefix + s.node);
        if (s.child) collect(s.child, prefix + s.node + ' / ');
      }
    }
    collect(run.root, '');
    for (const failure of failures) if (!failure.blockers.length) failure.actions.push('retry-node');
    return this.filter.clean({
      runId: id, version: job.version, status: run.status, manualHold: !!run.manualHold,
      failures: failures.map(f => ({ ...f, path: paths.get(f.slotId) })), attempts: run.attempts ?? [], directory,
      committed: [...frames(run.root)].flatMap(slots).filter(s => s.status === 'completed').map(s => paths.get(s.id) ?? s.node),
      unresolvedOperations: Object.values(job.operations).filter(o => o.status === 'unknown').map(o => o.id),
    });
  }

  async prepareRetry(id: string, body: Record<string, unknown>) {
    const { expectedVersion, failureId, mode } = body;
    if (mode !== 'retry-node' || typeof failureId !== 'string' || !Number.isSafeInteger(expectedVersion) ||
        Object.keys(body).some(k => !['expectedVersion', 'failureId', 'mode'].includes(k)))
      throw Error('INVALID_RETRY');
    const before = this.load(id);
    if (before.version !== expectedVersion) throw new Conflict('VERSION_CONFLICT', before.version);
    const [blocker] = this.retryBlockers(before, failureId);
    if (blocker) throw Error(blocker);
    const session = this.live.get(id)!;
    const binding = this.library.current('workspaces', before.workspaceId).version;
    try { session.rt.current(); } catch { throw Error('WORKSPACE_REVOKED'); }
    return () => this.change(id, current => {
      const { job, engine } = current;
      if (current !== session || job.version !== expectedVersion ||
          this.library.current('workspaces', job.workspaceId).version !== binding)
        throw new Conflict('VERSION_CONFLICT', job.version);
      try { session.rt.current(); } catch { throw Error('WORKSPACE_REVOKED'); }
      const [blocked] = this.retryBlockers(job, failureId);
      if (blocked) throw Error(blocked);
      const attemptId = engine.retry(job.run, failureId);
      if (job.run.status === 'running') this.db.afterCommit(() => this.schedule(id));
      return { runId: id, version: job.version, attemptId, status: job.run.status };
    });
  }

  private async advance({ job, engine, rt }: Session) {
    if (job.run.status === 'running') rt.current();
    return engine.pump(job.run);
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
      const task = this.advance(current)
        .then(() => {
          if (terminal(job.run.status)) this.live.delete(id);
          else if (job.run.status === 'paused') {
            if (systemPauseReason(job.run.reason)) this.recheckSystemPauses(job.workspaceId);
          } else if (job.run.status === 'waiting') {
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
  }
  snapshot(id: string) {
    return runSnapshot(id, {
      load: (runId) => this.load(runId),
      workspace: (workspaceId) => this.db.resource<Workspace>('workspaces', workspaceId),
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
      clean: (value) => this.filter.clean(value),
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
    throw Error('RUN_READ_ONLY');
  }
  // A command can touch a live slot while an independent branch is awaiting I/O.
  // Restore the same objects on rollback so that those pending callbacks keep valid references.
  private change<T>(id: string, fn: (session: Session) => T) {
    return this.db.transaction(() => {
      const session = this.session(id);
      const { job } = session,
        run = job.run;
      const fields = { version: job.version, seq: job.seq, updatedAt: job.updatedAt };
      const runFields = {
        status: run.status, revision: run.revision, feedbackLimit: run.feedbackLimit,
        reason: run.reason, manualHold: run.manualHold, pauseReasons: run.pauseReasons,
        attempts: run.attempts, failures: run.failures,
      };
      const states = allSlots(job).map((s) => [s, {
        status: s.status, reason: s.reason, revision: s.revision, reviewResume: s.reviewResume,
      }] as const);
      const boards = job.boards ? rollbackSnapshot(job.boards) : undefined;
      const interactions = rollbackSnapshot(job.interactions);
      const operations = rollbackSnapshot(job.operations);
      const shellPolicy = rollbackSnapshot(job.shellPolicy);
      this.db.afterRollback(() => {
        Object.assign(job, fields, {
          interactions: restoreRollback(interactions),
          operations: restoreRollback(operations),
          shellPolicy: restoreRollback(shellPolicy),
        });
        if (boards) job.boards = restoreRollback(boards) as Job['boards'];
        else delete job.boards;
        Object.assign(run, runFields);
        for (const [s, prev] of states) Object.assign(s, prev);
      });
      return fn(session);
    });
  }
  control(id: string, expected: number, action: 'pause' | 'resume' | 'cancel', reason?: string) {
    if (action !== 'cancel' && !this.runLeases.has(id) && !this.recovering) {
      const job = this.live.get(id)?.job ?? this.load(id);
      if (!terminal(job.run.status) && this.projects.classifyWorkspace(job.workspaceId).kind !== 'legacy')
        throw new Conflict('PROJECT_RECOVERY_PENDING');
    }
    return controlCommand(
      id,
      expected,
      action,
      {
        change: (runId, fn) => this.change(runId, fn),
        afterCommit: (fn) => this.db.afterCommit(fn),
        schedule: (runId) => this.schedule(runId),
      },
      action === 'pause' && reason !== undefined ? reason : undefined,
      (job) => {
        if (this.requiredSkillDisabled(job)) throw Error('SKILL_DISABLED');
        for (const blocker of pauseReasons(job.run)) {
          if (systemPauseReason(blocker) && !blocker.startsWith('MODEL_UNAVAILABLE MODEL_UNAVAILABLE ') &&
              !this.blockerResolved(job, blocker))
            throw Error(blocker.split(' ')[0]);
          if (blocker === 'BACKGROUND_EXIT_UNKNOWN' && Object.values(job.operations).some(
            (op) => op.kind === 'shell' && op.intent.background && op.status === 'unknown',
          )) throw Error('BACKGROUND_EXIT_UNKNOWN');
        }
      },
    );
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
  /**
   * 系统暂停的解除由运行服务复核，不依赖手动继续。只在已核实的阻塞原因全部解除后推进原根运行；
   * 处于终止流程或已进入终态的运行不因迟到通知重新唤醒。
   */
  private recheckSystemPauses(workspaceId?: string) {
    if (this.stopping) return;
    for (const { job } of [...this.live.values()]) {
      if (terminal(job.run.status) || job.run.status === 'cancelling') continue;
      if (workspaceId && job.workspaceId !== workspaceId) continue;
      if (!systemPauseReason(job.run.reason)) continue;
      if (!this.systemPauseResolved(job)) continue;
      if (job.run.status === 'paused') {
        try {
          this.control(job.run.id, job.version, 'resume');
        } catch {
          // 并发控制或终态竞争已改变状态，交给下一次核对。
        }
      } else if (job.run.status === 'pausing') {
        // 进入暂停过程中条件已恢复时，暂停完成后的复查会重新调度。
      }
    }
  }
  private systemPauseResolved(job: Job): boolean {
    const reasons = pauseReasons(job.run);
    return !job.run.manualHold && !job.run.failures?.some(x => x.status === 'pending') && reasons.length > 0 &&
      reasons.every((reason) => this.blockerResolved(job, reason));
  }

  private blockerResolved(job: Job, reason: string): boolean {
    if (requiredSkillPause(reason)) return !this.requiredSkillDisabled(job);
    if (reason.startsWith('MODEL_UNAVAILABLE')) {
      const [, code, id] = reason.split(' ');
      return this.modelPauseResolved(job, code ?? '', id ?? '');
    }
    return false;
  }
  private modelPauseResolved(job: Job, code: string, id: string): boolean {
    const snapshotProvider = (providerId: string) =>
      job.catalog.providers.find((row) => row.id === providerId)?.value;
    const currentProvider = (providerId: string) => {
      const row = this.db.resource<Provider>('providers', providerId);
      return row && !row.deleted ? row.value : undefined;
    };
    if (code === 'MISSING_CREDENTIAL') {
      const snapshot = snapshotProvider(id);
      const current = currentProvider(id);
      if (!snapshot || !current || current.baseURL !== snapshot.baseURL || current.protocol !== snapshot.protocol)
        return false;
      if (this.library.credential(id, snapshot) !== undefined) return true;
      const availableAtStart = (snapshot as { available?: unknown }).available === true;
      return !!this.options.client && !availableAtStart;
    }
    if (code === 'PROVIDER_REVOKED') {
      const snapshot = snapshotProvider(id);
      const current = currentProvider(id);
      return !!snapshot && !!current && current.baseURL === snapshot.baseURL && current.protocol === snapshot.protocol;
    }
    if (code === 'PROVIDER_NOT_FOUND') return !!currentProvider(id);
    if (code === 'MODEL_NOT_FOUND') {
      const model = this.db.resource<{ providerId?: string }>('models', id);
      if (!model || model.deleted) return false;
      return !!currentProvider(String(model.value.providerId ?? ''));
    }
    return false;
  }

  private requiredSkillDisabled(job: Job) {
    return this.disabledRequiredSkills(job).length > 0;
  }
  /** 按当前能力状态核对：先解除已恢复的系统暂停，再暂停新近失效的活动运行。 */
  private pauseAffectedRuns(workspaceId: string) {
    this.recheckSystemPauses(workspaceId);
    for (const { job } of [...this.live.values()]) {
      if (job.workspaceId !== workspaceId || terminal(job.run.status)) continue;
      if (['pausing', 'paused', 'cancelling'].includes(job.run.status)) continue;
      const disabled = this.disabledRequiredSkills(job);
      if (!disabled.length) continue;
      try {
        this.control(job.run.id, job.version, 'pause', 'SKILL_DISABLED ' + disabled.join(', '));
      } catch {
        // A concurrent control or terminal transition already settled the run.
      }
    }
  }
  private disabledRequiredSkills(job: Job): string[] {
    const names = new Set<string>();
    let workspace;
    try {
      workspace = this.library.current('workspaces', job.workspaceId).value;
    } catch {
      return [];
    }
    const disabled = new Set(
      (workspace.disabledSkills ?? []).map((entry) => entry.source + '/' + entry.id),
    );
    if (!disabled.size) return [];
    for (const agent of Object.values(job.agents)) {
      const state = agent.capabilities as
        | { skills?: { bound?: { source: string; id: string; required?: boolean }[] } }
        | undefined;
      for (const skill of state?.skills?.bound ?? [])
        if (skill.required === true && disabled.has(skill.source + '/' + skill.id))
          names.add(skill.source + '/' + skill.id);
    }
    const visit = (graph: unknown): void => {
      if (!graph || typeof graph !== 'object') return;
      for (const raw of (graph as { nodes?: unknown[] }).nodes ?? []) {
        const node = raw as { type?: unknown; config?: Record<string, unknown> };
        if (node?.type === 'agent') {
          try {
            const def = node.config?.template
              ? definition(job.catalog, node.config)
              : (node.config?.definition as AgentDefinition | undefined);
            for (const skill of def?.skills ?? [])
              if (skill.required === true && disabled.has(skill.source + '/' + skill.id))
                names.add(skill.source + '/' + skill.id);
          } catch {
            // Unresolvable templates are reported by the normal execution path.
          }
        }
        if ((node?.type === 'subgraph' || node?.config?.kind === 'composite') && node.config?.graph) visit(node.config.graph);
      }
    };
    visit(job.workflow?.graph);
    visit(job.run.root.graph);
    return [...names];
  }
  setShellPolicy(id: string, expected: number, mode: ShellPolicy) {
    return setShellPolicyCommand(id, expected, mode, {
      change: (runId, fn) => this.change(runId, fn),
      persist: (job, event) => this.persist(job, event),
    });
  }
  /** 用户向当前运行团队发送消息。只代表收件箱接受；领取仍由成员调用完成。 */
  message(
    id: string,
    expected: number,
    input: {
      teamId?: unknown;
      to?: unknown;
      body?: unknown;
      wake?: unknown;
      task?: unknown;
      replyTo?: unknown;
    },
    key?: string,
  ) {
    return this.change(id, ({ job, engine }) => {
      if (job.version !== expected) throw new Conflict('VERSION_CONFLICT', job.version);
      if (terminal(job.run.status) || job.run.status === 'cancelling') throw Error('RUN_TERMINAL');
      const teamId = typeof input.teamId === 'string' ? input.teamId : '';
      const to = typeof input.to === 'string' ? input.to : '';
      const body = typeof input.body === 'string' ? input.body : '';
      if (!teamId || !to || !body.trim()) throw Error('INVALID_MESSAGE');
      const board = (job.boards ?? []).find((b) => b.teams.some((t) => t.id === teamId));
      if (!board) throw Error('TEAM_INACTIVE');
      const wake = input.wake !== false;
      const message = userMessage(
        board,
        teamId,
        to,
        body,
        key || randomUUID(),
        wake,
        typeof input.replyTo === 'string' ? input.replyTo : undefined,
        typeof input.task === 'string' ? input.task : undefined,
      );
      const woke = this.wakeTeamForMessage(job, engine, board.frame, board.owner, wake);
      this.persist(job, 'team.message');
      this.db.afterCommit(() => this.schedule(id));
      return this.filter.clean({
        id: message.id,
        sequence: message.sequence,
        from: message.from,
        to: message.to,
        body: message.body,
        wake: message.wake,
        accepted: true,
        woke,
        ...(message.kind ? { kind: message.kind } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      });
    });
  }
  /** 团队节点因“等待消息/额度不足”暂停时，用户消息可解除该暂停等待，交给调度器重新判断。 */
  private wakeTeamForMessage(
    job: Job,
    engine: Session['engine'],
    frameId: string,
    owner: string,
    wake: boolean,
  ) {
    if (!wake) return false;
    const frame = [...frames(job.run.root)].find((f) => f.id === frameId);
    const slot = frame?.slots[owner];
    if (!slot || slot.status !== 'waiting') return false;
    for (const id of slot.waits ?? []) {
      const item = job.interactions[id] as Interaction | undefined;
      if (item?.status === 'Pending' && item.kind === 'team_stalled') {
        invalidate(item, true);
        return engine.wake(job.run, id);
      }
    }
    return false;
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
      liveDelete: (runId) => {
        this.live.delete(runId);
        this.scheduleArchive(runId);
      },
      change: (runId, fn) => this.change(runId, fn),
      persist: (job, event) => this.persist(job, event),
    });
  }
  remove(id: string, expected: number) {
    const job = this.load(id);
    const deletable =
      terminal(job.run.status) &&
      !job.cleanup?.length &&
      !Object.values(job.operations).some((operation) => operation.status === 'unknown');
    if (!deletable) throw new Conflict('RUN_ACTIVE');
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
    await Promise.allSettled(this.starting);
    await Promise.all([...this.live.values()].map(({ rt }) => rt.stopProcesses()));
    await Promise.all([...this.active.values()]);
    for (const { rt } of this.live.values()) await rt.close(false);
    try {
      const terminals = await this.terminals.closeAll();
      if (terminals.failed.length)
        this.options.log?.('terminal.cleanup_failed', { count: terminals.failed.length });
    } catch {
      // 终端清理失败不阻断服务关闭；残留项已由 closeAll 汇总，关闭流程继续释放数据库。
      this.options.log?.('terminal.cleanup_failed', { count: 1 });
    }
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
