import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '@weave/dao';
const start = {
  id: 'r',
  expectedVersion: 0,
  type: 'created',
  status: 'running',
  summary: { id: 'r' },
  snapshot: { input: '笔记' },
  ready: ['enter'],
  links: [['interaction', 'i'] as [string, string]],
};
const command = { subject: 'local', command: 'create', target: 'ws', key: 'same', body: { a: 'A', b: 1 } };
test('双连接版本竞争、重开数据库及幂等回执', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weave 数据 '));
  const file = join(dir, 'db');
  let db = new Database(file);
  const other = new Database(file);
  t.after(() => {
    db.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const create = () => ({ reply: db.save(start), owner: 'runs/r' });
  const first = db.command(command, create);
  assert.deepEqual(other.command({ ...command, body: { b: 1, a: 'A' } }, create), first);
  assert.throws(() => other.command({ ...command, body: { a: 2 } }, create), /IDEMPOTENCY_CONFLICT/);
  assert.throws(() => other.save(start), /VERSION_CONFLICT/);
  db.close();
  db = new Database(file);
  assert.equal(db.lookup('interaction', 'i'), 'r');
  assert.deepEqual(db.ready(), [{ id: 'r', position: 'enter', version: 1 }]);
  db.save({ ...start, expectedVersion: 1, ready: [], status: 'completed', type: 'done' });
  assert.deepEqual(
    db.events('r', 1).map((e) => e.seq),
    [2],
  );
  assert.deepEqual(db.ready(), []);
  db.remove('r', 2);
  assert.equal(db.lookup('interaction', 'i'), undefined);
  assert.throws(() => db.command(command, create), /TARGET_DELETED/);
});
test('回滚丢弃通知、版本、索引、变更与命令回执，资源只保留当前正文', (t) => {
  const db = new Database();
  t.after(() => db.close());
  let n = 0;
  assert.throws(() =>
    db.command(command, () => {
      db.save(start);
      db.afterCommit(() => n++);
      throw Error('disk full');
    }),
  );
  assert.equal(n, 0);
  assert.equal(db.load('r'), undefined);
  assert.equal(db.events('r', 0).length, 0);
  db.command(command, () => ({ reply: db.save(start) }));
  db.publish('roles', 'a', 0, 'one');
  db.publish('roles', 'a', 1, 'two');
  assert.throws(() => db.publish('roles', 'a', 1, 'late'));
  // 同一身份只保留当前正文；按旧修订号读取返回空，不提供资源历史。
  assert.equal(db.resource('roles', 'a')?.value, 'two');
  assert.equal(db.resource('roles', 'a', 1), undefined);
  db.publish('roles', 'a', 2, null, true);
  assert.deepEqual(db.list('roles'), []);
  assert.equal(db.resource('roles', 'a')?.deleted, true);
});

test('旧版本数据库报告 INCOMPATIBLE_DATABASE，不改写原件也不自动重置', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weave 旧库 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'legacy.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE TABLE resources (
      collection TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
      body TEXT NOT NULL, PRIMARY KEY(collection, id)
    ) STRICT;
    INSERT INTO resources VALUES ('agents', 'legacy', 1, '{"name":"旧角色"}');
    PRAGMA user_version = 1;
  `);
  legacy.close();
  const before = readFileSync(file);

  assert.throws(() => new Database(file), /INCOMPATIBLE_DATABASE/);
  assert.deepEqual(readFileSync(file), before);
  const raw = new DatabaseSync(file);
  try {
    assert.equal(Number(raw.prepare('PRAGMA user_version').get()!.user_version), 1);
    assert.deepEqual(
      raw
        .prepare('SELECT collection,id,version FROM resources')
        .all()
        .map((row) => ({ ...row })),
      [{ collection: 'agents', id: 'legacy', version: 1 }],
    );
  } finally {
    raw.close();
  }
});

test('保存点回滚仅撤销内部写入，通知按外层事务结果触发', (t) => {
  const db = new Database();
  t.after(() => db.close());
  const seen: string[] = [];
  db.transaction(() => {
    db.afterCommit(() => seen.push('outer'));
    db.publish('roles', 'outer', 0, 'ok');
    assert.throws(
      () =>
        db.savepoint(() => {
          db.publish('roles', 'nested', 0, 'invalid');
          db.afterCommit(() => seen.push('nested'));
          db.afterRollback(() => seen.push('undo'));
          throw Error('late');
        }),
      /late/,
    );
    assert.deepEqual(seen, ['undo']);
  });
  assert.deepEqual(seen, ['undo', 'outer']);
  assert.equal(db.resource('roles', 'nested'), undefined);
  assert.equal(db.resource('roles', 'outer')?.value, 'ok');
  assert.throws(() =>
    db.transaction(() => {
      db.afterRollback(() => seen.push('first'));
      db.savepoint(() => db.afterRollback(() => seen.push('last')));
      throw Error('late');
    }),
  );
  assert.deepEqual(seen.slice(-2), ['last', 'first']);
});
