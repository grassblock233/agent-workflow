import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShellTools, interpreter } from '@weave/tool-shell';
import { Registry, batch, dispatch } from '@weave/tool';

async function setup(t: TestContext, id?: string, restrictCwd = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'shell 空格 '));
  const notices: unknown[] = [];
  const shell = createShellTools({
    cwd,
    restrictCwd,
    owner: id ? { id, notify: (v) => notices.push(v) } : undefined,
    stream: () => ({ write: (s) => s, end: () => '' }),
    grace: 200,
  });
  const registry = new Registry(shell.tools);
  const run = async (args: object, name = 'shell', ask = false) => {
    const b = batch(registry, [{ name, id: 'x', arguments: args }]);
    await dispatch(b, registry, { policy: () => (ask ? 'ask' : 'allow') });
    return b.entries[0].result!;
  };
  t.after(async () => {
    await shell.close();
    await rm(cwd, { recursive: true, force: true });
  });
  return { run, notices, shell };
}
test('独立节点拒绝后台、前台审批、显式解释器和长时限', async (t) => {
  const { run } = await setup(t);
  assert.throws(() => interpreter('weave-missing-shell'));
  assert.equal((await run({ command: 'echo ok', background: true })).status, 'error');
  const wait = await run({ command: 'echo ok', timeout_ms: 900000 }, 'shell', true);
  assert.match(JSON.stringify(wait), /900000/);
  const r = await run({ command: 'echo ok', timeout_ms: 900000 });
  assert.equal(r.status, 'success', JSON.stringify(r));
  assert.match(r.modelContent, /ok/);
  const f = await run({ command: 'exit 7' });
  assert.equal(f.status, 'error');
  assert.match(f.modelContent, /"code":7/);
});
test('Windows 超长命令同步启动失败时直接返回工具错误，不进入核对', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { run } = await setup(t);
  const result = await run({ command: '#' + 'x'.repeat(20613) });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'SPAWN_FAILED');
  assert.match(result.modelContent, /命令行过长/);
});
test('超时、隔离所有权和回收', async (t) => {
  const a = await setup(t, 'A'),
    b = await setup(t, 'B');
  const command = process.platform === 'win32' ? 'Start-Sleep 20' : 'sleep 20';
  const r = await a.run({ command, timeout_ms: 100 });
  assert.match(JSON.stringify(r), /timeout/);
  const bg = await a.run({ command, background: true });
  assert.equal(bg.status, 'success');
  const { process_id } = bg.data as { process_id: string };
  assert.equal((await b.run({ process_id }, 'shell_stop')).status, 'error');
  assert.equal((await a.run({ process_id }, 'shell_stop')).status, 'success');
  assert.equal((await a.run({ process_id }, 'shell_stop')).status, 'success');
  assert.equal(await a.shell.close(), true);
  assert.equal(a.notices.length, 1);
  assert.equal(b.notices.length, 0);
});
test('环境变量白名单，截断有提示', async (t) => {
  const { run } = await setup(t);
  const r = await run({
    command:
      'node -e "console.log(String(process.env.WEAVE_TEST_SECRET));console.log(String(42).repeat(40000))"',
  });
  assert.equal(r.status, 'success');
  assert.match(r.modelContent, /undefined/);
  assert.match(r.modelContent, /省略/);
  assert.ok(Array.from(r.modelContent).length <= 30000);
});

test('限制工作目录时越界目录在审批和免审批两种模式下均被预检拒绝', async (t) => {
  const { run } = await setup(t, undefined, true);
  for (const ask of [false, true]) {
    const result = await run({ command: 'echo ok', cwd: '..' }, 'shell', ask);
    assert.equal(result.status, 'error');
    assert.match(JSON.stringify(result), /CWD_OUTSIDE_WORKSPACE/);
  }
  assert.equal((await run({ command: 'echo ok', cwd: '.' })).status, 'success');
});
