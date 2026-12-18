import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service, PROJECT_FORMAT, RESOURCE_FORMAT } from '@weave/core';
import { createHttp } from '@weave/http';
import type {
  AgentDefinition,
  ProjectInfo,
  TemplateUpgradePreview,
  TemplateUpgradeResult,
  Workflow,
} from '@weave/contracts';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));
const LEGACY = join(TEMPLATES, 'projects', 'legacy', '1');
const TEMPLATE_FORMAT = 'weave.project-template/1';
const OLD_TIME = '2026-12-01T00:00:00.000Z';

type Http = {
  call: (
    method: string,
    route: string,
    body?: unknown,
    extra?: Record<string, string>,
  ) => Promise<Response>;
  json: <T>(
    method: string,
    route: string,
    body?: unknown,
    extra?: Record<string, string>,
  ) => Promise<{ status: number; body: T }>;
};

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
};

function graph() {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { task: 'String' } } },
    ],
    edges: [{ kind: 'data', from: ['start', 'task'], to: ['end', 'task'] }],
  };
}

function harness(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave template upgrade '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const create = (options: { name?: string; templates?: string } = {}) =>
    new Service({
      filename: join(root, (options.name ?? 'state') + '.db'),
      stateDir: join(root, (options.name ?? 'state') + '-local'),
      templates: options.templates ?? TEMPLATES,
    });
  const serve = async (service: Service): Promise<Http> => {
    const server = createHttp(service).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      server.close();
      try {
        await service.close();
      } catch {
        // 测试已提前关闭服务。
      }
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('NO_ADDRESS');
    const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
    const auth = await fetch(base + 'session');
    const cookie = auth.headers.get('set-cookie')!.split(';')[0];
    const headers = {
      Cookie: cookie,
      'X-Weave-CSRF': (await auth.json()).csrf,
      'Content-Type': 'application/json',
    };
    const call = (method: string, route: string, body?: unknown, extra: Record<string, string> = {}) =>
      fetch(base + route, {
        method,
        headers: { ...headers, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return {
      call,
      json: async <T>(method: string, route: string, body?: unknown, extra?: Record<string, string>) => {
        const response = await call(method, route, body, extra);
        return { status: response.status, body: (await response.json()) as T };
      },
    };
  };
  return { root, dir, create, serve };
}

async function newProject(
  http: Http,
  path: string,
  templateId: string,
  name = '升级测试工程',
): Promise<ProjectInfo> {
  const result = await http.json<ProjectInfo>('POST', 'projects', { name, path, templateId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

function legacyResource(root: string, kind: 'agent' | 'workflow', entry: Record<string, unknown>) {
  if (entry.value && typeof entry.value === 'object') return structuredClone(entry.value);
  const ref = String(entry.ref ?? '');
  if (kind === 'agent') {
    const file = ref.endsWith('.json') ? join(root, 'agents', ref) : join(root, 'agents', ref + '.json');
    return readJson(file);
  }
  const file = ref.endsWith('.json')
    ? ref.startsWith('workflows/')
      ? join(root, ref)
      : join(root, 'workflows', ref)
    : join(root, 'workflows', ref, 'workflow.json');
  return readJson(file);
}

function resourceFile(kind: 'agent' | 'workflow', id: string, value: any, templateName: string) {
  const name = typeof value?.name === 'string' && value.name.trim() ? value.name : id;
  return {
    format: RESOURCE_FORMAT,
    kind,
    id,
    name,
    versions: [{ version: 1, createdAt: OLD_TIME, note: '来自模板 ' + templateName, value }],
  };
}

/** 把新创建的工程改写为模板 v1 的旧副本，模拟旧版本保存下来的工程。 */
function downgradeProject(project: ProjectInfo, templateId: string, legacyRoot = LEGACY) {
  const legacyTemplate = readJson(join(legacyRoot, 'projects', templateId + '.json'));
  const weave = join(project.path, '.weave');
  const agents = (legacyTemplate.agents ?? []) as Record<string, unknown>[];
  const workflows = (legacyTemplate.workflows ?? []) as Record<string, unknown>[];
  for (const entry of agents) {
    const value = legacyResource(legacyRoot, 'agent', entry);
    writeJson(
      join(weave, 'agents', String(entry.id) + '.json'),
      resourceFile('agent', String(entry.id), value, legacyTemplate.name ?? templateId),
    );
  }
  for (const entry of workflows) {
    const value = legacyResource(legacyRoot, 'workflow', entry);
    writeJson(
      join(weave, 'workflows', String(entry.id) + '.json'),
      resourceFile('workflow', String(entry.id), value, legacyTemplate.name ?? templateId),
    );
  }
  const manifestPath = join(weave, 'project.json');
  const manifest = readJson(manifestPath);
  manifest.template = {
    id: legacyTemplate.id,
    name: legacyTemplate.name ?? templateId,
    version: legacyTemplate.version ?? 1,
  };
  manifest.updatedAt = OLD_TIME;
  writeJson(manifestPath, manifest);
  return manifest;
}

function writeCustomTemplates(root: string, options: { legacy?: boolean } = {}) {
  const currentAgent = {
    name: '角色',
    systemPrompt: '新提示',
    tools: ['ask_user', 'read_file'],
    maxSteps: 30,
  };
  const legacyAgent = {
    name: '角色',
    description: '旧描述',
    systemPrompt: '旧提示',
    tools: ['ask_user'],
    maxSteps: 30,
  };
  const currentWorkflow = { name: '新流程', graph: graph() };
  const legacyWorkflow = { name: '旧流程', graph: graph() };
  const template = (version: number) => ({
    format: TEMPLATE_FORMAT,
    id: 'alpha',
    name: 'Alpha 工程',
    description: '升级夹具',
    version,
    defaultWorkflow: 'flow',
    prerequisites: [],
    agents: [{ id: 'role', ref: 'role' }],
    workflows: [{ id: 'flow', ref: 'flow' }],
    handoffs: [],
  });
  writeJson(join(root, 'projects', 'alpha.json'), template(2));
  writeJson(join(root, 'agents', 'role.json'), currentAgent);
  writeJson(join(root, 'workflows', 'flow', 'workflow.json'), currentWorkflow);
  if (options.legacy !== false) {
    const legacyRoot = join(root, 'projects', 'legacy', '1');
    writeJson(join(legacyRoot, 'projects', 'alpha.json'), template(1));
    writeJson(join(legacyRoot, 'agents', 'role.json'), legacyAgent);
    writeJson(join(legacyRoot, 'workflows', 'flow', 'workflow.json'), legacyWorkflow);
  }
  return { currentAgent, legacyAgent, currentWorkflow, legacyWorkflow };
}

test('新建工程使用 v2 模板与更新后的角色提示词', async (t) => {
  const { dir, create, serve } = harness(t);
  const service = create();
  const http = await serve(service);

  const requirement = await newProject(
    http,
    dir('requirement'),
    'requirement-analysis',
    '需求工程',
  );
  assert.deepEqual(requirement.template, {
    id: 'requirement-analysis',
    name: '需求分析',
    version: 2,
  });
  const requirementManifest = readJson(join(requirement.path, '.weave', 'project.json'));
  assert.equal(requirementManifest.template.version, 2);
  const analyst = requirement.agents.find((row) => row.id === 'analyst')!.value;
  assert.match(analyst.systemPrompt, /clarify_requirement/);
  assert.match(analyst.systemPrompt, /ask_user/);
  assert.match(analyst.systemPrompt, /read_spec/);
  assert.match(analyst.systemPrompt, /至少两个不同角色/);
  const reviewer = requirement.agents.find((row) => row.id === 'requirements-reviewer')!.value;
  assert.match(reviewer.systemPrompt, /至少两个不同角色/);
  const designer = requirement.agents.find((row) => row.id === 'designer')!.value;
  assert.match(designer.systemPrompt, /read_spec/);
  assert.deepEqual(
    requirement.workflows.map((row) => row.id),
    ['requirement-analysis'],
  );

  const software = await newProject(http, dir('software'), 'software-development', '软件工程');
  assert.equal(software.template?.version, 2);
  const planner = software.agents.find((row) => row.id === 'planner')!.value;
  assert.match(planner.systemPrompt, /ask_plan_question/);
  assert.match(planner.systemPrompt, /read_spec/);
  const executor = software.agents.find((row) => row.id === 'executor')!.value;
  assert.match(executor.systemPrompt, /read_spec/);
  assert.match(executor.systemPrompt, /read_result/);
  assert.match(executor.systemPrompt, /list_evidence/);
  const review = software.agents.find((row) => row.id === 'reviewer')!.value;
  assert.match(review.systemPrompt, /read_spec/);
  assert.match(review.systemPrompt, /pending/);
  const integrator = software.agents.find((row) => row.id === 'integrator')!.value;
  assert.match(integrator.systemPrompt, /read_spec/);
  assert.match(integrator.systemPrompt, /read_result/);

  const group = await newProject(http, dir('group'), 'group-chat', '群聊工程');
  assert.equal(group.template?.version, 2);
  assert.match(
    group.agents.find((row) => row.id === 'analyst')!.value.systemPrompt,
    /clarify_requirement/,
  );

  const execution = await newProject(http, dir('execution'), 'agent-execution', '动态执行工程');
  assert.equal(execution.template?.version, 2);
  const blank = await newProject(http, dir('blank'), 'blank', '空白工程');
  assert.equal(blank.template?.version, 1);
  const blankManifest = readJson(join(blank.path, '.weave', 'project.json'));
  assert.equal(blankManifest.template.version, 1);
});

test('旧 v1 工程：预览标出可升级字段，应用后升级角色并保留历史、工作流不变', async (t) => {
  const { dir, create, serve } = harness(t);
  const service = create();
  const http = await serve(service);
  const projectDir = dir('requirement-v1');
  const created = await newProject(http, projectDir, 'requirement-analysis', '旧需求工程');
  const manifest = downgradeProject(created, 'requirement-analysis');
  assert.equal(manifest.template.version, 1);
  const legacyAnalyst = readJson(join(LEGACY, 'agents', 'analyst.json'));
  const currentAnalyst = readJson(join(TEMPLATES, 'agents', 'analyst.json'));
  const currentWorkflow = readJson(
    join(TEMPLATES, 'workflows', 'requirement-analysis', 'workflow.json'),
  );
  const legacyWorkflow = readJson(
    join(LEGACY, 'workflows', 'requirement-analysis', 'workflow.json'),
  );
  assert.deepEqual(legacyWorkflow, currentWorkflow);

  const previewResult = await http.json<TemplateUpgradePreview>(
    'GET',
    `projects/${created.id}/upgrade-preview`,
  );
  assert.equal(previewResult.status, 200, JSON.stringify(previewResult.body));
  const preview = previewResult.body;
  assert.equal(preview.projectId, created.id);
  assert.equal(preview.templateId, 'requirement-analysis');
  assert.equal(preview.fromVersion, 1);
  assert.equal(preview.toVersion, 2);
  assert.equal(preview.outdated, true);
  assert.equal(preview.state, 'upgrade-available');
  assert.equal(preview.canApply, true);
  assert.equal(preview.legacyAvailable, true);
  assert.deepEqual(preview.skipped, []);
  assert.deepEqual(preview.summary, { upgradeable: 3, custom: 0, current: 2, fields: 3 });
  const analyst = preview.resources.find(
    (row) => row.kind === 'agent' && row.id === 'analyst',
  )!;
  assert.equal(analyst.status, 'upgradeable');
  assert.deepEqual(analyst.upgradeableFields, ['systemPrompt']);
  assert.deepEqual(analyst.customFields, []);
  assert.equal(analyst.currentVersion, 1);
  assert.equal(analyst.fields.length, 1);
  assert.equal(analyst.fields[0].field, 'systemPrompt');
  assert.equal(analyst.fields[0].status, 'upgradeable');
  assert.equal(analyst.fields[0].before, legacyAnalyst.systemPrompt);
  assert.equal(analyst.fields[0].after, currentAnalyst.systemPrompt);
  assert.equal(analyst.fields[0].legacy, legacyAnalyst.systemPrompt);
  const facilitator = preview.resources.find(
    (row) => row.kind === 'agent' && row.id === 'facilitator',
  )!;
  assert.equal(facilitator.status, 'current');
  assert.deepEqual(facilitator.fields, []);
  const workflow = preview.resources.find(
    (row) => row.kind === 'workflow' && row.id === 'requirement-analysis',
  )!;
  assert.equal(workflow.status, 'current');
  assert.deepEqual(workflow.fields, []);

  // 期望版本不符时拒绝，且不写入任何内容。
  const conflict = await http.json<{ code: string; currentVersion?: number }>(
    'POST',
    `projects/${created.id}/upgrade`,
    { expectedVersion: 2 },
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'VERSION_CONFLICT');
  assert.equal(conflict.body.currentVersion, 1);
  assert.equal(readJson(join(projectDir, '.weave', 'project.json')).template.version, 1);

  const appliedResult = await http.json<TemplateUpgradeResult>(
    'POST',
    `projects/${created.id}/upgrade`,
    { expectedVersion: 1 },
  );
  assert.equal(appliedResult.status, 200, JSON.stringify(appliedResult.body));
  const applied = appliedResult.body;
  assert.equal(applied.applied, true);
  assert.equal(applied.noop, false);
  assert.equal(applied.manifestUpdated, true);
  assert.equal(applied.fromVersion, 1);
  assert.equal(applied.toVersion, 2);
  assert.deepEqual(
    applied.changes.map((row) => [row.kind, row.id, row.toVersion, row.fields]),
    [
      ['agent', 'analyst', 2, ['systemPrompt']],
      ['agent', 'designer', 2, ['systemPrompt']],
      ['agent', 'requirements-reviewer', 2, ['systemPrompt']],
    ],
  );
  assert.deepEqual(applied.preserved, []);
  assert.deepEqual(applied.skipped, []);

  const nextManifest = readJson(join(projectDir, '.weave', 'project.json'));
  assert.deepEqual(nextManifest.template, {
    id: 'requirement-analysis',
    name: '需求分析',
    version: 2,
  });
  assert.equal(Date.parse(nextManifest.updatedAt) > Date.parse(OLD_TIME), true);

  const analystFile = readJson(join(projectDir, '.weave', 'agents', 'analyst.json'));
  assert.equal(analystFile.versions.length, 2);
  assert.equal(analystFile.versions[0].value.systemPrompt, legacyAnalyst.systemPrompt);
  assert.equal(analystFile.versions[1].version, 2);
  assert.match(analystFile.versions[1].note, /模板升级 v1 → v2/);
  assert.equal(analystFile.versions[1].value.systemPrompt, currentAnalyst.systemPrompt);
  const facilitatorFile = readJson(join(projectDir, '.weave', 'agents', 'facilitator.json'));
  assert.equal(facilitatorFile.versions.length, 1);
  const workflowFile = readJson(
    join(projectDir, '.weave', 'workflows', 'requirement-analysis.json'),
  );
  assert.equal(workflowFile.versions.length, 1);
  assert.deepEqual(workflowFile.versions[0].value, currentWorkflow);

  const afterPreview = await http.json<TemplateUpgradePreview>(
    'GET',
    `projects/${created.id}/upgrade-preview`,
  );
  assert.equal(afterPreview.status, 200);
  assert.equal(afterPreview.body.state, 'current');
  assert.equal(afterPreview.body.outdated, false);
  assert.equal(afterPreview.body.canApply, false);
  assert.equal(afterPreview.body.fromVersion, 2);
  assert.equal(afterPreview.body.toVersion, 2);
  assert.deepEqual(afterPreview.body.resources, []);

  const stale = await http.json<{ code: string; currentVersion?: number }>(
    'POST',
    `projects/${created.id}/upgrade`,
    { expectedVersion: 1 },
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'VERSION_CONFLICT');
  assert.equal(stale.body.currentVersion, 2);

  const beforeNoop = readFileSync(join(projectDir, '.weave', 'project.json'), 'utf8');
  const firstNoop = await http.json<TemplateUpgradeResult>(
    'POST',
    `projects/${created.id}/upgrade`,
    { expectedVersion: 2 },
  );
  assert.equal(firstNoop.status, 200);
  assert.equal(firstNoop.body.applied, false);
  assert.equal(firstNoop.body.noop, true);
  assert.equal(firstNoop.body.manifestUpdated, false);
  assert.deepEqual(firstNoop.body.changes, []);
  assert.equal(readFileSync(join(projectDir, '.weave', 'project.json'), 'utf8'), beforeNoop);
  assert.equal(readJson(join(projectDir, '.weave', 'agents', 'analyst.json')).versions.length, 2);

  const secondNoop = await http.json<TemplateUpgradeResult>(
    'POST',
    `projects/${created.id}/upgrade`,
    {},
  );
  assert.equal(secondNoop.status, 200);
  assert.equal(secondNoop.body.noop, true);
  assert.deepEqual(secondNoop.body.changes, []);

  const info = await http.json<ProjectInfo>('GET', `projects/${created.id}`);
  assert.equal(info.status, 200);
  assert.equal(info.body.template?.version, 2);
  assert.equal(
    info.body.agents.find((row) => row.id === 'analyst')!.value.systemPrompt,
    currentAnalyst.systemPrompt,
  );
  const invalid = await http.json<{ code: string }>('POST', `projects/${created.id}/upgrade`, {
    expectedVersion: 'not-a-number',
  });
  assert.equal(invalid.status, 400);
});

test('旧工程用户自定义提示词与工作流布局保留，其他旧字段仍升级', async (t) => {
  const { dir, create, serve } = harness(t);
  const templatesRoot = dir('custom-templates');
  const { currentAgent, legacyAgent, currentWorkflow } = writeCustomTemplates(templatesRoot);
  const service = create({ templates: templatesRoot });
  const http = await serve(service);
  const projectDir = dir('alpha-v1');
  const project = await newProject(http, projectDir, 'alpha', '自定义升级工程');
  downgradeProject(project, 'alpha', join(templatesRoot, 'projects', 'legacy', '1'));

  // 用户只改了 systemPrompt 和工作流布局；其余字段仍是旧模板值。
  const agentPath = join(projectDir, '.weave', 'agents', 'role.json');
  const agentFile = readJson(agentPath);
  agentFile.versions[0].value.systemPrompt = '用户自定义提示';
  writeJson(agentPath, agentFile);
  const workflowPath = join(projectDir, '.weave', 'workflows', 'flow.json');
  const workflowFile = readJson(workflowPath);
  workflowFile.versions[0].value.layout = { start: { x: 0, y: 0 }, end: { x: 120, y: 0 } };
  writeJson(workflowPath, workflowFile);

  const preview = (
    await http.json<TemplateUpgradePreview>('GET', `projects/${project.id}/upgrade-preview`)
  ).body;
  assert.equal(preview.state, 'upgrade-available');
  assert.equal(preview.legacyAvailable, true);
  assert.deepEqual(preview.summary, { upgradeable: 2, custom: 2, current: 0, fields: 5 });
  const role = preview.resources.find((row) => row.kind === 'agent')!;
  assert.equal(role.status, 'upgradeable');
  assert.deepEqual(role.upgradeableFields, ['tools', 'description']);
  assert.deepEqual(role.customFields, ['systemPrompt']);
  assert.deepEqual(
    role.fields.map((field) => [field.field, field.status]),
    [
      ['systemPrompt', 'custom'],
      ['tools', 'upgradeable'],
      ['description', 'upgradeable'],
    ],
  );
  assert.equal(role.fields[0].before, '用户自定义提示');
  assert.equal(role.fields[0].after, currentAgent.systemPrompt);
  assert.equal(role.fields[0].legacy, legacyAgent.systemPrompt);
  assert.deepEqual(role.fields[1].before, legacyAgent.tools);
  assert.deepEqual(role.fields[1].after, currentAgent.tools);
  assert.equal(role.fields[2].before, '旧描述');
  assert.equal(role.fields[2].after, undefined);
  assert.equal(role.fields[2].legacy, '旧描述');
  const flow = preview.resources.find((row) => row.kind === 'workflow')!;
  assert.equal(flow.status, 'upgradeable');
  assert.deepEqual(flow.upgradeableFields, ['name']);
  assert.deepEqual(flow.customFields, ['layout']);
  assert.deepEqual(
    flow.fields.map((field) => [field.field, field.status]),
    [
      ['name', 'upgradeable'],
      ['layout', 'custom'],
    ],
  );

  const applied = (
    await http.json<TemplateUpgradeResult>('POST', `projects/${project.id}/upgrade`, {
      expectedVersion: 1,
    })
  ).body;
  assert.equal(applied.applied, true);
  assert.deepEqual(
    applied.changes.map((row) => [row.kind, row.id, row.fields]),
    [
      ['agent', 'role', ['tools', 'description']],
      ['workflow', 'flow', ['name']],
    ],
  );
  assert.deepEqual(applied.preserved, [
    { kind: 'agent', id: 'role', fields: ['systemPrompt'] },
    { kind: 'workflow', id: 'flow', fields: ['layout'] },
  ]);

  const savedAgent = readJson(agentPath);
  assert.equal(savedAgent.versions.length, 2);
  assert.equal(savedAgent.versions[1].version, 2);
  assert.equal(savedAgent.versions[1].value.systemPrompt, '用户自定义提示');
  assert.deepEqual(savedAgent.versions[1].value.tools, currentAgent.tools);
  assert.equal('description' in savedAgent.versions[1].value, false);
  assert.equal(savedAgent.versions[0].value.description, '旧描述');
  assert.equal(savedAgent.versions[1].value.maxSteps, 30);
  const savedFlow = readJson(workflowPath);
  assert.equal(savedFlow.versions.length, 2);
  assert.deepEqual(savedFlow.versions[0].value.name, '旧流程');
  assert.deepEqual(savedFlow.versions[0].value.layout, {
    start: { x: 0, y: 0 },
    end: { x: 120, y: 0 },
  });
  assert.equal(savedFlow.versions[1].value.name, currentWorkflow.name);
  assert.deepEqual(savedFlow.versions[1].value.layout, {
    start: { x: 0, y: 0 },
    end: { x: 120, y: 0 },
  });

  const again = (
    await http.json<TemplateUpgradeResult>('POST', `projects/${project.id}/upgrade`, {
      expectedVersion: 2,
    })
  ).body;
  assert.equal(again.noop, true);
  assert.equal(readJson(agentPath).versions.length, 2);
  assert.equal(readJson(workflowPath).versions.length, 2);
});

test('旧工程删除角色、新增角色与修改工作流结构时不恢复、不删除、不覆盖', async (t) => {
  const { dir, create, serve } = harness(t);
  const service = create();
  const http = await serve(service);
  const projectDir = dir('requirement-edited');
  const project = await newProject(http, projectDir, 'requirement-analysis', '编辑过的旧工程');
  downgradeProject(project, 'requirement-analysis');
  const weave = join(projectDir, '.weave');
  rmSync(join(weave, 'agents', 'designer.json'));
  const customAgent: AgentDefinition = {
    name: '自定义角色',
    systemPrompt: '我自己的角色提示',
    tools: ['read_file'],
  };
  writeJson(
    join(weave, 'agents', 'custom-role.json'),
    resourceFile('agent', 'custom-role', customAgent, '手工添加'),
  );
  const workflowPath = join(weave, 'workflows', 'requirement-analysis.json');
  const workflowFile = readJson(workflowPath);
  workflowFile.versions[0].value.name = '我的需求流程';
  writeJson(workflowPath, workflowFile);

  const preview = (
    await http.json<TemplateUpgradePreview>('GET', `projects/${project.id}/upgrade-preview`)
  ).body;
  assert.equal(preview.state, 'upgrade-available');
  assert.deepEqual(
    preview.skipped.map((entry) => [entry.kind, entry.id, entry.reason]),
    [
      ['agent', 'designer', 'missing'],
      ['agent', 'custom-role', 'extra'],
    ],
  );
  assert.deepEqual(
    preview.resources.map((row) => [row.kind, row.id, row.status]),
    [
      ['agent', 'analyst', 'upgradeable'],
      ['agent', 'requirements-reviewer', 'upgradeable'],
      ['agent', 'facilitator', 'current'],
      ['workflow', 'requirement-analysis', 'custom'],
    ],
  );
  assert.deepEqual(preview.summary, { upgradeable: 2, custom: 1, current: 1, fields: 3 });

  const applied = (
    await http.json<TemplateUpgradeResult>('POST', `projects/${project.id}/upgrade`, {
      expectedVersion: 1,
    })
  ).body;
  assert.equal(applied.applied, true);
  assert.deepEqual(
    applied.changes.map((row) => row.id),
    ['analyst', 'requirements-reviewer'],
  );
  assert.deepEqual(applied.preserved, [
    { kind: 'workflow', id: 'requirement-analysis', fields: ['name'] },
  ]);
  assert.deepEqual(
    applied.skipped.map((entry) => [entry.kind, entry.id, entry.reason]),
    [
      ['agent', 'designer', 'missing'],
      ['agent', 'custom-role', 'extra'],
    ],
  );
  assert.equal(existsSync(join(weave, 'agents', 'designer.json')), false);
  const savedCustom = readJson(join(weave, 'agents', 'custom-role.json'));
  assert.equal(savedCustom.versions.length, 1);
  assert.deepEqual(savedCustom.versions[0].value, customAgent);
  const savedFlow = readJson(workflowPath);
  assert.equal(savedFlow.versions.length, 1);
  assert.equal(savedFlow.versions[0].value.name, '我的需求流程');
  assert.equal(savedFlow.versions[0].value.graph.nodes.length, 4);
  assert.equal(readJson(join(weave, 'project.json')).template.version, 2);
  assert.equal(
    readJson(join(weave, 'agents', 'analyst.json')).versions.length,
    2,
  );
});

test('边界：无模板、未知模板、已是最新与未受影响模板', async (t) => {
  const { dir, create, serve } = harness(t);
  const service = create();
  const http = await serve(service);

  // 无模板：清单缺少 template 字段。
  const noTemplateDir = dir('no-template');
  const noTemplate = await newProject(http, noTemplateDir, 'blank', '无模板工程');
  const noTemplateManifestPath = join(noTemplateDir, '.weave', 'project.json');
  const noTemplateManifest = readJson(noTemplateManifestPath);
  delete noTemplateManifest.template;
  writeJson(noTemplateManifestPath, noTemplateManifest);
  const noTemplatePreview = await http.json<TemplateUpgradePreview>(
    'GET',
    `projects/${noTemplate.id}/upgrade-preview`,
  );
  assert.equal(noTemplatePreview.status, 200);
  assert.equal(noTemplatePreview.body.state, 'no-template');
  assert.equal(noTemplatePreview.body.reason, 'NO_TEMPLATE');
  assert.equal(noTemplatePreview.body.outdated, false);
  assert.equal(noTemplatePreview.body.canApply, false);
  assert.equal(noTemplatePreview.body.fromVersion, undefined);
  assert.deepEqual(noTemplatePreview.body.resources, []);
  const noTemplateApply = await http.json<{ code: string }>(
    'POST',
    `projects/${noTemplate.id}/upgrade`,
    {},
  );
  assert.equal(noTemplateApply.status, 400);
  assert.equal(noTemplateApply.body.code, 'TEMPLATE_UPGRADE_UNAVAILABLE');

  // 未知模板：清单引用的模板不在当前模板目录。
  const ghostDir = dir('ghost');
  const ghost = await newProject(http, ghostDir, 'blank', '未知模板工程');
  const ghostManifestPath = join(ghostDir, '.weave', 'project.json');
  const ghostManifest = readJson(ghostManifestPath);
  ghostManifest.template = { id: 'ghost', name: '幽灵模板', version: 1 };
  writeJson(ghostManifestPath, ghostManifest);
  const ghostPreview = await http.json<TemplateUpgradePreview>(
    'GET',
    `projects/${ghost.id}/upgrade-preview`,
  );
  assert.equal(ghostPreview.status, 200);
  assert.equal(ghostPreview.body.state, 'template-missing');
  assert.equal(ghostPreview.body.reason, 'TEMPLATE_NOT_FOUND');
  assert.equal(ghostPreview.body.templateId, 'ghost');
  assert.equal(ghostPreview.body.fromVersion, 1);
  assert.equal(ghostPreview.body.canApply, false);
  const ghostApply = await http.json<{ code: string }>(
    'POST',
    `projects/${ghost.id}/upgrade`,
    {},
  );
  assert.equal(ghostApply.status, 404);
  assert.equal(ghostApply.body.code, 'TEMPLATE_NOT_FOUND');

  // 已是最新：空白工程与新建的 v2 工程只返回只读状态。
  const blankDir = dir('blank-current');
  const blank = await newProject(http, blankDir, 'blank', '空白工程');
  const blankPreview = (
    await http.json<TemplateUpgradePreview>('GET', `projects/${blank.id}/upgrade-preview`)
  ).body;
  assert.equal(blankPreview.state, 'current');
  assert.equal(blankPreview.outdated, false);
  assert.equal(blankPreview.canApply, false);
  assert.equal(blankPreview.fromVersion, 1);
  assert.equal(blankPreview.toVersion, 1);
  const blankApply = (
    await http.json<TemplateUpgradeResult>('POST', `projects/${blank.id}/upgrade`, {})
  ).body;
  assert.equal(blankApply.applied, false);
  assert.equal(blankApply.noop, true);

  const currentDir = dir('current');
  const current = await newProject(http, currentDir, 'requirement-analysis', '新需求工程');
  const currentPreview = (
    await http.json<TemplateUpgradePreview>('GET', `projects/${current.id}/upgrade-preview`)
  ).body;
  assert.equal(currentPreview.state, 'current');
  assert.equal(currentPreview.fromVersion, 2);
  assert.equal(currentPreview.toVersion, 2);
  assert.equal(currentPreview.outdated, false);
  assert.deepEqual(currentPreview.resources, []);
  const currentApply = (
    await http.json<TemplateUpgradeResult>('POST', `projects/${current.id}/upgrade`, {})
  ).body;
  assert.equal(currentApply.applied, false);
  assert.equal(currentApply.noop, true);

  // 未受影响的 agent-execution 模板同样升到 v2：旧工程只更新版本记录。
  const executionDir = dir('execution-v1');
  const execution = await newProject(http, executionDir, 'agent-execution', '旧动态执行工程');
  const executionManifestPath = join(executionDir, '.weave', 'project.json');
  const executionManifest = readJson(executionManifestPath);
  executionManifest.template.version = 1;
  writeJson(executionManifestPath, executionManifest);
  const executionPreview = (
    await http.json<TemplateUpgradePreview>('GET', `projects/${execution.id}/upgrade-preview`)
  ).body;
  assert.equal(executionPreview.outdated, true);
  assert.equal(executionPreview.state, 'upgrade-available');
  assert.equal(executionPreview.canApply, true);
  assert.deepEqual(executionPreview.summary, {
    upgradeable: 0,
    custom: 0,
    current: 4,
    fields: 0,
  });
  const executionApply = (
    await http.json<TemplateUpgradeResult>('POST', `projects/${execution.id}/upgrade`, {
      expectedVersion: 1,
    })
  ).body;
  assert.equal(executionApply.applied, true);
  assert.equal(executionApply.manifestUpdated, true);
  assert.deepEqual(executionApply.changes, []);
  assert.deepEqual(executionApply.preserved, []);
  assert.equal(readJson(executionManifestPath).template.version, 2);
  assert.equal(
    readJson(join(executionDir, '.weave', 'agents', 'super-agent.json')).versions.length,
    1,
  );
});

test('缺少旧模板快照时保留所有差异，只有内容已等于当前模板才允许只更新版本', async (t) => {
  const { dir, create, serve } = harness(t);
  const templatesRoot = dir('no-legacy-templates');
  const { currentAgent } = writeCustomTemplates(templatesRoot, { legacy: false });
  const service = create({ templates: templatesRoot });
  const http = await serve(service);

  // 工程内容与当前模板不同，且没有 v1 快照：无法确认来源，按自定义保留并拒绝升级。
  const customDir = dir('alpha-custom');
  const custom = await newProject(http, customDir, 'alpha', '无快照旧工程');
  const customManifestPath = join(customDir, '.weave', 'project.json');
  const customManifest = readJson(customManifestPath);
  customManifest.template.version = 1;
  writeJson(customManifestPath, customManifest);
  const agentPath = join(customDir, '.weave', 'agents', 'role.json');
  const agentFile = readJson(agentPath);
  agentFile.versions[0].value.systemPrompt = '旧工程自己的提示';
  writeJson(agentPath, agentFile);

  const preview = (
    await http.json<TemplateUpgradePreview>('GET', `projects/${custom.id}/upgrade-preview`)
  ).body;
  assert.equal(preview.state, 'unavailable');
  assert.equal(preview.reason, 'LEGACY_SNAPSHOT_UNAVAILABLE');
  assert.equal(preview.legacyAvailable, false);
  assert.equal(preview.canApply, false);
  assert.equal(preview.outdated, true);
  assert.deepEqual(preview.summary, { upgradeable: 0, custom: 1, current: 1, fields: 1 });
  const role = preview.resources.find((row) => row.kind === 'agent')!;
  assert.equal(role.status, 'custom');
  assert.deepEqual(role.customFields, ['systemPrompt']);
  assert.equal(role.fields[0].status, 'custom');
  assert.equal(role.fields[0].before, '旧工程自己的提示');
  assert.equal(role.fields[0].after, currentAgent.systemPrompt);
  const rejected = await http.json<{ code: string }>(
    'POST',
    `projects/${custom.id}/upgrade`,
    {},
  );
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'TEMPLATE_UPGRADE_UNAVAILABLE');
  assert.equal(readJson(customManifestPath).template.version, 1);
  assert.equal(readJson(agentPath).versions.length, 1);

  // 内容已经等于当前模板，只是版本记录落后：允许仅更新清单版本，不改资源。
  const sameDir = dir('alpha-same');
  const same = await newProject(http, sameDir, 'alpha', '内容已新的旧工程');
  const sameManifestPath = join(sameDir, '.weave', 'project.json');
  const sameManifest = readJson(sameManifestPath);
  sameManifest.template.version = 1;
  writeJson(sameManifestPath, sameManifest);
  const samePreview = (
    await http.json<TemplateUpgradePreview>('GET', `projects/${same.id}/upgrade-preview`)
  ).body;
  assert.equal(samePreview.state, 'upgrade-available');
  assert.equal(samePreview.canApply, true);
  assert.equal(samePreview.legacyAvailable, false);
  assert.deepEqual(samePreview.summary, { upgradeable: 0, custom: 0, current: 2, fields: 0 });
  const sameApply = (
    await http.json<TemplateUpgradeResult>('POST', `projects/${same.id}/upgrade`, {})
  ).body;
  assert.equal(sameApply.applied, true);
  assert.equal(sameApply.manifestUpdated, true);
  assert.deepEqual(sameApply.changes, []);
  assert.equal(readJson(sameManifestPath).template.version, 2);
  assert.equal(readJson(join(sameDir, '.weave', 'agents', 'role.json')).versions.length, 1);
});
