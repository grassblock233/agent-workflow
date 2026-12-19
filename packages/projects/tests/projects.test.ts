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
import type { Graph, Ports, RunInput } from '@weave/workflow';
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
    modulePorts: (value): { inputs: Ports; outputs: Ports } | undefined => {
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
  assert.deepEqual(info.template, { id: 'requirement-analysis', name: '需求分析', version: 2 });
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
    version: 2,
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

test('locate/manifest/isProjectWorkspace：最近记录回退、失效 workspace 路径与 forget', (t) => {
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

test('workflow CRUD：草稿校验放行/拒绝、覆盖保存、版本冲突、删除与注入 form', (t) => {
  const h = setup(t);
  h.seedWorkflow('base-flow', { name: '全局流程', graph: blankGraph() });
  const project = h.projects.create({
    name: '流程工程',
    path: h.dir('workflow-project'),
    templateId: 'blank',
  });

  const flowValue = { name: '流程一', graph: blankGraph() };
  const flow = h.projects.createWorkflow(project.id, {
    id: 'flow',
    value: flowValue,
    note: '初版',
  });
  assert.deepEqual(flow, { id: 'flow', version: 1, value: flowValue });
  assert.deepEqual(h.calls.validate, [
    { projectId: project.id, graph: flowValue.graph, mode: 'draft' },
  ]);
  const file = readJson(join(project.path, '.weave', 'workflows', 'flow.json'));
  assert.equal(file.format, RESOURCE_FORMAT);
  assert.equal(file.kind, 'workflow');
  assert.equal(file.id, 'flow');
  assert.equal(file.name, '流程一');
  assert.equal(file.versions.length, 1);
  assert.equal(file.versions[0].version, 1);
  assert.equal(file.versions[0].note, '初版');
  assert.deepEqual(file.versions[0].value, flowValue);
  assert.deepEqual(
    h.projects.workflows(project.id).map((row) => row.id),
    ['flow', 'main'],
  );
  assert.deepEqual(h.projects.workflow(project.id, 'flow'), flow);

  const generated = h.projects.createWorkflow(project.id, {
    value: { name: '自动 ID', graph: blankGraph() },
  });
  assert.equal(generated.version, 1);
  assert.ok(generated.id.length > 0);

  const workflowFiles = () =>
    readdirSync(join(project.path, '.weave', 'workflows'))
      .filter((name) => name.endsWith('.json'))
      .sort();
  const beforeInvalid = workflowFiles();
  const invalidValues: [unknown, string | RegExp][] = [
    [null, 'INVALID_RESOURCE'],
    [[], 'INVALID_RESOURCE'],
    [{ name: '  ', graph: blankGraph() }, 'INVALID_RESOURCE'],
    [{ name: '多余字段', graph: blankGraph(), builtIn: true }, 'INVALID_WORKFLOW_FIELD'],
    [{ name: '坏布局', graph: blankGraph(), layout: { start: { x: NaN, y: 0 } } }, 'INVALID_LAYOUT'],
    [{ name: '数组布局', graph: blankGraph(), layout: [] }, 'INVALID_LAYOUT'],
    [
      { name: '坏图', graph: { nodes: [], edges: [], fn: () => {} } },
      'INVALID_JSON',
    ],
    [
      { name: '禁止字段', graph: { nodes: [], edges: [], apiKey: 'secret' } },
      'FORBIDDEN_FIELD apiKey',
    ],
  ];
  for (const [value, expected] of invalidValues) {
    const error = failure(() =>
      h.projects.createWorkflow(project.id, { value: value as unknown as Workflow }),
    );
    if (expected instanceof RegExp) assert.match(error.message, expected);
    else assert.equal(error.message, expected);
  }
  assert.deepEqual(workflowFiles(), beforeInvalid);

  // draft 校验允许依赖缺失类错误通过；结构性错误仍被拒绝且不落盘。
  const tolerated = [
    'RESOURCE_NOT_FOUND agent/x',
    'MISSING_AGENT x',
    'VERSION_UNAVAILABLE agent/x@2',
    'UNKNOWN_HANDLER foo',
    'INVALID_WORKFLOW',
    'TOOLS_NOT_SUPPORTED',
    'INVALID_TEMPLATE',
    'MODEL_NOT_FOUND model-x',
    'PROVIDER_NOT_FOUND provider-x',
    'MISSING_CREDENTIAL provider-x',
  ];
  for (const [index, message] of tolerated.entries()) {
    h.control.validate = () => {
      throw Error(message);
    };
    const saved = h.projects.createWorkflow(project.id, {
      id: `tolerated-${index}`,
      value: { name: `容忍 ${index}`, graph: blankGraph() },
    });
    assert.equal(saved.version, 1);
  }
  for (const message of ['MISSING_REQUIRED_INPUT task', 'INVALID_EDGE ghost', 'SOMETHING_ELSE']) {
    h.control.validate = () => {
      throw Error(message);
    };
    const error = failure(() =>
      h.projects.createWorkflow(project.id, {
        id: 'rejected',
        value: { name: '拒绝', graph: blankGraph() },
      }),
    );
    assert.ok(error.message.includes(message));
    assert.equal(existsSync(join(project.path, '.weave', 'workflows', 'rejected.json')), false);
  }
  assert.equal(h.calls.validate.every((call) => call.mode === 'draft'), true);

  // 更新同样走 draft 校验：依赖缺失放行，结构错误拒绝。
  h.control.validate = () => {
    throw Error('MISSING_AGENT reviewer');
  };
  const updated = h.projects.updateWorkflow(project.id, 'flow', {
    value: { name: '流程一更新', graph: blankGraph() },
    expectedVersion: 1,
    note: '第二版',
  });
  assert.equal(updated.version, 2);
  assert.equal(updated.value.name, '流程一更新');
  const updatedFile = readJson(join(project.path, '.weave', 'workflows', 'flow.json'));
  assert.equal(updatedFile.versions.length, 1);
  assert.equal(updatedFile.versions[0].version, 2);
  assert.equal(updatedFile.versions[0].note, '第二版');
  h.control.validate = () => {
    throw Error('MISSING_REQUIRED_INPUT task');
  };
  const rejectedUpdate = failure(() =>
    h.projects.updateWorkflow(project.id, 'flow', {
      value: { name: '不应保存', graph: blankGraph() },
      expectedVersion: 2,
    }),
  );
  assert.match(rejectedUpdate.message, /MISSING_REQUIRED_INPUT/);
  assert.equal(h.projects.workflow(project.id, 'flow').version, 2);
  assert.equal(h.projects.workflow(project.id, 'flow').value.name, '流程一更新');
  h.control.validate = () => {};

  const stale = failure(() =>
    h.projects.updateWorkflow(project.id, 'flow', {
      value: { name: '过期', graph: blankGraph() },
      expectedVersion: 1,
    }),
  );
  assert.ok(stale instanceof Conflict);
  assert.match(stale.message, /VERSION_CONFLICT/);
  assert.equal((stale as Conflict).currentVersion, 2);
  for (const expectedVersion of [-1, 1.5, '1']) {
    assert.equal(
      failure(() =>
        h.projects.updateWorkflow(project.id, 'flow', {
          value: { name: '非法版本', graph: blankGraph() },
          expectedVersion: expectedVersion as unknown as number,
        }),
      ).message,
      'INVALID_VERSION',
    );
  }
  assert.equal(
    failure(() =>
      h.projects.updateWorkflow(project.id, 'missing-flow', {
        value: { name: '缺失', graph: blankGraph() },
        expectedVersion: 1,
      }),
    ).message,
    'RESOURCE_NOT_FOUND workflow/missing-flow',
  );

  // 删除校验预期版本；工作流只保留最新版本。
  const wrongDelete = failure(() => h.projects.deleteWorkflow(project.id, 'flow', 1));
  assert.ok(wrongDelete instanceof Conflict);
  assert.equal((wrongDelete as Conflict).currentVersion, 2);
  assert.equal(
    failure(() => h.projects.deleteWorkflow(project.id, 'flow', -1)).message,
    'INVALID_VERSION',
  );
  assert.deepEqual(h.projects.deleteWorkflow(project.id, 'flow', 2), {
    id: 'flow',
    deleted: true,
  });
  assert.equal(existsSync(join(project.path, '.weave', 'workflows', 'flow.json')), false);
  assert.match(
    failure(() => h.projects.workflow(project.id, 'flow')).message,
    /RESOURCE_NOT_FOUND workflow\/flow/,
  );
  assert.equal(
    failure(() => h.projects.deleteWorkflow(project.id, 'flow')).message,
    'RESOURCE_NOT_FOUND workflow/flow',
  );
  assert.equal(
    failure(() => h.projects.deleteWorkflow(project.id, 'rejected')).message,
    'RESOURCE_NOT_FOUND workflow/rejected',
  );
  assert.deepEqual(h.projects.deleteWorkflow(project.id, generated.id), {
    id: generated.id,
    deleted: true,
  });

  // workflowForm 直接把合并后的 catalog 与工作流图交给注入的 form。
  const formGraph = blankGraph();
  const formFlow = h.projects.createWorkflow(project.id, {
    id: 'form-flow',
    value: { name: '表单流程', graph: formGraph },
  });
  const formRows: RunInput[] = [
    {
      key: 'task',
      node: 'start',
      port: 'task',
      name: 'task',
      type: 'String',
      required: true,
      order: 0,
      source: 'start',
    },
  ];
  h.control.form = () => formRows;
  assert.equal(h.projects.workflowForm(project.id, formFlow.id), formRows);
  const formCall = h.calls.form.at(-1);
  assert.ok(formCall);
  assert.deepEqual(formCall.graph, formGraph);
  assert.equal(
    formCall.catalog.projectWorkflows?.some((row) => row.id === formFlow.id),
    true,
  );
  assert.equal(
    formCall.catalog.workflows.some((row) => row.id === formFlow.id),
    true,
  );
  assert.equal(
    formCall.catalog.workflows.some((row) => row.id === 'base-flow'),
    true,
  );
  assert.equal(
    failure(() => h.projects.workflowForm(project.id, 'missing-form')).message,
    'RESOURCE_NOT_FOUND workflow/missing-form',
  );
});

test('agent CRUD：注入 builtins 校验、版本历史、冲突与删除', (t) => {
  const h = setup(t, { builtins: ['read_file', 'custom_tool'] });
  const project = h.projects.create({
    name: '角色工程',
    path: h.dir('agent-project'),
    templateId: 'blank',
  });

  const roleValue: AgentDefinition = {
    name: '角色',
    systemPrompt: '提示',
    tools: ['read_file'],
    optionalTools: ['custom_tool'],
    model: 'default',
  };
  const role = h.projects.createAgent(project.id, {
    id: 'role',
    value: roleValue,
    note: '初版',
  });
  assert.deepEqual(role, { id: 'role', version: 1, value: roleValue });
  const file = readJson(join(project.path, '.weave', 'agents', 'role.json'));
  assert.equal(file.format, RESOURCE_FORMAT);
  assert.equal(file.kind, 'agent');
  assert.equal(file.id, 'role');
  assert.equal(file.name, '角色');
  assert.equal(file.versions.length, 1);
  assert.equal(file.versions[0].note, '初版');
  assert.deepEqual(h.projects.agents(project.id), [role]);
  assert.deepEqual(h.projects.agent(project.id, 'role'), role);
  assert.deepEqual(h.projects.agent(project.id, 'role', 1), role);

  const generated = h.projects.createAgent(project.id, {
    value: { name: '自动角色', systemPrompt: '自动提示', tools: ['read_file'] },
  });
  assert.equal(generated.version, 1);
  assert.ok(generated.id.length > 0);

  const base = { name: '坏角色', systemPrompt: '提示' };
  const invalidAgents: [unknown, string | RegExp][] = [
    [null, 'INVALID_RESOURCE'],
    [[], 'INVALID_RESOURCE'],
    [{ ...base, name: '  ' }, 'INVALID_RESOURCE'],
    [{ ...base, systemPrompt: '  ' }, 'INVALID_AGENT_TEMPLATE'],
    [{ ...base, tools: ['write_file'] }, 'INVALID_AGENT_TEMPLATE'],
    [{ ...base, optionalTools: ['grep'] }, 'INVALID_AGENT_TEMPLATE'],
    [{ ...base, tools: 'read_file' }, 'INVALID_AGENT_TEMPLATE'],
    [{ ...base, maxSteps: 0 }, 'INVALID_AGENT_TEMPLATE'],
    [{ ...base, parallel: 0 }, 'INVALID_AGENT'],
    [{ ...base, resultBudget: -1 }, 'INVALID_AGENT'],
    [{ ...base, temperature: Number.POSITIVE_INFINITY }, 'INVALID_AGENT'],
    [{ ...base, enableFinishTask: 'yes' }, 'INVALID_AGENT'],
    [{ ...base, maxOutput: 0 }, 'INVALID_AGENT'],
    [{ ...base, model: 'missing-model' }, 'MODEL_NOT_FOUND missing-model'],
    [
      { ...base, inputs: [{ name: 'bad name', type: 'String' }] },
      'INVALID_AGENT_TEMPLATE',
    ],
    [{ ...base, apiKey: 'secret' }, 'FORBIDDEN_FIELD apiKey'],
  ];
  for (const [value, expected] of invalidAgents) {
    const error = failure(() =>
      h.projects.createAgent(project.id, {
        id: 'invalid-role',
        value: value as AgentDefinition,
      }),
    );
    if (expected instanceof RegExp) assert.match(error.message, expected);
    else assert.equal(error.message, expected);
  }
  assert.equal(
    existsSync(join(project.path, '.weave', 'agents', 'invalid-role.json')),
    false,
  );
  assert.deepEqual(
    h.projects.agents(project.id).map((row) => row.id).sort(),
    [generated.id, 'role'].sort(),
  );

  const updatedValue = { ...roleValue, name: '角色二' };
  const updated = h.projects.updateAgent(project.id, 'role', {
    value: updatedValue,
    expectedVersion: 1,
    note: '第二版',
  });
  assert.deepEqual(updated, { id: 'role', version: 2, value: updatedValue });
  const history = readJson(join(project.path, '.weave', 'agents', 'role.json'));
  assert.equal(history.versions.length, 2);
  assert.equal(history.versions[0].note, '初版');
  assert.equal(history.versions[1].note, '第二版');
  assert.deepEqual(history.versions[0].value, roleValue);
  assert.deepEqual(history.versions[1].value, updatedValue);
  assert.equal(h.projects.agent(project.id, 'role', 1).value.name, '角色');
  assert.equal(h.projects.agent(project.id, 'role', 2).value.name, '角色二');
  assert.equal(
    failure(() => h.projects.agent(project.id, 'role', 99)).message,
    'VERSION_UNAVAILABLE agent/role@99',
  );
  assert.equal(
    failure(() => h.projects.agent(project.id, 'role', -1)).message,
    'VERSION_UNAVAILABLE agent/role@-1',
  );

  const stale = failure(() =>
    h.projects.updateAgent(project.id, 'role', {
      value: { ...updatedValue, name: '过期' },
      expectedVersion: 1,
    }),
  );
  assert.ok(stale instanceof Conflict);
  assert.equal((stale as Conflict).currentVersion, 2);
  assert.equal(
    failure(() =>
      h.projects.updateAgent(project.id, 'role', {
        value: updatedValue,
        expectedVersion: -1,
      }),
    ).message,
    'INVALID_VERSION',
  );
  assert.equal(
    failure(() =>
      h.projects.updateAgent(project.id, 'missing-agent', {
        value: updatedValue,
        expectedVersion: 1,
      }),
    ).message,
    'RESOURCE_NOT_FOUND agent/missing-agent',
  );
  assert.equal(
    failure(() => h.projects.agent(project.id, 'ghost')).message,
    'RESOURCE_NOT_FOUND agent/ghost',
  );

  const wrongDelete = failure(() => h.projects.deleteAgent(project.id, 'role', 1));
  assert.ok(wrongDelete instanceof Conflict);
  assert.equal((wrongDelete as Conflict).currentVersion, 2);
  assert.equal(
    failure(() => h.projects.deleteAgent(project.id, 'role', -1)).message,
    'INVALID_VERSION',
  );
  assert.deepEqual(h.projects.deleteAgent(project.id, 'role', 2), {
    id: 'role',
    deleted: true,
  });
  assert.equal(existsSync(join(project.path, '.weave', 'agents', 'role.json')), false);
  assert.match(
    failure(() => h.projects.agent(project.id, 'role')).message,
    /RESOURCE_NOT_FOUND agent\/role/,
  );
  assert.equal(
    failure(() => h.projects.deleteAgent(project.id, 'missing-agent')).message,
    'RESOURCE_NOT_FOUND agent/missing-agent',
  );
  assert.deepEqual(h.projects.deleteAgent(project.id, generated.id), {
    id: generated.id,
    deleted: true,
  });
  assert.deepEqual(h.projects.agents(project.id), []);
});

test('module CRUD：图端点校验、历史版本、草稿校验、冲突与删除', (t) => {
  const h = setup(t);
  const project = h.projects.create({
    name: '模块工程',
    path: h.dir('module-project'),
    templateId: 'blank',
  });

  const firstGraph = moduleGraph();
  const firstValue: ProjectModule = {
    name: '模块',
    description: '说明',
    graph: firstGraph,
    layout: { in: { x: 1, y: 2 } },
  };
  const mod = h.projects.createModule(project.id, {
    id: 'mod',
    value: firstValue,
    note: '初版',
  });
  assert.deepEqual(mod, { id: 'mod', version: 1, value: firstValue });
  assert.deepEqual(h.calls.validate.at(-1), {
    projectId: project.id,
    graph: firstGraph,
    mode: 'draft',
  });
  const file = readJson(join(project.path, '.weave', 'modules', 'mod.json'));
  assert.equal(file.format, RESOURCE_FORMAT);
  assert.equal(file.kind, 'module');
  assert.equal(file.id, 'mod');
  assert.equal(file.name, '模块');
  assert.equal(file.versions.length, 1);
  assert.equal(file.versions[0].note, '初版');
  assert.deepEqual(file.versions[0].value, firstValue);
  assert.deepEqual(h.projects.module(project.id, 'mod'), mod);

  const plain = h.projects.createModule(project.id, {
    id: 'plain',
    value: { name: '无描述', graph: moduleGraph() },
  });
  assert.equal(plain.version, 1);
  assert.equal('description' in plain.value, false);

  const badModule = (overrides: Record<string, unknown> = {}) => ({
    name: '坏模块',
    graph: moduleGraph(),
    ...overrides,
  });
  const badGraph = (nodes: Graph['nodes'], edges: Graph['edges'] = []) => ({ nodes, edges });
  const invalidModules: [unknown, string | RegExp][] = [
    [null, 'INVALID_RESOURCE'],
    [[], 'INVALID_RESOURCE'],
    [badModule({ name: '  ' }), 'INVALID_RESOURCE'],
    [badModule({ description: 7 }), 'INVALID_RESOURCE'],
    [badModule({ builtIn: true }), 'INVALID_MODULE_FIELD builtIn'],
    [badModule({ graph: undefined }), 'INVALID_MODULE_GRAPH'],
    [badModule({ graph: [] }), 'INVALID_MODULE_GRAPH'],
    [badModule({ graph: { nodes: [], edges: [] } }), 'INVALID_MODULE_GRAPH'],
    [
      badModule({
        graph: badGraph([{ id: 'start', type: 'start', config: { outputs: {} } }]),
      }),
      'INVALID_MODULE_GRAPH',
    ],
    [
      badModule({
        graph: badGraph([
          { id: 's1', type: 'start', config: { outputs: {} } },
          { id: 's2', type: 'start', config: { outputs: {} } },
          { id: 'end', type: 'end', config: { inputs: {} } },
        ]),
      }),
      'INVALID_MODULE_GRAPH',
    ],
    [
      badModule({
        graph: badGraph([
          { id: 'start', type: 'start', config: { outputs: {} } },
          { id: 'end1', type: 'end', config: { inputs: { task: 'String' } } },
          { id: 'end2', type: 'end', config: { inputs: { text: 'String' } } },
        ]),
      }),
      'INVALID_MODULE_GRAPH',
    ],
    [badModule({ layout: [] }), 'INVALID_LAYOUT'],
    [badModule({ layout: { in: { x: 1 } } }), 'INVALID_LAYOUT'],
  ];
  for (const [value, expected] of invalidModules) {
    const error = failure(() =>
      h.projects.createModule(project.id, {
        id: 'bad-module',
        value: value as ProjectModule,
      }),
    );
    if (expected instanceof RegExp) assert.match(error.message, expected);
    else assert.equal(error.message, expected);
  }
  assert.equal(
    existsSync(join(project.path, '.weave', 'modules', 'bad-module.json')),
    false,
  );

  h.control.validate = () => {
    throw Error('MISSING_AGENT role');
  };
  const tolerated = h.projects.createModule(project.id, {
    id: 'tolerated',
    value: { name: '容忍模块', graph: moduleGraph() },
  });
  assert.equal(tolerated.version, 1);
  h.control.validate = () => {
    throw Error('MISSING_REQUIRED_INPUT task');
  };
  const rejected = failure(() =>
    h.projects.createModule(project.id, {
      id: 'rejected-module',
      value: { name: '拒绝模块', graph: moduleGraph() },
    }),
  );
  assert.match(rejected.message, /MISSING_REQUIRED_INPUT/);
  assert.equal(
    existsSync(join(project.path, '.weave', 'modules', 'rejected-module.json')),
    false,
  );
  h.control.validate = () => {};

  const secondValue: ProjectModule = {
    name: '模块二',
    description: '说明二',
    graph: moduleGraph(),
    layout: { in: { x: 2, y: 3 } },
  };
  const updated = h.projects.updateModule(project.id, 'mod', {
    value: secondValue,
    expectedVersion: 1,
    note: '第二版',
  });
  assert.deepEqual(updated, { id: 'mod', version: 2, value: secondValue });
  const history = readJson(join(project.path, '.weave', 'modules', 'mod.json'));
  assert.equal(history.versions.length, 2);
  assert.equal(history.versions[0].note, '初版');
  assert.deepEqual(history.versions[0].value, firstValue);
  assert.equal(history.versions[1].note, '第二版');
  assert.deepEqual(history.versions[1].value, secondValue);
  assert.deepEqual(h.projects.module(project.id, 'mod', 1).value, firstValue);
  assert.deepEqual(h.projects.module(project.id, 'mod', 2).value, secondValue);
  assert.equal(
    failure(() => h.projects.module(project.id, 'mod', 99)).message,
    'VERSION_UNAVAILABLE module/mod@99',
  );
  for (const version of [-1, 1.5, '1']) {
    assert.equal(
      failure(() => h.projects.module(project.id, 'mod', version as unknown as number)).message,
      'INVALID_VERSION',
    );
  }
  const info = h.projects.info(project.id);
  assert.deepEqual(
    info.modules.map((row) => [row.id, row.version]).sort(),
    [
      ['mod', 2],
      ['plain', 1],
      ['tolerated', 1],
    ],
  );
  assert.deepEqual(
    info.moduleHistory?.filter((row) => row.id === 'mod').map((row) => row.version),
    [1, 2],
  );

  const stale = failure(() =>
    h.projects.updateModule(project.id, 'mod', {
      value: secondValue,
      expectedVersion: 1,
    }),
  );
  assert.ok(stale instanceof Conflict);
  assert.equal((stale as Conflict).currentVersion, 2);
  assert.equal(
    failure(() =>
      h.projects.updateModule(project.id, 'mod', {
        value: secondValue,
        expectedVersion: -1,
      }),
    ).message,
    'INVALID_VERSION',
  );
  assert.equal(
    failure(() =>
      h.projects.updateModule(project.id, 'missing-module', {
        value: secondValue,
        expectedVersion: 1,
      }),
    ).message,
    'RESOURCE_NOT_FOUND module/missing-module',
  );
  assert.equal(
    failure(() => h.projects.module(project.id, 'ghost')).message,
    'RESOURCE_NOT_FOUND module/ghost',
  );

  const wrongDelete = failure(() => h.projects.deleteModule(project.id, 'mod', 1));
  assert.ok(wrongDelete instanceof Conflict);
  assert.equal((wrongDelete as Conflict).currentVersion, 2);
  assert.equal(
    failure(() => h.projects.deleteModule(project.id, 'mod', -1)).message,
    'INVALID_VERSION',
  );
  assert.deepEqual(h.projects.deleteModule(project.id, 'mod', 2), {
    id: 'mod',
    deleted: true,
  });
  assert.equal(existsSync(join(project.path, '.weave', 'modules', 'mod.json')), false);
  assert.match(
    failure(() => h.projects.module(project.id, 'mod')).message,
    /RESOURCE_NOT_FOUND module\/mod/,
  );
  assert.equal(
    failure(() => h.projects.deleteModule(project.id, 'missing-module')).message,
    'RESOURCE_NOT_FOUND module/missing-module',
  );
  assert.deepEqual(h.projects.deleteModule(project.id, plain.id), {
    id: plain.id,
    deleted: true,
  });
  assert.equal(h.projects.modules(project.id).some((row) => row.id === 'mod'), false);
});

test('libraryAgents：工程/全局/内置角色、版本、引用归工程与覆盖归属', (t) => {
  const h = setup(t);
  h.seedAgent('analyst', storedAgent('需求主持人', { model: 'default', builtIn: true }));
  h.seedAgent('reviewer', storedAgent('内置审查者', { model: 'default', builtIn: true }));
  h.seedAgent('global-a', storedAgent('全局角色', { model: 'default' }));
  h.seedAgent('global-a', storedAgent('全局角色二', { model: 'default' }));
  const project = h.projects.create({ name: '库工程', path: h.dir('library-agents'), templateId: 'blank' });

  h.projects.importAgent(project.id, { id: 'analyst', scope: 'builtin' });
  h.projects.importAgent(project.id, {
    id: 'global-a',
    scope: 'global',
    name: '工程覆盖全局',
  });
  const local = h.projects.createAgent(project.id, {
    id: 'local',
    value: { name: '本地角色', systemPrompt: '本地指令', tools: ['read_file'], model: 'default' },
  });
  const localV2 = h.projects.updateAgent(project.id, 'local', {
    value: { ...local.value, name: '本地角色二' },
    expectedVersion: 1,
  });

  h.projects.createWorkflow(project.id, {
    id: 'direct',
    value: { name: '直接引用', graph: agentGraph('local', 1, '本地节点') },
  });
  const nestedGraph: Graph = {
    nodes: [
      {
        id: 'sub',
        type: 'subgraph',
        config: { graph: agentGraph('local', 2, '子图节点') },
      },
    ],
    edges: [],
  };
  h.projects.createWorkflow(project.id, {
    id: 'nested',
    value: { name: '子图引用', graph: nestedGraph },
  });
  h.projects.createWorkflow(project.id, {
    id: 'builtin-ref',
    value: { name: '内置引用', graph: agentGraph('reviewer', undefined, '内置节点') },
  });
  h.projects.createWorkflow(project.id, {
    id: 'analyst-ref',
    value: { name: '覆盖引用', graph: agentGraph('analyst', 1, '覆盖节点') },
  });
  h.projects.createWorkflow(project.id, {
    id: 'global-ref',
    value: { name: '全局覆盖引用', graph: agentGraph('global-a', 1, '全局覆盖节点') },
  });

  const agents = h.projects.libraryAgents(project.id).agents;
  assert.deepEqual(
    agents.map((row) => [row.id, row.scope, row.version, row.versions]),
    [
      ['analyst', 'project', 1, [1]],
      ['global-a', 'project', 1, [1]],
      ['local', 'project', 2, [1, 2]],
      ['analyst', 'builtin', 1, [1]],
      ['global-a', 'global', 2, [1, 2]],
      ['reviewer', 'builtin', 1, [1]],
    ],
  );

  const projectLocal = agents.find((row) => row.id === 'local');
  assert.ok(projectLocal);
  assert.equal(projectLocal.name, '本地角色二');
  assert.equal(projectLocal.modelId, 'default');
  assert.deepEqual(projectLocal.value, localV2.value);
  assert.deepEqual(
    projectLocal.references
      .map((row) => [row.workflowId, row.workflowName, row.nodeId, row.label, row.version])
      .sort(),
    [
      ['direct', '直接引用', 'agent', '本地节点', 1],
      ['nested', '子图引用', 'agent', '子图节点', 2],
    ],
  );

  const analystEntries = agents.filter((row) => row.id === 'analyst');
  assert.equal(analystEntries.length, 2);
  const projectAnalyst = analystEntries.find((row) => row.scope === 'project');
  assert.ok(projectAnalyst);
  assert.equal('builtIn' in projectAnalyst.value, false);
  assert.deepEqual(
    projectAnalyst.references.map((row) => [
      row.workflowId,
      row.nodeId,
      row.label,
      row.version,
    ]),
    [['analyst-ref', 'agent', '覆盖节点', 1]],
  );
  const builtinAnalyst = analystEntries.find((row) => row.scope === 'builtin');
  assert.ok(builtinAnalyst);
  assert.equal(builtinAnalyst.builtIn, true);
  assert.equal(builtinAnalyst.name, '需求主持人');
  assert.equal('builtIn' in builtinAnalyst.value, false);
  assert.deepEqual(builtinAnalyst.references, []);

  const reviewer = agents.find((row) => row.id === 'reviewer');
  assert.ok(reviewer);
  assert.equal(reviewer.scope, 'builtin');
  assert.equal(reviewer.builtIn, true);
  assert.equal(reviewer.modelId, 'default');
  assert.equal('builtIn' in reviewer.value, false);
  assert.deepEqual(reviewer.references, [
    {
      workflowId: 'builtin-ref',
      workflowName: '内置引用',
      nodeId: 'agent',
      label: '内置节点',
    },
  ]);

  const globalEntries = agents.filter((row) => row.id === 'global-a');
  assert.equal(globalEntries.length, 2);
  const projectGlobal = globalEntries.find((row) => row.scope === 'project');
  assert.ok(projectGlobal);
  assert.equal(projectGlobal.name, '工程覆盖全局');
  assert.equal(projectGlobal.version, 1);
  assert.deepEqual(projectGlobal.references.map((row) => row.workflowId), ['global-ref']);
  assert.equal('builtIn' in projectGlobal.value, false);
  const libraryGlobal = globalEntries.find((row) => row.scope === 'global');
  assert.ok(libraryGlobal);
  assert.equal(libraryGlobal.name, '全局角色二');
  assert.equal(libraryGlobal.version, 2);
  assert.deepEqual(libraryGlobal.versions, [1, 2]);
  assert.deepEqual(libraryGlobal.references, []);
  assert.equal('builtIn' in libraryGlobal, false);
  assert.equal(libraryGlobal.modelId, 'default');

  assert.deepEqual(h.projects.agentReferences(project.id, 'local').references, projectLocal.references);
  assert.deepEqual(h.projects.agentReferences(project.id, 'reviewer').references, reviewer.references);
  assert.equal(
    h.projects.agentReferences(project.id, 'global-a').references[0]?.workflowId,
    'global-ref',
  );
  assert.equal(
    failure(() => h.projects.agentReferences(project.id, 'ghost')).message,
    'RESOURCE_NOT_FOUND agent/ghost',
  );
  assert.deepEqual(
    [...h.projects.roleIds(project.id)].sort(),
    ['analyst', 'global-a', 'local'],
  );
});

test('libraryModules：内置元数据与端口、工程模块覆盖、引用归属与端口异常', (t) => {
  const builtinModules: Record<string, BuiltinModule> = {
    'requirement-analysis': {
      title: '需求讨论',
      version: 2,
      ports: () => ({ inputs: { task: 'String' }, outputs: { design: 'String' } }),
    },
    debate: {
      title: '主持式讨论',
      version: 1,
      ports: () => ({ inputs: { topic: 'String' }, outputs: { conclusion: 'String' } }),
    },
    'broken-ports': {
      title: '坏端口',
      version: 1,
      ports: () => {
        throw Error('PORTS_FAILED');
      },
    },
    'fallback-meta': { version: 1.5 },
  };
  const h = setup(t, {
    builtinModules: () => builtinModules,
    modulePorts: (value): { inputs: Ports; outputs: Ports } | undefined => {
      const name = (value as ProjectModule | undefined)?.name;
      if (name === '自定义模块')
        return { inputs: { in: 'String' }, outputs: { out: 'String' } };
      if (name === '工程需求模块')
        return { inputs: { req: 'String' }, outputs: { spec: 'String' } };
      return undefined;
    },
  });
  const project = h.projects.create({ name: '模块库工程', path: h.dir('library-modules'), templateId: 'blank' });

  h.projects.createModule(project.id, {
    id: 'custom',
    value: { name: '自定义模块', graph: moduleGraph() },
  });
  h.projects.createModule(project.id, {
    id: 'requirement-analysis',
    value: { name: '工程需求模块', description: '工程覆盖', graph: moduleGraph() },
  });
  h.projects.updateModule(project.id, 'requirement-analysis', {
    value: { name: '工程需求模块', description: '工程覆盖 v2', graph: moduleGraph() },
    expectedVersion: 1,
  });
  h.projects.createModule(project.id, {
    id: 'plain',
    value: { name: '无端口模块', graph: moduleGraph() },
  });

  h.projects.createWorkflow(project.id, {
    id: 'custom-flow',
    value: {
      name: '自定义流程',
      graph: {
        nodes: [
          {
            id: 'm',
            type: 'module',
            label: '自定义节点',
            config: { name: 'custom', implementation: 1 },
          },
        ],
        edges: [],
      },
    },
  });
  h.projects.createWorkflow(project.id, {
    id: 'nested-flow',
    value: {
      name: '嵌套流程',
      graph: {
        nodes: [
          {
            id: 'sub',
            type: 'subgraph',
            config: {
              graph: {
                nodes: [
                  {
                    id: 'inner-module',
                    type: 'module',
                    config: { name: 'requirement-analysis', implementation: 2 },
                  },
                ],
                edges: [],
              },
            },
          },
        ],
        edges: [],
      },
    },
  });
  h.projects.createWorkflow(project.id, {
    id: 'debate-flow',
    value: {
      name: '辩论流程',
      graph: {
        nodes: [
          {
            id: 'debate',
            type: 'module',
            label: '辩论节点',
            config: { name: 'debate' },
          },
        ],
        edges: [],
      },
    },
  });

  const modules = h.projects.libraryModules(project.id).modules;
  assert.deepEqual(
    modules.map((row) => [row.id, row.scope, row.version, row.versions, row.editable]),
    [
      ['requirement-analysis', 'builtin', 2, [2], false],
      ['debate', 'builtin', 1, [1], false],
      ['broken-ports', 'builtin', 1, [1], false],
      ['fallback-meta', 'builtin', 1, [1], false],
      ['custom', 'project', 1, [1], true],
      ['plain', 'project', 1, [1], true],
      ['requirement-analysis', 'project', 2, [1, 2], true],
    ],
  );

  const builtinRequirement = modules.find(
    (row) => row.id === 'requirement-analysis' && row.scope === 'builtin',
  );
  assert.ok(builtinRequirement);
  assert.equal(builtinRequirement.name, '需求讨论');
  assert.deepEqual(builtinRequirement.inputs, { task: 'String' });
  assert.deepEqual(builtinRequirement.outputs, { design: 'String' });
  assert.deepEqual(builtinRequirement.references, []);

  const debate = modules.find((row) => row.id === 'debate');
  assert.ok(debate);
  assert.equal(debate.name, '主持式讨论');
  assert.deepEqual(debate.inputs, { topic: 'String' });
  assert.deepEqual(debate.outputs, { conclusion: 'String' });
  assert.deepEqual(debate.references, [
    {
      workflowId: 'debate-flow',
      workflowName: '辩论流程',
      nodeId: 'debate',
      label: '辩论节点',
    },
  ]);

  const broken = modules.find((row) => row.id === 'broken-ports');
  assert.ok(broken);
  assert.equal(broken.name, '坏端口');
  assert.equal('inputs' in broken, false);
  assert.equal('outputs' in broken, false);
  assert.deepEqual(broken.references, []);

  const fallback = modules.find((row) => row.id === 'fallback-meta');
  assert.ok(fallback);
  assert.equal(fallback.name, 'fallback-meta');
  assert.equal(fallback.version, 1);
  assert.equal('inputs' in fallback, false);
  assert.equal('outputs' in fallback, false);
  assert.deepEqual(fallback.references, []);

  const custom = modules.find((row) => row.id === 'custom');
  assert.ok(custom);
  assert.equal(custom.name, '自定义模块');
  assert.deepEqual(custom.inputs, { in: 'String' });
  assert.deepEqual(custom.outputs, { out: 'String' });
  assert.deepEqual(custom.references, [
    {
      workflowId: 'custom-flow',
      workflowName: '自定义流程',
      nodeId: 'm',
      label: '自定义节点',
      version: 1,
    },
  ]);

  const projectRequirement = modules.find(
    (row) => row.id === 'requirement-analysis' && row.scope === 'project',
  );
  assert.ok(projectRequirement);
  assert.equal(projectRequirement.name, '工程需求模块');
  assert.equal(projectRequirement.version, 2);
  assert.deepEqual(projectRequirement.versions, [1, 2]);
  assert.deepEqual(projectRequirement.inputs, { req: 'String' });
  assert.deepEqual(projectRequirement.outputs, { spec: 'String' });
  assert.deepEqual(projectRequirement.references, [
    {
      workflowId: 'nested-flow',
      workflowName: '嵌套流程',
      nodeId: 'inner-module',
      version: 2,
    },
  ]);

  const plain = modules.find((row) => row.id === 'plain');
  assert.ok(plain);
  assert.equal('inputs' in plain, false);
  assert.equal('outputs' in plain, false);
  assert.equal(h.calls.modulePorts.length, 3);
  assert.equal(
    failure(() => h.projects.libraryModules('missing-project')).message,
    'PROJECT_NOT_FOUND',
  );
});

test('importAgent：内置/全局复制、版本选择、目标冲突、名称与作用域校验', (t) => {
  const h = setup(t);
  h.seedAgent('analyst', storedAgent('需求主持人', { builtIn: true, systemPrompt: '分析指令' }));
  h.seedAgent('designer', storedAgent('设计编写者', { builtIn: true }));
  h.seedAgent('facilitator', storedAgent('引导者', { builtIn: true }));
  h.seedAgent('gversion', storedAgent('发布源', { systemPrompt: '第一版' }));
  h.seedAgent('gversion', storedAgent('发布源二', { systemPrompt: '第二版' }));
  const project = h.projects.create({ name: '复制工程', path: h.dir('import-project'), templateId: 'blank' });

  const imported = h.projects.importAgent(project.id, { id: 'analyst', scope: 'builtin' });
  assert.equal(imported.id, 'analyst');
  assert.equal(imported.version, 1);
  assert.equal(imported.value.name, '需求主持人');
  assert.equal(imported.value.systemPrompt, '分析指令');
  assert.equal('builtIn' in imported.value, false);
  const stored = readJson(join(project.path, '.weave', 'agents', 'analyst.json'));
  assert.equal(stored.versions[0].note, '从内置角色 analyst v1 复制');
  let agents = h.projects.libraryAgents(project.id).agents;
  assert.equal(agents.filter((row) => row.id === 'analyst').length, 2);
  assert.equal(
    agents.find((row) => row.id === 'analyst' && row.scope === 'project')?.scope,
    'project',
  );

  const updated = h.projects.updateAgent(project.id, 'analyst', {
    value: { ...imported.value, name: '需求主持人二' },
    expectedVersion: 1,
  });
  assert.equal(updated.version, 2);
  const exists = failure(() =>
    h.projects.importAgent(project.id, { id: 'analyst', scope: 'builtin' }),
  );
  assert.ok(exists instanceof Conflict);
  assert.match(exists.message, /AGENT_EXISTS/);
  assert.equal((exists as Conflict).currentVersion, 2);

  const designer = h.projects.importAgent(project.id, {
    id: 'designer',
    scope: 'builtin',
    targetId: 'designer2',
  });
  assert.equal(designer.id, 'designer2');
  assert.equal(designer.value.name, '设计编写者');

  h.projects.createAgent(project.id, {
    id: 'holder',
    value: { name: '引导者', systemPrompt: '占位' },
  });
  const nameConflict = failure(() =>
    h.projects.importAgent(project.id, {
      id: 'facilitator',
      scope: 'builtin',
      targetId: 'facilitator2',
    }),
  );
  assert.ok(nameConflict instanceof Conflict);
  assert.match(nameConflict.message, /NAME_CONFLICT/);
  const renamed = h.projects.importAgent(project.id, {
    id: 'facilitator',
    scope: 'builtin',
    targetId: 'facilitator2',
    name: '新引导者',
  });
  assert.equal(renamed.id, 'facilitator2');
  assert.equal(renamed.value.name, '新引导者');
  for (const name of ['   ', 7]) {
    assert.equal(
      failure(() =>
        h.projects.importAgent(project.id, {
          id: 'facilitator',
          scope: 'builtin',
          targetId: 'facilitator3',
          name: name as unknown as string,
        }),
      ).message,
      'INVALID_RESOURCE',
    );
  }
  assert.equal(
    existsSync(join(project.path, '.weave', 'agents', 'facilitator3.json')),
    false,
  );

  const v1 = h.projects.importAgent(project.id, {
    id: 'gversion',
    scope: 'global',
    version: 1,
    targetId: 'gv1',
    name: '版本一',
  });
  assert.equal(v1.value.name, '版本一');
  assert.equal(v1.value.systemPrompt, '第一版');
  assert.equal(
    readJson(join(project.path, '.weave', 'agents', 'gv1.json')).versions[0].note,
    '从全局角色 gversion v1 复制',
  );
  const v2 = h.projects.importAgent(project.id, {
    id: 'gversion',
    scope: 'global',
    targetId: 'gv2',
    name: '版本二',
  });
  assert.equal(v2.value.name, '版本二');
  assert.equal(v2.value.systemPrompt, '第二版');
  assert.equal('builtIn' in v2.value, false);

  const cases: [unknown, string | RegExp][] = [
    [null, 'INVALID_AGENT_TEMPLATE'],
    [[], 'INVALID_AGENT_TEMPLATE'],
    [{ id: 'analyst', scope: 'other' }, 'INVALID_SCOPE'],
    [{ id: 'ghost', scope: 'global' }, 'RESOURCE_NOT_FOUND agent-templates/ghost'],
    [{ id: 'analyst', scope: 'global' }, 'RESOURCE_NOT_FOUND agent-templates/analyst'],
    [{ id: 'gversion', scope: 'builtin' }, 'RESOURCE_NOT_FOUND agent-templates/gversion'],
    [{ id: 'analyst', scope: 'builtin', version: 1.5 }, 'INVALID_VERSION'],
    [
      { id: 'analyst', scope: 'builtin', version: 99 },
      'RESOURCE_NOT_FOUND agent-templates/analyst@99',
    ],
    [{ id: '../escape', scope: 'global' }, 'INVALID_RESOURCE_ID'],
  ];
  for (const [input, expected] of cases) {
    const error = failure(() =>
      h.projects.importAgent(
        project.id,
        input as Parameters<typeof h.projects.importAgent>[1],
      ),
    );
    if (expected instanceof RegExp) assert.match(error.message, expected);
    else assert.equal(error.message, expected);
  }
});

test('publishAgent：新建/追加版本、内置只读、expectedVersion 与便携字段', (t) => {
  const h = setup(t);
  h.seedAgent('analyst', storedAgent('内置主持', { builtIn: true }));
  const project = h.projects.create({ name: '发布工程', path: h.dir('publish-project'), templateId: 'blank' });

  const first = h.projects.createAgent(project.id, {
    id: 'pub',
    value: {
      name: '发布角色',
      systemPrompt: '第一版',
      tools: ['read_file'],
      builtIn: true,
      localOnly: 'keep-local',
    } as unknown as AgentDefinition,
  });
  assert.equal((first.value as StoredAgent).builtIn, true);
  assert.equal((first.value as { localOnly?: string }).localOnly, 'keep-local');

  const defaultGlobal = h.projects.publishAgent(project.id, { agentId: 'pub' });
  assert.equal(defaultGlobal.id, 'pub');
  assert.equal(defaultGlobal.version, 1);
  assert.equal(defaultGlobal.value.name, '发布角色');
  assert.equal('builtIn' in defaultGlobal.value, false);
  assert.equal('localOnly' in defaultGlobal.value, false);
  const dbRow = h.db.resource<AgentDefinition>('agent-templates', 'pub');
  assert.equal(dbRow?.version, 1);
  assert.equal((dbRow?.value as { builtIn?: unknown }).builtIn, undefined);
  assert.deepEqual(h.calls.publishAgentTemplate.at(-1), { id: 'pub', expected: 0 });

  const globalPub = h.projects.publishAgent(project.id, {
    agentId: 'pub',
    globalId: 'global-pub',
  });
  assert.equal(globalPub.id, 'global-pub');
  assert.equal(globalPub.version, 1);

  const second = h.projects.updateAgent(project.id, 'pub', {
    value: { ...first.value, name: '发布角色二', systemPrompt: '第二版' },
    expectedVersion: 1,
  });
  assert.equal(second.version, 2);
  const exists = failure(() =>
    h.projects.publishAgent(project.id, { agentId: 'pub', globalId: 'global-pub' }),
  );
  assert.ok(exists instanceof Conflict);
  assert.match(exists.message, /^GLOBAL_EXISTS /);
  assert.ok(exists.message.includes('发布角色'));
  assert.equal((exists as Conflict).currentVersion, 1);
  const conflict = failure(() =>
    h.projects.publishAgent(project.id, {
      agentId: 'pub',
      globalId: 'global-pub',
      expectedVersion: 0,
    }),
  );
  assert.ok(conflict instanceof Conflict);
  assert.match(conflict.message, /VERSION_CONFLICT/);
  assert.equal((conflict as Conflict).currentVersion, 1);
  const v2 = h.projects.publishAgent(project.id, {
    agentId: 'pub',
    version: 2,
    globalId: 'global-pub',
    expectedVersion: 1,
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.value.name, '发布角色二');
  assert.equal(v2.value.systemPrompt, '第二版');
  assert.equal('builtIn' in v2.value, false);
  assert.equal('localOnly' in v2.value, false);
  const v3 = h.projects.publishAgent(project.id, {
    agentId: 'pub',
    globalId: 'global-pub',
    expectedVersion: 2,
    name: '全局新名',
  });
  assert.equal(v3.version, 3);
  assert.equal(v3.value.name, '全局新名');
  const listed = h.projects.libraryAgents(project.id).agents.find((row) => row.id === 'global-pub');
  assert.equal(listed?.version, 3);
  assert.deepEqual(listed?.versions, [1, 2, 3]);
  assert.equal(listed?.name, '全局新名');

  const old = h.projects.publishAgent(project.id, {
    agentId: 'pub',
    version: 1,
    globalId: 'global-old',
  });
  assert.equal(old.version, 1);
  assert.equal(old.value.name, '发布角色');
  assert.equal(old.value.systemPrompt, '第一版');
  assert.equal('builtIn' in old.value, false);

  for (const name of ['   ', 7]) {
    const error = failure(() =>
      h.projects.publishAgent(project.id, {
        agentId: 'pub',
        globalId: 'global-bad-name',
        name: name as unknown as string,
      }),
    );
    assert.equal(error.message, 'INVALID_RESOURCE');
  }
  assert.equal(h.db.resource('agent-templates', 'global-bad-name'), undefined);
  for (const input of [null, []] as unknown[]) {
    assert.equal(
      failure(() =>
        h.projects.publishAgent(
          project.id,
          input as Parameters<typeof h.projects.publishAgent>[1],
        ),
      ).message,
      'INVALID_AGENT_TEMPLATE',
    );
  }
  assert.equal(
    failure(() => h.projects.publishAgent(project.id, { agentId: 'missing-source' })).message,
    'RESOURCE_NOT_FOUND agent/missing-source',
  );
  for (const version of [-1, 1.5]) {
    assert.equal(
      failure(() => h.projects.publishAgent(project.id, { agentId: 'pub', version })).message,
      'INVALID_VERSION',
    );
  }
  assert.equal(
    failure(() => h.projects.publishAgent(project.id, { agentId: 'pub', version: 99 })).message,
    'VERSION_UNAVAILABLE agent/pub@99',
  );
  assert.equal(
    failure(() =>
      h.projects.publishAgent(project.id, { agentId: 'pub', expectedVersion: -1 }),
    ).message,
    'INVALID_VERSION',
  );

  h.projects.createAgent(project.id, {
    id: 'analyst',
    value: { name: '副本主持', systemPrompt: '副本' },
  });
  assert.equal(
    failure(() => h.projects.publishAgent(project.id, { agentId: 'analyst' })).message,
    'BUILTIN_READ_ONLY',
  );
  assert.equal(
    failure(() =>
      h.projects.publishAgent(project.id, { agentId: 'analyst', globalId: 'analyst' }),
    ).message,
    'BUILTIN_READ_ONLY',
  );
  assert.equal(
    h.db.resource<AgentDefinition>('agent-templates', 'analyst')?.value.name,
    '内置主持',
  );

  const gone = h.seedAgent('gone', storedAgent('已删全局'));
  h.db.publish('agent-templates', 'gone', gone.version, gone.value, true);
  const deletedTarget = failure(() =>
    h.projects.publishAgent(project.id, { agentId: 'pub', globalId: 'gone' }),
  );
  assert.ok(deletedTarget instanceof Conflict);
  assert.equal(deletedTarget.message, 'GLOBAL_EXISTS gone');
  assert.equal((deletedTarget as Conflict).currentVersion, gone.version + 1);
});

test('removeAgent：引用拒绝、替换工程/全局/内置角色并重写子图、版本校验', (t) => {
  const h = setup(t);
  h.seedAgent('reviewer', storedAgent('内置审查者', { builtIn: true }));
  const project = h.projects.create({ name: '删除工程', path: h.dir('remove-project'), templateId: 'blank' });

  const replacement = h.projects.createAgent(project.id, {
    id: 'replacement',
    value: { name: '替换角色', systemPrompt: '替换', tools: ['read_file'] },
  });
  const replacementV2 = h.projects.updateAgent(project.id, 'replacement', {
    value: { ...replacement.value, name: '替换角色二' },
    expectedVersion: 1,
  });
  assert.equal(replacementV2.version, 2);
  h.projects.publishAgent(project.id, { agentId: 'replacement', globalId: 'global-replacement' });
  h.projects.createAgent(project.id, {
    id: 'target',
    value: { name: '目标角色', systemPrompt: '目标', tools: ['read_file'] },
  });
  h.projects.createAgent(project.id, {
    id: 'keep',
    value: { name: '保留角色', systemPrompt: '保留', tools: ['read_file'] },
  });
  for (const id of ['target-g', 'target-g2', 'lone']) {
    h.projects.createAgent(project.id, {
      id,
      value: { name: `${id} 角色`, systemPrompt: id, tools: ['read_file'] },
    });
  }

  h.projects.createWorkflow(project.id, {
    id: 'wf-direct',
    value: { name: '直接引用', graph: agentGraph('target', 1, '直接节点') },
  });
  h.projects.createWorkflow(project.id, {
    id: 'wf-sub',
    value: {
      name: '子图引用',
      graph: {
        nodes: [
          {
            id: 'sub',
            type: 'subgraph',
            config: { graph: agentGraph('target', 1, '子图节点', 'inner') },
          },
        ],
        edges: [],
      },
    },
  });
  h.projects.createWorkflow(project.id, {
    id: 'wf-other',
    value: { name: '无关流程', graph: agentGraph('keep', 1) },
  });
  h.projects.createWorkflow(project.id, {
    id: 'wf-g',
    value: { name: '全局替换流程', graph: agentGraph('target-g', 1) },
  });
  h.projects.createWorkflow(project.id, {
    id: 'wf-g2',
    value: { name: '内置替换流程', graph: agentGraph('target-g2', 1) },
  });

  const references = h.projects.agentReferences(project.id, 'target').references;
  assert.deepEqual(
    references
      .map((row) => [row.workflowId, row.workflowName, row.nodeId, row.label, row.version])
      .sort(),
    [
      ['wf-direct', '直接引用', 'agent', '直接节点', 1],
      ['wf-sub', '子图引用', 'inner', '子图节点', 1],
    ],
  );
  const blocked = failure(() => h.projects.removeAgent(project.id, 'target'));
  assert.equal(blocked.message, 'AGENT_REFERENCED wf-direct:agent, wf-sub:inner');
  assert.equal(h.projects.agent(project.id, 'target').version, 1);
  assert.equal(h.projects.workflow(project.id, 'wf-direct').version, 1);

  const wrongVersion = failure(() =>
    h.projects.removeAgent(project.id, 'target', {
      expectedVersion: 9,
      replacementId: 'replacement',
    }),
  );
  assert.ok(wrongVersion instanceof Conflict);
  assert.match(wrongVersion.message, /VERSION_CONFLICT/);
  assert.equal((wrongVersion as Conflict).currentVersion, 1);
  assert.equal(
    failure(() => h.projects.removeAgent(project.id, 'target', { expectedVersion: -1 })).message,
    'INVALID_VERSION',
  );
  assert.equal(
    failure(() => h.projects.removeAgent(project.id, 'target', { replacementId: 'target' }))
      .message,
    'INVALID_REPLACEMENT',
  );
  for (const replacementId of ['', 7]) {
    assert.equal(
      failure(() =>
        h.projects.removeAgent(project.id, 'target', {
          replacementId: replacementId as unknown as string,
        }),
      ).message,
      'INVALID_REPLACEMENT',
    );
  }
  assert.equal(
    failure(() => h.projects.removeAgent(project.id, 'target', { replacementId: 'ghost' }))
      .message,
    'RESOURCE_NOT_FOUND agent-templates/ghost',
  );
  assert.equal(
    failure(() => h.projects.removeAgent(project.id, 'missing-agent')).message,
    'RESOURCE_NOT_FOUND agent/missing-agent',
  );

  const removed = h.projects.removeAgent(project.id, 'target', {
    expectedVersion: 1,
    replacementId: 'replacement',
  });
  assert.deepEqual(removed, {
    id: 'target',
    deleted: true,
    workflows: [
      { id: 'wf-direct', version: 2 },
      { id: 'wf-sub', version: 2 },
    ],
  });
  assert.equal(existsSync(join(project.path, '.weave', 'agents', 'target.json')), false);
  assert.match(
    failure(() => h.projects.agent(project.id, 'target')).message,
    /RESOURCE_NOT_FOUND agent\/target/,
  );
  const direct = h.projects.workflow(project.id, 'wf-direct');
  assert.equal(direct.version, 2);
  const directNode = direct.value.graph.nodes.find((node) => node.id === 'agent');
  assert.ok(directNode);
  assert.deepEqual(directNode.config, { template: 'replacement', version: 2 });
  assert.equal(directNode.label, '直接节点');
  const sub = h.projects.workflow(project.id, 'wf-sub');
  assert.equal(sub.version, 2);
  const inner = (
    sub.value.graph.nodes.find((node) => node.id === 'sub')?.config.graph as Graph
  ).nodes.find((node) => node.id === 'inner');
  assert.ok(inner);
  assert.deepEqual(inner.config, { template: 'replacement', version: 2 });
  assert.equal(inner.label, '子图节点');
  assert.equal(h.projects.workflow(project.id, 'wf-other').version, 1);
  assert.equal(
    h.projects
      .workflow(project.id, 'wf-other')
      .value.graph.nodes.find((node) => node.id === 'agent')?.config.template,
    'keep',
  );
  assert.deepEqual(
    h.projects
      .agentReferences(project.id, 'replacement')
      .references.map((row) => row.workflowId)
      .sort(),
    ['wf-direct', 'wf-sub'],
  );
  assert.match(
    failure(() => h.projects.agentReferences(project.id, 'target')).message,
    /RESOURCE_NOT_FOUND agent\/target/,
  );
  assert.equal(
    h.projects.libraryAgents(project.id).agents.some((row) => row.id === 'target'),
    false,
  );

  // 替换为全局角色时去掉固定版本；替换为内置角色时同理。
  const removedGlobal = h.projects.removeAgent(project.id, 'target-g', {
    expectedVersion: 1,
    replacementId: 'global-replacement',
  });
  assert.deepEqual(removedGlobal.workflows, [{ id: 'wf-g', version: 2 }]);
  const globalNode = h.projects
    .workflow(project.id, 'wf-g')
    .value.graph.nodes.find((node) => node.id === 'agent');
  assert.ok(globalNode);
  assert.deepEqual(globalNode.config, { template: 'global-replacement' });
  assert.equal('version' in globalNode.config, false);
  const removedBuiltin = h.projects.removeAgent(project.id, 'target-g2', {
    replacementId: 'reviewer',
  });
  assert.deepEqual(removedBuiltin.workflows, [{ id: 'wf-g2', version: 2 }]);
  const builtinNode = h.projects
    .workflow(project.id, 'wf-g2')
    .value.graph.nodes.find((node) => node.id === 'agent');
  assert.ok(builtinNode);
  assert.deepEqual(builtinNode.config, { template: 'reviewer' });
  assert.equal('version' in builtinNode.config, false);

  assert.deepEqual(h.projects.removeAgent(project.id, 'lone'), {
    id: 'lone',
    deleted: true,
    workflows: [],
  });
  assert.match(
    failure(() => h.projects.agent(project.id, 'lone')).message,
    /RESOURCE_NOT_FOUND agent\/lone/,
  );
});

test('catalog：工程资源覆盖全局、默认模型注入、全部模块历史与基础资源透传', (t) => {
  const h = setup(t);
  h.seedModel('other', { name: '其他模型' });
  h.seedWorkflow('w-shared', { name: '全局共享流程', graph: blankGraph() });
  h.seedWorkflow('w-global', { name: '全局独有流程', graph: blankGraph() });
  h.seedAgent('shared', storedAgent('全局共享角色', { model: 'default' }));
  h.seedAgent('builtin-one', storedAgent('内置角色', { model: 'default', builtIn: true }));
  h.seedAgent('base-only', storedAgent('仅全局角色'));
  const project = h.projects.create({
    name: '目录工程',
    path: h.dir('catalog-project'),
    templateId: 'blank',
    defaultModelId: 'default',
  });
  h.projects.createAgent(project.id, {
    id: 'shared',
    value: { name: '工程共享角色', systemPrompt: 'v1' },
  });
  h.projects.updateAgent(project.id, 'shared', {
    value: { name: '工程共享角色二', systemPrompt: 'v2', model: 'other' },
    expectedVersion: 1,
  });
  h.projects.createAgent(project.id, {
    id: 'builtin-one',
    value: { name: '工程覆盖内置', systemPrompt: '覆盖' },
  });
  h.projects.createWorkflow(project.id, {
    id: 'w-shared',
    value: { name: '工程共享流程', graph: blankGraph() },
  });
  h.projects.createWorkflow(project.id, {
    id: 'w-project',
    value: { name: '工程流程', graph: blankGraph() },
  });
  h.projects.createModule(project.id, {
    id: 'mod',
    value: { name: '模块一', graph: moduleGraph() },
  });
  h.projects.updateModule(project.id, 'mod', {
    value: { name: '模块二', graph: moduleGraph() },
    expectedVersion: 1,
  });

  const catalog = h.projects.catalog(project.id);
  assert.deepEqual(
    catalog.workflows.map((row) => [row.id, row.value.name]),
    [
      ['main', '主流程'],
      ['w-project', '工程流程'],
      ['w-shared', '工程共享流程'],
      ['w-global', '全局独有流程'],
    ],
  );
  assert.deepEqual(
    catalog.projectWorkflows?.map((row) => row.id),
    ['main', 'w-project', 'w-shared'],
  );
  assert.deepEqual(
    catalog['agent-templates'].map((row) => [row.id, row.version, row.value.name, row.value.model]),
    [
      ['builtin-one', 1, '工程覆盖内置', 'default'],
      ['shared', 2, '工程共享角色二', 'other'],
      ['shared', 1, '工程共享角色', 'default'],
      ['base-only', 1, '仅全局角色', undefined],
    ],
  );
  assert.equal(
    catalog['agent-templates'].filter((row) => row.id === 'builtin-one').length,
    1,
    '工程覆盖的内置角色不再出现在 catalog 的全局部分',
  );
  assert.equal(
    catalog['agent-templates'].filter((row) => row.id === 'shared').length,
    2,
    '全局 shared 被工程 shared 完整覆盖',
  );
  assert.deepEqual(
    catalog.projectModules?.map((row) => [row.id, row.version, row.value.name]),
    [
      ['mod', 1, '模块一'],
      ['mod', 2, '模块二'],
    ],
  );
  assert.deepEqual(
    catalog.models.map((row) => row.id),
    ['default', 'other'],
  );
  assert.deepEqual(
    catalog.providers.map((row) => row.id),
    ['default'],
  );
  assert.deepEqual(
    catalog.workspaces.map((row) => row.id),
    [project.id],
  );
});

test('ProjectInfo.missing：模型、凭据、Provider 与工具能力，受 hasClientFixture/credentialAvailable 影响', (t) => {
  const h = setup(t);
  const project = h.projects.create({
    name: '缺失依赖',
    path: h.dir('missing-basic'),
    templateId: 'blank',
    defaultModelId: 'default',
  });
  h.projects.createAgent(project.id, {
    id: 'role',
    value: { name: '角色', systemPrompt: '提示', tools: ['read_file'] },
  });
  assert.deepEqual(h.projects.info(project.id).missing, [
    { kind: 'credential', id: 'default', reason: 'MISSING_CREDENTIAL default' },
  ]);

  h.control.hasClientFixture = true;
  assert.deepEqual(h.projects.info(project.id).missing, []);
  h.control.hasClientFixture = false;
  h.control.credentialAvailable = (providerId, provider) => {
    assert.equal(providerId, 'default');
    assert.equal(provider.name, 'Fixture');
    return true;
  };
  assert.deepEqual(h.projects.info(project.id).missing, []);
  assert.ok(h.calls.credentialAvailable.length > 0);
  h.control.credentialAvailable = () => false;

  h.seedModel('notools', { name: '无工具模型', tools: false });
  h.projects.createAgent(project.id, {
    id: 'tool-role',
    value: {
      name: '工具角色',
      systemPrompt: '提示',
      tools: ['read_file'],
      model: 'notools',
    },
  });
  h.control.hasClientFixture = true;
  assert.deepEqual(missingKeys(h.projects.info(project.id)), [
    'model|notools|MODEL_TOOLS_UNSUPPORTED tool-role',
  ]);

  h.seedModel('orphan', { name: '孤儿模型', providerId: 'missing-provider' });
  h.projects.createAgent(project.id, {
    id: 'orphan-role',
    value: { name: '孤儿角色', systemPrompt: '提示', model: 'orphan' },
  });
  assert.deepEqual(missingKeys(h.projects.info(project.id)), [
    'model|notools|MODEL_TOOLS_UNSUPPORTED tool-role',
    'model|orphan|PROVIDER_NOT_FOUND orphan-role',
  ]);

  const defaultModel = h.db.resource<ModelResource>('models', 'default');
  assert.ok(defaultModel);
  h.db.publish('models', 'default', defaultModel.version, defaultModel.value, true);
  assert.deepEqual(missingKeys(h.projects.info(project.id)), [
    'model|default|MODEL_NOT_FOUND role',
    'model|notools|MODEL_TOOLS_UNSUPPORTED tool-role',
    'model|orphan|PROVIDER_NOT_FOUND orphan-role',
  ]);
});

test('ProjectInfo.missing：Agent/模块引用、固定版本、子图、内联角色与模块表单默认值', (t) => {
  const builtinModules: Record<string, BuiltinModule> = {
    'known-module': {
      title: '已知模块',
      version: 1,
      form: { role: { resource: 'agent-templates', default: 'project-role' } },
    },
    'form-module': {
      title: '表单模块',
      version: 1,
      form: {
        agents: { resource: 'agent-templates', default: ['form-default-a', 'form-default-b'] },
        ignored: { resource: 'models', default: 'irrelevant' },
      },
    },
  };
  const h = setup(t, {
    hasClientFixture: true,
    builtinModules: () => builtinModules,
  });
  h.seedAgent('global-role', storedAgent('全局角色', { model: 'default' }));
  const project = h.projects.create({
    name: '引用缺失',
    path: h.dir('missing-refs'),
    templateId: 'blank',
  });
  h.projects.createAgent(project.id, {
    id: 'project-role',
    value: { name: '工程角色', systemPrompt: '提示', model: 'default' },
  });
  h.projects.createModule(project.id, {
    id: 'project-module',
    value: { name: '工程模块', graph: moduleGraph() },
  });

  const references: Graph = {
    nodes: [
      { id: 'ghost-1', type: 'agent', config: { template: 'ghost-role' } },
      { id: 'ghost-2', type: 'agent', config: { template: 'ghost-role' } },
      {
        id: 'pinned-project',
        type: 'agent',
        config: { template: 'project-role', version: 2 },
      },
      {
        id: 'pinned-global',
        type: 'agent',
        config: { template: 'global-role', version: 2 },
      },
      { id: 'ok-project', type: 'agent', config: { template: 'project-role' } },
      { id: 'ok-global', type: 'agent', config: { template: 'global-role' } },
      { id: 'missing-module', type: 'module', config: { name: 'ghost-module' } },
      { id: 'known-module-node', type: 'module', config: { name: 'known-module' } },
      { id: 'form-defaults', type: 'module', config: { name: 'form-module' } },
      {
        id: 'form-override',
        type: 'module',
        config: { name: 'form-module', agents: 'explicit-agent' },
      },
      { id: 'project-module-node', type: 'module', config: { name: 'project-module' } },
      {
        id: 'inline-agent',
        type: 'agent',
        config: {
          definition: {
            name: '内联',
            systemPrompt: '内联提示',
            model: 'ghost-inline-model',
          },
        },
      },
      {
        id: 'sub',
        type: 'subgraph',
        config: {
          graph: {
            nodes: [
              { id: 'nested-ghost', type: 'agent', config: { template: 'ghost-role' } },
              { id: 'nested-module', type: 'module', config: { name: 'ghost-module' } },
              { id: 'nested-ok', type: 'agent', config: { template: 'project-role' } },
            ],
            edges: [],
          },
        },
      },
    ],
    edges: [],
  };
  h.projects.createWorkflow(project.id, {
    id: 'wf-refs',
    value: { name: '引用流程', graph: references },
  });
  h.projects.createWorkflow(project.id, {
    id: 'wf-other',
    value: {
      name: '重复引用',
      graph: {
        nodes: [
          { id: 'other-ghost', type: 'agent', config: { template: 'ghost-role' } },
          { id: 'other-module', type: 'module', config: { name: 'ghost-module' } },
        ],
        edges: [],
      },
    },
  });

  assert.deepEqual(missingKeys(h.projects.info(project.id)), [
    'agent|explicit-agent|AGENT_NOT_FOUND',
    'agent|form-default-a|AGENT_NOT_FOUND',
    'agent|form-default-b|AGENT_NOT_FOUND',
    'agent|ghost-role|AGENT_NOT_FOUND',
    'agent|global-role|AGENT_VERSION_MISSING v2',
    'agent|project-role|AGENT_VERSION_MISSING v2',
    'model|ghost-inline-model|MODEL_NOT_FOUND inline-agent',
    'module|ghost-module|MODULE_NOT_FOUND',
  ]);

  // 补齐固定版本与缺失模块后，missing 按当前目录与 catalog 重新计算。
  h.projects.updateAgent(project.id, 'project-role', {
    value: { name: '工程角色', systemPrompt: '提示', model: 'default' },
    expectedVersion: 1,
  });
  h.projects.createModule(project.id, {
    id: 'ghost-module',
    value: { name: '幽灵模块', graph: moduleGraph() },
  });
  assert.deepEqual(missingKeys(h.projects.info(project.id)), [
    'agent|explicit-agent|AGENT_NOT_FOUND',
    'agent|form-default-a|AGENT_NOT_FOUND',
    'agent|form-default-b|AGENT_NOT_FOUND',
    'agent|ghost-role|AGENT_NOT_FOUND',
    'agent|global-role|AGENT_VERSION_MISSING v2',
    'model|ghost-inline-model|MODEL_NOT_FOUND inline-agent',
  ]);
});

test('运行镜像：writeRun 落盘、readRun/list/runs 合并、数据库优先与失败仅日志', (t) => {
  const h = setup(t);
  const project = h.projects.create({ name: '运行记录', path: h.dir('runs-project'), templateId: 'blank' });

  const liveSummary = runSummary('live-run', project.id, '2026-03-02T00:00:00.000Z', 'completed');
  h.saveRun(liveSummary);
  writeRunFile(
    project.path,
    runRecord(
      'live-run',
      project.id,
      runSummary('live-run', project.id, '2026-03-02T00:00:00.000Z', 'failed'),
      { workspaceId: project.id },
    ),
  );
  const fileSummary = runSummary('file-run', project.id, '2026-03-01T00:00:00.000Z', 'failed');
  const fileRecord = runRecord('file-run', project.id, fileSummary, { workspaceId: project.id });
  writeRunFile(project.path, fileRecord);

  const mirrorSummary = runSummary('mirror-run', project.id, '2026-03-03T00:00:00.000Z');
  const mirrorSnapshot = { run: { status: 'completed' }, workspaceId: project.id };
  const mirrorTimes = {
    id: 'mirror-run',
    createdAt: '2026-03-03T00:00:00.000Z',
    updatedAt: '2026-03-03T01:00:00.000Z',
  };
  h.projects.writeRun(project.id, mirrorTimes, mirrorSummary, mirrorSnapshot);
  const mirrorRecord = runRecord('mirror-run', project.id, mirrorSummary, mirrorSnapshot, mirrorTimes);
  assert.deepEqual(
    readJson(join(project.path, '.weave', 'runs', 'mirror-run.json')),
    mirrorRecord,
  );
  assert.deepEqual(h.projects.readRun(project.id, 'mirror-run'), mirrorRecord);
  assert.deepEqual(h.projects.readRun(project.id, 'file-run'), fileRecord);

  // 文件名与记录 id 不一致、损坏的文件不会进入列表或可读入口。
  writeFileSync(runFile(project.path, 'mismatch'), JSON.stringify({ ...fileRecord, id: 'other-id' }));
  writeFileSync(runFile(project.path, 'broken'), '{bad');
  assert.equal(h.projects.readRun(project.id, 'mismatch'), undefined);
  assert.equal(h.projects.readRun(project.id, 'missing'), undefined);
  assert.equal(h.projects.readRun(project.id, '../escape'), undefined);

  assert.deepEqual(
    h.projects.runs(project.id).map((row) => [row.id, row.live, row.status]),
    [
      ['mirror-run', false, 'completed'],
      ['live-run', true, 'completed'],
      ['file-run', false, 'failed'],
    ],
  );

  // 删除文件镜像；不存在时静默。
  h.projects.removeRunFile(project.id, 'file-run');
  assert.equal(existsSync(join(project.path, '.weave', 'runs', 'file-run.json')), false);
  assert.equal(h.projects.readRun(project.id, 'file-run'), undefined);
  h.projects.removeRunFile(project.id, 'missing');

  // 无 workspace 行：只记录日志、不抛错。
  const logsBeforeUnknown = h.calls.log.length;
  h.projects.writeRun(
    'unknown-project',
    { id: 'no-workspace', createdAt: '2026-03-04T00:00:00.000Z', updatedAt: '2026-03-04T00:00:00.000Z' },
    runSummary('no-workspace', 'unknown-project', '2026-03-04T00:00:00.000Z'),
    {},
  );
  assert.equal(h.calls.log.length, logsBeforeUnknown + 1);
  const noWorkspaceLog = h.calls.log.at(-1);
  assert.equal(noWorkspaceLog?.event, 'project.run.mirror_failed');
  assert.equal(noWorkspaceLog?.fields.run, 'no-workspace');
  assert.equal(noWorkspaceLog?.fields.code, 'RESOURCE_NOT_FOUND workspaces/unknown-project');

  // workspace 指向无清单或清单 id 不一致的目录：静默跳过，不写文件也不记失败日志。
  const emptyWorkspaceDir = h.dir('empty-workspace');
  h.seedWorkspace('ghost-ws', emptyWorkspaceDir);
  const logsBeforeGhost = h.calls.log.length;
  h.projects.writeRun(
    'ghost-ws',
    { id: 'ghost-run', createdAt: '2026-03-04T00:00:00.000Z', updatedAt: '2026-03-04T00:00:00.000Z' },
    runSummary('ghost-run', 'ghost-ws', '2026-03-04T00:00:00.000Z'),
    {},
  );
  assert.equal(h.calls.log.length, logsBeforeGhost);
  assert.equal(existsSync(join(emptyWorkspaceDir, '.weave')), false);

  const wrongManifestDir = h.dir('wrong-manifest-ws');
  writeManifestFile(wrongManifestDir, {
    format: PROJECT_FORMAT,
    id: 'other-project',
    name: '其他工程',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    handoffs: [],
  });
  h.seedWorkspace('wrong-manifest-ws', wrongManifestDir);
  const logsBeforeWrong = h.calls.log.length;
  h.projects.writeRun(
    'wrong-manifest-ws',
    { id: 'wrong-run', createdAt: '2026-03-04T00:00:00.000Z', updatedAt: '2026-03-04T00:00:00.000Z' },
    runSummary('wrong-run', 'wrong-manifest-ws', '2026-03-04T00:00:00.000Z'),
    {},
  );
  assert.equal(h.calls.log.length, logsBeforeWrong);
  assert.equal(
    existsSync(join(wrongManifestDir, '.weave', 'runs', 'wrong-run.json')),
    false,
  );

  // 镜像目录被普通文件占用：写入失败只记日志，不打断调用方。
  const runsDir = join(project.path, '.weave', 'runs');
  rmSync(runsDir, { recursive: true, force: true });
  writeFileSync(runsDir, 'not a directory');
  const logsBeforeFailure = h.calls.log.length;
  h.projects.writeRun(
    project.id,
    { id: 'fail-run', createdAt: '2026-03-05T00:00:00.000Z', updatedAt: '2026-03-05T00:00:00.000Z' },
    runSummary('fail-run', project.id, '2026-03-05T00:00:00.000Z'),
    {},
  );
  assert.equal(h.calls.log.length, logsBeforeFailure + 1);
  const failureLog = h.calls.log.at(-1);
  assert.equal(failureLog?.event, 'project.run.mirror_failed');
  assert.equal(failureLog?.fields.run, 'fail-run');
  assert.equal(typeof failureLog?.fields.code, 'string');
  assert.ok(String(failureLog?.fields.code).length > 0);
});

test('readRunAnywhere：以外部清单、workspace/文件/快照 ID 校验来源，失配即跳过', (t) => {
  const h = setup(t);
  const manifestAt = (path: string, id: string) =>
    writeManifestFile(path, {
      format: PROJECT_FORMAT,
      id,
      name: id,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      handoffs: [],
    });
  const externalRun = (path: string, record: ProjectRunFile, fileName = record.id) => {
    mkdirSync(join(path, '.weave', 'runs'), { recursive: true });
    writeFileSync(runFile(path, fileName), JSON.stringify(record));
  };
  const record = (
    id: string,
    projectId: string,
    snapshot: unknown,
    summaryWorkspace = projectId,
  ) =>
    runRecord(
      id,
      projectId,
      runSummary(id, summaryWorkspace, '2026-01-01T00:00:00.000Z'),
      snapshot,
    );

  // 失效的 workspace 路径没有清单。
  h.seedWorkspace('ws-stale', h.at('stale-workspace'));
  assert.equal(h.projects.readRunAnywhere('run-stale'), undefined);

  // 外部清单 ID 与 workspace 行 ID 不一致。
  {
    const path = h.dir('external-manifest');
    manifestAt(path, 'other-manifest');
    h.seedWorkspace('ws-manifest', realpathSync(path));
    const id = 'run-manifest';
    externalRun(path, record(id, 'ws-manifest', { workspaceId: 'ws-manifest' }));
    assert.equal(h.projects.readRunAnywhere(id), undefined);
  }

  // 文件记录的 projectId 与外部清单 ID 不一致。
  {
    const path = h.dir('external-project');
    manifestAt(path, 'ws-project');
    h.seedWorkspace('ws-project', realpathSync(path));
    const id = 'run-project';
    externalRun(path, record(id, 'other-project', { workspaceId: 'ws-project' }, 'ws-project'));
    assert.equal(h.projects.readRunAnywhere(id), undefined);
  }

  // 文件名是查询 ID，但文件内容 ID 不一致。
  {
    const path = h.dir('external-file-id');
    manifestAt(path, 'ws-fileid');
    h.seedWorkspace('ws-fileid', realpathSync(path));
    const id = 'run-fileid';
    externalRun(
      path,
      record('different-file-id', 'ws-fileid', { workspaceId: 'ws-fileid' }),
      id,
    );
    assert.equal(h.projects.readRunAnywhere(id), undefined);
  }

  // 快照的 workspaceId 与清单 ID 不一致或缺失。
  {
    const path = h.dir('external-snapshot');
    manifestAt(path, 'ws-snapshot');
    h.seedWorkspace('ws-snapshot', realpathSync(path));
    const id = 'run-snapshot';
    externalRun(path, record(id, 'ws-snapshot', { workspaceId: 'other-workspace' }));
    assert.equal(h.projects.readRunAnywhere(id), undefined);
  }
  {
    const path = h.dir('external-nosnapshot');
    manifestAt(path, 'ws-nosnapshot');
    h.seedWorkspace('ws-nosnapshot', realpathSync(path));
    const id = 'run-nosnapshot';
    externalRun(path, record(id, 'ws-nosnapshot', { run: { status: 'completed' } }));
    assert.equal(h.projects.readRunAnywhere(id), undefined);
  }

  // 清单与 workspace 匹配但没有镜像文件。
  {
    const path = h.dir('external-missing');
    manifestAt(path, 'ws-missing');
    h.seedWorkspace('ws-missing', realpathSync(path));
    assert.equal(h.projects.readRunAnywhere('run-missing'), undefined);
  }

  // 全部来源一致时返回快照；额外字段原样保留。
  {
    const path = h.dir('external-valid');
    manifestAt(path, 'ws-valid');
    h.seedWorkspace('ws-valid', realpathSync(path));
    const id = 'run-valid';
    const snapshot = {
      workspaceId: 'ws-valid',
      run: { status: 'completed' },
      extra: 'kept',
    };
    externalRun(path, record(id, 'ws-valid', snapshot));
    assert.deepEqual(h.projects.readRunAnywhere(id), {
      projectId: 'ws-valid',
      snapshot,
    });
  }

  // catalog 读取失败时不抛出，按找不到处理。
  const originalCatalog = h.store.catalog;
  h.store.catalog = () => {
    throw Error('CATALOG_FAILED');
  };
  try {
    assert.equal(h.projects.readRunAnywhere('run-valid'), undefined);
  } finally {
    h.store.catalog = originalCatalog;
  }
});

test('movePreview/move：预览、成功迁移与备份、占用目标与错误路径、版本冲突', (t) => {
  const h = setup(t);
  const sourcePath = h.dir('move-source');
  writeFileSync(join(sourcePath, '业务.txt'), '保留');
  const info = h.projects.create({ name: '待迁移', path: sourcePath, templateId: 'blank' });
  const workspace = h.db.resource<Workspace>('workspaces', info.id);
  assert.ok(workspace);
  h.db.publish('workspaces', info.id, workspace.version, {
    ...workspace.value,
    grants: { shell: 'deny' },
    write: true,
  });
  mkdirSync(join(info.path, '.weave.bak'));
  writeFileSync(join(info.path, '.weave.bak', 'old.txt'), '旧备份');
  const targetPath = h.dir('move-target');
  writeFileSync(join(targetPath, '目标业务.txt'), '目标');
  const targetReal = realpathSync(targetPath);

  const preview = h.projects.movePreview(info.id, targetPath);
  assert.equal(preview.projectId, info.id);
  assert.equal(preview.from, info.path);
  assert.equal(preview.to, targetReal);
  assert.deepEqual(preview.contents, ['agents', 'project.json', 'runs', 'workflows']);
  assert.ok(preview.kept.includes('.weave.bak'));
  assert.ok(preview.kept.some((row) => row.includes('.weave.bak')));
  assert.deepEqual(preview.requiresReauth, ['目录授权', '工具授权']);
  assert.equal(preview.activeRuns, 0);
  assert.equal(preview.target, undefined);

  const version = h.projects.info(info.id).workspaceVersion;
  assert.equal(version, 2);
  const stale = failure(() => h.projects.move(info.id, targetPath, version - 1));
  assert.ok(stale instanceof Conflict);
  assert.equal(stale.message, 'VERSION_CONFLICT');
  assert.equal((stale as Conflict).currentVersion, version);
  assert.equal(
    failure(() => h.projects.move(info.id, info.path, version)).message,
    'INVALID_DIRECTORY',
  );
  const inside = join(info.path, '.weave', 'inside');
  mkdirSync(inside);
  assert.equal(
    failure(() => h.projects.move(info.id, inside, version)).message,
    'INVALID_DIRECTORY',
  );
  rmSync(inside, { recursive: true, force: true });

  const moved = h.projects.move(info.id, targetPath, version);
  assert.equal(moved.id, info.id);
  assert.equal(moved.path, targetReal);
  assert.equal(moved.workspaceVersion, version + 1);
  assert.deepEqual(moved.workflows.map((row) => row.id), ['main']);
  assert.equal(existsSync(join(info.path, '.weave')), false);
  // 已有 .weave.bak 时保留旧备份，当前 .weave 另存为 .weave.bak-<时间戳>。
  assert.equal(readFileSync(join(info.path, '.weave.bak', 'old.txt'), 'utf8'), '旧备份');
  const oldBackups = readdirSync(info.path).filter((name) => name.startsWith('.weave.bak-'));
  assert.equal(oldBackups.length, 1);
  assert.equal(existsSync(join(info.path, oldBackups[0], 'project.json')), true);
  assert.ok(
    readFileSync(join(info.path, oldBackups[0], 'project.json'), 'utf8').includes(info.id),
  );
  assert.equal(readFileSync(join(info.path, '业务.txt'), 'utf8'), '保留');
  assert.equal(readFileSync(join(targetPath, '目标业务.txt'), 'utf8'), '目标');
  assert.equal(existsSync(join(targetPath, '.weave', 'project.json')), true);
  assert.equal(existsSync(join(targetPath, '.weave.bak')), false);
  const movedWorkspace = h.db.resource<Workspace>('workspaces', info.id);
  assert.equal(movedWorkspace?.version, version + 1);
  assert.equal(movedWorkspace?.value.path, targetReal);
  assert.deepEqual(movedWorkspace?.value.grants, defaultGrants);
  assert.equal(movedWorkspace?.value.write, true);
  assert.deepEqual(h.calls.workspacePolicyChanged, [info.id]);
  assert.deepEqual(
    h.projects.recent().map((row) => [row.projectId, row.path, row.exists]),
    [[info.id, targetReal, true]],
  );
  assert.match(
    failure(() => h.projects.open({ path: info.path })).message,
    /PROJECT_FORMAT_UNKNOWN/,
  );
  assert.equal(h.projects.open({ path: targetPath }).id, info.id);

  const occupiedPath = h.dir('move-occupied');
  const other = h.projects.create({ name: '目标工程', path: occupiedPath, templateId: 'blank' });
  const occupiedReal = realpathSync(occupiedPath);
  const occupiedPreview = h.projects.movePreview(info.id, occupiedPath);
  assert.deepEqual(occupiedPreview.target, {
    projectId: other.id,
    name: '目标工程',
    path: occupiedReal,
  });
  const currentVersion = moved.workspaceVersion;
  const occupiedError = failure(() => h.projects.move(info.id, occupiedPath, currentVersion));
  assert.ok(occupiedError instanceof Conflict);
  assert.equal(occupiedError.message, `PROJECT_EXISTS ${other.id}`);
  assert.equal(h.projects.info(info.id).path, targetReal);

  const blockedPath = h.dir('move-blocked');
  mkdirSync(join(blockedPath, '.weave'));
  writeFileSync(join(blockedPath, '.weave', 'notes.txt'), '其他数据');
  assert.equal(h.projects.movePreview(info.id, blockedPath).target, undefined);
  const blockedError = failure(() => h.projects.move(info.id, blockedPath, currentVersion));
  assert.ok(blockedError instanceof Conflict);
  assert.equal(blockedError.message, 'PROJECT_PATH_OCCUPIED');
  assert.equal(readFileSync(join(blockedPath, '.weave', 'notes.txt'), 'utf8'), '其他数据');
  assert.equal(h.projects.info(info.id).path, targetReal);
  assert.equal(
    failure(() => h.projects.move(info.id, 'relative-target', currentVersion)).message,
    'INVALID_DIRECTORY',
  );
  assert.equal(
    failure(() => h.projects.move(info.id, h.at('missing-target'), currentVersion)).message,
    'INVALID_DIRECTORY',
  );
});

test('目录迁移：活动运行阻止迁移，取消后终态运行放行', (t) => {
  const h = setup(t);
  const sourcePath = h.dir('active-source');
  const info = h.projects.create({ name: '活动运行', path: sourcePath, templateId: 'blank' });
  h.saveRun(runSummary('done-run', info.id, '2026-01-01T00:00:00.000Z', 'completed'));
  const waiting = runSummary('wait-run', info.id, '2026-01-02T00:00:00.000Z', 'waiting');
  h.saveRun(waiting);
  const targetPath = h.dir('active-target');

  assert.equal(h.projects.movePreview(info.id, targetPath).activeRuns, 1);
  const version = h.projects.info(info.id).workspaceVersion;
  const error = failure(() => h.projects.move(info.id, targetPath, version));
  assert.ok(error instanceof Conflict);
  assert.equal(error.message, 'RUN_ACTIVE');
  assert.equal(h.projects.info(info.id).path, info.path);
  assert.equal(existsSync(join(targetPath, '.weave')), false);
  assert.equal(existsSync(join(info.path, '.weave.bak')), false);

  h.saveRun({ ...waiting, status: 'cancelled', updatedAt: '2026-01-03T00:00:00.000Z' }, {
    expectedVersion: 1,
  });
  assert.equal(h.projects.movePreview(info.id, targetPath).activeRuns, 0);
  const moved = h.projects.move(info.id, targetPath, version);
  assert.equal(moved.path, realpathSync(targetPath));
});

test('目录迁移失败回退：只读源目录、workspace 发布失败与最近记录写入失败', (t) => {
  const h = setup(t);

  // 只读源目录：目标复制后源 .weave 重命名失败，回滚目标并保留源工程。
  const readonlySourcePath = h.dir('readonly-move-source');
  const readonlyInfo = h.projects.create({
    name: '只读源',
    path: readonlySourcePath,
    templateId: 'blank',
  });
  const readonlyTarget = h.dir('readonly-move-target');
  const readonlyVersion = h.projects.info(readonlyInfo.id).workspaceVersion;
  try {
    chmodSync(readonlyInfo.path, 0o555);
    const error = failure(() =>
      h.projects.move(readonlyInfo.id, readonlyTarget, readonlyVersion),
    );
    assert.equal(error.message, 'DIRECTORY_NOT_WRITABLE');
  } finally {
    chmodSync(readonlyInfo.path, 0o755);
  }
  assert.equal(existsSync(join(readonlyInfo.path, '.weave', 'project.json')), true);
  assert.equal(existsSync(join(readonlyInfo.path, '.weave.bak')), false);
  assert.equal(existsSync(join(readonlyTarget, '.weave')), false);
  assert.equal(
    h.db.resource<Workspace>('workspaces', readonlyInfo.id)?.value.path,
    readonlyInfo.path,
  );
  assert.deepEqual(
    h.projects.recent().map((row) => [row.projectId, row.path]),
    [[readonlyInfo.id, readonlyInfo.path]],
  );
  assert.equal(h.projects.info(readonlyInfo.id).path, readonlyInfo.path);
  assert.equal(h.projects.open({ path: readonlyInfo.path }).id, readonlyInfo.id);
  assert.equal(
    h.calls.workspacePolicyChanged.includes(readonlyInfo.id),
    false,
  );

  // workspace 发布失败：备份恢复、目标删除、workspace/最近记录保持原值。
  const storeSourcePath = h.dir('store-move-source');
  const storeInfo = h.projects.create({ name: '发布失败', path: storeSourcePath, templateId: 'blank' });
  h.local.touchRecent({
    projectId: storeInfo.id,
    path: storeInfo.path,
    name: storeInfo.name,
    lastOpenedAt: '2026-02-02T02:02:02.000Z',
    templateId: 'blank',
  });
  const storeTarget = h.dir('store-move-target');
  const storeVersion = h.projects.info(storeInfo.id).workspaceVersion;
  h.control.failWorkspacePublish = Error('WORKSPACE_PUBLISH_FAILED');
  const storeError = failure(() => h.projects.move(storeInfo.id, storeTarget, storeVersion));
  assert.equal(storeError.message, 'WORKSPACE_PUBLISH_FAILED');
  assert.equal(existsSync(join(storeInfo.path, '.weave', 'project.json')), true);
  assert.equal(existsSync(join(storeInfo.path, '.weave.bak')), false);
  assert.equal(existsSync(join(storeTarget, '.weave')), false);
  const storeRow = h.db.resource<Workspace>('workspaces', storeInfo.id);
  assert.equal(storeRow?.value.path, storeInfo.path);
  assert.equal(storeRow?.version, storeVersion);
  const storeRecent = h.projects.recent().find((row) => row.projectId === storeInfo.id);
  assert.equal(storeRecent?.path, storeInfo.path);
  assert.equal(storeRecent?.lastOpenedAt, '2026-02-02T02:02:02.000Z');
  assert.equal(h.projects.info(storeInfo.id).path, storeInfo.path);
  assert.equal(h.calls.workspacePolicyChanged.includes(storeInfo.id), false);

  // workspace 已更新但最近记录写入失败：恢复 workspace 路径与源备份，回滚目标。
  const recentSourcePath = h.dir('recent-move-source');
  const recentInfo = h.projects.create({
    name: '最近失败',
    path: recentSourcePath,
    templateId: 'blank',
  });
  const recentTarget = h.dir('recent-move-target');
  const recentVersion = h.projects.info(recentInfo.id).workspaceVersion;
  const originalTouch = h.local.touchRecent;
  h.local.touchRecent = () => {
    throw Error('RECENT_WRITE_FAILED');
  };
  let recentError: Error | undefined;
  try {
    recentError = failure(() => h.projects.move(recentInfo.id, recentTarget, recentVersion));
  } finally {
    h.local.touchRecent = originalTouch;
  }
  assert.equal(recentError?.message, 'RECENT_WRITE_FAILED');
  assert.equal(existsSync(join(recentInfo.path, '.weave', 'project.json')), true);
  assert.equal(existsSync(join(recentInfo.path, '.weave.bak')), false);
  assert.equal(existsSync(join(recentTarget, '.weave')), false);
  const recentRow = h.db.resource<Workspace>('workspaces', recentInfo.id);
  assert.equal(recentRow?.value.path, recentInfo.path);
  assert.ok((recentRow?.version ?? 0) > recentVersion);
  assert.equal(h.calls.workspacePolicyChanged.includes(recentInfo.id), false);
  assert.equal(
    h.projects.recent().some((row) => row.projectId === recentInfo.id && row.path === recentInfo.path),
    true,
  );
  assert.equal(h.projects.info(recentInfo.id).path, recentInfo.path);
});
