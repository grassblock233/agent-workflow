import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { PROJECT_FORMAT, ProjectLeaseRegistry, tryManifestAt, weaveDir } from '@weave/projects';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Node 的测试运行器给子进程设置 NODE_TEST_CONTEXT；普通子进程需要清掉它才能正常执行脚本。 */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function failure(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw Error('EXPECTED_FAILURE');
}

function setup(t: TestContext, options: ConstructorParameters<typeof ProjectLeaseRegistry>[0] = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave leases '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const manifest = (path: string, id = 'project-1') =>
    writeFileSync(
      join(weaveDir(path), 'project.json'),
      JSON.stringify({
        format: PROJECT_FORMAT,
        id,
        name: '工程',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        handoffs: [],
      }),
    );
  const project = (name: string, id = 'project-1') => {
    const path = dir(name);
    mkdirSync(weaveDir(path), { recursive: true });
    manifest(path, id);
    return path;
  };
  const registry = (extra: ConstructorParameters<typeof ProjectLeaseRegistry>[0] = {}) =>
    new ProjectLeaseRegistry({ sweepIntervalMs: false, ...options, ...extra });
  return { root, dir, project, manifest, registry };
}

function childScript(body: string) {
  return `
    import { ProjectLeaseRegistry } from '@weave/projects';
    const registry = new ProjectLeaseRegistry({ sweepIntervalMs: false });
    const path = process.argv[1];
    try {
      const handle = registry.acquire(path, 'child');
      console.log('ACQUIRED');
      ${body}
      registry.release(handle);
      process.exitCode = 0;
    } catch (error) {
      console.log(error.message);
      process.exitCode = 2;
    }
  `;
}

function runChild(path: string, body = '') {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript(body), path],
      { cwd: ROOT, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

test('跨进程互斥：两个独立进程争用同一目录，释放后可获取', async (t) => {
  const { project, registry } = setup(t);
  const path = project('dir');
  const parent = registry();
  t.after(() => parent.close());
  const handle = parent.acquire(path, 'parent');

  const busy = await runChild(path, '');
  assert.equal(
    busy.code,
    2,
    `path=${path} info=${JSON.stringify(parent.info(handle))} stdout=${busy.stdout} stderr=${busy.stderr}`,
  );
  assert.match(busy.stdout, /^PROJECT_BUSY/);

  // 子进程退出后锁仍由父进程的目录描述符持有。
  const busyAgain = await runChild(path, '');
  assert.equal(busyAgain.code, 2);

  parent.release(handle);
  const free = await runChild(path, '');
  assert.equal(free.code, 0, free.stdout + free.stderr);
  assert.match(free.stdout, /ACQUIRED/);
});

test('持有者退出后自动释放，普通子进程不延长锁寿命', async (t) => {
  const { project, registry } = setup(t);
  const path = project('holder');
  const parent = registry();
  t.after(() => parent.close());
  const holder = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      childScript('setInterval(() => {}, 1000); await new Promise(() => {});'),
      path,
    ],
    { cwd: ROOT, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => holder.kill('SIGKILL'));
  let output = '';
  holder.stdout.on('data', (chunk) => (output += String(chunk)));
  while (!output.includes('ACQUIRED')) {
    if (holder.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.match(output, /ACQUIRED/, '子进程应已持有锁');
  assert.match(failure(() => parent.acquire(path, 'parent')).message, /^PROJECT_BUSY/);

  holder.kill('SIGKILL');
  await once(holder, 'exit');
  const handle = parent.acquire(path, 'parent');

  // 普通子进程存活不应延长持锁时间：父进程释放后立即可以取得。
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    stdio: 'ignore',
  });
  t.after(() => sleeper.kill('SIGKILL'));
  parent.release(handle);
  const competitor = registry();
  t.after(() => competitor.close());
  const next = competitor.acquire(path, 'competitor');
  assert.ok(next);
  assert.equal(sleeper.exitCode, null, '普通子进程仍在运行');
});

