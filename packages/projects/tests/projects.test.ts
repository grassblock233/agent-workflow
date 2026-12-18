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
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Conflict, Database, type Versioned } from '@weave/dao';
import type { AgentDefinition } from '@weave/agent-node';
import type { Graph, Ports, RunInput, Values } from '@weave/workflow';
import type {
  Catalog,
  ModelResource,
  ProjectCreate,
  ProjectInfo,
  ProjectModule,
  Provider,
  Summary,
  Workflow,
  Workspace,
} from '@weave/contracts';
import {
  LOCAL_FORMAT,
  LocalState,
  PROJECT_FORMAT,
  Projects,
  RESOURCE_FORMAT,
  RUN_FORMAT,
  TEMPLATE_FORMAT,
  runFile,
  tryManifestAt,
  weaveDir,
  writeManifestFile,
  writeRunFile,
  type BuiltinModule,
  type ProjectDeps,
  type ProjectManifest,
  type ProjectRunFile,
  type ProjectStore,
} from '@weave/projects';

const TEMPLATES = fileURLToPath(new URL('../../../templates', import.meta.url));
const defaultGrants: Workspace['grants'] = { shell: 'ask' };

type StoredAgent = AgentDefinition & { builtIn?: boolean };
type Validate = (projectId: string, graph: Graph, mode?: 'run' | 'draft') => void;
type Form = (catalog: Catalog, graph: Graph) => RunInput[];
type ModulePorts = (value: unknown) => { inputs: Ports; outputs: Ports } | undefined;

type HarnessOptions = {
  templates?: string;
  builtins?: readonly string[];
  hasClientFixture?: boolean;
  credentialAvailable?: (providerId: string, provider: Provider) => boolean;
  builtinModules?: () => Record<string, BuiltinModule>;
  modulePorts?: ModulePorts;
  validate?: Validate;
  form?: Form;
  seed?: boolean;
};

const storedAgent = (name: string, overrides: Partial<StoredAgent> = {}): StoredAgent => ({
  name,
  systemPrompt: `${name} 的指令`,
  tools: ['read_file'],
  ...overrides,
});

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
};

function failure(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw Error('EXPECTED_FAILURE');
}

function runSummary(
  id: string,
  workspaceId: string,
  createdAt: string,
  status: Summary['status'] = 'completed',
): Summary {
  return {
    id,
    version: 1,
    lastEventSeq: 0,
    status,
    title: `运行 ${id}`,
    workspaceId,
    workflowId: 'main',
    createdAt,
    updatedAt: createdAt,
    pending: 0,
  };
}

function runRecord(
  id: string,
  projectId: string,
  summary: Summary,
  snapshot: unknown,
  times: { createdAt?: string; updatedAt?: string } = {},
): ProjectRunFile {
  return {
    format: RUN_FORMAT,
    id,
    projectId,
    createdAt: times.createdAt ?? summary.createdAt,
    updatedAt: times.updatedAt ?? summary.createdAt,
    summary,
    snapshot,
  };
}

function blankGraph(): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { task: 'String' } } },
    ],
    edges: [{ kind: 'data', from: ['start', 'task'], to: ['end', 'task'] }],
  };
}

function agentGraph(
  template: string,
  version?: number,
  label?: string,
  nodeId = 'agent',
): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: nodeId,
        type: 'agent',
        ...(label ? { label } : {}),
        config: { template, ...(version !== undefined ? { version } : {}) },
      },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: [nodeId, 'task'] },
      { kind: 'data', from: [nodeId, 'text'], to: ['end', 'text'] },
    ],
  };
}

function moduleGraph(): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
    ],
    edges: [{ kind: 'data', from: ['in', 'task'], to: ['out', 'task'] }],
  };
}

function catalogFromDb(db: Database): Catalog {
  return {
    workspaces: db.list<Workspace>('workspaces'),
    providers: db.list<Provider>('providers'),
    models: db.list<ModelResource>('models'),
    'agent-templates': db.list<AgentDefinition>('agent-templates'),
    workflows: db.list<Workflow>('workflows'),
  };
}

function missingKeys(info: ProjectInfo) {
  return info.missing.map((row) => `${row.kind}|${row.id}|${row.reason}`).sort();
}

/**
 * Builds a Projects instance with hand-written narrow dependencies: an in-memory DAO, a temp
 * LocalState and a tiny store/catalog facade. No Core Service, HTTP or Runtime is involved.
 */
