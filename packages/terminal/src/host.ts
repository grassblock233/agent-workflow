import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, delimiter } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { terminalError } from './errors';

/** 启动终端解释器所需的最小规格；目录来自已授权工程，环境由宿主白名单生成。 */
export type TerminalSpawnSpec = {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
};

export type TerminalExitInfo = { exitCode: number; signal?: number };

export type ShellSpec = { file: string; args: string[]; name: string };

/**
 * 宿主进程适配层。测试可注入假实现，默认实现优先使用 node-pty，
 * 原生模块不可用时退化为持久 shell 进程。
 */
export type TerminalChild = {
  readonly pid: number;
  readonly kind: 'pty' | 'pipe';
  readonly exited: boolean;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** 请求结束终端会话及其受管进程；可抛错表示信号未能送达。 */
  kill(signal?: string): void;
  /** 当前仍然存活的受管进程号，用于确认清理是否完成。 */
  remaining(): number[];
  dispose(): void;
  onData(listener: (data: string) => void): () => void;
  onExit(listener: (info: TerminalExitInfo) => void): () => void;
};

export type TerminalSpawner = (spec: TerminalSpawnSpec) => TerminalChild | Promise<TerminalChild>;

const POSIX_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SHELL',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_DIRS',
  'TERM_PROGRAM',
];

const WIN_ENV = [
  'PATH',
  'HOME',
  'USER',
  'USERPROFILE',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'SYSTEMDRIVE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'TEMP',
  'TMP',
  'LANG',
];

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    return process.platform === 'win32' || (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** 选择用户 shell：优先 `$SHELL`，否则常见 POSIX shell；启动前验证可执行。 */
export function defaultShell(source: NodeJS.ProcessEnv = process.env): ShellSpec {
  if (process.platform === 'win32') {
    const file = source.ComSpec || source.COMSPEC || 'cmd.exe';
    const name = basename(file).replace(/\.exe$/i, '') || 'cmd';
    return { file, args: [], name };
  }
  const candidates = [
    source.SHELL,
    '/bin/bash',
    '/bin/zsh',
    '/bin/sh',
    '/usr/bin/bash',
    '/usr/bin/zsh',
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  for (const file of candidates) {
    if (isExecutableFile(file)) return { file, args: [], name: basename(file) };
  }
  throw terminalError('TERMINAL_INTERPRETER_UNAVAILABLE', 503, '未找到可用的 shell 解释器');
}

/**
 * 只向终端进程传递运行交互 shell 所需的系统变量；凭据、WEAVE_* 与会话 Cookie 不进入终端。
 */
export function terminalEnv(
  shell: ShellSpec,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const allow = process.platform === 'win32' ? WIN_ENV : POSIX_ENV;
  const env: Record<string, string> = {};
  for (const key of allow) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.SHELL = shell.file;
  if (process.platform === 'win32') {
    const path = env.PATH ?? env.Path ?? '';
    if (path) {
      env.PATH = path;
      delete env.Path;
    }
  }
  return env;
}

/** 将分片输出按 UTF-8 增量解码，避免多字节字符被切在缓冲区边界。 */
export class IncrementalDecoder {
  private readonly decoder = new StringDecoder('utf8');

  push(chunk: Buffer | Uint8Array | string): string {
    if (typeof chunk === 'string') return chunk;
    return this.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  flush(): string {
    return this.decoder.end();
  }
}

/** 监听器注册前到达的数据/退出事件先缓存，避免子进程瞬时退出时丢失首屏输出。 */
class ChildEvents {
  private pending: string[] = [];
  private exitInfo?: TerminalExitInfo;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(info: TerminalExitInfo) => void>();

  emitData(data: string): void {
    if (!data) return;
    if (!this.dataListeners.size) {
      this.pending.push(data);
      return;
    }
    for (const listener of [...this.dataListeners]) {
      try {
        listener(data);
      } catch {
        // 单个监听器失败不能阻断其他订阅者。
      }
    }
  }

  emitExit(info: TerminalExitInfo): void {
    this.exitInfo = info;
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch {
        // 同上。
      }
    }
  }

  onData(listener: (data: string) => void): () => void {
    for (const data of this.pending.splice(0)) {
      try {
        listener(data);
      } catch {
        // 忽略单个监听器异常。
      }
    }
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (info: TerminalExitInfo) => void): () => void {
    if (this.exitInfo) {
      try {
        listener(this.exitInfo);
      } catch {
        // 忽略单个监听器异常。
      }
      return () => {};
    }
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }
}

type ProcessRow = { pid: number; ppid: number; pgrp: number; session: number };

function readProcTable(): ProcessRow[] {
  try {
    const rows: ProcessRow[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync('/proc/' + name + '/stat', 'utf8');
        const close = stat.lastIndexOf(')');
        if (close < 0) continue;
        const fields = stat.slice(close + 2).split(' ');
        const ppid = Number(fields[1]);
        const pgrp = Number(fields[2]);
        const session = Number(fields[3]);
        if (![ppid, pgrp, session].every(Number.isFinite)) continue;
        rows.push({ pid: Number(name), ppid, pgrp, session });
      } catch {
        // 进程在扫描期间退出，跳过。
      }
    }
    return rows;
  } catch {
    // 非 Linux 宿主回退到 ps。
  }
  try {
    const text = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const rows: ProcessRow[] = [];
    for (const line of text.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      rows.push({ pid, ppid: Number(match[2]), pgrp: Number(match[3]), session: pid });
    }
    return rows;
  } catch {
    return [];
  }
}

/** 终端子进程通常由 `forkpty`/`setsid` 成为会话首进程；按会话、进程组和父子关系收集受管进程。 */
function processTree(rootPid: number): number[] {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return [];
  if (process.platform === 'win32') return [rootPid];
  const table = readProcTable();
  if (!table.length) return [rootPid];
  const members = new Map<number, ProcessRow>();
  for (const row of table) {
    if (
      row.pid === rootPid ||
      row.ppid === rootPid ||
      row.pgrp === rootPid ||
      row.session === rootPid
    )
      members.set(row.pid, row);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of table) {
      if (members.has(row.pid)) continue;
      if (members.has(row.ppid)) {
        members.set(row.pid, row);
        grew = true;
      }
    }
  }
  return [...members.keys()];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

function signalNumber(signal: string): NodeJS.Signals | undefined {
  const candidate = signal.toUpperCase();
  if (candidate in osConstants.signals) return candidate as NodeJS.Signals;
  return undefined;
}

function signalTargets(
  pid: number,
  targets: number[],
  signal: string,
): { errors: string[]; delivered: number } {
  if (process.platform === 'win32') {
    // Windows 没有 POSIX 信号；`pty.kill` 与 taskkill 负责树清理。
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        timeout: 5000,
        stdio: 'ignore',
      });
    } catch {
      // 进程可能已退出；由 remaining() 与退出事件判断。
    }
    return { errors: [], delivered: 1 };
  }
  const name = signalNumber(signal) ?? 'SIGHUP';
  const errors: string[] = [];
  let delivered = 0;
  for (const target of targets) {
    try {
      process.kill(target, name);
      delivered += 1;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'ESRCH') errors.push(name + ' ' + target + ': ' + (code ?? String(error)));
    }
  }
  return { errors, delivered };
}

