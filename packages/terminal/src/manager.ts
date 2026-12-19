import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { terminalError } from './errors';
import {
  createTerminalSpawner,
  defaultShell,
  terminalEnv,
  type ShellSpec,
  type TerminalChild,
  type TerminalExitInfo,
  type TerminalSpawner,
} from './host';
import type {
  TerminalCleanupFailure,
  TerminalCloseResult,
  TerminalClosedEvent,
  TerminalEvent,
  TerminalExit,
  TerminalExitEvent,
  TerminalGap,
  TerminalInputRequest,
  TerminalInputResult,
  TerminalOutputEvent,
  TerminalProjectCloseResult,
  TerminalResizeResult,
  TerminalShutdownResult,
  TerminalStatus,
  TerminalStreamEvent,
  TerminalSummary,
} from './types';

export type TerminalManagerOptions = {
  /** 把工程 ID 解析为已授权目录；无效工程应抛出带稳定错误码的错误。 */
  resolveProject: (projectId: string) => { path: string };
  spawn?: TerminalSpawner;
  shell?: (source?: NodeJS.ProcessEnv) => ShellSpec;
  env?: (shell: ShellSpec) => Record<string, string>;
  /** 每个会话保留的输出回滚区字节上限。 */
  maxBufferBytes?: number;
  /** 每个工程同时保留的会话数上限（含已退出但尚未关闭的会话）。 */
  maxSessionsPerProject?: number;
  /** 关闭会话时等待进程树结束的时限。 */
  killGraceMs?: number;
  now?: () => number;
};

type Session = {
  id: string;
  projectId: string;
  owner: string;
  title: string;
  shell: string;
  kind: 'pty' | 'pipe';
  cols: number;
  rows: number;
  createdAt: number;
  status: TerminalStatus;
  exit?: TerminalExit;
  child: TerminalChild;
  events: TerminalEvent[];
  bytes: number;
  nextSeq: number;
  /** 最近一次因回滚区溢出而丢弃的事件序号（0 表示从未丢弃）。 */
  droppedThrough: number;
  lastInputSeq: number;
  subscribers: Set<(event: TerminalStreamEvent) => void>;
  waiters: Set<() => void>;
  closing: boolean;
};

export type TerminalWatch = {
  gap?: TerminalGap;
  replay: TerminalEvent[];
  /** 会话已结束：调用方回放后结束流；若回放不含 exit 则补发 closed。 */
  exited: boolean;
  processEnded?: boolean;
  detach(): void;
};

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_DIMENSION = 1000;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_CHUNK_CHARS = 16 * 1024;
const DEFAULT_BUFFER_BYTES = 256 * 1024;
const DEFAULT_MAX_SESSIONS = 12;
const DEFAULT_KILL_GRACE_MS = 2000;

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    // 清理等待必须保持事件循环存活，否则关闭流程会在计时器触发前被 Node 退出。
    setTimeout(resolve, ms);
  });
}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

function eventBytes(event: TerminalEvent): number {
  if (event.type === 'output') return Buffer.byteLength(event.data, 'utf8');
  return 16;
}

function dimensions(value: unknown, fallback: number, field: 'cols' | 'rows'): number {
  if (value === undefined || value === null) {
    if (Number.isNaN(fallback)) {
      throw terminalError(
        'INVALID_TERMINAL_SIZE',
        400,
        field + ' 必须为 1-' + MAX_DIMENSION + ' 的整数',
      );
    }
    return fallback;
  }
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_DIMENSION
  ) {
    throw terminalError(
      'INVALID_TERMINAL_SIZE',
      400,
      field + ' 必须为 1-' + MAX_DIMENSION + ' 的整数',
    );
  }
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 每个服务进程内的终端会话管理器。会话只保存在内存，不写入运行快照、轨迹、日志或审批记录；
 * 服务重启后旧会话自然消失，不会伪装为在线。
 */
