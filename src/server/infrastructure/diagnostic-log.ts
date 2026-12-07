import {chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeSync} from 'node:fs';
import {dirname, join} from 'node:path';
import type {LogEntry, RunLogDetails} from '../runs/log-types.ts';

const DAY = 86_400_000;
const MAX_FILE = 10 * 1024 * 1024;
const MAX_TOTAL = 200 * 1024 * 1024;
const MAX_RECORD = 1024 * 1024;
const LOG_NAME = /^diagnostic-\d{4}-\d{2}-\d{2}(?:-\d+)?\.log$/;
const SENSITIVE = 'api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret|authorization|private[_-]?key';
const HIDDEN = 'reasoning[_-]?content|reasoning|thoughts?|thinking';
const sensitiveKey = new RegExp('^(?:' + SENSITIVE + ')$', 'i');
const hiddenKey = new RegExp('^(?:' + HIDDEN + ')$', 'i');
const sensitiveText = new RegExp(
  '(\\b(?:' + SENSITIVE + ')(?:["\'])?\\s*[:=]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|\'[^\']*\'|(?:Bearer\\s+)?[^\\s,;"\'}\\]]+)', 'gi'
);
const hiddenText = new RegExp(
  '((?:["\']?\\b(?:' + HIDDEN + ')["\']?)\\s*[:=]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|\'[^\']*\'|[^\\r\\n]+)', 'gi'
);

export type LogLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

export function logError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return String(error);
  return {name: error.name, message: error.message, stack: error.stack,
    cause: error.cause === undefined || depth >= 4 ? undefined : logError(error.cause, depth + 1)};
}

function writeAll(fd: number, bytes: Buffer) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written === 0) throw new Error('日志写入未取得进展');
    offset += written;
  }
}

function localParts(at: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: [at.getFullYear(), pad(at.getMonth() + 1), pad(at.getDate())].join('-'),
    time: [at.getHours(), at.getMinutes(), at.getSeconds()].map(pad).join(':')
  };
}

export class DiagnosticLog {
  readonly root: string;
  private failed = new Set<'file' | 'terminal'>();

  constructor(
    dataPath: string,
    private readonly secrets: readonly string[] = [],
    private readonly terminal?: (bytes: Buffer) => void,
    private readonly now = () => new Date()
  ) {
    this.root = join(dataPath === ':memory:' ? process.cwd() : dirname(dataPath), 'logs');
    if (!this.terminal && process.platform === 'win32' && process.stdout.isTTY) {
      const stdout = process.stdout;
      // Node's Windows TTY stream writes Unicode through the console API.
      this.terminal = bytes => { stdout.write(bytes); };
      stdout.on('error', error => {
        if (this.failed.has('terminal')) return;
        this.failed.add('terminal');
        this.reportFailure('terminal', this.now(), error);
      });
    }
  }

  write(level: LogLevel, title: string, context: Record<string, unknown> = {}, body?: unknown, at?: Date) {
    if (this.failed.size === 2) return;
    try {
      const event = at ?? this.now();
      const bytes = this.format(event, level, title, context, body);
      const failures = [];
      for (const sink of ['terminal', 'file'] as const) {
        if (this.failed.has(sink)) continue;
        try { this.deliver(sink, event, bytes); }
        catch (error) {
          this.failed.add(sink);
          failures.push({sink, error});
        }
      }
      for (const {sink, error} of failures) {
        this.reportFailure(sink, event, error);
      }
    } catch { /* Formatting diagnostics must not change application behavior. */ }
  }

  runEvent(runId: string, entry: LogEntry, diagnostic?: RunLogDetails) {
    if (diagnostic?.skip) return;
    const {id, time, kind, state, title, step, callId, exitCode, ...details} = entry;
    const durationMs = diagnostic?.durationMs;
    const level = state === 'failed' && kind === 'tool' ? 'WARN'
      : state === 'failed' && kind === 'run' ? 'ERROR'
      : kind === 'tool' ? 'DEBUG' : 'INFO';
    const summary = title + (exitCode === undefined ? '' : '，退出码 ' + (exitCode ?? '未知'))
      + (durationMs === undefined ? '' : '，耗时 ' + Math.round(durationMs) + ' 毫秒')
      + (level === 'WARN' ? '，工作流可继续处理' : '');
    const {stdout, stderr} = diagnostic?.shell ?? {};
    this.write(level, summary, {runId, step, callId}, {
      ...details, state, error: diagnostic?.error, result: diagnostic?.result, stdout, stderr
    }, new Date(time));
  }