const ESCALATION_TERM_MS = 250;
const ESCALATION_KILL_MS = 800;

/** 共享的进程树终止与升级逻辑：先请求信号，再 TERM，最后 KILL 残留成员。 */
class TreeTerminator {
  private targets = new Set<number>();
  private timers: NodeJS.Timeout[] = [];
  private terminated = false;
  private readonly rootPid: number;

  constructor(rootPid: number) {
    this.rootPid = rootPid;
  }

  kill(signal = 'SIGHUP'): void {
    const targets = new Set<number>([...this.targets, ...processTree(this.rootPid)]);
    this.targets = targets;
    const live = [...targets].filter(alive);
    const result = signalTargets(this.rootPid, live, signal);
    if (result.errors.length) {
      throw terminalError('TERMINAL_SIGNAL_FAILED', 500, result.errors.join('; '));
    }
    if (!this.timers.length) {
      this.timers.push(
        setTimeout(() => {
          const remaining = [...this.targets].filter(alive);
          if (remaining.length) {
            try {
              signalTargets(this.rootPid, remaining, 'SIGTERM');
            } catch {
              // 升级清理失败由 remaining() 体现。
            }
          }
        }, ESCALATION_TERM_MS),
        setTimeout(() => {
          const remaining = [...this.targets].filter(alive);
          if (remaining.length) {
            try {
              signalTargets(this.rootPid, remaining, 'SIGKILL');
            } catch {
              // 同上。
            }
          }
          this.targets.clear();
          this.terminated = true;
        }, ESCALATION_KILL_MS),
      );
      for (const timer of this.timers) timer.unref?.();
    }
  }

