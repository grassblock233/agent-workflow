import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createShellTools, interpreter } from '@weave/tool-shell';
import { Registry, batch, dispatch } from '@weave/tool';

async function setup(t: TestContext, id?: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'shell 空格 '));
  const notices: unknown[] = [];
  const shell = createShellTools({
    cwd,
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
  return { cwd, run, notices, shell };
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

test('相对路径和绝对路径均可指定默认目录外的启动目录', async (t) => {
  const { cwd, run } = await setup(t, 'agent');
  const outside = await setup(t);
  const expected = await realpath(outside.cwd);
  const command = 'node -e "console.log(process.cwd())"';
  for (const target of [relative(cwd, outside.cwd), outside.cwd]) {
    const args = { command, cwd: target };
    const waiting = await run(args, 'shell', true);
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.wait.kind, 'interaction');
    assert.equal(waiting.wait.prompt.kind, 'shell_approval');
    assert.equal((waiting.wait.prompt.details as { cwd: string }).cwd, expected);

    const result = await run(args);
    assert.equal(result.status, 'success', JSON.stringify(result));
    const data = result.data as { cwd: string; stdout: string };
    assert.equal(data.cwd, expected);
    assert.equal(await realpath(data.stdout.trim()), expected);
  }
  const invalid = await run({ command, cwd: join(outside.cwd, 'missing') }, 'shell', true);
  assert.equal(invalid.status, 'error');
  assert.equal(invalid.code, 'INVALID_CWD');
});