export class TerminalManager {
  private readonly sessions = new Map<string, Session>();
  private readonly labels = new Map<string, number>();
  private readonly closedProjects = new Set<string>();
  private readonly resolveProject: (projectId: string) => { path: string };
  private readonly spawn: TerminalSpawner;
  private readonly shell: (source?: NodeJS.ProcessEnv) => ShellSpec;
  private readonly env: (shell: ShellSpec) => Record<string, string>;
  private readonly maxBufferBytes: number;
  private readonly maxSessionsPerProject: number;
  private readonly killGraceMs: number;
  private readonly now: () => number;
  private stopping = false;

  constructor(options: TerminalManagerOptions) {
    if (!options || typeof options.resolveProject !== 'function')
      throw Error('INVALID_TERMINAL_OPTIONS');
    this.resolveProject = options.resolveProject;
    this.spawn = options.spawn ?? createTerminalSpawner();
    this.shell = options.shell ?? defaultShell;
    this.env = options.env ?? ((shell) => terminalEnv(shell));
    this.maxBufferBytes =
      typeof options.maxBufferBytes === 'number' && Number.isFinite(options.maxBufferBytes)
        ? Math.max(8, Math.floor(options.maxBufferBytes))
        : DEFAULT_BUFFER_BYTES;
    this.maxSessionsPerProject =
      typeof options.maxSessionsPerProject === 'number' &&
      Number.isSafeInteger(options.maxSessionsPerProject) &&
      options.maxSessionsPerProject > 0
        ? options.maxSessionsPerProject
        : DEFAULT_MAX_SESSIONS;
    this.killGraceMs =
      typeof options.killGraceMs === 'number' && Number.isFinite(options.killGraceMs)
        ? Math.max(0, Math.floor(options.killGraceMs))
        : DEFAULT_KILL_GRACE_MS;
    this.now = options.now ?? Date.now;
  }

  /** 校验工程目录仍然存在；每次终端操作都会调用，避免把请求带到已失效目录。 */
  private projectPath(projectId: string): string {
    if (typeof projectId !== 'string' || !projectId) throw terminalError('PROJECT_NOT_FOUND', 404);
    const resolved = this.resolveProject(projectId);
    if (!resolved || typeof resolved.path !== 'string' || !resolved.path)
      throw terminalError('PROJECT_NOT_FOUND', 404);
    let directory = false;
    try {
      directory = statSync(resolved.path).isDirectory();
    } catch {
      directory = false;
    }
    if (!directory) throw terminalError('PROJECT_DIRECTORY_INVALID', 404, '工程目录不可用');
    return resolved.path;
  }