  remaining(): number[] {
    const found = new Set<number>(processTree(this.rootPid));
    for (const pid of this.targets) if (alive(pid)) found.add(pid);
    return [...found].filter(alive).sort((a, b) => a - b);
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    this.targets.clear();
  }

  get finished(): boolean {
    return this.terminated;
  }
}

function createPtyChild(pty: { spawn: Function }, spec: TerminalSpawnSpec): TerminalChild {
  const events = new ChildEvents();
  let exited = false;
  let pid = 0;
  let proc: {
    pid: number;
    onData(listener: (data: string) => void): { dispose(): void };
    onExit(listener: (info: { exitCode: number; signal?: number }) => void): { dispose(): void };
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
  };
  try {
    proc = pty.spawn(spec.file, spec.args, {
      name: 'xterm-256color',
      cols: spec.cols,
      rows: spec.rows,
      cwd: spec.cwd,
      env: spec.env,
      encoding: 'utf8',
    });
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  pid = proc.pid;
  const tree = new TreeTerminator(pid);
  let dataDisposable: { dispose(): void } | undefined;
  let exitDisposable: { dispose(): void } | undefined;
  dataDisposable = proc.onData((data) => {
    if (typeof data === 'string' && data.length) events.emitData(data);
  });
  exitDisposable = proc.onExit((info) => {
    if (exited) return;
    exited = true;
    events.emitExit({
      exitCode: Number.isSafeInteger(info.exitCode) ? info.exitCode : 0,
      ...(info.signal ? { signal: info.signal } : {}),
    });
  });
  return {
    pid,
    kind: 'pty',
    get exited() {
      return exited;
    },
    write(data: string) {
      if (exited) throw terminalError('TERMINAL_EXITED', 409, '终端进程已结束');
      proc.write(data);
    },
    resize(cols: number, rows: number) {
      if (exited) throw terminalError('TERMINAL_EXITED', 409, '终端进程已结束');
      proc.resize(cols, rows);
    },
    kill(signal?: string) {
      try {
        tree.kill(signal ?? 'SIGHUP');
      } catch (error) {
        // 即使自定义信号发送失败，也尝试 node-pty 的默认终止路径。
        try {
          proc.kill(signal ?? 'SIGHUP');
        } catch {
          // 保留原始错误。
        }
        throw error;
      }
      if (process.platform === 'win32') {
        try {
          proc.kill();
        } catch {
          // 由退出事件判断。
        }
      }
    },
    remaining() {
      return tree.remaining();
    },
    dispose() {
      tree.dispose();
      dataDisposable?.dispose();
      exitDisposable?.dispose();
    },
    onData(listener) {
      return events.onData(listener);
    },
    onExit(listener) {
      return events.onExit(listener);
    },
  };
}

function createPipeChild(spec: TerminalSpawnSpec): Promise<TerminalChild> {
  const events = new ChildEvents();
  const out = new IncrementalDecoder();
  const err = new IncrementalDecoder();
  const args = [...spec.args];
  if (process.platform !== 'win32' && !args.includes('-i')) args.push('-i');
  const child = spawnChild(spec.file, args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const tree = new TreeTerminator(child.pid ?? 0);
  let exited = false;
  return new Promise<TerminalChild>((resolve, reject) => {
    let settled = false;
    child.once('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      resolve(createPipeHandle(child, events, out, err, tree, spec, () => exited, (value) => {
        exited = value;
      }));
    });
  });
}

