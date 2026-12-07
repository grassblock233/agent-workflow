import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve, relative, sep, isAbsolute } from 'node:path';
import { lstatSync, mkdirSync, realpathSync, readFileSync, openSync, closeSync, writeFileSync, copyFileSync, linkSync, unlinkSync, constants } from 'node:fs';
import { insist, type SpecRef } from '../runs/types.ts';
import type { LogEntry, RunLogDetails } from '../runs/log-types.ts';
export const digest = (data: string) => createHash('sha256').update(data).digest('hex');

export class Records {
  db: DatabaseSync;
  private pendingLogs?: {runId: string; entry: LogEntry; details?: RunLogDetails}[];
  constructor(path: string, private readonly writeLog?: (runId: string, entry: LogEntry, details?: RunLogDetails) => void) {
    if (path !== ':memory:') mkdirSync(dirname(path), {
      recursive: true
    });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS run_records (bucket TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(bucket,id))`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS run_log (
        seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, event_key TEXT NOT NULL, value TEXT NOT NULL,
        UNIQUE(run_id, event_key)
      );
      CREATE INDEX IF NOT EXISTS run_log_cursor ON run_log(run_id, seq);
    `);
  }
  log(runId: string, key: string, entry: Omit<LogEntry, 'id' | 'time'>, details?: RunLogDetails) {
    const value = {...entry, time: new Date().toISOString()};
    const result = this.db.prepare('INSERT OR IGNORE INTO run_log(run_id,event_key,value) VALUES(?,?,?)')
      .run(runId, key, JSON.stringify(value));
    if (result.changes && this.writeLog) {
      const saved = {...value, id: Number(result.lastInsertRowid)};
      if (this.pendingLogs) this.pendingLogs.push({runId, entry: saved, details});
      else this.writeLog(runId, saved, details);
    }
  }
  logs(runId: string, after: number) {
    const limit = 100;
    const rows = this.db.prepare('SELECT seq,value FROM run_log WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(runId, after, limit + 1);
    return {
      entries: rows.slice(0, limit).map(row => ({...JSON.parse(String(row.value)), id: Number(row.seq)}) as LogEntry),
      more: rows.length > limit
    };
  }
  get<T>(bucket: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM run_records WHERE bucket=? AND id=?').get(bucket, id);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  put(bucket: string, id: string, value: unknown) {
    this.db.prepare('INSERT INTO run_records VALUES(?,?,?) ON CONFLICT(bucket,id) DO UPDATE SET value=excluded.value').run(bucket, id, JSON.stringify(value));
  }
  claim(bucket: string, id: string, value: unknown) {
    return this.db.prepare('INSERT OR IGNORE INTO run_records VALUES(?,?,?)').run(bucket, id, JSON.stringify(value)).changes === 1;
  }
  transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    const pendingLogs: NonNullable<Records['pendingLogs']> = [];
    this.pendingLogs = pendingLogs;
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.pendingLogs = undefined;
    }
    for (const {runId, entry, details} of pendingLogs) this.writeLog?.(runId, entry, details);
  }
  prefix<T>(bucket: string, prefix: string, insertionOrder = false): T[] {
    return this.db.prepare('SELECT value FROM run_records WHERE bucket=? AND substr(id,1,length(?))=?' + (insertionOrder ? ' ORDER BY rowid' : '')).all(bucket, prefix, prefix).map(row => JSON.parse(String(row.value)));
  }
  ordered(bucket: string, prefix = '') {
    return this.db.prepare('SELECT id,rowid AS seq FROM run_records WHERE bucket=? AND substr(id,1,length(?))=? ORDER BY rowid').all(bucket,prefix,prefix).map(r => ({id:String(r.id),order:Number(r.seq)}));
  }
  all<T>(bucket: string): T[] {
    return this.db.prepare('SELECT value FROM run_records WHERE bucket=?').all(bucket).map(row => JSON.parse(String(row.value)));
  }
}
// Refuse symlink components, special files and paths outside the bound root.

export function localPath(root: string, path: string, meta = false) {
  insist(realpathSync(root) === root && !isAbsolute(path) && !path.includes('\0') && !path.split(/[\\/]/).some(p => p === '..' || p.toLowerCase() === '.git' || !meta && p.toLowerCase() === '.weave'), '路径不在授权范围', 403);
  const target = resolve(root, path),
    rel = relative(root, target);
  insist(rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel), '路径越界', 403);
  let cur = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const s = lstatSync(cur, {
      throwIfNoEntry: false
    });
    insist(!s || s.isDirectory() || s.isFile() && s.nlink === 1, '不允许链接或特殊文件', 403);
  }
  return target;
}

export function refOf(value: unknown): SpecRef {
  const ref = value as SpecRef;
  insist(ref && typeof ref.specId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(ref.specId) && Number.isSafeInteger(ref.version) && ref.version > 0, '无效规格版本');
  return {
    specId: ref.specId,
    version: ref.version
  };
}

function specPath(root: string, ref: SpecRef) {
  refOf(ref);
  return localPath(root, `.weave/specs/${ref.specId}/${ref.version}.md`, true);
}

export function publish(db: Records, ws: string, root: string, markdown: string, specId = randomUUID() as string) {
  const ref = {
      specId,
      version: 1
    },
    file = specPath(root, ref),
    hash = digest(markdown);
  mkdirSync(dirname(file), {
    recursive: true,
    mode: 0o700
  });
  // Publish without replacement. Re-register an existing file only when its hash matches.
  const tmp = join(dirname(file), `.${randomUUID()}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, markdown, {flush: true}); } finally { closeSync(fd); }
    try {
      try { linkSync(tmp, file); } catch (error) {
        if (!['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        // FAT/exFAT and some mounted workspaces do not support hard links.
        copyFileSync(tmp, file, constants.COPYFILE_EXCL);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    unlinkSync(tmp);
  }
  insist(digest(readFileSync(specPath(root, ref), 'utf8')) === hash, '规格版本内容冲突', 409);
  db.put('spec', `${ws}:${specId}:1`, hash);
  return ref;
}

export function readSpec(db: Records, ws: string, root: string, ref: SpecRef) {
  const expected = db.get<string>('spec', `${ws}:${ref.specId}:${ref.version}`);
  insist(expected, '规格不存在', 404);
  const fd = openSync(specPath(root, ref), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const text = readFileSync(fd, 'utf8');
    insist(digest(text) === expected, '规格版本已被修改', 409);
    return text;
  } finally {
    closeSync(fd);
  }
}
