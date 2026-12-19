import { emptyRepository } from '../../../tests/fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import type { Graph, Workflow } from '@weave/core/public';
import { answer, scripted, model } from '../../../tests/fixtures/model';

const TEMPLATES = fileURLToPath(new URL('../../../templates', import.meta.url));
const defaults = {
  provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' as const },
  model: {
    name: 'fixture',
    providerId: 'default',
    id: 'fixture',
    window: model.window,
    maxOutput: model.maxOutput,
  },
};
const agentGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    {
      id: 'agent',
      type: 'agent',
      config: { definition: { name: 'editor', systemPrompt: '编辑任务', tools: ['read_file'] } },
    },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
    { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
  ],
};
const waitGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: {} } },
    {
      id: 'q',
      type: 'tool',
      config: { name: 'ask_user', arguments: { questions: [{ question: '继续？', type: 'text' }] } },
    },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'control', from: 'in', to: 'q' },
    { kind: 'data', from: ['q', 'text'], to: ['out', 'text'] },
  ],
};
function failure(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw Error('EXPECTED_FAILURE');
}
function setup(t: TestContext, options: { name?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave project '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs: string[] = [];
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    dirs.push(path);
    return path;
  };
  const create = (
    overrides: {
      db?: string;
      stateDir?: string | false;
      key?: string;
      client?: boolean;
      defaults?: boolean;
    } = {},
  ) => {
    const transport = overrides.client === false ? undefined : scripted(answer('完成'));
    return new Service({
      filename: join(root, overrides.db ?? 'state.db'),
      ...(overrides.stateDir === false ? {} : { stateDir: overrides.stateDir ?? join(root, 'local') }),
      templates: TEMPLATES,
      defaults: overrides.defaults === false ? undefined : { ...defaults, key: overrides.key },
      ...(transport ? { client: (m) => ({ ...transport.client, model: m }) } : {}),
    });
  };
  return { root, dir, create };
}

test('模板摘要与模板工程创建：结构、业务文件不变、复制隔离、模板源不改', async (t) => {
  const { dir, create } = setup(t);
  const service = create();
  t.after(() => service.close());
  const summaries = service.projects.templatesSummary();
  assert.deepEqual(
    summaries.map((row) => row.id),
    ['agent-execution', 'blank', 'group-chat', 'requirement-analysis', 'software-development'],
  );
  const blankSummary = summaries.find((row) => row.id === 'blank')!;
  assert.equal(blankSummary.defaultWorkflow, 'main');
  assert.deepEqual(blankSummary.workflows, [{ id: 'main', name: '主流程', nodes: 2 }]);
  assert.deepEqual(blankSummary.agents, []);
  assert.deepEqual(blankSummary.prerequisites, []);
  const reqSummary = summaries.find((row) => row.id === 'requirement-analysis')!;
  assert.equal(reqSummary.defaultWorkflow, 'requirement-analysis');
  assert.deepEqual(reqSummary.prerequisites, ['model', 'credential']);
  assert.deepEqual(reqSummary.workflows, [{ id: 'requirement-analysis', name: '需求分析', nodes: 4 }]);
  assert.deepEqual(
    reqSummary.agents.map((row) => row.id),
    ['analyst', 'designer', 'requirements-reviewer', 'facilitator'],
  );
  const swSummary = summaries.find((row) => row.id === 'software-development')!;
  assert.deepEqual(swSummary.prerequisites, ['model', 'credential', 'git']);
  assert.deepEqual(
    swSummary.workflows.map((row) => row.id),
    ['requirement-analysis', 'task-execution'],
  );
  assert.equal(swSummary.agents.length, 8);

  const sources = [
    'projects/blank.json',
    'projects/requirement-analysis.json',
    'projects/software-development.json',
    'agents/analyst.json',
    'agents/executor.json',
    'workflows/requirement-analysis/workflow.json',
    'workflows/task-execution/workflow.json',
  ].map((file) => [file, readFileSync(join(TEMPLATES, file), 'utf8')] as const);
  const templateWorkflow = JSON.parse(
    readFileSync(join(TEMPLATES, 'workflows/requirement-analysis/workflow.json'), 'utf8'),
  ) as Workflow;

  const blankDir = dir('blank');
  writeFileSync(join(blankDir, '业务文件.txt'), '不要改动');
  const blank = service.projects.create({ name: '空白工程', path: blankDir, templateId: 'blank' });
  assert.equal(readFileSync(join(blankDir, '业务文件.txt'), 'utf8'), '不要改动');
  assert.deepEqual(readdirSync(blankDir).sort(), ['.weave', '业务文件.txt']);
  assert.equal(blank.path, blankDir);
  assert.equal('handoffs' in blank, false);
  assert.deepEqual(blank.template, { id: 'blank', name: '空白工程' });
  assert.deepEqual(
    blank.workflows.map((row) => row.id),
    ['main'],
  );
  assert.deepEqual(blank.agents, []);
  assert.deepEqual(blank.modules, []);
  assert.equal(blank.workspaceVersion, 1);
  assert.deepEqual(readdirSync(join(blankDir, '.weave')).sort(), [
    'agents',
    'project.json',
    'runs',
    'workflows',
  ]);
  const blankManifest = JSON.parse(readFileSync(join(blankDir, '.weave/project.json'), 'utf8'));
  assert.equal(blankManifest.format, 'weave.project/2');
  assert.equal(blankManifest.id, blank.id);
  assert.equal(blankManifest.name, '空白工程');
  const main = blank.workflows[0];
  assert.deepEqual(
    main.value.graph.nodes.map((node) => node.type),
    ['start', 'end'],
  );
  assert.deepEqual(main.value.graph.edges, [
    { kind: 'data', from: ['start', 'task'], to: ['end', 'task'] },
  ]);
  const blankResource = JSON.parse(readFileSync(join(blankDir, '.weave/workflows/main.json'), 'utf8'));
  assert.equal(blankResource.format, 'weave.resource/2');
  assert.equal(blankResource.kind, 'workflow');
  assert.equal(blankResource.id, 'main');
  assert.equal(blankResource.version, 1);
  assert.equal('versions' in blankResource, false);

  const reqDir = dir('req');
  const req = service.projects.create({
    name: '需求分析工程',
    path: reqDir,
    templateId: 'requirement-analysis',
  });
  assert.deepEqual(
    req.workflows.map((row) => row.id),
    ['requirement-analysis'],
  );
  assert.deepEqual(req.workflows[0].value, templateWorkflow);
  assert.deepEqual(req.agents.map((row) => row.id).sort(), [
    'analyst',
    'designer',
    'facilitator',
    'requirements-reviewer',
  ]);
  assert.equal(req.agents[0].value.name, '需求主持人');
  assert.deepEqual(req.template, {
    id: 'requirement-analysis',
    name: '需求分析',
  });

  const swDir = dir('sw');
  const sw = service.projects.create({
    name: '软件开发工程',
    path: swDir,
    templateId: 'software-development',
  });
  assert.deepEqual(
    sw.workflows.map((row) => row.id),
    ['requirement-analysis', 'task-execution'],
  );
  assert.equal(sw.agents.length, 8);
  assert.equal('handoffs' in sw, false);

  // Editing one project must not affect another project or the template source.
  const analyst = req.agents.find((row) => row.id === 'analyst')!;
  const edited = service.projects.updateAgent(req.id, 'analyst', {
    value: { ...analyst.value, name: '改写后的主持', systemPrompt: '改写后的指令' },
    expectedVersion: 1,
    note: '本地改写',
  });
  assert.equal(edited.version, 2);
  assert.equal(service.projects.agent(req.id, 'analyst').id, 'analyst');
  assert.equal(service.projects.agent(req.id, 'analyst').value.name, '改写后的主持');
  assert.equal(
    service.projects.agent(sw.id, 'analyst').value.name,
    '需求主持人',
    '另一个工程的同一角色不应被改动',
  );
  assert.equal(service.projects.agent(sw.id, 'analyst').version, 1);
  for (const [file, content] of sources)
    assert.equal(readFileSync(join(TEMPLATES, file), 'utf8'), content, file + ' 不应被改写');

  // The blank workflow validated against the project catalog and can run without a model.
  assert.deepEqual(service.validateProject(blank.id, main.value.graph), { valid: true });
});

