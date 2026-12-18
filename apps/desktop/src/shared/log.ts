import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Record<string, LogValue>;
export type LogFunction = (level: LogLevel, event: string, fields?: LogFields) => void;

export type Logger = {
  log: LogFunction;
  readonly directory: string;
  readonly file: string;
};

export type LoggerOptions = {
  directory: string;
  name: string;
  knownSecrets?: readonly (string | null | undefined)[];
  maxBytes?: number;
  keep?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
};

export const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_KEEP = 5;

const SECRET_KEY =
  /(credential|secret|token|cookie|authorization|password|passwd|csrf|api[-_]?key|environment|headers|body)/i;
const SECRET_KEY_EXACT = new Set(['init', 'env']);
const MAX_FIELD_COUNT = 24;
const MAX_EVENT_LENGTH = 128;
const MAX_STRING_LENGTH = 512;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/g;
const SESSION_COOKIE = /weave_session=[^;\s,"']+/g;
const PROVIDER_KEY = /sk-[A-Za-z0-9_-]{8,}/g;

/** 生成与日志落盘无关的诊断编号；日志不可写时故障页仍可显示它。 */
export function createDiagnosticId(): string {
  return randomBytes(4).toString('hex').toUpperCase();
}

export function redactText(value: string, knownSecrets: readonly (string | null | undefined)[] = []): string {
  let out = value;
  for (const secret of knownSecrets) {
    if (typeof secret !== 'string' || secret.length < 8) continue;
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  out = out
    .replace(BEARER, 'Bearer [REDACTED]')
    .replace(SESSION_COOKIE, 'weave_session=[REDACTED]')
    .replace(PROVIDER_KEY, '[REDACTED]');
  return out.length > MAX_STRING_LENGTH ? out.slice(0, MAX_STRING_LENGTH) + '…' : out;
}

function safeFields(
  fields: LogFields | undefined,
  secrets: readonly (string | null | undefined)[],
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!fields) return out;
  let count = 0;
  for (const [key, value] of Object.entries(fields)) {
    if (count >= MAX_FIELD_COUNT) break;
    if (value === undefined) continue;
    count += 1;
    if (SECRET_KEY.test(key) || SECRET_KEY_EXACT.has(key.toLowerCase())) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (typeof value === 'string') out[key] = redactText(value, secrets);
    else out[key] = value;
  }
  return out;
}

export function sanitizeLogRecord(
  level: LogLevel,
  event: string,
  fields: LogFields | undefined,
  knownSecrets: readonly (string | null | undefined)[],
  now: () => number = Date.now,
): Record<string, unknown> {
  const safeEvent = redactText(event, knownSecrets).slice(0, MAX_EVENT_LENGTH);
  return {
    time: new Date(now()).toISOString(),
    level,
    event: safeEvent,
    fields: safeFields(fields, knownSecrets),
  };
}

function pathFor(directory: string, name: string, index: number): string {
  return join(directory, index === 0 ? `${name}.log` : `${name}.${index}.log`);
}

/**
 * 按文件大小轮转的 JSON 行日志。写入失败不会抛出，调用方始终保留诊断编号。
 * 记录只接受有限类型的字段，敏感键、已知秘密、Bearer/Cookie 和供应商密钥样式的文本会被替换。
 */
export function createLogger(options: LoggerOptions): Logger {
  const directory = options.directory;
  const name = options.name;
  const file = pathFor(directory, name, 0);
  const secrets = options.knownSecrets ?? [];
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  const keep = Math.max(1, options.keep ?? DEFAULT_LOG_KEEP);
  const now = options.now ?? Date.now;
  let size: number | null = null;
  let prepared = false;
  let disabled = false;

  const report = (error: unknown) => {
    if (!options.onError) return;
    try {
      options.onError(error);
    } catch {
      // 日志错误回调本身失败时不再产生新的日志调用。
    }
  };

  const rotate = () => {
    const last = pathFor(directory, name, keep - 1);
    if (existsSync(last)) rmSync(last, { force: true });
    for (let index = keep - 2; index >= 1; index -= 1) {
      const from = pathFor(directory, name, index);
      if (existsSync(from)) renameSync(from, pathFor(directory, name, index + 1));
    }
    const current = pathFor(directory, name, 0);
    if (existsSync(current)) renameSync(current, pathFor(directory, name, 1));
  };

  const log: LogFunction = (level, event, fields) => {
    if (disabled) return;
    try {
      if (!prepared) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        prepared = true;
      }
      if (size === null) size = existsSync(file) ? statSync(file).size : 0;
      let record = sanitizeLogRecord(level, event, fields, secrets, now);
      let line = JSON.stringify(record) + '\n';
      let bytes = Buffer.byteLength(line);
      if (bytes > maxBytes) {
        record = {
          time: new Date(now()).toISOString(),
          level,
          event: 'RECORD_TOO_LARGE',
          fields: { original: redactText(event, secrets).slice(0, MAX_EVENT_LENGTH) },
        };
        line = JSON.stringify(record) + '\n';
        bytes = Buffer.byteLength(line);
      }
      if (bytes > maxBytes) return;
      if (size > 0 && size + bytes > maxBytes) {
        rotate();
        size = 0;
      }
      appendFileSync(file, line, { mode: 0o600 });
      size += bytes;
    } catch (error) {
      size = null;
      report(error);
    }
  };

  return { log, directory, file };
}