test('符号链接别名互斥；同进程按设备号和 inode 复用同一把锁', async (t) => {
  const { root, project, registry } = setup(t);
  const path = project('real');
  const alias = join(root, 'alias');
  symlinkSync(path, alias, 'dir');
  const parent = registry();
  t.after(() => parent.close());
  const handle = parent.acquire(path, 'parent');

  const busy = await runChild(alias, '');
  assert.equal(busy.code, 2, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /^PROJECT_BUSY/);

  const aliasHandle = parent.acquire(alias, 'alias');
  assert.notEqual(aliasHandle, handle);
  assert.equal(parent.info(aliasHandle).path, path);
  parent.release(handle);
  // 同进程复用同一打开文件描述，别名仍持有引用。
  const competitor = registry();
  t.after(() => competitor.close());
  assert.match(failure(() => competitor.acquire(path, 'other')).message, /^PROJECT_BUSY/);
  parent.release(aliasHandle);
  const acquired = competitor.acquire(path, 'other');
  assert.ok(acquired);
  competitor.release(acquired);
});

test('移动或替换 .weave 不丢锁，锁住根目录覆盖创建清单之前', async (t) => {
  const { project, manifest, dir, registry, root } = setup(t);
  const path = project('moved-weave');
  const parent = registry();
  t.after(() => parent.close());
  const handle = parent.acquire(path, 'parent');
  renameSync(weaveDir(path), join(root, 'old-weave'));
  mkdirSync(weaveDir(path), { recursive: true });
  manifest(path, 'project-1');
  const competitor = registry();
  t.after(() => competitor.close());
  assert.match(failure(() => competitor.acquire(path, 'other')).message, /^PROJECT_BUSY/);

  const empty = dir('empty');
  const before = parent.acquire(empty, 'before-weave');
  assert.match(failure(() => competitor.acquire(empty, 'other')).message, /^PROJECT_BUSY/);
  parent.release(before);
  competitor.release(parent.acquire(empty, 'after'));
  parent.release(handle);
});

test('锁工具缺失拒绝写入，不降级为无锁', (t) => {
  const { project, registry } = setup(t);
  const path = project('no-tool');
  const broken = registry({ flock: '/definitely/missing/util-linux-flock' });
  t.after(() => broken.close());
  const error = failure(() => broken.acquire(path, 'parent'));
  assert.match(error.message, /^PROJECT_LOCK_UNAVAILABLE/);
  assert.equal((error as Error & { status?: number }).status, 503);
  // 目录未被错误标记为占用，安装工具后可以正常取得。
  const healthy = registry();
  t.after(() => healthy.close());
  const handle = healthy.acquire(path, 'parent');
  assert.ok(handle);
});

test('目录权限不足时给出可诊断的锁权限错误', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;
  const { project, registry } = setup(t);
  const path = project('permission');
  chmodSync(path, 0o000);
  const broken = registry();
  t.after(() => broken.close());
  try {
    const error = failure(() => broken.acquire(path, 'parent'));
    assert.match(error.message, /^PROJECT_LOCK_PERMISSION/);
  } finally {
    chmodSync(path, 0o700);
  }
});

