import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PROJECT_FORMAT,
  RESOURCE_FORMAT,
  RUN_FORMAT,
  atomicWrite,
  copyWeaveDirectory,
  deleteRunFile,
  ensureWritable,
  existingDirectory,
  existsPath,
  isDirectory,
  listResourceFiles,
  listRunFiles,
  manifestFile,
  parseManifest,
  parseResourceFile,
  parseRunFile,
  readManifest,
  readManifestFrom,
  readResourceFile,
  readRunFile,
  removeResourceFile,
  resourceCollection,
  resourceDir,
  resourceFile,
  runFile,
  runsDir,
  safeId,
  tryManifestAt,
  weaveDir,
  writeError,
  writeManifestFile,
  writeResourceFile,
  writeRunFile,
  type ProjectManifest,
  type ProjectResourceFile,
  type ProjectRunFile,
} from '@weave/projects';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave projects '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (...parts: string[]) => join(root, ...parts);
  const dir = (name: string) => {
    const path = at(name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  return { root, at, dir };
}

const temporaryFiles = (dir: string) => readdirSync(dir).filter((name) => name.includes('.tmp-'));

test('atomicWrite 原子替换写入、应用权限并在失败后清理临时文件', (t) => {
  const { root, at } = setup(t);
  const file = at('nested', 'dir', 'project.json');

  atomicWrite(file, '第一版', 0o600);
  assert.equal(readFileSync(file, 'utf8'), '第一版');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dirname(file)), ['project.json']);

  atomicWrite(file, '第二版', 0o640);
  assert.equal(readFileSync(file, 'utf8'), '第二版');
  assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(dirname(file)), ['project.json']);

  // 目标路径被非空目录占用时 rename 失败；临时文件被清理，目录内容不受影响。
  const blocked = at('blocked.json');
  mkdirSync(blocked);
  writeFileSync(join(blocked, 'keep.txt'), '保留');
  assert.throws(
    () => atomicWrite(blocked, '不会写入'),
    /EISDIR|ENOTEMPTY|ENOTDIR|EEXIST|EPERM/,
  );
  assert.equal(statSync(blocked).isDirectory(), true);
  assert.equal(readFileSync(join(blocked, 'keep.txt'), 'utf8'), '保留');
  assert.deepEqual(temporaryFiles(root), []);

  // 父路径是普通文件时创建目录失败，不留下临时文件。
  const plainFile = at('plain-file');
  writeFileSync(plainFile, 'x');
  assert.throws(() => atomicWrite(join(plainFile, 'child.json'), 'x'), /ENOTDIR|EEXIST|EPERM/);
  assert.equal(readFileSync(plainFile, 'utf8'), 'x');
  assert.deepEqual(temporaryFiles(root), []);
  assert.deepEqual(readdirSync(root).sort(), ['blocked.json', 'nested', 'plain-file']);
});

