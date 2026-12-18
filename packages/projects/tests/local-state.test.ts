import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_FORMAT,
  LocalState,
  PROJECT_FORMAT,
  writeManifestFile,
  type ProjectManifest,
} from '@weave/projects';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave local state '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (...parts: string[]) => join(root, ...parts);
  const dir = (name: string) => {
    const path = at(name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const project = (name: string, id: string, overrides: Partial<ProjectManifest> = {}) => {
    const path = at(name);
    writeManifestFile(path, {
      format: PROJECT_FORMAT,
      id,
      name,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      handoffs: [],
      ...overrides,
    });
    return path;
  };
  return { root, at, dir, project };
}

test('无 stateDir：最近列表与凭据仅保存在内存，不同实例互不影响', (t) => {
  const { root, project } = setup(t);
  const projectPath = project('memory-project', 'p1');
  const before = readdirSync(root);
  assert.deepEqual(before, ['memory-project']);

  const state = new LocalState();
  assert.deepEqual(state.recent(), []);
  assert.equal(state.entry('p1'), undefined);
  assert.equal(state.credential('default'), undefined);
  assert.deepEqual(state.credentialValues(), []);

  state.touchRecent({
    projectId: 'p1',
    path: projectPath,
    name: '内存工程',
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
    templateId: 'blank',
  });
  assert.deepEqual(state.recent(), [
    {
      projectId: 'p1',
      path: projectPath,
      name: '内存工程',
      lastOpenedAt: '2026-01-01T00:00:00.000Z',
      exists: true,
      templateId: 'blank',
    },
  ]);
  assert.deepEqual(state.entry('p1'), state.recent()[0]);
  state.setCredential('default', 'memory-key');
  assert.equal(state.credential('default'), 'memory-key');
  assert.deepEqual(state.credentialValues(), ['memory-key']);
  assert.deepEqual(readdirSync(root), before, '无 stateDir 时不应写出本机状态文件');

  // 存在性按当前工程清单实时计算，删除工程目录后立即变为不存在。
  rmSync(projectPath, { recursive: true, force: true });
  assert.equal(state.recent()[0].exists, false);
  assert.equal(state.forget('p1'), true);
  assert.equal(state.forget('p1'), false);
  assert.deepEqual(state.recent(), []);

  const other = new LocalState();
  assert.deepEqual(other.recent(), []);
  assert.equal(other.credential('default'), undefined);
  assert.deepEqual(readdirSync(root), []);
});

test('stateDir：初始化状态文件、recent 排序/去重、工程存在性核验与重开恢复', (t) => {
  const { at, project } = setup(t);
  const stateDir = at('local');
  const state = new LocalState(stateDir);
  assert.equal(existsSync(at('local', 'recent.json')), true);
  assert.equal(existsSync(at('local', 'credentials.json')), true);
  assert.deepEqual(JSON.parse(readFileSync(at('local', 'recent.json'), 'utf8')), {
    format: LOCAL_FORMAT,
    recent: [],
  });
  assert.deepEqual(JSON.parse(readFileSync(at('local', 'credentials.json'), 'utf8')), {
    format: LOCAL_FORMAT,
    credentials: {},
  });
  assert.equal(statSync(stateDir).mode & 0o077, 0, '新建状态目录只允许当前用户访问');

  const p1 = project('project-one', 'p1');
  const p2 = project('project-two', 'p2');
  state.touchRecent({
    projectId: 'p1',
    path: p1,
    name: '工程一',
    lastOpenedAt: '2026-01-02T00:00:00.000Z',
  });
  state.touchRecent({
    projectId: 'p2',
    path: p2,
    name: '工程二',
    lastOpenedAt: '2026-01-03T00:00:00.000Z',
    templateId: 'blank',
  });
  state.touchRecent({
    projectId: 'p3',
    path: at('project-three'),
    name: '已删除',
    lastOpenedAt: '2026-01-04T00:00:00.000Z',
  });
  assert.deepEqual(
    state.recent().map((row) => [row.projectId, row.exists, row.templateId]),
    [
      ['p3', false, undefined],
      ['p2', true, 'blank'],
      ['p1', true, undefined],
    ],
  );
  assert.equal(state.entry('p3')?.exists, false);
  assert.equal(state.entry('missing'), undefined);

  // 同一 projectId 再次打开时置顶，不产生重复项。
  state.touchRecent({
    projectId: 'p1',
    path: p1,
    name: '工程一改名',
    lastOpenedAt: '2026-01-05T00:00:00.000Z',
  });
  assert.deepEqual(
    state.recent().map((row) => [row.projectId, row.name, row.exists]),
    [
      ['p1', '工程一改名', true],
      ['p3', '已删除', false],
      ['p2', '工程二', true],
    ],
  );
  assert.equal(state.recent().length, 3);

  // 工程清单 ID 与记录不一致或清单损坏时视为不存在。
  const mismatched = project('project-mismatch', 'different-id');
  state.touchRecent({
    projectId: 'p4',
    path: mismatched,
    name: '错位',
    lastOpenedAt: '2026-01-06T00:00:00.000Z',
  });
  assert.equal(state.entry('p4')?.exists, false);
  const corrupt = project('project-corrupt', 'p5');
  writeFileSync(join(corrupt, '.weave', 'project.json'), '{bad');
  state.touchRecent({
    projectId: 'p5',
    path: corrupt,
    name: '损坏',
    lastOpenedAt: '2026-01-07T00:00:00.000Z',
  });
  assert.equal(state.entry('p5')?.exists, false);

  // 重开后从 recent.json 恢复排序与 templateId。
  const reopened = new LocalState(stateDir);
  assert.deepEqual(
    reopened.recent().map((row) => [row.projectId, row.lastOpenedAt, row.templateId]),
    [
      ['p5', '2026-01-07T00:00:00.000Z', undefined],
      ['p4', '2026-01-06T00:00:00.000Z', undefined],
      ['p1', '2026-01-05T00:00:00.000Z', undefined],
      ['p3', '2026-01-04T00:00:00.000Z', undefined],
      ['p2', '2026-01-03T00:00:00.000Z', 'blank'],
    ],
  );
});

test('touchRecent：缺省时间、保留已有 templateId 并更新名称与路径', (t) => {
  const { at, dir } = setup(t);
  const state = new LocalState(dir('local'));
  const firstPath = at('first');
  const secondPath = at('second');
  const before = Date.now();
  state.touchRecent({ projectId: 'p1', path: firstPath, name: '初次', templateId: 'blank' });
  const after = Date.now();
  const opened = state.entry('p1');
  assert.ok(opened);
  const timestamp = Date.parse(opened.lastOpenedAt);
  assert.ok(timestamp >= before && timestamp <= after, '未提供 lastOpenedAt 时使用当前时间');
  assert.equal(opened.exists, false);
  assert.equal(opened.templateId, 'blank');

  state.touchRecent({
    projectId: 'p1',
    path: secondPath,
    name: '再次',
    lastOpenedAt: '2026-02-01T00:00:00.000Z',
  });
  assert.deepEqual(state.entry('p1'), {
    projectId: 'p1',
    path: secondPath,
    name: '再次',
    lastOpenedAt: '2026-02-01T00:00:00.000Z',
    exists: false,
    templateId: 'blank',
  });
  assert.equal(state.recent().length, 1);

  state.touchRecent({
    projectId: 'p1',
    path: secondPath,
    name: '换模板',
    lastOpenedAt: '2026-02-02T00:00:00.000Z',
    templateId: 'software-development',
  });
  assert.equal(state.entry('p1')?.templateId, 'software-development');

  // 显式空 templateId 清除已记录的模板来源。
  state.touchRecent({
    projectId: 'p1',
    path: secondPath,
    name: '清除模板',
    lastOpenedAt: '2026-02-03T00:00:00.000Z',
    templateId: '',
  });
  const cleared = state.entry('p1');
  assert.ok(cleared);
  assert.equal(cleared.templateId, undefined);
  assert.equal('templateId' in cleared, false);
});

test('forget 只更新最近列表，不删除工程目录', (t) => {
  const { dir, project } = setup(t);
  const stateDir = dir('local');
  const state = new LocalState(stateDir);
  const keptPath = project('kept-project', 'p1');
  const forgottenPath = project('forgotten-project', 'p2');
  state.touchRecent({
    projectId: 'p1',
    path: keptPath,
    name: '保留',
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
  });
  state.touchRecent({
    projectId: 'p2',
    path: forgottenPath,
    name: '遗忘',
    lastOpenedAt: '2026-01-02T00:00:00.000Z',
    templateId: 'blank',
  });

  assert.equal(state.forget('p2'), true);
  assert.deepEqual(
    state.recent().map((row) => row.projectId),
    ['p1'],
  );
  assert.equal(state.entry('p2'), undefined);
  assert.equal(existsSync(forgottenPath), true, '删除最近记录不应删除工程目录');
  assert.equal(existsSync(join(forgottenPath, '.weave', 'project.json')), true);
  assert.equal(state.forget('missing'), false);
  assert.deepEqual(
    state.recent().map((row) => row.projectId),
    ['p1'],
  );

  const reopened = new LocalState(stateDir);
  assert.deepEqual(
    reopened.recent().map((row) => [row.projectId, row.exists]),
    [['p1', true]],
  );
  assert.equal(reopened.forget('p2'), false);
});

test('凭据：独立文件、0600 权限、覆盖写入与重开读取', (t) => {
  const { at } = setup(t);
  const stateDir = at('local');
  const state = new LocalState(stateDir);
  const credentialsFile = at('local', 'credentials.json');
  assert.equal(existsSync(credentialsFile), true);
  assert.equal(statSync(credentialsFile).mode & 0o777, 0o600, '初始化凭据文件为 0600');

  state.setCredential('default', 'secret-key');
  assert.equal(state.credential('default'), 'secret-key');
  assert.deepEqual(state.credentialValues(), ['secret-key']);
  assert.equal(statSync(credentialsFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(credentialsFile, 'utf8')), {
    format: LOCAL_FORMAT,
    credentials: { default: 'secret-key' },
  });

  // 权限被放宽后，再次写入恢复 0600。
  chmodSync(credentialsFile, 0o644);
  state.setCredential('other', 'other-key');
  assert.equal(statSync(credentialsFile).mode & 0o777, 0o600);
  assert.equal(state.credential('other'), 'other-key');
  assert.deepEqual(state.credentialValues(), ['secret-key', 'other-key']);

  // 覆盖已有凭据、显式清空，并在重开后读回。
  state.setCredential('default', 'rotated-key');
  assert.equal(state.credential('default'), 'rotated-key');
  assert.deepEqual(state.credentialValues(), ['rotated-key', 'other-key']);
  assert.deepEqual(new LocalState(stateDir).credentialValues().sort(), ['other-key', 'rotated-key']);
  state.setCredential('default', '');
  assert.equal(state.credential('default'), '');
  assert.deepEqual(new LocalState(stateDir).credentialValues().sort(), ['', 'other-key']);
  assert.equal(statSync(credentialsFile).mode & 0o777, 0o600);
});

test('本机状态与工程文件分开存放', (t) => {
  const { at, project } = setup(t);
  const stateDir = at('local');
  const projectPath = project('project', 'p1');
  const state = new LocalState(stateDir);
  state.touchRecent({
    projectId: 'p1',
    path: projectPath,
    name: '工程',
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
  });
  state.setCredential('default', 'project-independent-key');

  assert.deepEqual(readdirSync(projectPath), ['.weave']);
  assert.deepEqual(readdirSync(join(projectPath, '.weave')), ['project.json']);
  assert.equal(existsSync(join(projectPath, 'recent.json')), false);
  assert.equal(existsSync(join(projectPath, 'credentials.json')), false);
  assert.equal(existsSync(join(projectPath, '.weave', 'recent.json')), false);
  assert.equal(existsSync(join(projectPath, '.weave', 'credentials.json')), false);
  assert.deepEqual(readdirSync(stateDir).sort(), ['credentials.json', 'recent.json']);
  assert.equal(existsSync(join(stateDir, '.weave')), false);
  assert.equal(
    readFileSync(join(projectPath, '.weave', 'project.json'), 'utf8').includes('project-independent-key'),
    false,
  );
  assert.equal(
    readFileSync(join(stateDir, 'recent.json'), 'utf8').includes('project-independent-key'),
    false,
  );
  assert.equal(
    readFileSync(join(stateDir, 'credentials.json'), 'utf8').includes(projectPath),
    false,
  );

  // 删除本机状态不影响工程目录；换一个状态目录后最近记录与凭据为空。
  rmSync(stateDir, { recursive: true, force: true });
  assert.equal(existsSync(join(projectPath, '.weave', 'project.json')), true);
  const fresh = new LocalState(at('fresh-state'));
  assert.deepEqual(fresh.recent(), []);
  assert.equal(fresh.credential('default'), undefined);
});

test('最近记录与凭据文件损坏、旧格式或缺字段时降级读取', (t) => {
  const { dir, project } = setup(t);
  const stateDir = dir('local');
  const recentFile = join(stateDir, 'recent.json');
  const credentialsFile = join(stateDir, 'credentials.json');

  writeFileSync(recentFile, '{bad');
  writeFileSync(credentialsFile, '{bad');
  const broken = new LocalState(stateDir);
  assert.deepEqual(broken.recent(), []);
  assert.equal(broken.credential('default'), undefined);
  assert.deepEqual(broken.credentialValues(), []);

  const p1 = project('project-one', 'p1');
  const p2 = project('project-two', 'p2');
  // 最近记录也接受裸数组；重复 projectId 保留首条，非法条目跳过。
  writeFileSync(
    recentFile,
    JSON.stringify([
      {
        projectId: 'p1',
        path: p1,
        name: '先出现',
        lastOpenedAt: '2026-01-01T00:00:00.000Z',
        templateId: 'blank',
      },
      { projectId: 'p1', path: p2, name: '重复', lastOpenedAt: '2026-01-02T00:00:00.000Z' },
      { projectId: 'p2', path: p2, name: '第二条', lastOpenedAt: '2026-01-03T00:00:00.000Z' },
      { projectId: 'missing-name', path: p2, lastOpenedAt: '2026-01-04T00:00:00.000Z' },
      null,
      'bad',
      { projectId: 7, path: p2, name: '数字', lastOpenedAt: '2026-01-05T00:00:00.000Z' },
    ]),
  );
  assert.deepEqual(
    new LocalState(stateDir)
      .recent()
      .map((row) => [row.projectId, row.name, row.exists, row.templateId]),
    [
      ['p2', '第二条', true, undefined],
      ['p1', '先出现', true, 'blank'],
    ],
  );
  writeFileSync(recentFile, JSON.stringify({ format: LOCAL_FORMAT, recent: 'bad' }));
  assert.deepEqual(new LocalState(stateDir).recent(), []);

  // 凭据接受 {credentials:{...}} 与裸映射，只保留字符串值。
  writeFileSync(
    credentialsFile,
    JSON.stringify({ format: LOCAL_FORMAT, credentials: { default: 'key', number: 7, empty: '' } }),
  );
  const wrapped = new LocalState(stateDir);
  assert.equal(wrapped.credential('default'), 'key');
  assert.equal(wrapped.credential('number'), undefined);
  assert.equal(wrapped.credential('empty'), '');
  assert.deepEqual(wrapped.credentialValues().sort(), ['', 'key']);

  writeFileSync(credentialsFile, JSON.stringify({ plain: 'bare-map' }));
  const bare = new LocalState(stateDir);
  assert.equal(bare.credential('plain'), 'bare-map');
  assert.equal(bare.credential('format'), undefined);

  writeFileSync(credentialsFile, JSON.stringify(['not', 'a', 'map']));
  assert.deepEqual(new LocalState(stateDir).credentialValues(), []);
  writeFileSync(credentialsFile, JSON.stringify({ credentials: null }));
  assert.deepEqual(new LocalState(stateDir).credentialValues(), []);
});