function setup(t: TestContext, options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave projects class '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (...parts: string[]) => join(root, ...parts);
  const dir = (name: string) => {
    const path = at(name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  const db = new Database();
  t.after(() => db.close());
  const local = new LocalState(at('local'));

  const calls = {
    validate: [] as { projectId: string; graph: Graph; mode?: 'run' | 'draft' }[],
    form: [] as { catalog: Catalog; graph: Graph }[],
    modulePorts: [] as unknown[],
    workspacePolicyChanged: [] as string[],
    credentialAvailable: [] as { providerId: string; provider: Provider }[],
    log: [] as { event: string; fields: Record<string, string | number> }[],
    publishWorkspace: [] as { id: string; expected: number }[],
    publishAgentTemplate: [] as { id: string; expected: number }[],
  };

  const control: {
    validate: Validate;
    form: Form;
    builtinModules: () => Record<string, BuiltinModule>;
    modulePorts: ModulePorts;
    hasClientFixture: boolean;
    credentialAvailable: (providerId: string, provider: Provider) => boolean;
    failWorkspacePublish?: Error;
    failAgentTemplatePublish?: Error;
  } = {
    validate: options.validate ?? (() => {}),
    form: options.form ?? (() => []),
    builtinModules: options.builtinModules ?? (() => ({})),
    modulePorts: options.modulePorts ?? (() => undefined),
    hasClientFixture: options.hasClientFixture ?? false,
    credentialAvailable:
      options.credentialAvailable ?? ((_providerId: string, _provider: Provider) => false),
  };

  const put = <T>(collection: string, id: string, value: T) => {
    const current = db.resource<T>(collection, id);
    return db.publish(collection, id, current?.version ?? 0, value);
  };
  const seedProvider = (
    id = 'default',
    value: Provider = { name: 'Fixture', baseURL: 'http://fixture.invalid', protocol: 'chat' },
  ) => put<Provider>('providers', id, value);
  const seedModel = (id = 'default', overrides: Partial<ModelResource> = {}) =>
    put<ModelResource>('models', id, {
      name: 'fixture-model',
      providerId: 'default',
      id,
      window: 4096,
      maxOutput: 512,
      ...overrides,
    });
  const seedWorkspace = (id: string, path: string, overrides: Partial<Workspace> = {}) =>
    put<Workspace>('workspaces', id, { name: id, path, grants: { ...defaultGrants }, ...overrides });
  const seedAgent = (id: string, value: StoredAgent) => put<StoredAgent>('agent-templates', id, value);
  const seedWorkflow = (id: string, value: Workflow) => put<Workflow>('workflows', id, value);
  const saveRun = (
    summary: Summary,
    saveOptions: { expectedVersion?: number; status?: Summary['status']; snapshot?: unknown } = {},
  ) =>
    db.save({
      id: summary.id,
      expectedVersion: saveOptions.expectedVersion ?? 0,
      status: saveOptions.status ?? summary.status,
      summary,
      snapshot: saveOptions.snapshot ?? {},
      ready: [],
      type: 'seed',
    });

  if (options.seed !== false) {
    seedProvider();
    seedModel();
  }

  const store: ProjectStore = {
    workspace: (projectId) => {
      const row = db.resource<Workspace>('workspaces', projectId);
      return row && !row.deleted ? row : undefined;
    },
    catalog: () => catalogFromDb(db),
    publishWorkspace: (value, id, expected) => {
      calls.publishWorkspace.push({ id, expected });
      if (control.failWorkspacePublish) {
        const error = control.failWorkspacePublish;
        control.failWorkspacePublish = undefined;
        throw error;
      }
      return db.publish('workspaces', id, expected, value) as Versioned<Workspace>;
    },
    publishAgentTemplate: (value, id, expected) => {
      calls.publishAgentTemplate.push({ id, expected });
      if (control.failAgentTemplatePublish) {
        const error = control.failAgentTemplatePublish;
        control.failAgentTemplatePublish = undefined;
        throw error;
      }
      return db.publish('agent-templates', id, expected, value) as Versioned<AgentDefinition>;
    },
    credentialAvailable: (providerId, provider) => {
      calls.credentialAvailable.push({ providerId, provider });
      return control.credentialAvailable(providerId, provider);
    },
  };

  const deps: ProjectDeps = {
    db,
    store,
    local,
    ...(options.templates !== undefined ? { templates: options.templates } : {}),
    defaultGrants: { ...defaultGrants },
    builtins: options.builtins ?? ['read_file', 'write_file', 'grep'],
    log: (event, fields) => calls.log.push({ event, fields }),
    form: (catalog, graph) => {
      calls.form.push({ catalog, graph });
      return control.form(catalog, graph);
    },
    builtinModules: () => control.builtinModules(),
    modulePorts: (value) => {
      calls.modulePorts.push(value);
      return control.modulePorts(value);
    },
    hasClientFixture: () => control.hasClientFixture,
    validate: (projectId, graph, mode) => {
      calls.validate.push({ projectId, graph, mode });
      control.validate(projectId, graph, mode);
    },
    workspacePolicyChanged: (id) => calls.workspacePolicyChanged.push(id),
  };

  const projects = new Projects(deps);
  return {
    root,
    at,
    dir,
    db,
    local,
    store,
    deps,
    projects,
    calls,
    control,
    put,
    seedProvider,
    seedModel,
    seedWorkspace,
    seedAgent,
    seedWorkflow,
    saveRun,
  };
}

test('templatesSummary：省略 templates 时读取仓库模板，自定义目录替换来源', (t) => {
  const bundled = setup(t);
  const summaries = bundled.projects.templatesSummary();
  assert.deepEqual(
    summaries.map((row) => row.id),
    ['agent-execution', 'blank', 'group-chat', 'requirement-analysis', 'software-development'],
  );
  const blank = summaries.find((row) => row.id === 'blank');
  assert.deepEqual(blank, {
    id: 'blank',
    name: '空白工程',
    description: '从一个只有入口和出口的主流程开始，按需添加节点、角色和工作流。',
    workflows: [{ id: 'main', name: '主流程', nodes: 2 }],
    agents: [],
    prerequisites: [],
    defaultWorkflow: 'main',
  });
  const requirement = summaries.find((row) => row.id === 'requirement-analysis');
  assert.deepEqual(requirement?.prerequisites, ['model', 'credential']);
  assert.deepEqual(requirement?.workflows, [
    { id: 'requirement-analysis', name: '需求分析', nodes: 4 },
  ]);
  assert.deepEqual(
    requirement?.agents.map((row) => row.id),
    ['analyst', 'designer', 'requirements-reviewer', 'facilitator'],
  );
  const software = summaries.find((row) => row.id === 'software-development');
  assert.deepEqual(software?.prerequisites, ['model', 'credential', 'git']);
  assert.deepEqual(
    software?.workflows.map((row) => row.id),
    ['requirement-analysis', 'task-execution'],
  );
  assert.equal(software?.agents.length, 8);

  const customRoot = bundled.dir('custom-templates');
  writeJson(join(customRoot, 'projects', 'alpha.json'), {
    format: TEMPLATE_FORMAT,
    id: 'alpha',
    name: '  Alpha 工程  ',
    description: '自定义模板',
    version: 3,
    defaultWorkflow: 'flow',
    prerequisites: ['model'],
    handoffs: [{ from: 'flow', output: 'result', to: 'next', input: 'task' }],
    agents: [
      {
        id: 'role',
        value: { name: '自定义角色', systemPrompt: '自定义提示', tools: ['read_file'] },
      },
    ],
    workflows: [{ id: 'flow', value: { name: '自定义流程', graph: blankGraph() } }],
  });
  writeJson(join(customRoot, 'projects', 'blank.json'), {
    format: TEMPLATE_FORMAT,
    id: 'blank',
    name: '自定义空白',
    version: 1,
    defaultWorkflow: 'main',
    workflows: [{ id: 'main', value: { name: '自定义主流程', graph: blankGraph() } }],
    agents: [],
  });
  const custom = setup(t, { templates: customRoot });
  const customSummaries = custom.projects.templatesSummary();
  assert.deepEqual(
    customSummaries.map((row) => [row.id, row.name]),
    [
      ['alpha', 'Alpha 工程'],
      ['blank', '自定义空白'],
    ],
  );
  const alphaSummary = customSummaries.find((row) => row.id === 'alpha');
  assert.deepEqual(alphaSummary, {
    id: 'alpha',
    name: 'Alpha 工程',
    description: '自定义模板',
    workflows: [{ id: 'flow', name: '自定义流程', nodes: 2 }],
    agents: [{ id: 'role', name: '自定义角色' }],
    prerequisites: ['model'],
    defaultWorkflow: 'flow',
  });

  // 模板来源确实替换了默认仓库模板：默认模板解析为自定义 blank，且 alpha 可创建。
  const projectPath = custom.dir('custom-alpha');
  const alphaTemplateBytes = readFileSync(join(customRoot, 'projects', 'alpha.json'), 'utf8');
  const alpha = custom.projects.create({
    name: ' 自定义工程 ',
    path: projectPath,
    templateId: 'alpha',
  });
  assert.equal(alpha.name, '自定义工程');
  assert.equal(alpha.path, realpathSync(projectPath));
  assert.deepEqual(alpha.template, { id: 'alpha', name: 'Alpha 工程', version: 3 });
  assert.deepEqual(alpha.handoffs, [{ from: 'flow', output: 'result', to: 'next', input: 'task' }]);
  assert.deepEqual(
    alpha.workflows.map((row) => [row.id, row.version, row.value.name]),
    [['flow', 1, '自定义流程']],
  );
  assert.deepEqual(
    alpha.agents.map((row) => [row.id, row.version, row.value.name]),
    [['role', 1, '自定义角色']],
  );
  const flowFile = readJson(join(projectPath, '.weave', 'workflows', 'flow.json'));
  assert.equal(flowFile.format, RESOURCE_FORMAT);
  assert.equal(flowFile.versions[0].note, '来自模板 Alpha 工程');
  assert.equal(readFileSync(join(customRoot, 'projects', 'alpha.json'), 'utf8'), alphaTemplateBytes);

  const defaultPath = custom.dir('custom-default');
  const fallback = custom.projects.create({ name: '默认模板', path: defaultPath });
  assert.deepEqual(fallback.template, { id: 'blank', name: '自定义空白', version: 1 });
  assert.deepEqual(
    fallback.workflows.map((row) => row.value.name),
    ['自定义主流程'],
  );
});

test('create：复制模板到 .weave、清单与资源版本、workspace/最近记录、模板源隔离', (t) => {
  const h = setup(t, { builtins: ['ask_user', 'read_file', 'write_file', 'grep'] });
  const projectPath = h.dir('template-project');
  writeFileSync(join(projectPath, '业务文件.txt'), '不要改动');
  const templateAgent = readJson(join(TEMPLATES, 'agents', 'analyst.json'));
  const templateWorkflow = readJson(join(TEMPLATES, 'workflows', 'requirement-analysis', 'workflow.json'));
  const sources = [
    'projects/requirement-analysis.json',
    'agents/analyst.json',
    'agents/designer.json',
    'agents/requirements-reviewer.json',
    'agents/facilitator.json',
    'workflows/requirement-analysis/workflow.json',
  ].map((file) => [file, readFileSync(join(TEMPLATES, file), 'utf8')] as const);

  const info = h.projects.create({
    name: ' 需求工程 ',
    path: projectPath,
    templateId: 'requirement-analysis',
    defaultModelId: 'default',
  });
  assert.equal(info.path, realpathSync(projectPath));
  assert.equal(info.name, '需求工程');
  assert.equal(info.defaultModelId, 'default');
  assert.deepEqual(info.template, { id: 'requirement-analysis', name: '需求分析', version: 1 });
  assert.deepEqual(info.handoffs, []);
  assert.deepEqual(info.workflows.map((row) => row.id), ['requirement-analysis']);
  assert.deepEqual(info.workflows[0].value, templateWorkflow);
  assert.deepEqual(
    info.agents.map((row) => row.id).sort(),
    ['analyst', 'designer', 'facilitator', 'requirements-reviewer'],
  );
  assert.deepEqual(info.agents.find((row) => row.id === 'analyst')?.value, templateAgent);
  assert.equal(info.workspaceVersion, 1);

  // 模板仅复制到 .weave；业务文件与目录结构保持不变。
  assert.equal(readFileSync(join(projectPath, '业务文件.txt'), 'utf8'), '不要改动');
  assert.deepEqual(readdirSync(projectPath).sort(), ['.weave', '业务文件.txt']);
  assert.deepEqual(readdirSync(join(projectPath, '.weave')).sort(), [
    'agents',
    'project.json',
    'runs',
    'workflows',
  ]);
  const manifest = readJson(join(projectPath, '.weave', 'project.json'));
  assert.equal(manifest.format, PROJECT_FORMAT);
  assert.equal(manifest.id, info.id);
  assert.equal(manifest.name, '需求工程');
  assert.equal(manifest.defaultModelId, 'default');
  assert.deepEqual(manifest.template, {
    id: 'requirement-analysis',
    name: '需求分析',
    version: 1,
  });
  assert.deepEqual(manifest.handoffs, []);
  assert.equal(manifest.createdAt, info.createdAt);
  assert.equal(manifest.updatedAt, info.updatedAt);
  assert.equal(Number.isNaN(Date.parse(manifest.createdAt)), false);

  const workflowFile = readJson(join(projectPath, '.weave', 'workflows', 'requirement-analysis.json'));
  assert.equal(workflowFile.format, RESOURCE_FORMAT);
  assert.equal(workflowFile.kind, 'workflow');
  assert.equal(workflowFile.id, 'requirement-analysis');
  assert.equal(workflowFile.name, '需求分析');
  assert.equal(workflowFile.versions.length, 1);
  assert.equal(workflowFile.versions[0].version, 1);
  assert.equal(workflowFile.versions[0].note, '来自模板 需求分析');
  assert.deepEqual(workflowFile.versions[0].value, templateWorkflow);
  const agentFile = readJson(join(projectPath, '.weave', 'agents', 'analyst.json'));
  assert.equal(agentFile.format, RESOURCE_FORMAT);
  assert.equal(agentFile.kind, 'agent');
  assert.equal(agentFile.versions[0].note, '来自模板 需求分析');
  assert.deepEqual(agentFile.versions[0].value, templateAgent);

  const workspace = h.db.resource<Workspace>('workspaces', info.id);
  assert.equal(workspace?.version, 1);
  assert.deepEqual(workspace?.value, {
    name: '需求工程',
    path: info.path,
    grants: defaultGrants,
  });
  assert.deepEqual(h.projects.recent(), [
    {
      projectId: info.id,
      path: info.path,
      name: '需求工程',
      lastOpenedAt: manifest.createdAt,
      exists: true,
      templateId: 'requirement-analysis',
    },
  ]);

  // 修改工程里的角色只影响该工程；模板源与另一工程保持原样。
  const analyst = info.agents.find((row) => row.id === 'analyst');
  assert.ok(analyst);
  const edited = h.projects.updateAgent(info.id, 'analyst', {
    value: { ...analyst.value, name: '工程内改写', systemPrompt: '改写指令' },
    expectedVersion: 1,
    note: '本地改写',
  });
  assert.equal(edited.version, 2);
  assert.equal(h.projects.agent(info.id, 'analyst').value.name, '工程内改写');
  assert.equal(h.projects.agent(info.id, 'analyst', 1).value.name, templateAgent.name);
  const otherPath = h.dir('other-project');
  const other = h.projects.create({
    name: '另一工程',
    path: otherPath,
    templateId: 'requirement-analysis',
  });
  assert.equal(other.agents.find((row) => row.id === 'analyst')?.value.name, templateAgent.name);
  assert.equal(other.agents.find((row) => row.id === 'analyst')?.version, 1);
  for (const [file, content] of sources)
    assert.equal(readFileSync(join(TEMPLATES, file), 'utf8'), content, `${file} 不应被改写`);
});

test('create 失败：输入与目录校验、已有工程/外来 .weave、只读目录与发布回滚', (t) => {
  const h = setup(t);
  const createdPath = h.dir('existing-project');
  const created = h.projects.create({ name: '已有工程', path: createdPath, templateId: 'blank' });

  const invalid = (input: unknown, expected: RegExp | string) => {
    const error = failure(() =>
      h.projects.create(input as ProjectCreate),
    );
    if (expected instanceof RegExp) assert.match(error.message, expected);
    else assert.equal(error.message, expected);
  };
  invalid(null, 'INVALID_PROJECT');
  invalid('project', 'INVALID_PROJECT');
  invalid({ name: '  ', path: h.dir('empty-name') }, 'INVALID_NAME');
  invalid({ name: '相对路径', path: 'relative-dir' }, 'INVALID_DIRECTORY');
  const plainFile = h.at('plain-file');
  writeFileSync(plainFile, 'x');
  invalid({ name: '文件路径', path: plainFile }, 'INVALID_DIRECTORY');
  invalid({ name: '数字模板', path: h.dir('bad-template'), templateId: 7 }, 'INVALID_TEMPLATE');
  invalid({ name: '未知模板', path: h.dir('bad-template'), templateId: 'nope' }, 'TEMPLATE_NOT_FOUND');
  invalid({ name: '数字模型', path: h.dir('bad-model'), defaultModelId: 7 }, 'MODEL_NOT_FOUND');
  invalid(
    { name: '未知模型', path: h.dir('bad-model'), defaultModelId: 'ghost' },
    'MODEL_NOT_FOUND ghost',
  );

  const duplicate = failure(() =>
    h.projects.create({ name: '重复工程', path: createdPath, templateId: 'blank' }),
  );
  assert.ok(duplicate instanceof Conflict);
  assert.equal(duplicate.message, 'PROJECT_EXISTS');
  assert.equal(h.projects.manifest(created.id).name, '已有工程');

  const foreign = h.dir('foreign-weave');
  mkdirSync(join(foreign, '.weave'));
  writeFileSync(join(foreign, '.weave', 'notes.json'), 'not a manifest');
  assert.equal(
    failure(() => h.projects.create({ name: '外来目录', path: foreign, templateId: 'blank' })).message,
    'PROJECT_FORMAT_UNKNOWN',
  );
  assert.equal(readFileSync(join(foreign, '.weave', 'notes.json'), 'utf8'), 'not a manifest');
  assert.equal(existsSync(join(foreign, '.weave', 'project.json')), false);

  const blankFallback = h.dir('blank-fallback');
  const fallback = h.projects.create({ name: '空白回退', path: blankFallback, templateId: '   ' });
  assert.deepEqual(fallback.template, { id: 'blank', name: '空白工程', version: 1 });
  assert.deepEqual(fallback.workflows.map((row) => row.id), ['main']);

  const readonly = h.dir('readonly-create');
  try {
    chmodSync(readonly, 0o555);
    assert.equal(
      failure(() => h.projects.create({ name: '只读', path: readonly, templateId: 'blank' })).message,
      'DIRECTORY_NOT_WRITABLE',
    );
  } finally {
    chmodSync(readonly, 0o755);
  }
  assert.deepEqual(readdirSync(readonly), []);
  assert.equal(
    h.projects.recent().some((row) => row.path === realpathSync(readonly)),
    false,
  );
  const recentBefore = h.projects.recent().length;

  // workspace 发布失败：清理临时 .weave，不写最近记录。
  const publishFailure = h.dir('publish-failure');
  writeFileSync(join(publishFailure, '业务.txt'), '保留');
  h.control.failWorkspacePublish = Error('PUBLISH_FAILED');
  assert.equal(
    failure(() => h.projects.create({ name: '发布失败', path: publishFailure, templateId: 'blank' }))
      .message,
    'PUBLISH_FAILED',
  );
  assert.deepEqual(readdirSync(publishFailure), ['业务.txt']);
  assert.equal(h.projects.recent().length, recentBefore);
  assert.equal(
    h.db.list<Workspace>('workspaces').some((row) => row.value.path === realpathSync(publishFailure)),
    false,
  );

  // workspace 已发布但最近记录写入失败：删除 workspace 行并清理 .weave。
  const recentFailure = h.dir('recent-failure');
  writeFileSync(join(recentFailure, '业务.txt'), '保留');
  const originalTouch = h.local.touchRecent;
  h.local.touchRecent = () => {
    throw Error('TOUCH_FAILED');
  };
  let touchError: Error;
  try {
    touchError = failure(() =>
      h.projects.create({ name: '最近失败', path: recentFailure, templateId: 'blank' }),
    );
  } finally {
    h.local.touchRecent = originalTouch;
  }
  assert.equal(touchError.message, 'TOUCH_FAILED');
  assert.deepEqual(readdirSync(recentFailure), ['业务.txt']);
  assert.equal(h.projects.recent().length, recentBefore);
  const failedWorkspaceId = h.calls.publishWorkspace.at(-1)?.id;
  assert.ok(failedWorkspaceId);
  assert.equal(h.db.resource<Workspace>('workspaces', failedWorkspaceId)?.deleted, true);
  assert.equal(
    h.db.list<Workspace>('workspaces').some((row) => row.id === failedWorkspaceId),
    false,
  );
});

test('open：真实路径与符号链接、复制件冲突、saveAs、最近记录与 workspace 绑定', async (t) => {
  const h = setup(t);
  const originalPath = h.dir('original-project');
  const original = h.projects.create({ name: '原件', path: originalPath, templateId: 'blank' });
  const copiedRunId = 'run-copy';
  const copiedSummary = runSummary(copiedRunId, original.id, '2026-01-01T00:00:00.000Z');
  writeRunFile(original.path, runRecord(copiedRunId, original.id, copiedSummary, { workspaceId: original.id }));

  const opened = h.projects.open({ path: original.path });
  assert.equal(opened.id, original.id);
  const firstOpenedAt = h.projects.recent()[0].lastOpenedAt;

  const alias = h.at('alias');
  symlinkSync(original.path, alias, 'dir');
  const viaLink = h.projects.open({ path: alias });
  assert.equal(viaLink.id, original.id);
  assert.equal(viaLink.path, original.path);
  assert.equal(h.projects.recent().length, 1);
  assert.equal(h.projects.recent()[0].path, original.path);
  assert.ok(h.projects.recent()[0].lastOpenedAt >= firstOpenedAt);

  const copyPath = h.at('copy');
  cpSync(original.path, copyPath, { recursive: true });
  const conflict = failure(() => h.projects.open({ path: copyPath }));
  assert.ok(conflict instanceof Conflict);
  assert.ok(conflict.message.startsWith('PROJECT_COPY_DETECTED '));
  assert.ok(conflict.message.includes(original.path));
  assert.equal(h.projects.recent().length, 1);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const saved = h.projects.open({ path: copyPath, saveAs: true });
  assert.notEqual(saved.id, original.id);
  assert.equal(saved.path, realpathSync(copyPath));
  assert.equal(saved.name, '原件');
  assert.deepEqual(saved.template, { id: 'blank', name: '空白工程', version: 1 });
  assert.deepEqual(saved.workflows.map((row) => row.id), ['main']);
  assert.deepEqual(
    saved.runs.map((row) => [row.id, row.live]),
    [[copiedRunId, false]],
  );
  assert.equal(h.projects.readRun(saved.id, copiedRunId)?.summary.status, 'completed');
  const copyManifest = readJson(join(copyPath, '.weave', 'project.json'));
  assert.equal(copyManifest.id, saved.id);
  assert.equal(copyManifest.name, '原件');
  assert.notEqual(copyManifest.createdAt, original.createdAt);
  assert.notEqual(copyManifest.updatedAt, original.updatedAt);
  assert.deepEqual(copyManifest.template, { id: 'blank', name: '空白工程', version: 1 });
  assert.equal(h.projects.recent().length, 2);
  assert.deepEqual(
    h.projects
      .recent()
      .map((row) => [row.projectId, row.path, row.exists])
      .sort(),
    [
      [saved.id, saved.path, true],
      [original.id, original.path, true],
    ].sort(),
  );
  assert.equal(h.db.resource<Workspace>('workspaces', original.id)?.value.path, original.path);
  assert.equal(h.db.resource<Workspace>('workspaces', saved.id)?.value.path, saved.path);
  assert.equal(h.projects.open({ path: original.path }).id, original.id);
  assert.equal(h.projects.open({ path: copyPath }).id, saved.id);

  // saveAs 中途失败时恢复副本原清单，不新增最近记录或 workspace 行。
  const copy2 = h.at('copy2');
  cpSync(original.path, copy2, { recursive: true });
  h.control.failWorkspacePublish = Error('SAVE_AS_FAILED');
  const saveError = failure(() => h.projects.open({ path: copy2, saveAs: true }));
  assert.equal(saveError.message, 'SAVE_AS_FAILED');
  assert.equal(tryManifestAt(copy2)?.id, original.id);
  assert.equal(h.projects.recent().length, 2);
  assert.equal(
    h.db.list<Workspace>('workspaces').some((row) => row.value.path === realpathSync(copy2)),
    false,
  );

  // 手动放入目录的工程清单：首次 open 会创建 workspace 与最近记录。
  const manualPath = h.dir('manual-project');
  writeManifestFile(manualPath, {
    format: PROJECT_FORMAT,
    id: 'manual-project',
    name: '手工工程',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    handoffs: [],
  });
  const manual = h.projects.open({ path: manualPath });
  assert.equal(manual.id, 'manual-project');
  assert.equal(manual.path, realpathSync(manualPath));
  assert.equal(manual.workspaceVersion, 1);
  const manualWorkspace = h.db.resource<Workspace>('workspaces', 'manual-project');
  assert.equal(manualWorkspace?.version, 1);
  assert.equal(manualWorkspace?.value.path, realpathSync(manualPath));
  assert.equal(manualWorkspace?.value.grants.shell, 'ask');
  assert.equal(
    h.projects.recent().some((row) => row.projectId === 'manual-project' && row.exists),
    true,
  );
  assert.deepEqual(h.calls.workspacePolicyChanged, []);

  // 非目录、缺清单或清单损坏的路径被拒绝。
  assert.equal(
    failure(() => h.projects.open(null as unknown as { path: string })).message,
    'INVALID_DIRECTORY',
  );
  assert.equal(
    failure(() => h.projects.open({ path: h.at('missing-open') })).message,
    'INVALID_DIRECTORY',
  );
  assert.equal(
    failure(() => h.projects.open({ path: h.dir('not-a-project') })).message,
    'PROJECT_FORMAT_UNKNOWN',
  );
  const corrupt = h.dir('corrupt-project');
  mkdirSync(join(corrupt, '.weave'));
  writeFileSync(join(corrupt, '.weave', 'project.json'), '{bad');
  assert.equal(
    failure(() => h.projects.open({ path: corrupt })).message,
    'PROJECT_FORMAT_UNKNOWN',
  );
});

test('open 重新接管已移动目录：更新 workspace、清空旧授权、保留写权限并触发策略变更', (t) => {
  const h = setup(t);
  const oldPath = h.dir('move-old');
  const info = h.projects.create({ name: '可移动', path: oldPath, templateId: 'blank' });
  const originalWorkspace = h.db.resource<Workspace>('workspaces', info.id);
  assert.ok(originalWorkspace);
  h.db.publish('workspaces', info.id, originalWorkspace.version, {
    ...originalWorkspace.value,
    grants: { shell: 'deny' },
    write: true,
  });
  const before = h.db.resource<Workspace>('workspaces', info.id);
  assert.ok(before);
  assert.equal(before.version, 2);

  const movedPath = h.at('move-new');
  renameSync(oldPath, movedPath);
  assert.equal(h.projects.recent()[0].exists, false);
  const opened = h.projects.open({ path: movedPath });
  assert.equal(opened.id, info.id);
  assert.equal(opened.path, realpathSync(movedPath));
  const workspace = h.db.resource<Workspace>('workspaces', info.id);
  assert.ok(workspace);
  assert.equal(workspace.version, before.version + 1);
  assert.equal(workspace.value.path, realpathSync(movedPath));
  assert.equal(workspace.value.name, '可移动');
  assert.equal(workspace.value.write, true);
  assert.deepEqual(workspace.value.grants, defaultGrants);
  assert.deepEqual(h.calls.workspacePolicyChanged, [info.id]);
  assert.deepEqual(
    h.projects.recent().map((row) => [row.projectId, row.path, row.exists]),
    [[info.id, realpathSync(movedPath), true]],
  );
  assert.equal(
    failure(() => h.projects.open({ path: oldPath })).message,
    'INVALID_DIRECTORY',
  );

  // 同一路径只改清单名称：更新 workspace 名称但不触发策略变更或版本号跃迁。
  writeManifestFile(movedPath, { ...h.projects.manifest(info.id), name: '改名工程' });
  const renamed = h.projects.open({ path: movedPath });
  assert.equal(renamed.name, '改名工程');
  const renamedWorkspace = h.db.resource<Workspace>('workspaces', info.id);
  assert.equal(renamedWorkspace?.version, workspace.version + 1);
  assert.equal(renamedWorkspace?.value.name, '改名工程');
  assert.equal(renamedWorkspace?.value.path, realpathSync(movedPath));
  assert.deepEqual(h.calls.workspacePolicyChanged, [info.id]);
  assert.equal(h.projects.recent()[0].name, '改名工程');
});

test('update/close：改名、默认模型、workspace 同步与发布失败回滚', (t) => {
  const h = setup(t);
  const projectPath = h.dir('update-project');
  const info = h.projects.create({ name: '原名', path: projectPath, templateId: 'blank' });
  h.local.touchRecent({
    projectId: info.id,
    path: info.path,
    name: '原名',
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
    templateId: 'blank',
  });

  assert.equal(
    failure(() => h.projects.update(info.id, null as unknown as Record<string, never>)).message,
    'INVALID_PROJECT',
  );
  const updated = h.projects.update(info.id, { name: ' 新名 ', defaultModelId: 'default' });
  assert.equal(updated.name, '新名');
  assert.equal(updated.defaultModelId, 'default');
  assert.equal(h.projects.manifest(info.id).name, '新名');
  assert.ok(Date.parse(updated.updatedAt) >= Date.parse(info.updatedAt));
  const workspace = h.db.resource<Workspace>('workspaces', info.id);
  assert.equal(workspace?.version, 2);
  assert.equal(workspace?.value.name, '新名');
  const recent = h.projects.recent().find((row) => row.projectId === info.id);
  assert.equal(recent?.name, '新名');
  assert.equal(recent?.lastOpenedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(recent?.templateId, 'blank');

  const cleared = h.projects.update(info.id, { defaultModelId: null });
  assert.equal(cleared.defaultModelId, undefined);
  assert.equal('defaultModelId' in h.projects.manifest(info.id), false);
  assert.equal(h.db.resource<Workspace>('workspaces', info.id)?.version, 2);

  assert.equal(
    failure(() => h.projects.update(info.id, { name: '  ' })).message,
    'INVALID_NAME',
  );
  assert.equal(
    failure(() => h.projects.update(info.id, { defaultModelId: 7 as unknown as string })).message,
    'MODEL_NOT_FOUND',
  );
  assert.equal(
    failure(() => h.projects.update(info.id, { defaultModelId: 'ghost' })).message,
    'MODEL_NOT_FOUND ghost',
  );

  h.control.failWorkspacePublish = Error('UPDATE_PUBLISH_FAILED');
  const publishError = failure(() => h.projects.update(info.id, { name: '失败改名' }));
  assert.equal(publishError.message, 'UPDATE_PUBLISH_FAILED');
  assert.equal(h.projects.manifest(info.id).name, '新名');
  assert.equal(h.db.resource<Workspace>('workspaces', info.id)?.value.name, '新名');
  assert.equal(h.db.resource<Workspace>('workspaces', info.id)?.version, 2);
  assert.equal(h.projects.recent().find((row) => row.projectId === info.id)?.name, '新名');

  assert.deepEqual(h.projects.close(info.id), { id: info.id, closed: true });
});

test('locate/manifest/isProjectWorkspace：最近记录回退、workspace 复活与 forget', (t) => {
  const h = setup(t);
  const mainPath = h.dir('locate-main');
  const main = h.projects.create({ name: '定位工程', path: mainPath, templateId: 'blank' });
  const secondPath = h.dir('locate-second');
  const second = h.projects.create({ name: '待遗忘', path: secondPath, templateId: 'blank' });

  assert.equal(h.projects.manifest(main.id).id, main.id);
  assert.equal(h.projects.manifest(main.id).name, '定位工程');
  assert.equal(h.projects.isProjectWorkspace(main.id), true);
  assert.equal(h.projects.isProjectWorkspace('missing-project'), false);
  assert.equal(failure(() => h.projects.info('missing-project')).message, 'PROJECT_NOT_FOUND');
  assert.equal(failure(() => h.projects.manifest('missing-project')).message, 'PROJECT_NOT_FOUND');

  assert.deepEqual(h.projects.forget(second.id), { projectId: second.id, forgotten: true });
  assert.equal(h.projects.recent().some((row) => row.projectId === second.id), false);
  assert.equal(existsSync(second.path), true);
  assert.equal(h.projects.info(second.id).id, second.id);

  // workspace 行指向失效路径时，locate 回退到最近记录。
  const original = h.db.resource<Workspace>('workspaces', main.id);
  assert.ok(original);
  h.db.publish('workspaces', main.id, original.version, {
    ...original.value,
    path: h.at('workspace-path-gone'),
  });
  assert.equal(h.projects.locate(main.id).path, main.path);
  assert.equal(h.projects.isProjectWorkspace(main.id), true);
  const locatedInfo = h.projects.info(main.id);
  assert.equal(locatedInfo.id, main.id);
  assert.equal(locatedInfo.path, main.path);
});