function createPipeHandle(
  child: ReturnType<typeof spawnChild>,
  events: ChildEvents,
  out: IncrementalDecoder,
  err: IncrementalDecoder,
  tree: TreeTerminator,
  spec: TerminalSpawnSpec,
  isExited: () => boolean,
  setExited: (value: boolean) => void,
): TerminalChild {
  const pid = child.pid ?? 0;
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = out.push(chunk);
    if (text) events.emitData(text);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = err.push(chunk);
    if (text) events.emitData(text);
  });
  child.once('exit', (code, signal) => {
    if (isExited()) return;
    setExited(true);
    const tail = out.flush() + err.flush();
    if (tail) events.emitData(tail);
    const number = signal ? (osConstants.signals[signal] ?? 0) : undefined;
    events.emitExit({ exitCode: code ?? (signal ? 128 : 0), ...(number ? { signal: number } : {}) });
  });
  child.once('error', (error) => {
    if (isExited()) return;
    setExited(true);
    events.emitData('\r\n[终端进程出错: ' + error.message + ']\r\n');
    events.emitExit({ exitCode: 127 });
  });
  const descend = (rootPid: number) => {
    if (process.platform === 'win32') return [];
    return processTree(rootPid).filter((value) => value !== rootPid);
  };
  return {
    pid,
    kind: 'pipe',
    get exited() {
      return isExited();
    },
    write(data: string) {
      if (isExited()) throw terminalError('TERMINAL_EXITED', 409, '终端进程已结束');
      if (process.platform === 'win32') {
        child.stdin?.write(data);
        return;
      }
      // 降级 shell 没有 TTY 行规程：拦截 Ctrl+C/Ctrl+D，转为向子进程发信号或关闭输入。
      let text = data;
      const children = descend(pid);
      while (text.includes('\x03')) {
        if (children.length) signalTargets(pid, children, 'SIGINT');
        text = text.replace('\x03', '');
      }
      if (text === '\x04' && !children.length) {
        child.stdin?.end();
        return;
      }
      text = text.replace(/\x04/g, '');
      if (text) child.stdin?.write(text);
    },
    resize(nextCols: number, nextRows: number) {
      if (isExited()) throw terminalError('TERMINAL_EXITED', 409, '终端进程已结束');
      void nextCols;
      void nextRows;
      if (process.platform !== 'win32') {
        // 降级 shell 无法真正调整窗口；仍向受管进程发送 SIGWINCH 并记录尺寸。
        for (const pid2 of processTree(pid)) {
          try {
            process.kill(pid2, 'SIGWINCH');
          } catch {
            // 进程可能已退出。
          }
        }
      }
    },
    kill(signal?: string) {
      const live = tree.remaining();
      if (!live.length && process.platform !== 'win32') {
        // 已经全部退出。
        return;
      }
      tree.kill(signal ?? 'SIGHUP');
      if (process.platform !== 'win32') {
        // 子进程组可能仍在；尝试直接向进程组发送信号。
        try {
          process.kill(-pid, signalNumber(signal ?? 'SIGHUP') ?? 'SIGHUP');
        } catch {
          // 进程组已不存在。
        }
      }
    },
    remaining() {
      return tree.remaining();
    },
    dispose() {
      tree.dispose();
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      try {
        child.stdin?.destroy();
      } catch {
        // 忽略关闭 stdin 失败。
      }
    },
    onData(listener) {
      return events.onData(listener);
    },
    onExit(listener) {
      return events.onExit(listener);
    },
  };
}

let cachedPty: { value: unknown; resolved: boolean } | undefined;

/** 通过运行时 require 加载 node-pty；打包器不会静态改写，桌面端可按需随包分发原生模块。 */
function loadNodePty(): { spawn: Function } | undefined {
  if (cachedPty?.resolved) return cachedPty.value as { spawn: Function } | undefined;
  let value: { spawn: Function } | undefined;
  try {
    const require = createRequire(import.meta.url);
    const name = ['node', 'pty'].join('-');
    const mod = require(name) as { spawn?: Function } | undefined;
    if (mod && typeof mod.spawn === 'function') value = mod as { spawn: Function };
  } catch {
    value = undefined;
  }
  cachedPty = { value, resolved: true };
  return value;
}

export type TerminalSpawnerOptions = {
  /** 强制使用某个宿主实现，便于测试或排查宿主 PTY 不可用。 */
  prefer?: 'pty' | 'shell';
};

/**
 * 默认宿主：优先真实 PTY（node-pty）；原生模块缺失或启动失败时退化为持久 shell。
 * 降级模式仍保留工作目录、shell 状态、信号与清理能力，但不具备完整 TTY 行规程。
 */
export function createTerminalSpawner(options: TerminalSpawnerOptions = {}): TerminalSpawner {
  return async (spec) => {
    if (options.prefer !== 'shell') {
      const pty = loadNodePty();
      if (pty) {
        try {
          return createPtyChild(pty, spec);
        } catch {
          // 原生模块存在但无法启动（例如 ABI 不匹配）：继续尝试持久 shell。
        }
      }
    }
    try {
      return await createPipeChild(spec);
    } catch (error) {
      throw terminalError(
        'TERMINAL_SPAWN_FAILED',
        500,
        error instanceof Error ? error.message : String(error),
      );
    }
  };
}

/** 供测试推导默认 shell 所在目录，不暴露给客户端。 */
export function shellPathEntries(source: NodeJS.ProcessEnv = process.env): string[] {
  return (source.PATH ?? '').split(delimiter).filter(Boolean);
}
