import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttp } from '@weave/http';
import {environment} from '../fixtures/business';
import type { Service } from '@weave/core';
async function repositoryApi(t: TestContext, s: Service) {
  const server = createHttp(s).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1/`;
  const session = await fetch(base + 'session');
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { csrf } = await session.json();
  return {
    get: (route: string) => fetch(base + route, { headers: { Cookie: cookie } }),
    post: (route: string, key: string, body: object) => fetch(base + route, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Weave-CSRF': csrf, 'Idempotency-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  };
}

test('初始化需要确定的仓库状态，首次提交只包含已暂存文件', async (t) => {
  const { s, workspaceId, dir } = environment(t, [], {}, false);
  t.after(() => s.close());
  const { get, post } = await repositoryApi(t, s);
  const route = `workspaces/${workspaceId}/git`;
  const missing = await (await get(route)).json();
  assert.equal(missing.status, 'missing');
  const init = { kind: 'init', expectedVersion: missing.version, confirmation: missing.action.confirmation };
  assert.equal((await post(route, 'unconfirmed', { ...init, confirmation: '' })).status, 409);
  const initialized = await (await post(route, 'init', init)).json();
  assert.equal(initialized.status, 'unborn', JSON.stringify(initialized));
  assert.deepEqual(await (await post(route, 'init', init)).json(), initialized);
  const { execFileSync } = await import('node:child_process');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Weave Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(dir, '未暂存'), 'untracked');
  writeFileSync(join(dir, '已暂存'), 'staged');
  git('add', '已暂存');
  const first = { kind: 'initial-commit', expectedVersion: missing.version };
  assert.equal((await post(route, 'stale', { ...first, confirmation: initialized.action.confirmation })).status, 409);
  const staged = await (await get(route)).json();
  assert.deepEqual(staged.staged, ['已暂存']);
  writeFileSync(join(dir, '已暂存'), 'local edit');
  const committed = await (await post(route, 'first', { ...first, confirmation: staged.action.confirmation })).json();
  assert.equal(committed.status, 'ready', JSON.stringify(committed));
  assert.equal(git('show', 'HEAD:已暂存'), 'staged');
  assert.equal(readFileSync(join(dir, '已暂存'), 'utf8'), 'local edit');
  assert.deepEqual(await (await post(route, 'first', { ...first, confirmation: staged.action.confirmation })).json(), committed);
});

test('B02 初始化和首次提交后丢失回执，重启并重放 HTTP 请求不重复提交', async (t) => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const env = environment(t, [], {}, false);
  const { root, dir, workspaceId } = env;
  let s = env.s;
  t.after(() => s.close());
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const route = 'workspaces/' + workspaceId + '/git';
  for (const kind of ['init', 'initial-commit']) {
    const state = await s.repositories.inspect(workspaceId);
    assert.equal(state.action?.kind, kind);
    const body = { kind, expectedVersion: state.version, confirmation: state.action!.confirmation };
    await s.close();
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'tests/fixtures/git-crash.ts', root, workspaceId, JSON.stringify(body)],
      { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(child.status, 73, child.stderr + child.stdout);
    const head = kind === 'init' ? undefined : git('rev-parse', 'HEAD');
    s = env.create();
    s.recover();
    const { post } = await repositoryApi(t, s);
    for (let i = 0; i < 2; i++) {
      const result = await post(route, kind, body);
      assert.equal(result.status, 200);
      assert.equal((await result.json()).status, head ? 'ready' : 'unborn');
    }
    if (head) {
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.equal(git('rev-list', '--count', 'HEAD'), '1');
    } else {
      git('config', 'user.name', 'Weave Fixture');
      git('config', 'user.email', 'fixture@example.invalid');
      git('config', 'commit.gpgSign', 'false');
    }
  }
});
