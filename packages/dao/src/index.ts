import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

export type Versioned<T> = { id: string; version: number; value: T; deleted: boolean };
export type Event = { runId: string; seq: number; type: string; time: string; payload: unknown };
export type Entry<T> = { id: string; version: number; seq: number; status: string; snapshot: T };
export type Command = { subject: string; command: string; target: string; key: string; body: unknown };
export type Write<T> = {
  id: string;
  expectedVersion: number;
  snapshot: T;
  status: string;
  summary: unknown;
  ready: string[];
  links?: [string, string][];
  type: string;
  payload?: unknown;
};
export class Conflict extends Error {
  constructor(
    code: string,
    readonly currentVersion?: number,
  ) {
    super(code);
  }
}
function stable(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(stable);
  if (input && typeof input === 'object')
    return Object.fromEntries(
      Object.keys(input)
        .sort()
        .map((k) => [k, stable((input as Record<string, unknown>)[k])]),
    );
  return input;
}
export class Database {
  private sql: DatabaseSync;
  private after: (() => void)[] | undefined;
  private rollback?: (() => void)[];
  private salt: string;
  constructor(filename = ':memory:') {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    const db = (this.sql = new DatabaseSync(filename));
    try {
      const version = db.prepare('PRAGMA user_version').get()!.user_version;
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all();
      if (
        (version !== 0 && version !== 2) ||
        (version === 0 && tables.length) ||
        (version === 2 && !tables.some((t) => t.name === 'metadata'))
      )
        throw Error('INCOMPATIBLE_DATABASE');
      if (filename !== ':memory:' && process.platform !== 'win32') chmodSync(filename, 0o600);
      db.exec(
        'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;',
      );
      if (!version)
        this.transaction(() => db.exec(readFileSync(new URL('./001.sql', import.meta.url), 'utf8')));
      db.prepare("INSERT OR IGNORE INTO metadata VALUES ('salt',?)").run(randomBytes(32).toString('hex'));
      this.salt = String(db.prepare("SELECT value FROM metadata WHERE name='salt'").get()!.value);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  close() {
    this.sql.close();
  }
  transaction<T>(fn: () => T): T {
    if (this.after) {
      const result = fn();
      if (result instanceof Promise) throw Error('ASYNC_TRANSACTION');
      return result;
    }
    this.sql.exec('BEGIN IMMEDIATE');
    const callbacks: (() => void)[] = (this.after = []);
    const undo: (() => void)[] = (this.rollback = []);
    let result: T;
    try {
      result = fn();
      if (result instanceof Promise) throw Error('ASYNC_TRANSACTION');
      this.sql.exec('COMMIT');
    } catch (e) {
      try {
        if (this.sql.isTransaction !== false) this.sql.exec('ROLLBACK');
      } finally {
        for (const revert of undo.reverse()) revert();
      }
      throw e;
    } finally {
      this.after = undefined;
      this.rollback = undefined;
    }
    for (const notify of callbacks) notify();
    return result;
  }
  afterRollback(fn: () => void) {
    if (!this.rollback) throw Error('TRANSACTION_REQUIRED');
    this.rollback.push(fn);
  }
  savepoint<T>(fn: () => T): T {
    if (!this.after || !this.rollback) return this.transaction(fn);
    const mark = this.after.length,
      undo = this.rollback.length;
    this.sql.exec('SAVEPOINT nested_write');
    try {
      const result = this.transaction(fn);
      this.sql.exec('RELEASE nested_write');
      return result;
    } catch (error) {
      if (this.sql.isTransaction !== false) this.sql.exec('ROLLBACK TO nested_write; RELEASE nested_write');
      this.after.length = mark;
      for (const revert of this.rollback.splice(undo).reverse()) revert();
      throw error;
    }
  }
  afterCommit(fn: () => void) {
    if (this.after) this.after.push(fn);
    else fn();
  }
  private commandIdentity(c: Command) {
    if (!c.key?.trim() || c.key.length > 256) throw Error('INVALID_IDEMPOTENCY_KEY');
    const args = [c.subject, c.command, c.target, c.key];
    const digest = createHmac('sha256', this.salt)
      .update(JSON.stringify(stable(c.body ?? null)))
      .digest('hex');
    return { args, digest };
  }
  /** Read an existing receipt before asynchronous preparation. command() rechecks under the write lock. */
  receipt<T>(c: Command): T | undefined {
    return this.readReceipt<T>(this.commandIdentity(c));
  }
  private readReceipt<T>({args, digest}: {args: string[]; digest: string}): T | undefined {
    const row = this.sql
      .prepare('SELECT digest,reply FROM receipts WHERE subject=? AND command=? AND target=? AND key=?')
      .get(...args);
    if (!row) return;
    if (row.reply === null) throw new Conflict('TARGET_DELETED');
    if (row.digest !== digest) throw new Conflict('IDEMPOTENCY_CONFLICT');
    return JSON.parse(String(row.reply)) as T;
  }
  command<T>(c: Command, apply: () => { reply: T; owner?: string }): T {
    const identity = this.commandIdentity(c);
    return this.transaction(() => {
      const existing = this.readReceipt<T>(identity);
      if (existing !== undefined) return existing;
      const { args, digest } = identity;
      const { reply, owner } = apply();
      this.sql
        .prepare('INSERT INTO receipts VALUES (?,?,?,?,?,?,?)')
        .run(...args, digest, JSON.stringify(reply), owner ?? null);
      return reply;
    });
  }
  private retire(owner: string) {
    this.sql.prepare('UPDATE receipts SET reply=NULL WHERE owner=?').run(owner);
  }
  resource<T>(collection: string, id: string, version?: number): Versioned<T> | undefined {
    const row = this.sql
      .prepare('SELECT version,body,deleted FROM resources WHERE collection=? AND id=?')
      .get(collection, id);
    if (!row) return;
    if (version !== undefined && Number(row.version) !== version) return;
    return {
      id,
      version: Number(row.version),
      value: JSON.parse(String(row.body)),
      deleted: !!row.deleted,
    };
  }
  list<T>(collection: string): Versioned<T>[] {
    return this.sql
      .prepare('SELECT id,version,body FROM resources WHERE collection=? AND deleted=0 ORDER BY id')
      .all(collection)
      .map((r) => ({
        id: String(r.id),
        version: Number(r.version),
        value: JSON.parse(String(r.body)),
        deleted: false,
      }));
  }
  publish<T>(collection: string, id: string, expected: number, value: T, deleted = false): Versioned<T> {
    return this.transaction(() => {
      const prior = this.resource(collection, id);
      // Recreating a named provider must not make a stale editor's version valid again.
      const recreate = collection === 'providers' && prior?.deleted && !deleted && expected === 0;
      if (recreate) expected = prior.version;
      else if ((prior?.version ?? 0) !== expected || prior?.deleted)
        throw new Conflict('VERSION_CONFLICT', prior?.version ?? 0);
      this.sql
        .prepare(
          'INSERT INTO resources(collection,id,version,deleted,body) VALUES (?,?,?,?,?) ON CONFLICT(collection,id) DO UPDATE SET version=excluded.version, deleted=excluded.deleted, body=excluded.body',
        )
        .run(collection, id, expected + 1, Number(deleted), JSON.stringify(value));
      if (deleted) this.retire(collection + '/' + id);
      return { id, version: expected + 1, value, deleted };
    });
  }
  hasRun(id: string): boolean {
    return !!this.sql.prepare('SELECT 1 FROM runs WHERE id=?').get(id);
  }
  load<T>(id: string): Entry<T> | undefined {
    const row = this.sql.prepare('SELECT version,seq,status,snapshot FROM runs WHERE id=?').get(id);
    if (row)
      return {
        id,
        version: Number(row.version),
        seq: Number(row.seq),
        status: String(row.status),
        snapshot: JSON.parse(String(row.snapshot)),
      };
  }
  runs<T>(): T[] {
    return this.sql
      .prepare('SELECT summary FROM runs ORDER BY rowid DESC')
      .all()
      .map((r) => JSON.parse(String(r.summary)));
  }
  ready() {
    return this.sql
      .prepare('SELECT run,position,version FROM ready ORDER BY rowid')
      .all()
      .map((r) => ({ id: String(r.run), position: String(r.position), version: Number(r.version) }));
  }
  lookup(category: string, id: string) {
    const row = this.sql.prepare('SELECT run FROM links WHERE category=? AND id=?').get(category, id);
    return row ? String(row.run) : undefined;
  }
  save<T>(w: Write<T>) {
    return this.transaction(() => {
      const { id, expectedVersion, status, summary, snapshot } = w;
      const old = this.sql.prepare('SELECT version,seq FROM runs WHERE id=?').get(id);
      const current = Number(old?.version ?? 0);
      if (expectedVersion !== current) throw new Conflict('VERSION_CONFLICT', current);
      const version = current + 1,
        seq = Number(old?.seq ?? 0) + 1;
      this.sql
        .prepare(
          'INSERT INTO runs VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,seq=excluded.seq,status=excluded.status,summary=excluded.summary,snapshot=excluded.snapshot',
        )
        .run(id, version, seq, status, JSON.stringify(summary), JSON.stringify(snapshot));
      this.sql.prepare('DELETE FROM ready WHERE run=?').run(id);
      const add = this.sql.prepare('INSERT INTO ready VALUES (?,?,?)');
      for (const position of new Set(w.ready)) add.run(id, position, version);
      const link = this.sql.prepare('INSERT OR IGNORE INTO links VALUES (?,?,?)');
      for (const [category, key] of w.links ?? []) {
        link.run(category, key, id);
        if (this.lookup(category, key) !== id) throw new Conflict('LINK_CONFLICT');
      }
      const event: Event = {
        runId: id,
        seq,
        type: w.type,
        time: new Date().toISOString(),
        payload: w.payload ?? {},
      };
      this.sql
        .prepare('INSERT INTO events VALUES (?,?,?,?,?)')
        .run(id, seq, event.type, event.time, JSON.stringify(event.payload));
      return { event, version };
    });
  }
  events(id: string, after: number, through = Number.MAX_SAFE_INTEGER, limit = 500): Event[] {
    return this.sql
      .prepare(
        'SELECT seq,type,time,payload FROM events WHERE run=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?',
      )
      .all(id, after, through, limit)
      .map((r) => ({
        runId: id,
        seq: Number(r.seq),
        type: String(r.type),
        time: String(r.time),
        payload: JSON.parse(String(r.payload)),
      }));
  }
  remove(id: string, expected: number) {
    this.transaction(() => {
      const item = this.load(id);
      if (!item || item.version !== expected) throw new Conflict('VERSION_CONFLICT', item?.version);
      if (!['failed', 'cancelled', 'completed', 'blocked'].includes(item.status))
        throw new Conflict('RUN_ACTIVE');
      this.sql.prepare('DELETE FROM runs WHERE id=?').run(id);
      this.retire('runs/' + id);
    });
  }
}