test('目录被替换、路径失效与清单不匹配分别诊断，写入前核对身份', (t) => {
  const { project, dir, manifest, registry, root } = setup(t);
  const path = project('replace');
  const parent = registry();
  t.after(() => parent.close());
  const handle = parent.acquire(path, 'parent', { projectId: 'project-1' });
  assert.doesNotThrow(() => parent.assertWritable('project-1'));

  // 清单身份变化后写入前核对失败。
  manifest(path, 'other-project');
  const mismatch = failure(() => parent.assertWritable('project-1'));
  assert.match(mismatch.message, /^PROJECT_IDENTITY_MISMATCH/);
  manifest(path, 'project-1');

  // 目录被替换为新目录（新的 inode）。
  const old = join(root, 'replaced-old');
  renameSync(path, old);
  mkdirSync(weaveDir(path), { recursive: true });
  writeFileSync(
    join(weaveDir(path), 'project.json'),
    JSON.stringify({
      format: PROJECT_FORMAT,
      id: 'project-1',
      name: '新目录',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      handoffs: [],
    }),
  );
  const changed = failure(() => parent.assertWritable('project-1'));
  assert.match(changed.message, /^PROJECT_PATH_CHANGED/);

  // 另一个工程持有锁时路径失效诊断。
  const path2 = project('gone', 'project-2');
  const handle2 = parent.acquire(path2, 'parent', { projectId: 'project-2' });
  rmSync(path2, { recursive: true, force: true });
  const missing = failure(() => parent.assertWritable('project-2'));
  assert.match(missing.message, /^PROJECT_PATH_CHANGED/);
  // 释放不再抛错。
  parent.release(handle);
  parent.release(handle2);
  parent.release(handle);
});

test('编辑引用按假时钟过期，续约与重复释放幂等，写入引用不因编辑过期丢失', (t) => {
  const { project, registry } = setup(t);
  const path = project('ttl');
  let now = 1_000_000;
  const parent = registry({ now: () => now, editorTtlMs: 120_000 });
  t.after(() => parent.close());
  const editor = parent.acquire(path, 'page-a', {
    projectId: 'project-1',
    reason: 'editor',
    ttlMs: 120_000,
  });
  const run = parent.retain(editor, 'run', { owner: 'run-1' });
  const competitor = registry();
  t.after(() => competitor.close());
  now += 119_000;
  assert.equal(parent.renew(editor, 120_000), now + 120_000);
  now += 100_000;
  parent.sweep();
  assert.equal(parent.referenceCount('project-1'), 2, '续约后编辑引用仍有效');
  now += 25_000;
  parent.sweep();
  assert.equal(parent.referenceCount('project-1'), 1, '超过 120 秒未续约只回收编辑引用');
  assert.match(failure(() => competitor.acquire(path, 'other')).message, /^PROJECT_BUSY/);
  assert.throws(() => parent.renew(editor), /PROJECT_LEASE_INVALID/);
  parent.release(editor);
  parent.release(editor);
  assert.equal(parent.referenceCount('project-1'), 1);
  parent.release(run);
  parent.release(run);
  const acquired = competitor.acquire(path, 'other');
  competitor.release(acquired);
});

test('写入前核对：没有引用时拒绝写入，排空写入后才关闭描述符', (t) => {
  const { project, registry } = setup(t);
  const path = project('write');
  const parent = registry();
  t.after(() => parent.close());
  const handle = parent.acquire(path, 'editor', { projectId: 'project-1', reason: 'editor' });
  let order: string[] = [];
  parent.withWrite('project-1', () => {
    order.push('write');
  });
  assert.deepEqual(order, ['write']);
  assert.throws(() => parent.assertWritable('project-other'), /PROJECT_LEASE_MISSING/);
  parent.release(handle);
  assert.throws(() => parent.assertWritable('project-1'), /PROJECT_LEASE_MISSING/);
  const competitor = registry();
  t.after(() => competitor.close());
  const next = competitor.acquire(path, 'other');
  competitor.release(next);
});

test('open 校验清单并拒绝身份不符的工程，保留已有引用', (t) => {
  const { project, registry } = setup(t);
  const path = project('identity', 'project-1');
  const parent = registry();
  t.after(() => parent.close());
  const handle = parent.acquire(path, 'editor', { projectId: 'project-1' });
  assert.throws(
    () => parent.acquire(path, 'intruder', { projectId: 'project-2' }),
    /PROJECT_IDENTITY_MISMATCH/,
  );
  assert.equal(parent.referenceCount('project-1'), 1);
  assert.doesNotThrow(() => parent.assertWritable('project-1'));
  assert.ok(tryManifestAt(path));
  parent.release(handle);
});
