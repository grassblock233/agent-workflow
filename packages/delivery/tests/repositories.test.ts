import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database, type Versioned } from '@weave/dao';
import type { Workspace } from '@weave/contracts';
import type { Base } from '@weave/workflow-modules/task-execution';
import { Repositories, type ReviewedRun } from '../src/repositories';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'weave delivery repository ')));
  const run = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  run('init', '-b', 'main');
  run('config', 'user.name', 'Weave Fixture');
  run('config', 'user.email', 'fixture@example.invalid');
  run('config', 'commit.gpgSign', 'false');
  writeFileSync(join(root, 'note.txt'), '旧标题\n');
  run('add', 'note.txt');
  run('commit', '-m', 'baseline');
  const baseSha = run('rev-parse', 'HEAD');
  run('checkout', '-b', 'codex/task');
  writeFileSync(join(root, 'note.txt'), '新标题\n');
  run('add', 'note.txt');
  run('commit', '-m', 'delivery');
  const sha = run('rev-parse', 'HEAD');
  run('checkout', 'main');
  const base: Base = {
    root,
    sha: baseSha,
    common: realpathSync(join(root, run('rev-parse', '--git-common-dir'))),
  };
  const db = new Database(':memory:');
  const workspace: Versioned<Workspace> = {
    id: 'ws',
    version: 1,
    value: { name: '工程', path: root, grants: {}, write: true },
    deleted: false,
  };
  const reviewed = new Map<string, ReviewedRun>();
  reviewed.set('run-1', {
    version: 3,
    workspaceId: 'ws',
    delivery: {
      base,
      value: {
        sha,
        branch: 'codex/task',
        review: { candidate: sha, passed: true },
      },
    },
  });
  const changes: string[] = [];
  const repositories = new Repositories(
    db,
    (id) => {
      if (id !== workspace.id) throw Error('RESOURCE_NOT_FOUND workspaces/' + id);
      return workspace;
    },
    (id) => {
      const row = reviewed.get(id);
      if (!row) throw Error('RUN_NOT_FOUND');
      return row;
    },
    (id) => changes.push(id),
  );
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, run, base, sha, db, workspace, reviewed, changes, repositories };
}

test('仓库状态、受审文件、差异与归档从 Git 对象读取', async (t) => {
  const { base, sha, repositories } = fixture(t);
  const status = await repositories.inspect('ws');
  assert.equal(status.status, 'ready');
  assert.equal(status.head, base.sha);
  const overview = await repositories.overview('run-1');
  assert.equal(overview.version, 3);
  assert.equal(overview.base, base.sha);
  assert.equal(overview.sha, sha);
  assert.equal(overview.deliveryBranch, 'codex/task');
  assert.equal(overview.currentBranch, 'refs/heads/main');
  assert.equal(overview.currentHead, base.sha);
  assert.equal(overview.merged, false);
  assert.equal(overview.applyError, undefined);
  assert.deepEqual(overview.changes, [{ status: 'M', path: 'note.txt' }]);
  const files = await repositories.files('run-1');
  assert.equal(files.sha, sha);
  assert.ok(files.files.some((file) => file.path === 'note.txt'));
  const file = await repositories.file('run-1', 'note.txt');
  assert.equal(file.text, '新标题\n');
  const diff = await repositories.diff('run-1');
  assert.match(diff.patch, /新标题/);
  const archive = await repositories.archive('run-1');
  assert.equal(archive.sha, sha);
  assert.equal(archive.bytes.subarray(0, 2).toString(), 'PK');
  await assert.rejects(() => repositories.file('run-1', '../secret'), /INVALID_DELIVERY_PATH/);
});

test('应用受审结果：确认与版本校验、快进当前分支并避免重复应用', async (t) => {
  const { root, run, base, sha, repositories, changes } = fixture(t);
  await assert.rejects(
    async () =>
      repositories.apply(
        'run-1',
        {
          confirmed: false,
          expectedVersion: 3,
          expectedBranch: 'refs/heads/main',
          expectedHead: base.sha,
          reviewedSha: sha,
        },
        { subject: 'local', command: 'POST run/delivery/apply', target: 'run-1', key: 'apply-1', body: {} },
      ),
    /DELIVERY_CONFIRMATION_REQUIRED/,
  );
  const command = {
    subject: 'local',
    command: 'POST run/delivery/apply',
    target: 'run-1',
    key: 'apply-2',
    body: {},
  };
  await assert.rejects(
    async () =>
      repositories.apply(
        'run-1',
        {
          confirmed: true,
          expectedVersion: 2,
          expectedBranch: 'refs/heads/main',
          expectedHead: base.sha,
          reviewedSha: sha,
        },
        command,
      ),
    /VERSION_CONFLICT/,
  );
  const result = await repositories.apply(
    'run-1',
    {
      confirmed: true,
      expectedVersion: 3,
      expectedBranch: 'refs/heads/main',
      expectedHead: base.sha,
      reviewedSha: sha,
    },
    command,
  );
  assert.deepEqual(result, {
    branch: 'refs/heads/main',
    before: base.sha,
    sha,
    merged: true,
  });
  assert.equal(run('rev-parse', 'HEAD'), sha);
  assert.deepEqual(changes, ['run-1']);
  await assert.rejects(
    async () =>
      repositories.apply(
        'run-1',
        {
          confirmed: true,
          expectedVersion: 3,
          expectedBranch: 'refs/heads/main',
          expectedHead: sha,
          reviewedSha: sha,
        },
        { ...command, key: 'apply-3' },
      ),
    /ALREADY_APPLIED/,
  );
  assert.equal(run('rev-parse', 'HEAD'), sha);
  void root;
});

test('受审结果缺少审查通过、分支或候选 SHA 时拒绝交付', async (t) => {
  const { reviewed, repositories } = fixture(t);
  const valid = reviewed.get('run-1')!;
  reviewed.set('run-unreviewed', {
    ...valid,
    delivery: {
      base: (valid.delivery as { base: Base }).base,
      value: {
        sha: 'a'.repeat(40),
        branch: 'refs/heads/main',
        review: { candidate: 'a'.repeat(40), passed: false },
      },
    },
  });
  await assert.rejects(() => repositories.overview('run-unreviewed'), /DELIVERY_NOT_FOUND/);
  reviewed.set('run-missing', { ...valid, delivery: undefined });
  await assert.rejects(() => repositories.overview('run-missing'), /DELIVERY_NOT_FOUND/);
});