test('缺少依赖：模型、凭据、角色按工程目录与本机 catalog 计算', async (t) => {
  const { root, dir } = setup(t);
  const open = (db: string, state: string, extra: Parameters<typeof setup>[1] = {}) => {
    const transport = scripted(answer('完成'));
    return new Service({
      filename: join(root, db),
      stateDir: join(root, state),
      templates: TEMPLATES,
      defaults,
      client: (m) => ({ ...transport.client, model: m }),
    });
  };

  const noKey = new Service({
    filename: join(root, 'nokey.db'),
    stateDir: join(root, 'nokey-local'),
    templates: TEMPLATES,
    defaults,
  });
  t.after(() => noKey.close());
  const req = noKey.projects.create({
    name: '缺少凭据',
    path: dir('nokey-project'),
    templateId: 'requirement-analysis',
  });
  assert.deepEqual(
    req.missing.map((row) => [row.kind, row.id]),
    [['credential', 'default']],
  );

  const withKey = new Service({
    filename: join(root, 'key.db'),
    stateDir: join(root, 'key-local'),
    templates: TEMPLATES,
    defaults: { ...defaults, key: 'fixture-key' },
  });
  t.after(() => withKey.close());
  const keyed = withKey.projects.create({
    name: '有凭据',
    path: dir('key-project'),
    templateId: 'requirement-analysis',
  });
  assert.deepEqual(keyed.missing, []);

  const fixture = open('fixture.db', 'fixture-local');
  t.after(() => fixture.close());
  const fixtureProject = fixture.projects.create({
    name: '测试客户端',
    path: dir('fixture-project'),
    templateId: 'requirement-analysis',
  });
  assert.deepEqual(fixtureProject.missing, [], '注入测试 client 时不应提示缺少凭据');

  const noModel = new Service({
    filename: join(root, 'nomodel.db'),
    stateDir: join(root, 'nomodel-local'),
    templates: TEMPLATES,
  });
  t.after(() => noModel.close());
  const modelMissing = noModel.projects.create({
    name: '无模型',
    path: dir('nomodel-project'),
    templateId: 'requirement-analysis',
  });
  assert.deepEqual(
    modelMissing.missing.map((row) => [row.kind, row.id]),
    [['model', 'default']],
  );

  // A role with an explicit model follows that model's provider.
  const custom = withKey.library.publish(
    'models',
    { ...defaults.model, id: 'custom', name: '自定义' },
    'custom',
  );
  const customProject = withKey.projects.create({
    name: '自定义默认模型',
    path: dir('custom-project'),
    templateId: 'requirement-analysis',
    defaultModelId: custom.id,
  });
  withKey.library.setCredential(
    'default',
    withKey.library.current('providers', 'default').version,
    'saved-key',
  );
  assert.deepEqual(customProject.missing, []);
  assert.equal(withKey.projects.info(customProject.id).defaultModelId, custom.id);
  assert.equal(
    withKey.validateProject(customProject.id, customProject.workflows[0].value.graph).valid,
    true,
  );

  // A referenced role resolves to its current definition; old version selectors are rejected.
  const flow = withKey.projects.createWorkflow(customProject.id, {
    id: 'uses-role',
    value: {
      name: '使用角色',
      graph: {
        nodes: [
          { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
          {
            id: 'agent',
            type: 'agent',
            config: { template: 'reviewer' },
          },
          { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
        ],
        edges: [
          { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
          { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
        ],
      },
    },
  });
  assert.equal(flow.id, 'uses-role');
  // The library reviewer role is not a project role; it is still resolvable.
  assert.equal(
    withKey.projects.info(customProject.id).missing.some((row) => row.kind === 'agent'),
    false,
  );
  // Deleting a missing library role is not applicable; create a project role instead.
  const role = withKey.projects.createAgent(customProject.id, {
    id: 'temp',
    value: { name: '临时', systemPrompt: '临时指令', tools: ['read_file'], model: 'custom' },
  });
  assert.equal(role.version, 1);
  assert.throws(
    () =>
      withKey.projects.createWorkflow(customProject.id, {
        id: 'pinned-role',
        value: {
          name: '固定版本',
          graph: {
            nodes: [
              { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
              { id: 'agent', type: 'agent', config: { template: 'temp', version: 1 } },
              { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
            ],
            edges: [
              { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
              { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
            ],
          },
        },
      }),
    /INVALID_VERSION/,
  );
  const current = withKey.projects.createWorkflow(customProject.id, {
    id: 'current-role',
    value: {
      name: '当前角色',
      graph: {
        nodes: [
          { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
          { id: 'agent', type: 'agent', config: { template: 'temp' } },
          { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
        ],
        edges: [
          { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
          { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
        ],
      },
    },
  });
  assert.equal(current.version, 1);
  const updatedRole = withKey.projects.updateAgent(customProject.id, 'temp', {
    value: { ...role.value, name: '临时二' },
    expectedVersion: 1,
  });
  assert.equal(updatedRole.version, 2);
  assert.equal(
    withKey.projects.info(customProject.id).missing.some((row) => row.kind === 'agent'),
    false,
    '引用按当前定义解析',
  );
  assert.equal(withKey.projects.agent(customProject.id, 'temp').value.name, '临时二');
  // Removing the role makes the reference miss.
  withKey.projects.deleteAgent(customProject.id, 'temp', 2);
  const missing = withKey.projects.info(customProject.id).missing;
  assert.ok(missing.some((row) => row.kind === 'agent' && row.id === 'temp'));
});

test('打开：真实路径、符号链接、复制件冲突与另存为独立工程', async (t) => {
  const { root, dir, create } = setup(t);
  const service = create();
  t.after(() => service.close());
  const projectDir = dir('original');
  const created = service.projects.create({
    name: '原件',
    path: projectDir,
    templateId: 'blank',
  });
  emptyRepository(created.path);
  const opened = service.projects.open({ path: projectDir });
  assert.equal(opened.id, created.id);
  assert.equal(service.projects.recent().length, 1);
  const firstOpenedAt = service.projects.recent()[0].lastOpenedAt;

  const link = join(root, 'alias');
  symlinkSync(projectDir, link, 'dir');
  const viaLink = service.projects.open({ path: link });
  assert.equal(viaLink.id, created.id);
  assert.equal(viaLink.path, projectDir);
  assert.equal(service.projects.recent().length, 1);
  assert.equal(service.projects.recent()[0].path, projectDir);
  assert.ok(service.projects.recent()[0].lastOpenedAt >= firstOpenedAt);

  const run = await service.startProject(created.id, { workflowId: 'main', inputs: { task: '复制前运行' } });
  await service.idle();
  assert.equal(service.snapshot(run.id).status, 'completed');
  assert.equal(existsSync(join(projectDir, '.weave/runs', run.id + '.json')), true);

  const copyDir = join(root, 'copy');
  cpSync(projectDir, copyDir, { recursive: true });
  const conflict = failure(() => service.projects.open({ path: copyDir }));
  assert.match(conflict.message, /^PROJECT_COPY_DETECTED /);
  assert.ok(conflict.message.includes(projectDir));
  assert.equal(service.projects.recent().length, 1);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const saved = service.projects.open({ path: copyDir, saveAs: true });
  assert.notEqual(saved.id, created.id);
  const copyManifest = JSON.parse(readFileSync(join(copyDir, '.weave/project.json'), 'utf8'));
  assert.equal(copyManifest.id, saved.id);
  assert.notEqual(copyManifest.createdAt, created.createdAt);
  assert.notEqual(copyManifest.updatedAt, created.updatedAt);
  assert.equal(copyManifest.name, '原件');
  assert.equal(copyManifest.template.id, 'blank');
  assert.deepEqual(
    saved.workflows.map((row) => row.id),
    ['main'],
  );
  assert.equal(service.projects.recent().length, 2);
  assert.ok(service.projects.recent().some((row) => row.projectId === saved.id && row.path === copyDir));
  assert.ok(
    service.projects.recent().some((row) => row.projectId === created.id && row.path === projectDir),
  );
  // The original project keeps its own workspace and ID.
  assert.equal(service.library.current('workspaces', created.id).value.path, projectDir);
  assert.equal(service.library.current('workspaces', saved.id).value.path, copyDir);
  assert.equal(service.projects.open({ path: projectDir }).id, created.id);
  assert.equal(service.projects.open({ path: copyDir }).id, saved.id);
  assert.deepEqual(
    service.projects.runs(created.id).map((row) => [row.id, row.live]),
    [[run.id, true]],
  );
  assert.deepEqual(
    service.projects.runs(saved.id).map((row) => [row.id, row.live]),
    [[run.id, false]],
    '另存为的副本保留可读的运行记录，但本机实时记录仍属于原工程',
  );
  assert.equal(service.projects.readRun(saved.id, run.id)?.summary.status, 'completed');
});

test('目录被移动后重新打开：更新 workspace、清空旧授权与最近记录', async (t) => {
  const { root, dir, create } = setup(t);
  const service = create();
  t.after(() => service.close());
  const oldDir = dir('old');
  const info = service.projects.create({ name: '可移动', path: oldDir, templateId: 'blank' });
  const workspace = service.library.current('workspaces', info.id);
  service.library.publish(
    'workspaces',
    {
      ...workspace.value,
      grants: { ...workspace.value.grants, shell: 'deny' },
    },
    workspace.id,
    workspace.version,
  );
  const before = service.library.current('workspaces', info.id);
  assert.equal(before.value.grants.shell, 'deny');

  const newDir = join(root, 'moved');
  renameSync(oldDir, newDir);
  assert.equal(service.projects.recent()[0].exists, false, '旧路径失效时应实时反映');
  const opened = service.projects.open({ path: newDir });
  assert.equal(opened.id, info.id);
  assert.equal(opened.path, newDir);
  const after = service.library.current('workspaces', info.id);
  assert.equal(after.value.path, newDir);
  assert.deepEqual(after.value.grants, service.library.current('workspaces', info.id).value.grants);
  assert.equal(after.value.grants.shell, 'ask');
  assert.ok(after.version > before.version);
  assert.deepEqual(
    service.projects.recent().map((row) => [row.projectId, row.path, row.exists]),
    [[info.id, newDir, true]],
  );
  // The old location is no longer a project.
  assert.match(failure(() => service.projects.open({ path: oldDir })).message, /INVALID_DIRECTORY/);
});

test('单份资源文件：连续保存只保留一份当前定义，旧格式文件被拒绝且原样保留', (t) => {
  const { dir, create } = setup(t);
  const service = create();
  t.after(() => service.close());
  const path = dir('legacy-workflow');
  const { id } = service.projects.create({ name: '旧工程', path, templateId: 'blank' });
  const file = join(path, '.weave/workflows/main.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const current = read();
  assert.equal(current.format, 'weave.resource/2');
  assert.equal(current.version, 1);
  assert.equal('versions' in current, false);
  for (let i = 1; i <= 10; i++) {
    const value = { ...current.value, name: '保存' + i };
    service.projects.updateWorkflow(id, 'main', { value, expectedVersion: i });
    const saved = read();
    assert.equal(saved.format, 'weave.resource/2');
    assert.equal(saved.version, 1 + i);
    assert.equal('versions' in saved, false);
    assert.deepEqual(saved.value, value);
    assert.deepEqual(readdirSync(join(path, '.weave/workflows')), ['main.json']);
  }
  // An old-format sample is reported as unsupported and left untouched, never auto-reset.
  const legacy = {
    format: 'weave.resource/1',
    kind: 'workflow',
    id: 'main',
    name: '旧格式',
    versions: [{ version: 11, value: current.value }],
  };
  writeFileSync(file, JSON.stringify(legacy, null, 2));
  const before = readFileSync(file, 'utf8');
  assert.match(failure(() => service.projects.workflows(id)).message, /RESOURCE_FORMAT_UNSUPPORTED/);
  assert.match(
    failure(() => service.projects.workflow(id, 'main')).message,
    /RESOURCE_NOT_FOUND|RESOURCE_FORMAT_UNSUPPORTED/,
  );
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('工作流覆盖保存，冲突、非法值和只读错误不破坏已保存内容', async (t) => {
  const { dir, create } = setup(t);
  const service = create();
  t.after(() => service.close());
  const projectDir = dir('versioned');
  const info = service.projects.create({ name: '版本管理', path: projectDir, templateId: 'blank' });
  const original = service.projects.workflow(info.id, 'main');
  assert.equal(original.version, 1);
  assert.equal(original.id, 'main');

  const nextValue: Workflow = {
    ...original.value,
    name: '改写主流程',
    layout: { start: { x: 10, y: 20 } },
  };
  const saved = service.projects.updateWorkflow(info.id, 'main', {
    value: nextValue,
    expectedVersion: 1,
    note: '第二版',
  });
  assert.deepEqual(saved, { id: 'main', version: 2, value: nextValue });
  const file = JSON.parse(readFileSync(join(projectDir, '.weave/workflows/main.json'), 'utf8'));
  assert.equal(file.format, 'weave.resource/2');
  assert.equal(file.version, 2);
  assert.equal('versions' in file, false);
  assert.equal(file.value.name, '改写主流程');
  assert.equal(service.projects.workflow(info.id, 'main').value.name, '改写主流程');
  const stale = failure(() =>
    service.projects.updateWorkflow(info.id, 'main', { value: nextValue, expectedVersion: 1 }),
  );
  assert.equal((stale as Error & { currentVersion?: number }).currentVersion, 2);
  assert.match(stale.message, /VERSION_CONFLICT/);

  // Invalid values fail before touching the resource file.
  const bytes = readFileSync(join(projectDir, '.weave/workflows/main.json'), 'utf8');
  assert.match(
    failure(() =>
      service.projects.updateWorkflow(info.id, 'main', {
        value: { ...nextValue, name: '' },
        expectedVersion: 2,
      }),
    ).message,
    /INVALID_RESOURCE/,
  );
  assert.match(
    failure(() =>
      service.projects.updateWorkflow(info.id, 'main', {
        value: {
          name: '坏图',
          graph: {
            nodes: [
              { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
              { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
            ],
            edges: [{ kind: 'data', from: ['start', 'task'], to: ['ghost', 'text'] }],
          },
        },
        expectedVersion: 2,
      }),
    ).message,
    /INVALID_EDGE/,
  );
  assert.match(
    failure(() =>
      service.projects.updateWorkflow(info.id, 'main', {
        value: { ...nextValue, layout: { start: { x: Infinity, y: 0 } } },
        expectedVersion: 2,
      }),
    ).message,
    /INVALID_LAYOUT/,
  );
  assert.equal(readFileSync(join(projectDir, '.weave/workflows/main.json'), 'utf8'), bytes);
  assert.equal(service.projects.workflow(info.id, 'main').version, 2);
  assert.throws(
    () =>
      service.projects.createWorkflow(info.id, {
        value: { ...nextValue, layout: { a: { x: 1, y: Infinity } } },
      }),
    /INVALID_LAYOUT/,
  );

  // Agents follow the library agent validation rules.
  const agent = service.projects.createAgent(info.id, {
    value: { name: '检查者', systemPrompt: '检查改动', tools: ['read_file'], maxSteps: 5 },
  });
  assert.equal(agent.version, 1);
  const agentV2 = service.projects.updateAgent(info.id, agent.id, {
    value: { ...agent.value, name: '检查者二', optionalTools: ['grep'] },
    expectedVersion: 1,
  });
  assert.equal(agentV2.version, 2);
  for (const value of [
    { ...agent.value, name: '' },
    { ...agent.value, systemPrompt: '  ' },
    { ...agent.value, tools: ['not_a_tool'] },
    { ...agent.value, optionalTools: ['also_bad'] },
    { ...agent.value, maxSteps: 0 },
    { ...agent.value, model: 'missing-model' },
  ])
    assert.throws(() =>
      service.projects.updateAgent(info.id, agent.id, {
        value: value as typeof agent.value,
        expectedVersion: 2,
      }),
    );
  assert.equal(service.projects.agent(info.id, agent.id).version, 2);
  assert.equal(service.projects.agent(info.id, agent.id).value.name, '检查者二');
  assert.throws(
    () =>
      service.projects.createAgent(info.id, { value: { name: 'x', systemPrompt: 'y', tools: ['bad'] } }),
    /INVALID_AGENT_TEMPLATE/,
  );

  // Read-only `.weave` or resource directory refuses writes without losing the last version.
  const weave = join(projectDir, '.weave');
  try {
    chmodSync(weave, 0o555);
    assert.match(
      failure(() =>
        service.projects.updateWorkflow(info.id, 'main', { value: nextValue, expectedVersion: 2 }),
      ).message,
      /DIRECTORY_NOT_WRITABLE/,
    );
  } finally {
    chmodSync(weave, 0o755);
  }
  const agentsDir = join(weave, 'agents');
  try {
    chmodSync(agentsDir, 0o555);
    assert.match(
      failure(() =>
        service.projects.updateAgent(info.id, agent.id, {
          value: { ...agent.value, name: '只读失败' },
          expectedVersion: 2,
        }),
      ).message,
      /DIRECTORY_NOT_WRITABLE/,
    );
  } finally {
    chmodSync(agentsDir, 0o755);
  }
  assert.equal(service.projects.workflow(info.id, 'main').version, 2);
  assert.equal(service.projects.workflow(info.id, 'main').value.name, '改写主流程');
  assert.equal(service.projects.agent(info.id, agent.id).version, 2);
  assert.equal(service.projects.agent(info.id, agent.id).value.name, '检查者二');
  assert.equal(
    readdirSync(join(weave, 'workflows')).some((name) => name.includes('.tmp-')),
    false,
  );
  assert.equal(
    readdirSync(agentsDir).some((name) => name.includes('.tmp-')),
    false,
  );

  // Deletes check the expected version and remove only the resource file.
  const wrongDelete = failure(() => service.projects.deleteAgent(info.id, agent.id, 1));
  assert.equal((wrongDelete as Error & { currentVersion?: number }).currentVersion, 2);
  assert.deepEqual(service.projects.deleteWorkflow(info.id, 'main', 2), {
    id: 'main',
    deleted: true,
  });
  assert.match(failure(() => service.projects.workflow(info.id, 'main')).message, /RESOURCE_NOT_FOUND/);
  assert.equal(service.projects.workflows(info.id).length, 0);
  assert.deepEqual(service.projects.deleteAgent(info.id, agent.id, 2), {
    id: agent.id,
    deleted: true,
  });
  assert.equal(service.projects.agents(info.id).length, 0);

  // Reopening restores the remaining version history.
  const other = service.projects.createWorkflow(info.id, {
    id: 'kept',
    value: {
      name: '保留',
      graph: {
        nodes: [
          { id: 'start', type: 'start', config: { outputs: {} } },
          { id: 'end', type: 'end', config: { inputs: {} } },
        ],
        edges: [],
      },
    },
  });
  assert.equal(other.version, 1);
  const reopened = create();
  t.after(() => reopened.close());
  const restored = reopened.projects.open({ path: projectDir });
  assert.deepEqual(
    restored.workflows.map((row) => [row.id, row.version]),
    [['kept', 1]],
  );
  assert.deepEqual(restored.agents, []);
});

test('目录迁移：预览、成功、占用、只读、活动运行与失败回退', async (t) => {
  const { root, dir, create } = setup(t);
  const service = create();
  t.after(() => service.close());
  const source = dir('source');
  writeFileSync(join(source, '业务.txt'), '保留');
  const info = service.projects.create({ name: '待迁移', path: source, templateId: 'blank' });
  const workspace = service.library.current('workspaces', info.id);
  service.library.publish(
    'workspaces',
    {
      ...workspace.value,
      grants: { ...workspace.value.grants, shell: 'deny' },
    },
    workspace.id,
    workspace.version,
  );
  const target = dir('target');
  writeFileSync(join(target, '已有业务.txt'), '目标业务');
  const preview = service.projects.movePreview(info.id, target);
  assert.equal(preview.projectId, info.id);
  assert.equal(preview.from, source);
  assert.equal(preview.to, target);
  assert.deepEqual(preview.contents, ['agents', 'project.json', 'runs', 'workflows']);
  assert.ok(preview.kept.some((row) => row.includes('.weave.bak')));
  assert.deepEqual(preview.requiresReauth, ['目录授权', '工具授权']);
  assert.equal(preview.activeRuns, 0);
  assert.equal(preview.target, undefined);

  const version = service.projects.info(info.id).workspaceVersion;
  const moved = service.projects.move(info.id, target, version);
  assert.equal(moved.id, info.id);
  assert.equal(moved.path, target);
  assert.deepEqual(
    moved.workflows.map((row) => row.id),
    ['main'],
  );
  assert.equal(existsSync(join(source, '.weave')), false);
  assert.equal(existsSync(join(source, '.weave.bak/project.json')), true);
  assert.equal(existsSync(join(target, '.weave/project.json')), true);
  assert.equal(readFileSync(join(source, '业务.txt'), 'utf8'), '保留');
  assert.equal(readFileSync(join(target, '已有业务.txt'), 'utf8'), '目标业务');
  const afterWorkspace = service.library.current('workspaces', info.id);
  assert.equal(afterWorkspace.value.path, target);
  assert.deepEqual(
    afterWorkspace.value.grants,
    service.library.current('workspaces', info.id).value.grants,
  );
  assert.equal(afterWorkspace.value.grants.shell, 'ask');
  assert.ok(afterWorkspace.version > version);
  assert.deepEqual(
    service.projects.recent().map((row) => [row.projectId, row.path, row.exists]),
    [[info.id, target, true]],
  );
  assert.match(failure(() => service.projects.open({ path: source })).message, /PROJECT_FORMAT_UNKNOWN/);
  assert.equal(service.projects.open({ path: target }).id, info.id);

  // Target already has a project: report both occupancy and the target ID for opening it.
  const occupied = dir('occupied');
  const other = service.projects.create({ name: '目标工程', path: occupied, templateId: 'blank' });
  const occupiedPreview = service.projects.movePreview(info.id, occupied);
  assert.deepEqual(occupiedPreview.target, {
    projectId: other.id,
    name: '目标工程',
    path: occupied,
  });
  const occupiedError = failure(() =>
    service.projects.move(info.id, occupied, service.projects.info(info.id).workspaceVersion),
  );
  assert.match(occupiedError.message, /^PROJECT_EXISTS /);
  assert.ok(occupiedError.message.includes(other.id));
  assert.equal(service.projects.info(info.id).path, target);

  // A foreign `.weave` blocks the move with a different code.
  const blocked = dir('blocked');
  mkdirSync(join(blocked, '.weave'));
  writeFileSync(join(blocked, '.weave/notes.txt'), '其他数据');
  assert.match(
    failure(() => service.projects.move(info.id, blocked, service.projects.info(info.id).workspaceVersion))
      .message,
    /^PROJECT_PATH_OCCUPIED/,
  );
  assert.equal(service.projects.info(info.id).path, target);

  // Read-only target: nothing is copied and the source stays current.
  const readonly = dir('readonly');
  try {
    chmodSync(readonly, 0o555);
    assert.match(
      failure(() =>
        service.projects.move(info.id, readonly, service.projects.info(info.id).workspaceVersion),
      ).message,
      /DIRECTORY_NOT_WRITABLE/,
    );
  } finally {
    chmodSync(readonly, 0o755);
  }
  assert.equal(existsSync(join(readonly, '.weave')), false);
  assert.equal(service.projects.info(info.id).path, target);

  // Active runs pause the move; after cancellation it proceeds.
  const waiting = service.projects.create({ name: '等待运行', path: dir('waiting'), templateId: 'blank' });
  emptyRepository(waiting.path);
  const waitFlow = service.projects.createWorkflow(waiting.id, {
    id: 'wait',
    value: { name: '等待', graph: waitGraph },
  });
  const run = await service.startProject(waiting.id, { workflowId: waitFlow.id, inputs: {} });
  await service.idle();
  assert.equal(service.snapshot(run.id).status, 'waiting');
  assert.equal(service.projects.movePreview(waiting.id, dir('wait-target')).activeRuns, 1);
  assert.match(
    failure(() =>
      service.projects.move(
        waiting.id,
        join(root, 'wait-target'),
        service.projects.info(waiting.id).workspaceVersion,
      ),
    ).message,
    /RUN_ACTIVE/,
  );
  assert.equal(service.projects.info(waiting.id).path, join(root, 'waiting'));
  const view = service.snapshot(run.id);
  service.control(run.id, view.version, 'cancel');
  await service.idle();
  assert.equal(service.snapshot(run.id).status, 'cancelled');
  const waitTarget = dir('wait-target');
  const waitMoved = service.projects.move(
    waiting.id,
    waitTarget,
    service.projects.info(waiting.id).workspaceVersion,
  );
  assert.equal(waitMoved.path, waitTarget);

  // A failure after the target was already created rolls the target back and leaves the source intact.
  const rollbackSource = dir('rollback-source');
  const rollback = service.projects.create({
    name: '回退',
    path: rollbackSource,
    templateId: 'blank',
  });
  const rollbackTarget = dir('rollback-target');
  try {
    chmodSync(rollbackSource, 0o555);
    const error = failure(() =>
      service.projects.move(
        rollback.id,
        rollbackTarget,
        service.projects.info(rollback.id).workspaceVersion,
      ),
    );
    assert.match(error.message, /DIRECTORY_NOT_WRITABLE/);
  } finally {
    chmodSync(rollbackSource, 0o755);
  }
  assert.equal(existsSync(join(rollbackSource, '.weave/project.json')), true);
  assert.equal(existsSync(join(rollbackSource, '.weave.bak')), false);
  assert.equal(existsSync(join(rollbackTarget, '.weave')), false);
  assert.equal(service.library.current('workspaces', rollback.id).value.path, rollbackSource);
  assert.equal(service.projects.info(rollback.id).path, rollbackSource);
  assert.equal(service.projects.open({ path: rollbackSource }).id, rollback.id);
  assert.equal(
    service.projects.recent().some((row) => row.path === rollbackTarget),
    false,
  );
});

test('运行镜像：提交后写入 .weave/runs、列表合并、仅文件恢复与删除清理', async (t) => {
  const { root, dir, create } = setup(t);
  const service = create({ key: 'fixture-secret-key' });
  t.after(() => service.close());
  const projectDir = dir('runs-project');
  const info = service.projects.create({ name: '运行记录', path: projectDir, templateId: 'blank' });
  emptyRepository(info.path);
  const main = service.projects.workflow(info.id, 'main');
  const first = await service.startProject(info.id, {
    workflowId: main.id,
    inputs: { task: '空白任务' },
  });
  assert.equal(first.id, first.runId);
  await service.idle();
  const file = join(projectDir, '.weave/runs', first.runId + '.json');
  assert.equal(existsSync(file), true);
  const record = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(record.format, 'weave.run/2');
  assert.equal(record.id, first.runId);
  assert.equal(record.projectId, info.id);
  assert.equal(record.summary.status, 'completed');
  assert.equal(record.snapshot.run.status, 'completed');
  assert.equal(record.snapshot.workspaceId, info.id);
  assert.equal(readFileSync(file, 'utf8').includes('fixture-secret-key'), false);

  const agentFlow = service.projects.createWorkflow(info.id, {
    id: 'agent-flow',
    value: { name: '代理流程', graph: agentGraph },
  });
  const second = await service.startProject(info.id, {
    workflowId: agentFlow.id,
    inputs: { task: '做件事' },
  });
  await service.idle();
  assert.equal(service.snapshot(second.id).status, 'completed');
  const agentRunFile = join(projectDir, '.weave/runs', second.runId + '.json');
  assert.equal(existsSync(agentRunFile), true);

  // Database rows are live; file mirror records with the same ID lose to the database.
  const listed = service.projects.runs(info.id);
  assert.deepEqual(
    listed.map((row) => [row.id, row.live, row.status]).sort(),
    [
      [first.id, true, 'completed'],
      [second.id, true, 'completed'],
    ].sort(),
  );
  const stale = JSON.parse(readFileSync(file, 'utf8'));
  stale.summary.status = 'failed';
  stale.snapshot.run.status = 'failed';
  writeFileSync(file, JSON.stringify(stale));
  assert.equal(service.projects.runs(info.id).find((row) => row.id === first.id)?.status, 'completed');
  assert.equal(service.snapshot(first.id).status, 'completed');

  // A fresh machine keeps only the file mirror.
  const fresh = create({ db: 'fresh.db', stateDir: join(root, 'fresh-local'), client: false });
  t.after(() => fresh.close());
  const restored = fresh.projects.open({ path: projectDir });
  assert.equal(restored.id, info.id);
  const files = fresh.projects.runs(info.id);
  assert.deepEqual(
    files.map((row) => [row.id, row.live, row.status]).sort(),
    [
      [first.id, false, 'failed'],
      [second.id, false, 'completed'],
    ].sort(),
  );
  const restoredFile = fresh.projects.readRun(info.id, second.id)!;
  assert.equal(restoredFile.projectId, info.id);
  const trace = fresh.projectRunTrace(info.id, restoredFile.id, 0, 100);
  assert.ok(trace.entries.length > 0, '文件镜像应能还原代理调用轨迹');
  assert.equal(typeof trace.more, 'boolean');
  assert.equal(typeof trace.next, 'number');
  assert.equal(fresh.projects.runs(info.id).find((row) => row.id === first.id)?.live, false);

  // Deleting a database run also removes its mirror file.
  const beforeDelete = service.snapshot(second.id);
  service.remove(second.id, beforeDelete.version);
  assert.equal(existsSync(agentRunFile), false);
  assert.equal(
    service.projects.runs(info.id).some((row) => row.id === second.id),
    false,
  );
  // Deleting a file-only run is handled by the project route; here remove the DB row too.
  service.remove(first.id, service.snapshot(first.id).version);
  assert.equal(existsSync(file), false);
  assert.equal(
    fresh.projects.runs(info.id).some((row) => row.id === first.id),
    false,
  );
});

test('本机状态：最近列表、删除记录不删目录、凭据持久化与脱敏', async (t) => {
  const { root, dir, create } = setup(t);
  const stateDir = join(root, 'local');
  const first = create({ stateDir });
  t.after(() => first.close());
  const projectDir = dir('recent-project');
  const info = first.projects.create({ name: '最近', path: projectDir, templateId: 'blank' });
  assert.equal(first.projects.recent().length, 1);
  assert.equal(first.projects.recent()[0].exists, true);

  const second = create({ stateDir });
  t.after(() => second.close());
  assert.deepEqual(
    second.projects.recent().map((row) => [row.projectId, row.path, row.exists, row.templateId]),
    [[info.id, projectDir, true, 'blank']],
  );
  // Removing the directory flips exists in real time; forgetting keeps the directory.
  rmSync(projectDir, { recursive: true, force: true });
  assert.equal(second.projects.recent()[0].exists, false);
  const otherDir = dir('other-project');
  const other = second.projects.create({ name: '待遗忘', path: otherDir, templateId: 'blank' });
  assert.equal(
    second.projects.recent().some((row) => row.projectId === other.id),
    true,
  );
  assert.deepEqual(second.projects.forget(other.id), { projectId: other.id, forgotten: true });
  assert.equal(existsSync(otherDir), true, '删除最近记录不应删除目录');
  assert.equal(
    second.projects.recent().some((row) => row.projectId === other.id),
    false,
  );
  assert.equal(second.projects.info(other.id).id, other.id);

  // Credentials persist to 0600 and override the constructor default key.
  const credentialDir = join(root, 'credential-state');
  const third = create({ stateDir: credentialDir, db: 'cred.db', key: 'default-key' });
  t.after(() => third.close());
  const provider = third.library.current('providers', 'default');
  assert.equal(third.library.credential('default', provider.value), 'default-key');
  assert.ok(third.library.secrets().includes('default-key'));
  third.library.setCredential('default', provider.version, 'saved-key');
  assert.equal(third.library.credential('default', provider.value), 'saved-key');
  assert.ok(third.library.secrets().includes('saved-key'));
  assert.equal(third.filter.clean('saved-key'), '[REDACTED]');
  const credentialsFile = join(credentialDir, 'credentials.json');
  assert.equal(existsSync(credentialsFile), true);
  assert.equal(statSync(credentialsFile).mode & 0o777, 0o600);
  assert.ok(readFileSync(credentialsFile, 'utf8').includes('saved-key'));

  const fourth = create({ stateDir: credentialDir, db: 'cred.db', key: 'other-default' });
  t.after(() => fourth.close());
  const providerFourth = fourth.library.current('providers', 'default');
  assert.equal(fourth.library.credential('default', providerFourth.value), 'saved-key');
  // Clearing the saved credential shadows the constructor default instead of falling back.
  fourth.library.setCredential('default', providerFourth.version, '');
  assert.equal(
    fourth.library.credential('default', fourth.library.current('providers', 'default').value),
    undefined,
  );

  const fifth = create({ stateDir: join(root, 'fresh-state'), db: 'cred.db', key: 'fresh-default' });
  t.after(() => fifth.close());
  assert.equal(
    fifth.library.credential('default', fifth.library.current('providers', 'default').value),
    'fresh-default',
  );
});

test('创建与更新：错误码、最近记录回滚与默认模型', async (t) => {
  const { dir, create } = setup(t);
  const service = create();
  t.after(() => service.close());
  const projectDir = dir('create-errors');
  const created = service.projects.create({ name: '新工程', path: projectDir, templateId: 'blank' });
  assert.match(
    failure(() => service.projects.create({ name: '重复', path: projectDir })).message,
    /^PROJECT_EXISTS$/,
  );
  const unknown = dir('unknown');
  mkdirSync(join(unknown, '.weave'));
  writeFileSync(join(unknown, '.weave/notes.json'), 'not a manifest');
  assert.match(
    failure(() => service.projects.create({ name: '坏数据', path: unknown })).message,
    /^PROJECT_FORMAT_UNKNOWN$/,
  );
  assert.match(
    failure(() => service.projects.create({ name: '相对', path: 'relative-dir' })).message,
    /^INVALID_DIRECTORY$/,
  );
  assert.match(
    failure(() => service.projects.create({ name: '', path: dir('empty-name') })).message,
    /INVALID_NAME/,
  );
  assert.match(
    failure(() =>
      service.projects.create({ name: '未知模板', path: dir('bad-template'), templateId: 'nope' }),
    ).message,
    /TEMPLATE_NOT_FOUND/,
  );
  assert.match(
    failure(() =>
      service.projects.create({ name: '坏模型', path: dir('bad-model'), defaultModelId: 'nope' }),
    ).message,
    /MODEL_NOT_FOUND/,
  );

  const readonly = dir('readonly-create');
  try {
    chmodSync(readonly, 0o555);
    assert.match(
      failure(() => service.projects.create({ name: '只读', path: readonly })).message,
      /DIRECTORY_NOT_WRITABLE/,
    );
  } finally {
    chmodSync(readonly, 0o755);
  }
  assert.equal(existsSync(join(readonly, '.weave')), false);
  assert.equal(
    service.projects.recent().some((row) => row.path === readonly),
    false,
  );

  const updated = service.projects.update(created.id, {
    name: '改名工程',
    defaultModelId: 'default',
  });
  assert.equal(updated.name, '改名工程');
  assert.equal(updated.defaultModelId, 'default');
  assert.equal(service.library.current('workspaces', created.id).value.name, '改名工程');
  assert.equal(service.projects.recent()[0].name, '改名工程');
  const cleared = service.projects.update(created.id, { defaultModelId: null });
  assert.equal(cleared.defaultModelId, undefined);
  assert.match(
    failure(() => service.projects.update(created.id, { defaultModelId: 'nope' })).message,
    /MODEL_NOT_FOUND/,
  );
  assert.match(failure(() => service.projects.update(created.id, { name: '  ' })).message, /INVALID_NAME/);
  assert.deepEqual(service.projects.close(created.id), { id: created.id, closed: true });
  assert.match(failure(() => service.projects.info('missing-project')).message, /PROJECT_NOT_FOUND/);
});

test('工程工作流保存使用 draft 校验，启动前再按表单校验必填输入', async (t) => {
  const { dir, create } = setup(t);
  const service = create({ client: false });
  t.after(() => service.close());
  const info = service.projects.create({
    name: '草稿工程',
    path: dir('draft-project'),
    templateId: 'blank',
  });
  emptyRepository(info.path);
  const incomplete: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [],
  };
  const draft = service.projects.createWorkflow(info.id, {
    id: 'draft',
    value: { name: '草稿流程', graph: incomplete },
  });
  assert.equal(draft.version, 1);
  assert.deepEqual(service.validateProject(info.id, incomplete, 'draft'), { valid: true });
  assert.match(
    failure(() => service.validateProject(info.id, incomplete)).message,
    /MISSING_REQUIRED_INPUT|UNREACHABLE/,
  );
  // Saving an update to an incomplete draft is also allowed.
  const updated = service.projects.updateWorkflow(info.id, 'draft', {
    value: { name: '草稿流程二', graph: incomplete },
    expectedVersion: 1,
  });
  assert.equal(updated.version, 2);
  const form = service.projects.workflowForm(info.id, 'draft');
  assert.deepEqual(
    form.map((row) => ({
      key: row.key,
      source: row.source,
      required: row.required,
      type: row.type,
    })),
    [{ key: 'task', source: 'start', required: true, type: 'String' }],
  );
  await assert.rejects(
    () => service.startProject(info.id, { workflowId: 'draft', inputs: {} }),
    /MISSING_REQUIRED_INPUT task/,
  );
  assert.equal(service.projects.runs(info.id).length, 0);
  // With the form value present, the engine's strict run validation still rejects the draft.
  await assert.rejects(
    () => service.startProject(info.id, { workflowId: 'draft', inputs: { task: '补上' } }),
    /MISSING_REQUIRED_INPUT|UNREACHABLE/,
  );
  assert.equal(service.projects.runs(info.id).length, 0);
});

test('工程运行表单：input/template/result 无需 start，默认值进入 startInputs 与运行记录', async (t) => {
  const { dir, create } = setup(t);
  const service = create({ client: false });
  t.after(() => service.close());
  const projectDir = dir('form-project');
  const info = service.projects.create({ name: '表单工程', path: projectDir, templateId: 'blank' });
  emptyRepository(info.path);
  const graph: Graph = {
    nodes: [
      { id: 'user', type: 'input', config: { name: 'name', inputType: 'String', description: '名字' } },
      { id: 'tone', type: 'input', config: { name: 'tone', inputType: 'String', defaultValue: '！' } },
      { id: 'greet', type: 'template', config: { template: '你好，{{name}}{{tone}}' } },
      { id: 'show', type: 'result', config: {} },
      { id: 'done', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['user', 'value'], to: ['greet', 'name'] },
      { kind: 'data', from: ['tone', 'value'], to: ['greet', 'tone'] },
      { kind: 'data', from: ['greet', 'text'], to: ['show', 'text'] },
      { kind: 'data', from: ['greet', 'text'], to: ['done', 'text'] },
    ],
  };
  service.projects.createWorkflow(info.id, { id: 'form-flow', value: { name: '表单流程', graph } });
  const form = service.projects.workflowForm(info.id, 'form-flow');
  assert.deepEqual(
    form.map((row) => ({
      key: row.key,
      node: row.node,
      port: row.port,
      name: row.name,
      type: row.type,
      required: row.required,
      source: row.source,
      defaultValue: row.defaultValue,
    })),
    [
      {
        key: 'name',
        node: 'user',
        port: 'value',
        name: 'name',
        type: 'String',
        required: true,
        source: 'input',
        defaultValue: undefined,
      },
      {
        key: 'tone',
        node: 'tone',
        port: 'value',
        name: 'tone',
        type: 'String',
        required: true,
        source: 'input',
        defaultValue: '！',
      },
    ],
  );
  await assert.rejects(
    () => service.startProject(info.id, { workflowId: 'form-flow', inputs: {} }),
    /MISSING_REQUIRED_INPUT name/,
  );
  await assert.rejects(
    () =>
      service.startProject(info.id, { workflowId: 'form-flow', inputs: { name: '世界', extra: 'x' } }),
    /UNDECLARED_PORT extra/,
  );
  const started = await service.startProject(info.id, {
    workflowId: 'form-flow',
    inputs: { name: '世界' },
  });
  await service.idle();
  const view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed');
  assert.deepEqual(view.output, { text: '你好，世界！' });
  assert.equal('startInputs' in service.load(started.runId), false, '归档后释放私有执行输入');
  const record = service.projects.readRun(info.id, started.runId);
  assert.equal(record?.summary.status, 'completed');
  const saved = JSON.parse(readFileSync(join(projectDir, '.weave/runs', started.runId + '.json'), 'utf8'));
  assert.equal('startInputs' in saved.snapshot, false, '公开镜像不包含私有执行输入');
  const userNode = saved.snapshot.workflow.graph.nodes.find((node: { id: string }) => node.id === 'user');
  assert.equal(userNode.config.value, '世界', '镜像记录保存注入后的图');
  assert.equal(
    saved.snapshot.workflow.graph.nodes.find((node: { id: string }) => node.id === 'tone').config.value,
    '！',
  );
});

test('入口 start 与 input 节点独立或并存：保持旧模板行为并消歧表单键', async (t) => {
  const { dir, create } = setup(t);
  const service = create({ client: false });
  t.after(() => service.close());
  const info = service.projects.create({
    name: '入口工程',
    path: dir('entry-project'),
    templateId: 'blank',
  });
  emptyRepository(info.path);

  // The blank template keeps the original start-only behavior.
  const mainForm = service.projects.workflowForm(info.id, 'main');
  assert.deepEqual(
    mainForm.map((row) => ({ key: row.key, source: row.source, required: row.required })),
    [{ key: 'task', source: 'start', required: true }],
  );
  const mainRun = await service.startProject(info.id, {
    workflowId: 'main',
    inputs: { task: '旧模板' },
  });
  await service.idle();
  assert.equal(service.snapshot(mainRun.runId).status, 'completed');
  assert.deepEqual(service.snapshot(mainRun.runId).output, { task: '旧模板' });
  assert.equal('startInputs' in service.load(mainRun.runId), false, '归档后释放私有执行输入');

  const mixed: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { name: 'String' } } },
      { id: 'user', type: 'input', config: { name: 'name', inputType: 'String' } },
      { id: 'greet', type: 'template', config: { template: '{{name}}-{{other}}' } },
      { id: 'done', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'name'], to: ['greet', 'name'] },
      { kind: 'data', from: ['user', 'value'], to: ['greet', 'other'] },
      { kind: 'data', from: ['greet', 'text'], to: ['done', 'text'] },
    ],
  };
  service.projects.createWorkflow(info.id, { id: 'mixed', value: { name: '混合入口', graph: mixed } });
  const form = service.projects.workflowForm(info.id, 'mixed');
  assert.deepEqual(
    form.map((row) => ({ key: row.key, source: row.source, node: row.node, name: row.name })),
    [
      { key: 'name', source: 'start', node: 'start', name: 'name' },
      { key: 'user.name', source: 'input', node: 'user', name: 'name' },
    ],
  );
  const run = await service.startProject(info.id, {
    workflowId: 'mixed',
    inputs: { name: '入口', 'user.name': '输入' },
  });
  await service.idle();
  const view = service.snapshot(run.runId);
  assert.equal(view.status, 'completed');
  assert.deepEqual(view.output, { text: '入口-输入' });
  assert.equal('startInputs' in service.load(run.runId), false, '归档后释放私有执行输入');
  await assert.rejects(
    () => service.startProject(info.id, { workflowId: 'mixed', inputs: { name: '入口' } }),
    /MISSING_REQUIRED_INPUT/,
  );
});

test('工程失败运行后按当前工作流启动全新运行，不提供重跑入口', async (t) => {
  const { dir, create } = setup(t);
  const service = create({ client: false });
  t.after(() => service.close());
  const info = service.projects.create({
    name: '再次运行工程',
    path: dir('new-run-project'),
    templateId: 'blank',
  });
  emptyRepository(info.path);
  const graph: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: {} } },
      { id: 'read', type: 'tool', config: { name: 'read_file', arguments: { path: 'missing.txt' } } },
      { id: 'done', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'control', from: 'start', to: 'read' },
      { kind: 'data', from: ['read', 'text'], to: ['done', 'text'] },
    ],
  };
  service.projects.createWorkflow(info.id, { id: 'failing', value: { name: '读取失败', graph } });
  const first = await service.startProject(info.id, { workflowId: 'failing', inputs: {} });
  await service.idle();
  const failed = service.snapshot(first.runId);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.actions, [], '终态运行不提供控制或重跑动作');
  const next = await service.startProject(info.id, { workflowId: 'failing', inputs: {} });
  assert.notEqual(next.runId, first.runId);
  assert.equal(service.snapshot(next.runId).workspaceId, info.id);
  await service.idle();
  assert.equal(service.snapshot(next.runId).status, 'failed');
  assert.equal(service.projects.runs(info.id).length, 2);
});
