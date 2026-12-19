import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Service, defaultGrants } from '@weave/core';
import { createHttp } from '@weave/http';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  }).trim();
}

function initRepo(dir: string) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Weave Test');
  git(dir, 'config', 'user.email', 'weave-test@example.invalid');
  git(dir, 'config', 'commit.gpgSign', 'false');
  write(dir, '.git/info/exclude', '.weave/\n');
}

function commitAll(dir: string, message = 'baseline') {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

function write(dir: string, relative: string, content: string) {
  const file = join(dir, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

async function harness(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave workspace git '));
  const service = new Service({
    filename: join(root, 'state.sqlite'),
    stateDir: join(root, 'local'),
    templates: TEMPLATES,
  });
  t.after(async () => {
    await service.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });
  const makeDir = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const project = (dir: string, name = '工程') =>
    service.projects.create({ name, path: dir, templateId: 'blank' });
  return { root, service, makeDir, project };
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

async function rejectsCode(promise: Promise<unknown> | (() => unknown), code: string) {
  await assert.rejects(async () => {
    const value = typeof promise === 'function' ? promise() : promise;
    await value;
  }, (error: unknown) => {
    assert.equal(
      errorCode(error),
      code,
      'expected ' + code + ' but got ' + String(errorCode(error) ?? error),
    );
    return true;
  });
}

async function startHttp(t: TestContext, service: Service) {
  const app = createHttp(service, { auth: 'web' });
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/v1/';
  const sessionResponse = await fetch(base + 'session');
  const cookie = (
    sessionResponse.headers.getSetCookie?.()[0] ??
    sessionResponse.headers.get('set-cookie') ??
    ''
  ).split(';')[0]!;
  t.after(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  return { base, cookie };
}

test('根工程变更清单：暂存/未暂存合并、删除、重命名、未跟踪、冲突与特殊路径，遵循仓库忽略规则', async (t) => {
  const h = await harness(t);
  const dir = h.makeDir('repo');
  initRepo(dir);
  write(dir, 'src/main.ts', 'one\n');
  write(dir, 'docs/unused.md', 'unused\n');
  write(dir, 'old.ts', 'old\n');
  write(dir, 'dup.txt', 'dup baseline\n');
  write(dir, 'keep.txt', 'keep\n');
  commitAll(dir);
  const project = h.project(dir, '根工程');

  // 先制造一个真实的合并冲突，再叠加其他工作区改动。
  git(dir, 'checkout', '-q', '-b', 'other');
  write(dir, 'conflict.txt', 'other\n');
  commitAll(dir, 'other');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'conflict.txt', 'main\n');
  commitAll(dir, 'main');
  const merge = spawnSync('git', ['merge', 'other'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  assert.notEqual(merge.status, 0, '测试夹具应产生合并冲突');
  assert.match(merge.stdout + merge.stderr, /conflict/i);

  write(dir, 'src/main.ts', 'two\n');
  git(dir, 'add', 'src/main.ts');
  write(dir, 'src/main.ts', 'three\n');
  git(dir, 'rm', '-q', 'docs/unused.md');
  git(dir, 'mv', 'old.ts', 'renamed.ts');
  write(dir, 'added.txt', 'added\n');
  git(dir, 'add', 'added.txt');
  // 同一路径：暂存删除 + 未跟踪文件，应合并为一条并保留两种状态提示。
  git(dir, 'rm', '-q', '--cached', 'dup.txt');
  write(dir, 'dup.txt', 'dup untracked\n');
  write(dir, 'notes/idea.md', 'idea\n');
  write(dir, 'space name 中文.txt', 'space\n');
  write(dir, 'line\nbreak.txt', 'newline\n');

  const result = await h.service.workspaceChanges(project.id);
  assert.equal(result.projectId, project.id);
  assert.equal(result.status, 'ready');
  assert.equal(result.root, realpathSync(dir));
  assert.equal(result.repository, realpathSync(dir));
  assert.equal(result.truncated, undefined);

  const byPath = new Map(result.changes.map((change) => [change.path, change]));
  assert.deepEqual(
    result.changes.map((change) => change.path),
    [
      'added.txt',
      'conflict.txt',
      'docs/unused.md',
      'dup.txt',
      'line\nbreak.txt',
      'notes/idea.md',
      'renamed.ts',
      'space name 中文.txt',
      'src/main.ts',
    ],
  );
  assert.equal(result.changes.some((change) => change.path.startsWith('.weave')), false);
  assert.equal(byPath.has('keep.txt'), false);
  assert.equal(byPath.get('added.txt')?.status, 'added');
  assert.equal(byPath.get('added.txt')?.index, 'A');
  assert.equal(byPath.get('added.txt')?.worktree, ' ');
  assert.equal(byPath.get('conflict.txt')?.status, 'conflict');
  assert.ok(['AA', 'UU'].includes(String(byPath.get('conflict.txt')?.index) + String(byPath.get('conflict.txt')?.worktree)));
  assert.deepEqual(byPath.get('docs/unused.md'), {
    path: 'docs/unused.md',
    status: 'deleted',
    index: 'D',
    worktree: ' ',
  });
  // 重复路径合并为一条，保留暂存删除与未跟踪两种提示。
  assert.equal(result.changes.filter((change) => change.path === 'dup.txt').length, 1);
  assert.deepEqual(byPath.get('dup.txt'), {
    path: 'dup.txt',
    status: 'deleted',
    index: 'D',
    worktree: '?',
  });
  assert.deepEqual(byPath.get('line\nbreak.txt'), {
    path: 'line\nbreak.txt',
    status: 'untracked',
    index: '?',
    worktree: '?',
  });
  assert.equal(byPath.get('notes/idea.md')?.status, 'untracked');
  assert.deepEqual(byPath.get('renamed.ts'), {
    path: 'renamed.ts',
    originalPath: 'old.ts',
    status: 'renamed',
    index: 'R',
    worktree: ' ',
  });
  assert.equal(byPath.get('space name 中文.txt')?.status, 'untracked');
  assert.deepEqual(byPath.get('src/main.ts'), {
    path: 'src/main.ts',
    status: 'modified',
    index: 'M',
    worktree: 'M',
  });
  // 只包含清单字段，不返回文件正文。
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('three'), false);
  assert.equal(serialized.includes('dup untracked'), false);
  assert.equal(serialized.includes('newline'), false);
  assert.equal(serialized.includes('diff'), false);

  await rejectsCode(() => h.service.workspaceChanges('missing-project'), 'PROJECT_NOT_FOUND');
});

test('子目录工程按路径组件限定范围：app/ 不匹配 app-old/，仅工程外变更时为空', async (t) => {
  const h = await harness(t);
  const repo = h.makeDir('repo');
  initRepo(repo);
  write(repo, 'app/main.ts', 'app\n');
  write(repo, 'app/keep.txt', 'keep\n');
  write(repo, 'app-old/main.ts', 'old app\n');
  write(repo, 'backend/server.ts', 'server\n');
  write(repo, 'empty/keep.txt', 'empty\n');
  commitAll(repo);
  const appProject = h.project(join(repo, 'app'), '子目录工程');
  const emptyProject = h.project(join(repo, 'empty'), '空范围工程');

  // 工程外改动不进入清单。
  write(repo, 'app-old/main.ts', 'changed outside\n');
  write(repo, 'backend/server.ts', 'changed outside\n');
  assert.deepEqual((await h.service.workspaceChanges(appProject.id)).changes, []);
  assert.deepEqual((await h.service.workspaceChanges(emptyProject.id)).changes, []);

  // 工程内改动只返回工程相对路径。
  write(repo, 'app/main.ts', 'changed inside\n');
  write(repo, 'app/new.txt', 'new\n');
  write(repo, 'app-old/new.txt', 'old new\n');
  const scoped = await h.service.workspaceChanges(appProject.id);
  assert.equal(scoped.status, 'ready');
  assert.equal(scoped.root, realpathSync(join(repo, 'app')));
  assert.equal(scoped.repository, realpathSync(repo));
  assert.deepEqual(
    scoped.changes.map((change) => [change.path, change.status]),
    [
      ['main.ts', 'modified'],
      ['new.txt', 'untracked'],
    ],
  );
  assert.equal(JSON.stringify(scoped).includes('app-old'), false);
  assert.equal(JSON.stringify(scoped).includes('backend'), false);
  // 另一个子目录仍然没有工程内变更。
  assert.deepEqual((await h.service.workspaceChanges(emptyProject.id)).changes, []);

  // 原有基线接口仍要求工作区位于仓库根目录；只读清单不受此限制。
  await assert.rejects(
    () => h.service.repositories.inspect(appProject.id),
    (error: unknown) => /WORKSPACE_NOT_REPOSITORY_ROOT/.test(String((error as Error).message)),
  );
  const rootProject = h.project(repo, '仓库根工程');
  const baseline = await h.service.repositories.inspect(rootProject.id);
  assert.equal(baseline.status, 'ready');
  assert.equal(baseline.root, realpathSync(repo));
});

test('重命名跨界：内部重命名显示两端，移入只显示新增，移出只显示删除且不泄露外部路径', async (t) => {
  const h = await harness(t);
  const repo = h.makeDir('repo');
  initRepo(repo);
  write(repo, 'app/stay.txt', 'stay\n');
  write(repo, 'app/oldname.ts', 'old\n');
  write(repo, 'app/leave.ts', 'leave\n');
  write(repo, 'outside/enter.ts', 'enter\n');
  write(repo, 'outside/unrelated.ts', 'unrelated\n');
  commitAll(repo);
  const project = h.project(join(repo, 'app'), '重命名工程');

  git(repo, 'mv', 'app/oldname.ts', 'app/newname.ts');
  git(repo, 'mv', 'outside/enter.ts', 'app/entered.ts');
  git(repo, 'mv', 'app/leave.ts', 'outside/left.ts');

  const result = await h.service.workspaceChanges(project.id);
  assert.deepEqual(
    result.changes.map((change) => [change.path, change.status, change.index, change.worktree]),
    [
      ['entered.ts', 'added', 'A', ' '],
      ['leave.ts', 'deleted', 'D', ' '],
      ['newname.ts', 'renamed', 'R', ' '],
    ],
  );
  const renamed = result.changes.find((change) => change.path === 'newname.ts');
  assert.equal(renamed?.originalPath, 'oldname.ts');
  const entered = result.changes.find((change) => change.path === 'entered.ts');
  assert.equal(entered?.originalPath, undefined);
  const left = result.changes.find((change) => change.path === 'leave.ts');
  assert.equal(left?.originalPath, undefined);
  assert.equal(result.changes.some((change) => change.path.startsWith('..')), false);
  // 移出文件的新路径、移入文件的原路径都不返回。
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('outside'), false);
  assert.equal(serialized.includes('enter.ts'), false);
  assert.equal(serialized.includes('left.ts'), false);
});

test('空仓库、无仓库、读取失败与无效工程目录的显式状态', async (t) => {
  const h = await harness(t);

  // 空仓库（无首次提交）：列出已暂存与未跟踪文件，允许空列表。
  const unborn = h.makeDir('unborn');
  initRepo(unborn);
  write(unborn, 'staged.txt', 'staged\n');
  git(unborn, 'add', 'staged.txt');
  write(unborn, 'loose.txt', 'loose\n');
  const unbornProject = h.project(unborn, '未提交工程');
  const unbornResult = await h.service.workspaceChanges(unbornProject.id);
  assert.equal(unbornResult.status, 'unborn');
  assert.equal(unbornResult.repository, realpathSync(unborn));
  assert.deepEqual(
    unbornResult.changes.map((change) => [change.path, change.status, change.index, change.worktree]),
    [
      ['loose.txt', 'untracked', '?', '?'],
      ['staged.txt', 'added', 'A', ' '],
    ],
  );
  const emptyUnborn = h.makeDir('empty-unborn');
  initRepo(emptyUnborn);
  const emptyUnbornProject = h.project(emptyUnborn, '空未提交工程');
  const emptyUnbornResult = await h.service.workspaceChanges(emptyUnbornProject.id);
  assert.equal(emptyUnbornResult.status, 'unborn');
  assert.deepEqual(emptyUnbornResult.changes, []);

  // 无仓库：返回 missing，不抛错，也不读取上级目录。
  const noRepo = h.makeDir('norepo');
  write(noRepo, 'file.txt', 'file\n');
  const noRepoProject = h.project(noRepo, '无仓库工程');
  const noRepoResult = await h.service.workspaceChanges(noRepoProject.id);
  assert.equal(noRepoResult.status, 'missing');
  assert.equal(noRepoResult.repository, null);
  assert.deepEqual(noRepoResult.changes, []);

  // 仓库无法读取（.git 不可读）：明确报错，不当作“没有仓库”。
  const broken = h.makeDir('broken');
  initRepo(broken);
  write(broken, 'a.txt', 'a\n');
  commitAll(broken);
  const brokenProject = h.project(broken, '损坏仓库工程');
  const gitDir = join(broken, '.git');
  chmodSync(gitDir, 0o000);
  try {
    await rejectsCode(() => h.service.workspaceChanges(brokenProject.id), 'REPOSITORY_UNAVAILABLE');
  } finally {
    chmodSync(gitDir, 0o755);
  }
  // 子目录工程同样识别上级仓库不可读。
  write(broken, 'sub/a.txt', 'sub\n');
  commitAll(broken);
  const subProject = h.project(join(broken, 'sub'), '子目录损坏工程');
  chmodSync(gitDir, 0o000);
  try {
    await rejectsCode(() => h.service.workspaceChanges(subProject.id), 'REPOSITORY_UNAVAILABLE');
  } finally {
    chmodSync(gitDir, 0o755);
  }

  // 无效工程目录：未知工程与目录已丢失的工程给出明确错误码。
  await rejectsCode(() => h.service.workspaceChanges('does-not-exist'), 'PROJECT_NOT_FOUND');
  const legacyDir = h.makeDir('legacy-gone');
  const legacy = h.service.library.publish('workspaces', {
    name: '旧工作区',
    path: realpathSync(legacyDir),
    grants: defaultGrants,
  });
  rmSync(legacyDir, { recursive: true, force: true });
  await rejectsCode(() => h.service.workspaceChanges(legacy.id), 'PROJECT_PATH_CHANGED');
  const goneDir = h.makeDir('project-gone');
  const goneProject = h.project(goneDir, '消失的工程');
  rmSync(goneDir, { recursive: true, force: true });
  await rejectsCode(() => h.service.workspaceChanges(goneProject.id), 'PROJECT_PATH_CHANGED');
});

test('HTTP：只读清单路由按工程返回，并保留原基线接口的仓库根目录要求', async (t) => {
  const h = await harness(t);
  const repo = h.makeDir('repo');
  initRepo(repo);
  write(repo, 'app/main.ts', 'app\n');
  write(repo, 'app-old/main.ts', 'old\n');
  commitAll(repo);
  const project = h.project(join(repo, 'app'), '接口工程');
  write(repo, 'app/main.ts', 'changed\n');
  write(repo, 'app-old/main.ts', 'outside changed\n');
  const { base, cookie } = await startHttp(t, h.service);

  const unauthorized = await fetch(base + 'workspaces/' + project.id + '/git/changes');
  assert.equal(unauthorized.status, 403);
  assert.equal(((await unauthorized.json()) as { code: string }).code, 'SESSION_REQUIRED');

  const response = await fetch(base + 'workspaces/' + project.id + '/git/changes', {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    projectId: string;
    status: string;
    changes: { path: string; status: string }[];
  };
  assert.equal(body.projectId, project.id);
  assert.equal(body.status, 'ready');
  assert.deepEqual(
    body.changes.map((change) => [change.path, change.status]),
    [['main.ts', 'modified']],
  );
  assert.equal(JSON.stringify(body).includes('app-old'), false);

  const missing = await fetch(base + 'workspaces/no-such-project/git/changes', {
    headers: { cookie },
  });
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code: string }).code, 'PROJECT_NOT_FOUND');

  // 原有基线接口仍要求仓库根目录。
  const baseline = await fetch(base + 'workspaces/' + project.id + '/git', { headers: { cookie } });
  assert.equal(baseline.status, 400);
  assert.equal(
    ((await baseline.json()) as { code: string }).code,
    'WORKSPACE_NOT_REPOSITORY_ROOT',
  );
});

test('B06 工程元数据按实际状态显示，忽略规则不影响已跟踪文件', async (t) => {
  const h = await harness(t);
  const dir = h.makeDir('metadata');
  initRepo(dir);
  write(dir, '.git/info/exclude', '');
  const project = h.project(dir);
  const paths = async () => (await h.service.workspaceChanges(project.id)).changes.map(c => c.path);
  assert.ok((await paths()).includes('.weave/project.json'));
  write(dir, '.weave/owned.txt', 'first');
  git(dir, 'add', '.weave/owned.txt');
  git(dir, 'commit', '-m', 'track one file');
  write(dir, '.git/info/exclude', '.weave/\n');
  assert.deepEqual(await paths(), []);
  write(dir, '.weave/owned.txt', 'second');
  write(dir, 'new.txt', 'local');
  assert.deepEqual(await paths(), ['.weave/owned.txt', 'new.txt']);
});

test('B04 原路径替换仓库后原确认失效，显式空提交不包含未跟踪文件', async (t) => {
  const h = await harness(t);
  const dir = h.makeDir('replacement');
  initRepo(dir);
  const { id } = h.project(dir);
  const repos = h.service.repositories;
  const before = await repos.inspect(id);
  const submit = (state: typeof before, key: string) => {
    const body = { kind: 'initial-commit', confirmation: state.action!.confirmation, expectedVersion: state.version };
    return repos.initialize(id, state.version, body.kind, body.confirmation, {
      subject: 'local', command: 'POST workspace/git', target: id, body, key,
    });
  };
  renameSync(join(dir, '.git'), join(h.root, 'backup'));
  initRepo(dir);
  await assert.rejects(submit(before, 'stale'), /GIT_STATE_CHANGED/);
  const after = await repos.inspect(id);
  assert.equal(after.status, 'unborn');
  write(dir, 'private.txt', 'local');
  const committed = await submit(after, 'empty');
  assert.equal(committed.status, 'ready');
  assert.equal(git(dir, 'ls-tree', '--name-only', 'HEAD'), '');
  assert.deepEqual(await submit(after, 'empty'), committed);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1');
});

test('B01 B02 无仓库和空仓库在 Core 和 HTTP 启动前拒绝，脏目录仍可运行文本图', async (t) => {
  const h = await harness(t);
  const dir = h.makeDir('start');
  const project = h.project(dir);
  const {base,cookie} = await startHttp(t,h.service);
  const { csrf } = await (await fetch(base+'session',{headers:{cookie}})).json();
  const input = { workflowId:'main', inputs:{task:'原文'} };
  const start = () => h.service.startProject(project.id,input);
  for (const code of ['GIT_NOT_INITIALIZED','GIT_INITIAL_COMMIT_REQUIRED']) {
    await assert.rejects(start(),new RegExp(code));
    await assert.rejects(h.service.start({...input,workspaceId:project.id}),new RegExp(code));
    for(const path of ['projects/'+project.id+'/runs','runs']) {
      const response = await fetch(base+path, { method:'POST', headers:{cookie,'Content-Type':'application/json','X-Weave-CSRF':csrf,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({...input,workspaceId:project.id}) });
      assert.equal((await response.json()).code,code);
    }
    assert.equal(h.service.projects.runs(project.id).length,0);
    if (code==='GIT_NOT_INITIALIZED') initRepo(dir);
  }
  git(dir,'commit','--allow-empty','-m','initial');
  write(dir,'dirty.txt','untracked');
  const run=await start();
  await h.service.idle();
  assert.deepEqual(h.service.snapshot(run.id).output,{task:'原文'});
});
