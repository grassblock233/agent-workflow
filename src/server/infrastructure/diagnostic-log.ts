import {randomUUID} from 'node:crypto';
import {chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, writeFileSync, constants} from 'node:fs';
import {dirname, join} from 'node:path';

const DAY = 86_400_000;
const MAX_FILE = 10 * 1024 * 1024;
const MAX_TOTAL = 200 * 1024 * 1024;
const MAX_RECORD = 1024 * 1024;
const RETENTION = 30 * DAY;

export type DiagnosticRecord = Record<string, unknown> & {time: string; correlationId: string};

function redactString(value: string, secrets: readonly string[]) {
  let result = value;
  for (const secret of secrets) if (secret) result = result.split(secret).join('[REDACTED]');
  return result
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization|private[_-]?key)\s*["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]');
}

function redact(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 12) return '[MAX_DEPTH]';
  if (typeof value === 'string') return redactString(value, secrets);
  if (Array.isArray(value)) return value.map(item => redact(item, secrets, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (/^(reasoning_content|reasoning|thoughts?)$/i.test(key)) return [key, '[OMITTED]'];
    if (/^(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization|private[_-]?key)$/i.test(key)) return [key, '[REDACTED]'];
    return [key, redact(item, secrets, depth + 1)];
  }));
  return value;
}

export class DiagnosticLog {
  readonly root: string;
  private disabled = false;
  constructor(dataPath: string, private readonly secrets: readonly string[] = []) {
    this.root = join(dataPath === ':memory:' ? process.cwd() : dirname(dataPath), 'logs');
  }

  write(record: Record<string, unknown>) {
    if (this.disabled) return;
    try {
      mkdirSync(this.root, {recursive: true, mode: 0o700});
      if (lstatSync(this.root).isSymbolicLink() || !lstatSync(this.root).isDirectory()) throw new Error('unsafe diagnostics directory');
      chmodSync(this.root, 0o700);
      const now = new Date(), date = now.toISOString().slice(0, 10);
      const files = readdirSync(this.root).filter(name => /^diagnostic-\d{4}-\d{2}-\d{2}(?:-\d+)?\.log$/.test(name))
        .map(name => ({name, path: join(this.root, name), stat: lstatSync(join(this.root, name))}))
        .filter(file => file.stat.isFile() && !file.stat.isSymbolicLink()).sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
      for (const file of files) if (now.getTime() - file.stat.mtimeMs > RETENTION) unlinkSync(file.path);
      let name = `diagnostic-${date}.log`, path = join(this.root, name);
      let suffix = 1;
      while (true) {
        let size = 0;
        try { size = statSync(path).size; } catch { /* new file */ }
        const redacted = redact(record, this.secrets) as Record<string, unknown>;
        const safe = JSON.stringify(redacted);
        const room = MAX_RECORD - Buffer.byteLength(safe);
        const bounded = room >= 0 ? safe : JSON.stringify({...redacted, payloadTruncated: true,
          payloadOriginalBytes: Buffer.byteLength(safe),
          modelTextOriginalBytes: typeof redacted.modelText === 'string' ? Buffer.byteLength(redacted.modelText) : undefined,
          modelText: undefined, toolCalls: undefined});
        const line = Buffer.byteLength(bounded) + 1;
        if (size + line <= MAX_FILE) {
          const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
          try { writeFileSync(fd, bounded + '\n'); } finally { closeSync(fd); }
          chmodSync(path, 0o600);
          break;
        }
        name = `diagnostic-${date}-${suffix++}.log`; path = join(this.root, name);
      }
      const current = readdirSync(this.root).filter(file => /^diagnostic-\d{4}-\d{2}-\d{2}(?:-\d+)?\.log$/.test(file))
        .map(name => ({path: join(this.root, name), stat: lstatSync(join(this.root, name))}))
        .filter(file => file.stat.isFile() && !file.stat.isSymbolicLink()).sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
      let total = current.reduce((sum, file) => sum + file.stat.size, 0);
      for (const file of current) {
        if (total <= MAX_TOTAL) break;
        unlinkSync(file.path); total -= file.stat.size;
      }
    } catch {
      // Diagnostic logging is deliberately best-effort and never changes business behavior.
      this.disabled = true;
      try { process.stderr.write('[WEAVE] diagnostic log unavailable\n'); } catch { /* no recursive logging */ }
    }
  }

  entry(fields: Record<string, unknown>) {
    this.write({time: new Date().toISOString(), correlationId: randomUUID(), ...fields});
  }
}