  private safeText(value: string) {
    let result = value;
    for (const secret of this.secrets) if (secret) result = result.split(secret).join('[REDACTED]');
    return result
      .replace(sensitiveText, '$1[REDACTED]')
      .replace(hiddenText, '$1[OMITTED]')
      .replace(/\b(Bearer[ \t]+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]')
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
  }

  private redact(value: unknown, depth = 0): unknown {
    if (depth > 24) return '[MAX_DEPTH]';
    if (typeof value === 'string') return this.safeText(value);
    if (Array.isArray(value)) return value.map(item => this.redact(item, depth + 1));
    if (typeof value === 'bigint') return String(value);
    if (value && typeof value === 'object') return Object.fromEntries(
      Object.entries(value).filter(([key]) => !hiddenKey.test(key)).map(([key, item]) => [
        this.safeText(key), sensitiveKey.test(key) ? '[REDACTED]' : this.redact(item, depth + 1)
      ])
    );
    return value;
  }

  private bodyText(value: string) {
    const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(value);
    const candidate = fenced?.[1] ?? value;
    if (/^\s*[\[{]/.test(candidate) && /["']\s*:/.test(candidate)) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        const redacted = this.redact(parsed);
        if (JSON.stringify(parsed) !== JSON.stringify(redacted)) return JSON.stringify(redacted, null, 2);
      } catch { /* Tool output and replies also carry plain text. */ }
    }
    return this.safeText(value);
  }

  private format(at: Date, level: LogLevel, title: string, context: Record<string, unknown>, body: unknown) {
    const {time} = localParts(at);
    const fields = Object.entries(this.redact(context) as Record<string, unknown>)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => key + '=' + String(value).replace(/\n/g, ' '));
    const [summary, ...continued] = this.safeText(title).split('\n');
    const details = typeof body === 'string' ? [this.bodyText(body)]
      : body && typeof body === 'object' && !Array.isArray(body)
        ? Object.entries(body).flatMap(([key, value]) => {
          if (value === undefined || hiddenKey.test(key)) return [];
          const text = sensitiveKey.test(key) ? '[REDACTED]'
            : typeof value === 'string' ? this.bodyText(value) : JSON.stringify(this.redact(value), null, 2);
          return [this.safeText(key) + '：' + (text?.includes('\n') ? '\n' : '') + text];
        })
        : body === undefined ? [] : [JSON.stringify(this.redact(body), null, 2)];
    const detailLines = details.flatMap(detail => detail.split('\n'));
    const lines = ['[' + time + '] [' + level + '] ' + [summary, ...fields].join(' '),
      ...continued.concat(detailLines).map(line => '    ' + line)];
    const bytes = Buffer.from(lines.join('\n') + '\n', 'utf8');
    if (bytes.length <= MAX_RECORD) return bytes;
    const marker = Buffer.from('\n    [已截断，截断前 ' + bytes.length + ' 字节]\n');
    let end = MAX_RECORD - marker.length;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return Buffer.concat([bytes.subarray(0, end), marker]);
  }

  private deliver(sink: 'terminal' | 'file', at: Date, bytes: Buffer) {
    if (sink === 'file') this.append(at, bytes);
    else if (this.terminal) this.terminal(bytes);
    else writeAll(1, bytes);
  }

  private reportFailure(sink: 'terminal' | 'file', at: Date, error: unknown) {
    const other = sink === 'terminal' ? 'file' : 'terminal';
    if (this.failed.has(other)) return;
    try {
      this.deliver(other, at, this.format(at, 'WARN',
        (sink === 'terminal' ? '终端' : '日志文件') + '写入失败，后续日志继续写入另一输出端',
        {}, error instanceof Error ? error.message : String(error)));
    } catch { this.failed.add(other); }
  }

  private append(at: Date, bytes: Buffer) {
    const {date} = localParts(at);
    const active = join(this.root, 'diagnostic-' + date + '.log');
    mkdirSync(this.root, {recursive: true, mode: 0o700});
    if (!lstatSync(this.root).isDirectory()) throw new Error('不安全的诊断日志目录');
    chmodSync(this.root, 0o700);

    const existing = lstatSync(active, {throwIfNoEntry: false});
    if (existing) {
      if (!existing.isFile() || existing.nlink !== 1) throw new Error('不安全的日志文件');
      if (existing.size + bytes.length > MAX_FILE || (existing.size && this.isLegacy(active))) {
        let suffix = 1;
        let archive: string;
        do { archive = join(this.root, 'diagnostic-' + date + '-' + suffix++ + '.log'); }
        while (lstatSync(archive, {throwIfNoEntry: false}));
        renameSync(active, archive);
      }
    }

    const fd = openSync(active, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      chmodSync(active, 0o600);
      writeAll(fd, bytes);
    } finally { closeSync(fd); }

    const files = readdirSync(this.root).filter(name => LOG_NAME.test(name))
      .map(name => {
        const path = join(this.root, name);
        return {path, stat: lstatSync(path, {throwIfNoEntry: false})};
      })
      .filter(file => file.stat?.isFile())
      .sort((a, b) => a.stat!.mtimeMs - b.stat!.mtimeMs || a.path.localeCompare(b.path));
    let total = files.reduce((sum, file) => sum + file.stat!.size, 0);
    for (const {path, stat} of files) {
      if (path === active) continue;
      if (at.getTime() - stat!.mtimeMs <= 30 * DAY && total <= MAX_TOTAL) break;
      unlinkSync(path);
      total -= stat!.size;
    }
  }

  private isLegacy(path: string) {
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const first = Buffer.alloc(1);
      return readSync(fd, first, 0, 1, 0) === 1 && first[0] === 0x7b;
    } finally { closeSync(fd); }
  }
}