test('parseManifest：补全缺省字段、默认时间并拒绝非法清单', () => {
  const before = Date.now();
  const minimal = parseManifest({ format: PROJECT_FORMAT, id: 'p1', name: '演示工程' });
  const after = Date.now();
  assert.ok(minimal);
  assert.equal(minimal.format, PROJECT_FORMAT);
  assert.equal(minimal.id, 'p1');
  assert.equal(minimal.name, '演示工程');
  assert.equal('handoffs' in minimal, false);
  assert.equal(minimal.defaultModelId, undefined);
  assert.equal(minimal.template, undefined);
  assert.equal(minimal.source, undefined);
  const created = Date.parse(minimal.createdAt);
  const updated = Date.parse(minimal.updatedAt);
  assert.ok(created >= before && created <= after);
  assert.equal(updated, created);

  const full = parseManifest({
    format: PROJECT_FORMAT,
    id: 'p2',
    name: '完整工程',
    createdAt: '2026-01-02T03:04:05.000Z',
    defaultModelId: 'model-1',
    template: { id: 'blank', name: '空白', version: 2 },
    source: '/some/path',
    extra: 'ignored',
  });
  assert.ok(full);
  assert.equal(full.createdAt, '2026-01-02T03:04:05.000Z');
  assert.equal(full.updatedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(full.defaultModelId, 'model-1');
  assert.deepEqual(full.template, { id: 'blank', name: '空白' });
  assert.equal('handoffs' in full, false);
  assert.equal(full.source, '/some/path');

  const explicitUpdated = parseManifest({
    format: PROJECT_FORMAT,
    id: 'p3',
    name: '更新时间',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
  });
  assert.equal(explicitUpdated?.updatedAt, '2026-01-03T00:00:00.000Z');

  // 可选字段或模板引用非法时只省略该字段，不影响清单本身。
  const filtered = parseManifest({
    format: PROJECT_FORMAT,
    id: 'p4',
    name: '过滤',
    defaultModelId: '',
    template: { id: 'blank', version: 1 },
    source: 7,
  });
  assert.ok(filtered);
  assert.equal('handoffs' in filtered, false);
  assert.equal(filtered.defaultModelId, undefined);
  assert.equal(filtered.template, undefined);
  assert.equal(filtered.source, undefined);

  for (const template of [
    { id: 'blank', version: 1 },
    { id: 7, name: '空白' },
    { id: 'blank', name: 7 },
    [],
    null,
  ])
    assert.equal(
      parseManifest({ format: PROJECT_FORMAT, id: 'p5', name: '模板', template })?.template,
      undefined,
    );

  for (const value of [
    undefined,
    null,
    0,
    'manifest',
    [],
    {},
    {
      format: 'weave.project/1',
      id: 'p',
      name: 'n',
      template: { id: 'blank', name: '空白', version: 1 },
    },
    { format: 'weave.project/0', id: 'p', name: 'n' },
    { format: PROJECT_FORMAT, id: '  ', name: 'n' },
    { format: PROJECT_FORMAT, id: 'p', name: '' },
    { format: PROJECT_FORMAT, id: 'p', name: '   ' },
    { format: PROJECT_FORMAT, id: 7, name: 'n' },
    { format: PROJECT_FORMAT, id: 'p', name: 7 },
  ])
    assert.equal(parseManifest(value), undefined);
});

test('safeId 拒绝非法 ID，资源与运行路径按类型和安全 ID 定位', (t) => {
  const { at } = setup(t);
  for (const id of ['main', 'a b', '中文-id', 'v1.2', 'a'.repeat(128)]) assert.equal(safeId(id), id);
  assert.equal(safeId('  trimmed  '), 'trimmed');
  for (const id of [
    '',
    '   ',
    '.',
    '..',
    '.hidden',
    'a/b',
    'a\\b',
    'a\0b',
    'a\nb',
    'a\rb',
    'a'.repeat(129),
    7,
    null,
    undefined,
    {},
    [],
  ])
    assert.throws(() => safeId(id), { message: 'INVALID_RESOURCE_ID' });

  const project = at('project');
  assert.equal(weaveDir(project), join(project, '.weave'));
  assert.equal(manifestFile(project), join(project, '.weave', 'project.json'));
  assert.equal(runsDir(project), join(project, '.weave', 'runs'));
  assert.deepEqual(
    (['workflow', 'agent', 'module'] as const).map((kind) => ({
      kind,
      collection: resourceCollection(kind),
      dir: resourceDir(project, kind),
      file: resourceFile(project, kind, 'main'),
    })),
    [
      {
        kind: 'workflow',
        collection: 'workflows',
        dir: join(project, '.weave', 'workflows'),
        file: join(project, '.weave', 'workflows', 'main.json'),
      },
      {
        kind: 'agent',
        collection: 'agents',
        dir: join(project, '.weave', 'agents'),
        file: join(project, '.weave', 'agents', 'main.json'),
      },
      {
        kind: 'module',
        collection: 'modules',
        dir: join(project, '.weave', 'modules'),
        file: join(project, '.weave', 'modules', 'main.json'),
      },
    ],
  );
  assert.equal(runFile(project, 'run-1'), join(project, '.weave', 'runs', 'run-1.json'));
  assert.throws(() => resourceFile(project, 'workflow', '../escape'), {
    message: 'INVALID_RESOURCE_ID',
  });
  assert.throws(() => runFile(project, 'a/b'), { message: 'INVALID_RESOURCE_ID' });
});

test('资源文件：当前定义解析、读写列举与旧格式/损坏内容拒绝', (t) => {
  const { dir } = setup(t);
  const project = dir('project');

  const parsed = parseResourceFile<{ title: string }>(
    {
      format: RESOURCE_FORMAT,
      kind: 'workflow',
      id: 'flow',
      name: '流程',
      version: 3,
      value: { title: '三' },
    },
    'workflow',
  );
  assert.ok(parsed);
  assert.equal(parsed.format, RESOURCE_FORMAT);
  assert.equal(parsed.kind, 'workflow');
  assert.equal(parsed.id, 'flow');
  assert.equal(parsed.name, '流程');
  assert.equal(parsed.version, 3);
  assert.deepEqual(parsed.value, { title: '三' });
  assert.equal(parseResourceFile({ ...parsed, kind: 'agent' }, 'workflow'), undefined);
  assert.equal(parseResourceFile({ ...parsed, format: 'other' }, 'workflow'), undefined);
  // Only a single current body with a positive safe-integer revision is accepted.
  assert.equal(parseResourceFile({ ...parsed, version: 0 }, 'workflow'), undefined);
  assert.equal(parseResourceFile({ ...parsed, version: 1.5 }, 'workflow'), undefined);
  assert.equal(parseResourceFile({ ...parsed, version: '3' }, 'workflow'), undefined);
  assert.equal(
    parseResourceFile(
      { format: RESOURCE_FORMAT, kind: 'workflow', id: 'flow', name: '流程', value: {} },
      'workflow',
    ),
    undefined,
  );
  assert.equal(
    parseResourceFile(
      { format: RESOURCE_FORMAT, kind: 'workflow', id: 'flow', name: '流程', version: 1 },
      'workflow',
    ),
    undefined,
  );
  // Old multi-version bodies are never accepted, even with the current format marker.
  assert.equal(
    parseResourceFile(
      {
        format: RESOURCE_FORMAT,
        kind: 'workflow',
        id: 'flow',
        name: '流程',
        versions: [{ version: 3, createdAt: 'c3', value: { title: '三' } }],
      },
      'workflow',
    ),
    undefined,
  );
  assert.equal(
    parseResourceFile(
      {
        format: RESOURCE_FORMAT,
        kind: 'workflow',
        id: 'flow',
        name: '流程',
        version: 1,
        value: {},
        versions: [{ version: 1, value: {} }],
      },
      'workflow',
    ),
    undefined,
  );
  for (const value of [undefined, null, 0, 'x', [], {}])
    assert.equal(parseResourceFile(value, 'workflow'), undefined);

  const flow: ProjectResourceFile<{ title: string }> = {
    format: RESOURCE_FORMAT,
    kind: 'workflow',
    id: 'main',
    name: '主流程',
    version: 2,
    value: { title: '第二版' },
  };
  writeResourceFile(project, flow);
  const flowFile = resourceFile(project, 'workflow', 'main');
  assert.equal(existsSync(flowFile), true);
  assert.equal(readFileSync(flowFile, 'utf8').endsWith('\n'), true);
  const readBack = readResourceFile(project, 'workflow', 'main');
  assert.ok(readBack);
  const { createdAt: createdAt, ...stored } = readBack;
  assert.deepEqual(stored, flow);
  // 文件系统出生时间与读取时记录的毫秒值可能相差一个时钟刻度。
  assert.ok(
    createdAt &&
      Math.abs(Date.parse(createdAt) - statSync(flowFile).birthtimeMs) <= 2,
    `createdAt ${createdAt} 应接近文件出生时间`,
  );
  assert.equal(JSON.parse(readFileSync(flowFile, 'utf8')).createdAt, undefined);

  assert.equal(readResourceFile(project, 'workflow', 'missing'), undefined);
  // Old-format files are reported as unsupported and left untouched.
  const legacyFile = join(resourceDir(project, 'workflow'), 'legacy.json');
  writeFileSync(
    legacyFile,
    JSON.stringify(
      {
        format: 'weave.resource/1',
        kind: 'workflow',
        id: 'legacy',
        name: '旧格式',
        versions: [{ version: 1, createdAt: '2026-01-01T00:00:00.000Z', value: { title: '旧' } }],
      },
      null,
      2,
    ),
  );
  const legacyBytes = readFileSync(legacyFile, 'utf8');
  assert.equal(readResourceFile(project, 'workflow', 'legacy'), undefined);
  assert.throws(
    () => listResourceFiles(project, 'workflow'),
    /RESOURCE_FORMAT_UNSUPPORTED workflow\/legacy/,
  );
  assert.equal(readFileSync(legacyFile, 'utf8'), legacyBytes);
  rmSync(legacyFile);

  writeFileSync(resourceFile(project, 'workflow', 'broken'), '{not json');
  assert.equal(readResourceFile(project, 'workflow', 'broken'), undefined);
  assert.throws(
    () => listResourceFiles(project, 'workflow'),
    /RESOURCE_FORMAT_UNSUPPORTED workflow\/broken/,
  );
  rmSync(resourceFile(project, 'workflow', 'broken'));
  writeFileSync(
    resourceFile(project, 'workflow', 'wrong-kind'),
    JSON.stringify({ ...flow, id: 'wrong-kind', kind: 'agent' }),
  );
  assert.equal(readResourceFile(project, 'workflow', 'wrong-kind'), undefined);
  assert.throws(
    () => listResourceFiles(project, 'workflow'),
    /RESOURCE_FORMAT_UNSUPPORTED workflow\/wrong-kind/,
  );
  rmSync(resourceFile(project, 'workflow', 'wrong-kind'));

  const agentFile = (
    id: string,
    name: string,
  ): ProjectResourceFile<{ name: string; systemPrompt: string }> => ({
    format: RESOURCE_FORMAT,
    kind: 'agent',
    id,
    name,
    version: 1,
    value: { name, systemPrompt: '提示' },
  });
  writeResourceFile(project, agentFile('reviewer', '审查者'));
  writeResourceFile(project, agentFile('analyst', '分析者'));
  const agentsDir = resourceDir(project, 'agent');
  writeFileSync(join(agentsDir, 'broken.json'), '{bad');
  writeFileSync(join(agentsDir, 'mismatch.json'), JSON.stringify(agentFile('real', '错位')));
  writeFileSync(join(agentsDir, '.hidden.json'), JSON.stringify(agentFile('hidden', '隐藏')));
  writeFileSync(join(agentsDir, 'notes.txt'), 'x');
  assert.throws(
    () => listResourceFiles(project, 'agent'),
    /RESOURCE_FORMAT_UNSUPPORTED agent\/broken/,
  );
  rmSync(join(agentsDir, 'broken.json'));
  assert.throws(
    () => listResourceFiles(project, 'agent'),
    /RESOURCE_FORMAT_UNSUPPORTED agent\/mismatch/,
  );
  rmSync(join(agentsDir, 'mismatch.json'));
  mkdirSync(join(agentsDir, 'folder.json'));
  assert.throws(
    () => listResourceFiles(project, 'agent'),
    /RESOURCE_FORMAT_UNSUPPORTED agent\/folder/,
  );
  rmSync(join(agentsDir, 'folder.json'), { recursive: true });
  assert.deepEqual(
    listResourceFiles(project, 'agent').map((resource) => resource.id),
    ['analyst', 'reviewer'],
  );
  assert.deepEqual(listResourceFiles(project, 'module'), []);

  removeResourceFile(project, 'agent', 'reviewer');
  assert.equal(existsSync(resourceFile(project, 'agent', 'reviewer')), false);
  assert.deepEqual(
    listResourceFiles(project, 'agent').map((resource) => resource.id),
    ['analyst'],
  );
  removeResourceFile(project, 'agent', 'missing');
  assert.throws(() => removeResourceFile(project, 'agent', '../escape'), {
    message: 'INVALID_RESOURCE_ID',
  });
});

test('运行镜像：缺省时间回退、读写列表、删除与损坏文件跳过', (t) => {
  const { dir } = setup(t);
  const project = dir('project');
  const summary = (
    id: string,
    createdAt: string,
    updatedAt: string,
  ): ProjectRunFile['summary'] => ({
    id,
    version: 1,
    lastEventSeq: 0,
    status: 'completed',
    title: '运行',
    workspaceId: 'project-1',
    workflowId: 'main',
    createdAt,
    updatedAt,
    pending: 0,
  });

  const file: ProjectRunFile = {
    format: RUN_FORMAT,
    id: 'run-1',
    projectId: 'project-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    summary: summary('run-1', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
    snapshot: { run: { status: 'completed' }, workspaceId: 'project-1' },
  };
  writeRunFile(project, file);
  const path = runFile(project, 'run-1');
  assert.equal(existsSync(path), true);
  assert.deepEqual(readRunFile(project, 'run-1'), file);

  // 缺少顶层时间时回退到摘要；显式顶层时间优先。
  const fallback = parseRunFile({
    format: RUN_FORMAT,
    id: 'run-fallback',
    projectId: 'project-1',
    summary: summary('run-fallback', '2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z'),
    snapshot: { run: { status: 'completed' } },
  });
  assert.ok(fallback);
  assert.equal(fallback.createdAt, '2026-02-01T00:00:00.000Z');
  assert.equal(fallback.updatedAt, '2026-02-02T00:00:00.000Z');
  const overridden = parseRunFile({
    format: RUN_FORMAT,
    id: 'run-2',
    projectId: 'project-1',
    createdAt: 'top-created',
    updatedAt: 'top-updated',
    summary: summary('run-2', 'summary-created', 'summary-updated'),
    snapshot: {},
  });
  assert.ok(overridden);
  assert.equal(overridden.createdAt, 'top-created');
  assert.equal(overridden.updatedAt, 'top-updated');

  for (const value of [
    undefined,
    null,
    [],
    {},
    { format: 'weave.run/0', id: 'r', projectId: 'p', summary: {}, snapshot: {} },
    { format: RUN_FORMAT, id: 7, projectId: 'p', summary: {}, snapshot: {} },
    { format: RUN_FORMAT, id: 'r', projectId: 7, summary: {}, snapshot: {} },
    { format: RUN_FORMAT, id: 'r', projectId: 'p', summary: [], snapshot: {} },
    { format: RUN_FORMAT, id: 'r', projectId: 'p', summary: null, snapshot: {} },
    { format: RUN_FORMAT, id: 'r', projectId: 'p', summary: {}, snapshot: [] },
    { format: RUN_FORMAT, id: 'r', projectId: 'p', summary: {}, snapshot: null },
    { format: RUN_FORMAT, id: 'r', projectId: 'p', summary: {}, snapshot: 'x' },
  ])
    assert.equal(parseRunFile(value), undefined);

  const second: ProjectRunFile = {
    ...file,
    id: 'run-2',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-04T00:00:00.000Z',
    summary: summary('run-2', '2026-01-03T00:00:00.000Z', '2026-01-04T00:00:00.000Z'),
  };
  writeRunFile(project, second);
  const runs = runsDir(project);
  writeFileSync(join(runs, 'broken.json'), '{bad');
  writeFileSync(
    join(runs, 'wrong-format.json'),
    JSON.stringify({ format: 'other', id: 'wrong-format', projectId: 'p', summary: {}, snapshot: {} }),
  );
  writeFileSync(join(runs, 'mismatch.json'), JSON.stringify({ ...file, id: 'other' }));
  writeFileSync(join(runs, '.hidden.json'), JSON.stringify(file));
  writeFileSync(join(runs, 'notes.txt'), 'x');
  mkdirSync(join(runs, 'folder.json'));
  assert.deepEqual(
    listRunFiles(project).map((run) => [run.id, run.createdAt]),
    [
      ['run-1', '2026-01-01T00:00:00.000Z'],
      ['run-2', '2026-01-03T00:00:00.000Z'],
    ],
  );
  assert.equal(readRunFile(project, 'broken'), undefined);
  assert.equal(readRunFile(project, 'missing'), undefined);
  // 读取入口把非法 runId 当作缺失文件处理，不向外抛出。
  assert.equal(readRunFile(project, '../escape'), undefined);

  deleteRunFile(project, 'run-1');
  assert.equal(existsSync(path), false);
  assert.deepEqual(listRunFiles(project).map((run) => run.id), ['run-2']);
  deleteRunFile(project, 'missing');
  assert.equal(readRunFile(project, 'run-1'), undefined);
});

test('copyWeaveDirectory 复制 .weave 内容且不覆盖已有目标', (t) => {
  const { at, dir } = setup(t);
  const source = dir('source-weave');
  mkdirSync(join(source, 'workflows'), { recursive: true });
  writeFileSync(join(source, 'project.json'), '{"id":"p1"}');
  writeFileSync(join(source, 'workflows', 'main.json'), '{"id":"main"}');

  const target = at('target-weave');
  copyWeaveDirectory(source, target);
  assert.deepEqual(readdirSync(target).sort(), ['project.json', 'workflows']);
  assert.equal(readFileSync(join(target, 'project.json'), 'utf8'), '{"id":"p1"}');
  assert.equal(readFileSync(join(target, 'workflows', 'main.json'), 'utf8'), '{"id":"main"}');

  // 已有目标（即使只有一个旧文件）也拒绝复制，旧内容与源内容都保持不变。
  const occupied = dir('occupied-weave');
  writeFileSync(join(occupied, 'project.json'), '{"id":"old"}');
  writeFileSync(join(occupied, 'keep.txt'), '旧数据');
  assert.throws(() => copyWeaveDirectory(source, occupied), /EEXIST/);
  assert.equal(readFileSync(join(occupied, 'project.json'), 'utf8'), '{"id":"old"}');
  assert.equal(readFileSync(join(occupied, 'keep.txt'), 'utf8'), '旧数据');
  assert.equal(readFileSync(join(source, 'project.json'), 'utf8'), '{"id":"p1"}');
  assert.equal(existsPath(join(occupied, 'workflows')), false);

  const empty = dir('empty-weave');
  assert.throws(() => copyWeaveDirectory(source, empty), /EEXIST/);
  assert.deepEqual(readdirSync(empty), []);
});

test('清单读写、目录核验与写入错误映射', (t) => {
  const { at, dir } = setup(t);
  const project = dir('project');
  const plainFile = at('plain.txt');
  writeFileSync(plainFile, 'x');

  assert.equal(existsPath(project), true);
  assert.equal(existsPath(plainFile), true);
  assert.equal(existsPath(at('missing')), false);
  assert.equal(isDirectory(project), true);
  assert.equal(isDirectory(plainFile), false);
  assert.equal(isDirectory(at('missing')), false);

  const manifest: ProjectManifest = {
    format: PROJECT_FORMAT,
    id: 'p1',
    name: '工程',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
  assert.equal(tryManifestAt(project), undefined);
  assert.equal(readManifestFrom(weaveDir(project)), undefined);
  writeManifestFile(project, manifest);
  assert.equal(existsSync(manifestFile(project)), true);
  assert.equal(readFileSync(manifestFile(project), 'utf8').endsWith('\n'), true);
  assert.deepEqual(tryManifestAt(project), manifest);
  assert.deepEqual(readManifest(project), manifest);
  assert.deepEqual(readManifestFrom(weaveDir(project)), manifest);

  // 损坏或缺失的清单返回 undefined；readManifest 给出格式错误。
  writeFileSync(manifestFile(project), '{"format":"weave.project/1"');
  assert.equal(tryManifestAt(project), undefined);
  assert.throws(() => readManifest(project), { message: 'PROJECT_FORMAT_UNKNOWN' });
  writeFileSync(
    manifestFile(project),
    JSON.stringify({ format: PROJECT_FORMAT, id: 'p1', name: '工程' }),
  );
  const defaulted = readManifest(project);
  assert.equal(defaulted.id, 'p1');
  assert.ok(defaulted.createdAt);
  assert.ok(defaulted.updatedAt);
  assert.throws(() => readManifest(at('missing-project')), { message: 'PROJECT_FORMAT_UNKNOWN' });

  // existingDirectory 解析真实路径并拒绝文件、缺失路径与相对路径。
  const alias = at('alias');
  symlinkSync(project, alias, 'dir');
  assert.equal(existingDirectory(project), realpathSync(project));
  assert.equal(existingDirectory(project, true), realpathSync(project));
  assert.equal(existingDirectory(alias), realpathSync(project));
  for (const value of [undefined, null, '', '   ', 7, plainFile, at('missing'), 'relative-dir'])
    assert.throws(() => existingDirectory(value), { message: 'INVALID_DIRECTORY' });
  assert.throws(() => existingDirectory('relative-dir', true), { message: 'INVALID_DIRECTORY' });

  ensureWritable(project);
  const readonly = dir('readonly');
  try {
    chmodSync(readonly, 0o555);
    assert.throws(() => ensureWritable(readonly), { message: 'DIRECTORY_NOT_WRITABLE' });
  } finally {
    chmodSync(readonly, 0o755);
  }
  assert.throws(() => ensureWritable(at('missing')), { message: 'DIRECTORY_NOT_WRITABLE' });

  for (const code of ['EACCES', 'EPERM', 'EROFS', 'ENOTDIR']) {
    const error = Object.assign(Error('raw'), { code });
    assert.equal(writeError(error).message, 'DIRECTORY_NOT_WRITABLE');
  }
  const other = Error('boom');
  assert.equal(writeError(other), other);
  assert.equal(writeError('plain').message, 'plain');
  assert.equal(writeError(42).message, '42');
});