  private require(projectId: string, owner: string, id: string): Session {
    this.projectPath(projectId);
    const session = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!session || session.projectId !== projectId || session.owner !== owner)
      throw terminalError('TERMINAL_NOT_FOUND', 404);
    return session;
  }

  private summary(session: Session): TerminalSummary {
    return {
      id: session.id,
      projectId: session.projectId,
      title: session.title,
      shell: session.shell,
      status: session.status,
      cols: session.cols,
      rows: session.rows,
      createdAt: session.createdAt,
      host: session.kind === 'pty' ? 'pty' : 'shell',
      ...(session.exit
        ? {
            exit: {
              code: session.exit.code,
              ...(session.exit.signal ? { signal: session.exit.signal } : {}),
              at: session.exit.at,
            },
          }
        : {}),
    };
  }

  list(projectId: string, owner: string): TerminalSummary[] {
    this.projectPath(projectId);
    return [...this.sessions.values()]
      .filter((session) => session.projectId === projectId && session.owner === owner)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((session) => this.summary(session));
  }

  get(projectId: string, owner: string, id: string): TerminalSummary {
    return this.summary(this.require(projectId, owner, id));
  }

  async create(
    projectId: string,
    owner: string,
    size: { cols?: unknown; rows?: unknown } = {},
  ): Promise<TerminalSummary> {
    if (typeof owner !== 'string' || !owner) throw terminalError('SESSION_REQUIRED', 403);
    if (this.stopping) throw terminalError('TERMINAL_HOST_STOPPING', 503, '宿主正在停止');
    const path = this.projectPath(projectId);
    if (this.closedProjects.has(projectId))
      throw terminalError('PROJECT_CLOSED', 409, '工程已关闭，不能新建终端');
    const cols = dimensions(size.cols, DEFAULT_COLS, 'cols');
    const rows = dimensions(size.rows, DEFAULT_ROWS, 'rows');
    const existing = [...this.sessions.values()].filter((entry) => entry.projectId === projectId);
    if (existing.length >= this.maxSessionsPerProject)
      throw terminalError('TERMINAL_LIMIT_REACHED', 409, '工程终端数量已达上限');

    let shell: ShellSpec;
    try {
      shell = this.shell();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && code.startsWith('TERMINAL_')) throw error;
      throw terminalError('TERMINAL_INTERPRETER_UNAVAILABLE', 503, messageOf(error));
    }
    if (!shell || typeof shell.file !== 'string' || !shell.file)
      throw terminalError('TERMINAL_INTERPRETER_UNAVAILABLE', 503, '未找到可用的 shell 解释器');
    const env = this.env(shell);
    let child: TerminalChild;
    try {
      child = await this.spawn({
        file: shell.file,
        args: [...(shell.args ?? [])],
        cwd: path,
        env,
        cols,
        rows,
      });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && code.startsWith('TERMINAL_'))
        throw error as Error & { status?: number };
      throw terminalError('TERMINAL_SPAWN_FAILED', 500, messageOf(error));
    }
    const ordinal = (this.labels.get(projectId) ?? 0) + 1;
    this.labels.set(projectId, ordinal);
    const session: Session = {
      id: randomUUID(),
      projectId,
      owner,
      title: shell.name + ' ' + ordinal,
      shell: shell.name,
      kind: child.kind,
      cols,
      rows,
      createdAt: this.now(),
      status: 'running',
      child,
      events: [],
      bytes: 0,
      nextSeq: 1,
      droppedThrough: 0,
      lastInputSeq: 0,
      subscribers: new Set(),
      waiters: new Set(),
      closing: false,
    };
    this.sessions.set(session.id, session);
    // 先注册数据监听，再注册退出监听；ChildEvents 会缓存注册前到达的首屏输出。
    child.onData((data) => this.pushOutput(session, data));
    child.onExit((info) => this.handleExit(session, info));
    return this.summary(session);
  }

  input(projectId: string, owner: string, id: string, request: TerminalInputRequest): TerminalInputResult {
    const session = this.require(projectId, owner, id);
    if (session.status === 'exited') throw terminalError('TERMINAL_EXITED', 409, '终端进程已结束');
    const data = request?.data;
    if (typeof data !== 'string')
      throw terminalError('INVALID_TERMINAL_INPUT', 400, 'data 必须为字符串');
    if (Buffer.byteLength(data, 'utf8') > MAX_INPUT_BYTES)
      throw terminalError('INVALID_TERMINAL_INPUT', 400, '单次输入超过上限');
    let seq: number | undefined;
    if (request.seq !== undefined && request.seq !== null) {
      if (typeof request.seq !== 'number' || !Number.isSafeInteger(request.seq) || request.seq < 1)
        throw terminalError('INVALID_TERMINAL_INPUT', 400, 'seq 必须为正整数');
      seq = request.seq;
      // 同一序号重复到达说明请求被重试：按已送达处理，不再次写入 PTY。
      if (seq <= session.lastInputSeq)
        return { id: session.id, accepted: true, seq: session.lastInputSeq, duplicate: true };
      session.lastInputSeq = seq;
    }
    try {
      session.child.write(data);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && code.startsWith('TERMINAL_'))
        throw error as Error & { status?: number };
      throw terminalError('TERMINAL_INPUT_FAILED', 500, messageOf(error));
    }
    return { id: session.id, accepted: true, ...(seq !== undefined ? { seq } : {}) };
  }

  resize(
    projectId: string,
    owner: string,
    id: string,
    size: { cols?: unknown; rows?: unknown },
  ): TerminalResizeResult {
    const session = this.require(projectId, owner, id);
    if (session.status === 'exited') throw terminalError('TERMINAL_EXITED', 409, '终端进程已结束');
    const cols = dimensions(size?.cols, Number.NaN, 'cols');
    const rows = dimensions(size?.rows, Number.NaN, 'rows');
    try {
      session.child.resize(cols, rows);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && code.startsWith('TERMINAL_'))
        throw error as Error & { status?: number };
      throw terminalError('TERMINAL_RESIZE_FAILED', 500, messageOf(error));
    }
    session.cols = cols;
    session.rows = rows;
    return { id: session.id, cols, rows };
  }

  /**
   * 订阅指定序号之后的事件。返回回放片段和缺口说明，并同步注册后续事件监听；
   * 调用方写完回放后应关闭流或等待新事件。
   */
  watch(
    projectId: string,
    owner: string,
    id: string,
    after: number,
    onEvent: (event: TerminalStreamEvent) => void,
  ): TerminalWatch {
    const session = this.require(projectId, owner, id);
    if (!Number.isSafeInteger(after) || after < 0)
      throw terminalError('INVALID_NUMBER', 400, 'after 必须为非负整数');
    const highWater = session.nextSeq - 1;
    if (after > highWater) {
      return {
        gap: {
          type: 'gap',
          reason: 'ahead',
          requested: after,
          from: session.droppedThrough + 1,
          to: highWater,
        },
        replay: [],
        exited: session.status === 'exited',
        ...(session.status === 'exited' ? { processEnded: true } : {}),
        detach: () => {},
      };
    }
    const gap: TerminalGap | undefined =
      after < session.droppedThrough
        ? {
            type: 'gap',
            reason: 'truncated',
            requested: after,
            from: session.droppedThrough + 1,
            to: highWater,
          }
        : undefined;
    const replay = session.events.filter((event) => event.seq > after);
    if (session.status === 'exited') {
      return {
        ...(gap ? { gap } : {}),
        replay,
        exited: true,
        processEnded: true,
        detach: () => {},
      };
    }
    session.subscribers.add(onEvent);
    return {
      ...(gap ? { gap } : {}),
      replay,
      exited: false,
      detach: () => {
        session.subscribers.delete(onEvent);
      },
    };
  }

  async close(projectId: string, owner: string, id: string): Promise<TerminalCloseResult> {
    const session = this.require(projectId, owner, id);
    return this.closeSession(session);
  }

  /** 工程关闭：停止接受该工程的新会话，终止全部会话并报告未完成清理。 */
  async closeProject(projectId: string): Promise<TerminalProjectCloseResult> {
    if (typeof projectId === 'string' && projectId) this.closedProjects.add(projectId);
    const targets = [...this.sessions.values()].filter((session) => session.projectId === projectId);
    const results = await Promise.all(targets.map((session) => this.closeSession(session)));
    const closed: string[] = [];
    const failed: { id: string; code: string; message: string }[] = [];
    for (const result of results) {
      if (result.processEnded) closed.push(result.id);
      else
        failed.push({
          id: result.id,
          code: result.cleanup?.code ?? 'TERMINAL_CLEANUP_INCOMPLETE',
          message: result.cleanup?.message ?? '终端进程未完全结束',
        });
      if (result.processEnded) {
        // 结束成功的会话同样属于已关闭集合；调用方按 closed+failed 判断回收范围。
      }
    }
    return { projectId, closed: [...closed, ...failed.map((entry) => entry.id)], failed };
  }

  /** 工程重新打开（取得编辑会话）后允许再次创建终端。 */
  openProject(projectId: string): void {
    if (typeof projectId === 'string') this.closedProjects.delete(projectId);
  }

  /** 服务停止：终止全部会话；返回未完成清理的残留项。调用方不得把残留当作已回收。 */
  async closeAll(): Promise<TerminalShutdownResult> {
    this.stopping = true;
    const targets = [...this.sessions.values()];
    const results = await Promise.all(targets.map((session) => this.closeSession(session)));
    const closed: string[] = [];
    const failed: { id: string; code: string; message: string }[] = [];
    for (const result of results) {
      closed.push(result.id);
      if (!result.processEnded)
        failed.push({
          id: result.id,
          code: result.cleanup?.code ?? 'TERMINAL_CLEANUP_INCOMPLETE',
          message: result.cleanup?.message ?? '终端进程未完全结束',
        });
    }
    return { closed, failed };
  }

  private pushOutput(session: Session, data: string): void {
    if (session.closing || session.status === 'exited' || !data) return;
    for (let start = 0; start < data.length; ) {
      let end = Math.min(data.length, start + MAX_OUTPUT_CHUNK_CHARS);
      if (end < data.length && isHighSurrogate(data.charCodeAt(end - 1))) end -= 1;
      if (end <= start) end = Math.min(data.length, start + MAX_OUTPUT_CHUNK_CHARS);
      const event: TerminalOutputEvent = {
        seq: session.nextSeq++,
        type: 'output',
        data: data.slice(start, end),
      };
      this.record(session, event);
      this.broadcast(session, event);
      start = end;
    }
  }

  private record(session: Session, event: TerminalEvent): void {
    session.events.push(event);
    session.bytes += eventBytes(event);
    while (session.bytes > this.maxBufferBytes && session.events.length > 1) {
      const dropped = session.events.shift()!;
      session.bytes -= eventBytes(dropped);
      session.droppedThrough = dropped.seq;
    }
  }

  private broadcast(session: Session, event: TerminalStreamEvent): void {
    for (const listener of [...session.subscribers]) {
      try {
        listener(event);
      } catch {
        session.subscribers.delete(listener);
      }
    }
  }

  private handleExit(session: Session, info: TerminalExitInfo): void {
    if (session.status === 'exited') return;
    session.status = 'exited';
    const at = this.now();
    const code = Number.isSafeInteger(info.exitCode) ? info.exitCode : 0;
    session.exit = {
      code,
      ...(typeof info.signal === 'number' && info.signal > 0 ? { signal: info.signal } : {}),
      at,
    };
    const event: TerminalExitEvent = {
      seq: session.nextSeq++,
      type: 'exit',
      code,
      ...(session.exit.signal ? { signal: session.exit.signal } : {}),
    };
    this.record(session, event);
    this.broadcast(session, event);
    // 退出后不再有事件；通知订阅方收尾并唤醒等待清理的调用方。
    session.subscribers.clear();
    for (const wake of [...session.waiters]) wake();
    session.waiters.clear();
  }

  private async closeSession(session: Session): Promise<TerminalCloseResult> {
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    session.closing = true;
    const remainingSafe = () => {
      try {
        return session.child.remaining();
      } catch {
        return [session.child.pid];
      }
    };
    if (session.status === 'exited' && remainingSafe().length === 0) {
      session.child.dispose();
      session.subscribers.clear();
      return { id: session.id, closed: true, processEnded: true };
    }
    let killError: string | undefined;
    try {
      session.child.kill('SIGHUP');
    } catch (error) {
      killError = messageOf(error);
    }
    const clean = () => session.status === 'exited' && remainingSafe().length === 0;
    const deadline = Date.now() + this.killGraceMs;
    while (!clean() && Date.now() < deadline) await delay(20);
    if (clean()) {
      session.child.dispose();
      session.subscribers.clear();
      return { id: session.id, closed: true, processEnded: true };
    }
    const remaining = remainingSafe();
    const message =
      killError ??
      (session.status === 'exited' ? '仍有受管进程未结束' : '终端进程未在时限内结束');
    const failure: TerminalCleanupFailure = {
      code: 'TERMINAL_CLEANUP_INCOMPLETE',
      message,
      remaining,
    };
    const event: TerminalClosedEvent = {
      type: 'closed',
      id: session.id,
      processEnded: false,
    };
    this.broadcast(session, event);
    session.subscribers.clear();
    session.child.dispose();
    for (const wake of [...session.waiters]) wake();
    session.waiters.clear();
    return { id: session.id, closed: true, processEnded: false, cleanup: failure };
  }
}
