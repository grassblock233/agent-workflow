import { spawn } from 'node:child_process';

export type HostExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};

export type HostProcessHandle = {
  readonly pid: number | undefined;
  send(message: unknown): boolean;
  onMessage(listener: (message: unknown) => void): void;
  onExit(listener: (info: HostExitInfo) => void): void;
  onStderr(listener: (line: string) => void): void;
  disconnect(): void;
  kill(signal?: NodeJS.Signals): void;
};

/**
 * Host 只继承运行工具所需的系统环境。供应商密钥、WEAVE_*、PORT、NODE_OPTIONS
 * 与 Electron/开发工具变量不进入子进程；配置由私有 IPC 的 init 消息显式传入。
 */
export const HOST_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_RUNTIME_DIR',
  ...(process.platform === 'win32'
    ? ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
    : []),
] as const;

export function buildHostEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of HOST_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === 'string') env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

export type SpawnHostOptions = {
  executable: string;
  entry: string;
  generation: string;
  cwd?: string;
  envSource?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  execArgv?: string[];
  extraEnv?: Record<string, string>;
};

const MAX_STDERR_LINE = 4096;

/**
 * 以 Electron Node 模式或普通 Node 启动 Host。使用 Node 的 IPC 通道作为私有控制通道，
 * stdout 不承载协议，stderr 只用于稳定错误码与诊断编号。
 */
export function spawnHostProcess(options: SpawnHostOptions): HostProcessHandle {
  const env = {
    ...buildHostEnv(options.envSource ?? process.env),
    ELECTRON_RUN_AS_NODE: '1',
    ...(options.extraEnv ?? {}),
  };
  const args = [
    ...(options.execArgv ?? []),
    options.entry,
    '--generation',
    options.generation,
  ];
  const child = spawn(options.executable, args, {
    cwd: options.cwd,
    env,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  });

  const messageListeners: ((message: unknown) => void)[] = [];
  const exitListeners: ((info: HostExitInfo) => void)[] = [];
  const stderrListeners: ((line: string) => void)[] = [];
  let finished = false;

  const emitExit = (info: HostExitInfo) => {
    if (finished) return;
    finished = true;
    for (const listener of exitListeners) {
      try {
        listener(info);
      } catch {
        // 退出回调失败不能影响其他清理监听器。
      }
    }
  };

  child.on('message', (message) => {
    for (const listener of messageListeners) {
      try {
        listener(message);
      } catch {
        // 协议处理异常由 HostSession 统一转为故障。
      }
    }
  });
  child.once('exit', (code, signal) => emitExit({ code, signal }));
  child.once('error', (error) => emitExit({ code: null, signal: null, error }));

  if (child.stderr) {
    let buffer = '';
    child.stderr.setEncoding('utf8');
    const flush = (line: string, final = false) => {
      const text =
        line.length > MAX_STDERR_LINE
          ? line.slice(0, MAX_STDERR_LINE) + (final ? '' : '…')
          : line;
      if (!text) return;
      for (const listener of stderrListeners) {
        try {
          listener(text);
        } catch {
          // stderr 仅用于诊断，不阻断子进程。
        }
      }
    };
    child.stderr.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_STDERR_LINE * 8) buffer = buffer.slice(-MAX_STDERR_LINE * 8);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        flush(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr.on('end', () => flush(buffer.replace(/\r$/, ''), true));
  }

  return {
    get pid() {
      return child.pid;
    },
    send(message: unknown) {
      if (!child.connected) return false;
      if (message === null || message === undefined) return false;
      try {
        return child.send(message as string | object | number | boolean | bigint, () => undefined);
      } catch {
        return false;
      }
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
    onExit(listener) {
      if (finished) {
        listener({ code: null, signal: null });
        return;
      }
      exitListeners.push(listener);
    },
    onStderr(listener) {
      stderrListeners.push(listener);
    },
    disconnect() {
      try {
        if (child.connected) child.disconnect();
      } catch {
        // 已断开的通道无需处理。
      }
    },
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      try {
        child.kill(signal);
      } catch {
        // 进程已退出时忽略。
      }
    },
  };
}
