import { shellGuidance } from './guidance';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  implement,
  choose,
  schema,
  ok,
  fail,
  type ToolContext,
  type Result,
  type Presenter,
  type Finished,
} from '@weave/tool';
import { interpreter, environment, args, terminate, alive, windows } from './platform';
export { interpreter } from './platform';

type Input = {
  command: string;
  description?: string;
  cwd?: string;
  timeout_ms?: number;
  background?: boolean;
};
type Status = {
  process_id: string;
  cwd: string;
  code: number | null;
  signal: string | null;
  reason: string;
  confirmed: boolean;
  stdout: string;
  stderr: string;
};
type Owner = { id: string; notify: (exit: Partial<Status>) => void };
type Options = {
  cwd: string;
  restrictCwd?: boolean;
  owner?: Owner;
  onExit?: (outcome: Status) => void;
  executable?: string;
  env?: Record<string, string>;
  timeout?: number;
  grace?: number;
  stream: () => { write: (s: string) => string; end: () => string };
};
type Managed = { stop: (reason: string) => Promise<Status>; outcome?: Status };
class Excerpt {
  head = '';
  tail = '';
  size = 0;
  constructor(private background: boolean) {}
  add(s: string) {
    const chars = Array.from(s);
    if (!this.background && this.size < 10000) this.head += chars.splice(0, 10000 - this.size).join('');
    this.size += Array.from(s).length;
    this.tail = Array.from(this.tail + chars.join(''))
      .slice(this.background ? -100000 : -20000)
      .join('');
  }
  value() {
    return (
      this.head + (this.size > (this.background ? 100000 : 30000) ? '\n…已省略…\n' : '') + this.tail
    );
  }
}
function summary(row: Status) {
  const { stdout, stderr, ...meta } = row;
  return JSON.stringify(meta);
}
function describe(row: Status, limit = 30000) {
  const status = summary(row);
  const output = Array.from('\nstdout\n' + row.stdout + '\nstderr\n' + row.stderr);
  const n = limit - Array.from(status).length;
  if (output.length <= n) return status + output.join('');
  const omission = '\n…已省略…\n';
  const rest = Math.max(0, n - Array.from(omission).length);
  const start = Math.floor(rest / 3);
  return (
    status +
    output.slice(0, start).join('') +
    omission +
    (rest > start ? output.slice(start - rest).join('') : '')
  );
}
const statusOf = (r: Finished) => {
  const row = (r.status === 'success' ? r.data : r.details) as Status | undefined;
  if (row?.stdout != null) return row;
};
const presenter: Presenter = {
  version: 'shell-v1',
  measure(r) {
    const row = statusOf(r);
    return Math.min(
      Array.from(r.modelContent).length,
      row ? Array.from(describe(row, 0)).length : Infinity,
    );
  },
  render(r, n) {
    const row = statusOf(r);
    return row ? describe(row, n) : r.modelContent;
  },
};
function timer(ms: number, fn: () => void) {
  const started = performance.now();
  let handle: NodeJS.Timeout;
  const tick = () => {
    const left = ms - (performance.now() - started);
    if (left <= 0) fn();
    else handle = setTimeout(tick, Math.min(2147483647, Math.ceil(left)));
  };
  tick();
  return () => clearTimeout(handle);
}
const str = { type: 'string', minLength: 1 };
export const shellDefinition = {
  name: 'shell',
  description: '在本机直接执行命令，前台等待退出，后台仅报告启动。',
  parameters: schema(
    {
      command: str,
      description: str,
      cwd: str,
      timeout_ms: {
        type: 'integer',
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
      },
      background: { type: 'boolean' },
    },
    ['command'],
  ),
};
export const stopDefinition = {
  name: 'shell_stop',
  description: '停止本实例的后台进程',
  parameters: schema({ process_id: str }),
};
export { shellGuidance };
export function createShellTools(o: Options) {
  const processes = new Map<string, Managed>();
  let closing = false;
  async function plan(input: Input) {
    if (!input.command.trim() || input.command.includes('\0')) throw Error('INVALID_COMMAND');
    if (input.background && !o.owner) throw Error('OWNER_REQUIRED');
    const timeout = input.background ? null : (input.timeout_ms ?? o.timeout ?? 120000);
    if (timeout !== null && (!Number.isSafeInteger(timeout) || timeout < 1))
      throw Error('INVALID_TIMEOUT');
    const cwd = await realpath(resolve(o.cwd, input.cwd ?? '.')).catch(() => {
      throw Error('INVALID_CWD');
    });
    if (o.restrictCwd) {
      const path = relative(await realpath(o.cwd), cwd);
      if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path))
        throw Error('CWD_OUTSIDE_WORKSPACE');
    }
    if (!(await stat(cwd)).isDirectory()) throw Error('INVALID_CWD');
    return {
      cwd,
      command: input.command,
      interpreter: interpreter(o.executable),
      background: !!input.background,
      timeout,
    };
  }
  async function execute(input: Input, ctx: ToolContext): Promise<Result> {
    const effective = await plan(input);
    if (closing) return fail('SHELL_CLOSED');
    if (ctx.permission && !ctx.permission()) return fail('POLICY_CHANGED');
    if (JSON.stringify(effective) !== ctx.target) return fail('TARGET_CHANGED');
    const { cwd, command, background, timeout } = effective;
    const id = randomUUID();
    ctx.intent({ kind: 'shell', process_id: id, owner: o.owner?.id, ...effective });
    let spawned;
    try {
      spawned = spawn(effective.interpreter, args(command), {
        cwd,
        env: environment(o.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !windows,
        windowsHide: true,
      });
    } catch (error) {
      // 参数过长等启动错误可能同步抛出，此时没有进程能提供退出凭证。
      const code = (error as NodeJS.ErrnoException)?.code;
      return fail('SPAWN_FAILED', {
        code,
        ...(['ENAMETOOLONG', 'E2BIG'].includes(code ?? '')
          ? { hint: '命令行过长，进程未启动。请缩短命令或将脚本保存为文件后执行。' }
          : {}),
      });
    }
    const child = spawned;
    const out = new Excerpt(background),
      err = new Excerpt(background);
    for (const channel of ['stdout', 'stderr'] as const) {
      const buffer = channel === 'stdout' ? out : err;
      const filter = o.stream();
      const emit = (text: string) => {
        if (!text) return;
        buffer.add(text);
        ctx.emit?.({ type: 'shell.output', process_id: id, channel, text });
      };
      child[channel]
        .setEncoding('utf8')
        .on('data', (s) => emit(filter.write(s)))
        .on('end', () => emit(filter.end()));
    }
    const started = await new Promise<boolean>((resolve) => {
      child.once('spawn', () => resolve(true));
      child.once('error', () => resolve(false));
    });
    if (!started || !child.pid) return fail('SPAWN_FAILED');
    const pid = child.pid;
    let reason = 'exit',
      timeoutCancel: () => void = () => {},
      closed = false;
    let code: number | null = null,
      signal: string | null = null;
    let resolveExit!: (s: Status) => void;
    const exit = new Promise<Status>((resolve) => (resolveExit = resolve));
    const record: Managed = { stop };
    const abort = () => void stop('cancelled');
    function finish(confirmed: boolean) {
      if (record.outcome) return;
      timeoutCancel();
      ctx.signal.removeEventListener('abort', abort);
      const row = {
        process_id: id,
        cwd,
        code,
        signal,
        reason,
        confirmed,
        stdout: out.value(),
        stderr: err.value(),
      };
      record.outcome = row;
      resolveExit(row);
      if (!confirmed) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      o.onExit?.(row);
      if (background) {
        const { stdout, stderr, ...info } = row;
        o.owner!.notify({
          ...info,
          ...(code !== 0 || !confirmed
            ? {
                stderr: Array.from(stdout + '\n' + stderr)
                  .slice(-5000)
                  .join(''),
              }
            : {}),
        });
      }
      ctx.emit?.({
        type: 'shell.exit',
        process_id: id,
        code,
        signal,
        reason,
        confirmed,
      });
    }
    async function stop(cause: string): Promise<Status> {
      if (record.outcome || reason !== 'exit') return exit;
      reason = cause;
      terminate(pid, false);
      for (const [force, delay] of [
        [false, o.grace ?? 5000],
        [true, 1500],
      ] as const) {
        if (force) terminate(pid, true);
        const end = performance.now() + delay;
        do {
          if (closed && !alive(pid)) {
            finish(true);
            return exit;
          }
          await sleep(20);
        } while (performance.now() < end);
      }
      finish(closed && !alive(pid));
      return exit;
    }
    child.once('close', (value, sig) => {
      code = value;
      signal = sig;
      closed = true;
      if (!alive(pid)) finish(true);
      else if (reason === 'exit') void stop('descendants');
    });
    child.once('exit', () => {
      if (!windows && alive(pid) && reason === 'exit') void stop('descendants');
    });
    processes.set(id, record);
    ctx.emit?.({ type: 'shell.started', process_id: id, cwd, background });
    if (closing) void stop('disposed');
    if (background) return ok({ process_id: id, status: 'started', cwd });
    timeoutCancel = timer(timeout!, () => void stop('timeout'));
    ctx.signal.addEventListener('abort', abort, { once: true });
    if (ctx.signal.aborted) abort();
    const row = await exit;
    if (row.confirmed) processes.delete(id);
    if (!row.confirmed)
      return {
        status: 'waiting',
        wait: {
          kind: 'reconciliation',
          id: ctx.key,
          next: 'settle',
          operation: row,
        },
      };
    if (row.reason === 'exit' && row.code === 0) return ok(row, describe(row));
    return fail(
      row.reason === 'timeout' ? 'TIMEOUT' : row.reason === 'cancelled' ? 'CANCELLED' : 'COMMAND_FAILED',
      row,
      describe(row),
    );
  }
  const shell = implement<Input>(shellDefinition, execute, {
    presenter,
    guidance: shellGuidance,
    policy: 'ask',
    preflight: async (input) => JSON.stringify(await plan(input)),
    approval: (target) =>
      choose('shell_approval', '需要执行终端命令', ['允许', '拒绝'], JSON.parse(target)),
  });
  const stop = implement<{ process_id: string }>(
    stopDefinition,
    async ({ process_id }, ctx) => {
      const item = processes.get(process_id);
      if (!o.owner || !item) return fail('UNKNOWN_PROCESS');
      if (!item.outcome?.confirmed) ctx.intent({ kind: 'stop', process_id, owner: o.owner.id });
      const row = await item.stop('stopped');
      return row.confirmed
        ? ok({ process_id, reason: row.reason, code: row.code })
        : { status: 'waiting', wait: { kind: 'reconciliation', next: 'settle', id: ctx.key,
            operation: row, failure: 'CLEANUP_UNCONFIRMED' } };
    },
    { guidance: shellGuidance },
  );
  return {
    tools: o.owner ? [shell, stop] : [shell],
    async close() {
      closing = true;
      const outcomes = await Promise.all([...processes.values()].map((p) => p.stop('disposed')));
      return outcomes.every((x) => x.confirmed);
    },
  };
}
