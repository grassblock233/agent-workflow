import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

/**
 * Placeholder root written into the frozen baseline fixture. Machine-local files (SQLite
 * resources, run mirrors and `recent.json`) contain absolute workspace paths; tests copy the
 * fixture to a temporary directory and rewrite only this prefix before starting a Service.
 */
export const FIXTURE_ROOT = '/tmp/weave-baseline-fixture';

/** Rewrite the fixture root inside a plain string. Frozen paths use POSIX separators. */
export function relocateText(text: string, from: string, to: string): string {
  if (!text.includes(from)) return text;
  const root = to.endsWith(sep) ? to.slice(0, -1) : to;
  return text
    .split(from + '/')
    .join(root + sep)
    .split(from)
    .join(root);
}

/** Rewrite the fixture root in every string of a parsed JSON value. */
export function relocateJson(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') return relocateText(value, from, to);
  if (Array.isArray(value)) return value.map((entry) => relocateJson(entry, from, to));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>))
      out[relocateText(key, from, to)] = relocateJson(entry, from, to);
    return out;
  }
  return value;
}

const JSON_COLUMNS: [string, string][] = [
  ['resources', 'body'],
  ['runs', 'summary'],
  ['runs', 'snapshot'],
  ['events', 'payload'],
  ['receipts', 'reply'],
];

/**
 * Rewrite the fixture root inside the JSON columns of a copied SQLite database. Only the path
 * prefix changes; timestamps, ids, event sequence numbers, receipt digests and all other fields
 * stay byte-for-byte equivalent. Returns the number of updated cells.
 */
export function relocateDatabase(file: string, from: string, to: string): number {
  const db = new DatabaseSync(file);
  let changed = 0;
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('BEGIN IMMEDIATE');
    for (const [table, column] of JSON_COLUMNS) {
      const rows = db
        .prepare(`SELECT rowid AS rid, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`)
        .all() as { rid: number; value: string }[];
      const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
      for (const row of rows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.value);
        } catch {
          continue;
        }
        const next = relocateJson(parsed, from, to);
        if (JSON.stringify(next) === JSON.stringify(parsed)) continue;
        update.run(JSON.stringify(next), row.rid);
        changed++;
      }
    }
    db.exec('COMMIT');
    // Rewriting JSON cells leaves old page images in free space; vacuum so the copied file
    // carries no generation-time root even in unused bytes.
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction may already be closed.
    }
    throw error;
  } finally {
    db.close();
  }
  return changed;
}

function relocateJsonFile(file: string, from: string, to: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  const next = relocateJson(parsed, from, to);
  if (JSON.stringify(next) === JSON.stringify(parsed)) return false;
  writeFileSync(file, JSON.stringify(next));
  return true;
}

/** Rewrite the fixture root inside every JSON file under a copied directory tree. */
export function relocateJsonTree(dir: string, from: string, to: string): string[] {
  const changed: string[] = [];
  const visit = (path: string) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (statSync(child).isDirectory()) visit(child);
      else if (name.endsWith('.json') && relocateJsonFile(child, from, to)) changed.push(child);
    }
  };
  visit(dir);
  return changed;
}
