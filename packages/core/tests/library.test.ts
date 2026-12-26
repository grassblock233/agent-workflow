import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import type { AgentDefinition, Graph } from '@weave/core/public';
import type { Client, Model, Reply, Request } from '@weave/llm-api';
import { answer, model } from '../../../tests/fixtures/model';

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

function failure(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw Error('EXPECTED_FAILURE');
}
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave library '));
  // Windows 不允许在 SQLite 句柄关闭前移除临时目录。
  const pending: Service[] = [];
  t.after(async () => {
    for (const service of pending) await service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const createService = (
    options: {
      db?: string;
      stateDir?: string | false;
      key?: string;
      client?: false | ((m: Model) => Client);
      templates?: string | false;
      defaults?: boolean;
    } = {},
  ) => {
    return new Service({
      filename: join(root, options.db ?? 'state.db'),
      ...(options.stateDir === false
        ? {}
        : {
            stateDir:
              options.stateDir && isAbsolute(options.stateDir)
                ? options.stateDir
                : join(root, options.stateDir ?? 'local'),
          }),
      ...(options.templates === false ? {} : { templates: options.templates ?? TEMPLATES }),
      ...(options.defaults === false
        ? {}
        : { defaults: { ...defaults, ...(options.key !== undefined ? { key: options.key } : {}) } }),
      ...(options.client ? { client: options.client } : {}),
    });
  };
  return { root, dir, createService, closeAfter: (service: Service) => pending.push(service) };
}

test('模型配置：批量提交失败时回滚提供商、模型和密钥，重试保留单份资源', async t => {
  const { createService, closeAfter } = setup(t);
  const service = createService();
  closeAfter(service);
  const id = 'sample-gateway';
  const first = { ...defaults.model, providerId: id, id: 'alpha', images: true };
  const save = (maxOutput: number) => service.legacyCommand({
    method: 'POST', name: 'providers', command: 'POST providers', target: 'providers',
    key: 'save-provider-' + maxOutput,
    body: {
      id, value: defaults.provider, key: 'test-provider-key', expectedVersion: 0,
      models: [
        { expectedVersion: 0, value: first },
        { expectedVersion: 0, value: { ...first, id: 'beta', maxOutput } },
      ],
    },
  });
  await assert.rejects(save(first.window), /INVALID_MODEL/);
  assert.equal(service.library.credential(id, defaults.provider), undefined);
  assert.ok(!service.library.catalog().providers.some(p => p.id === id));
  assert.ok(!service.library.catalog().models.some(m => m.value.providerId === id));
  await save(128);
  await save(128);
  const catalog = service.library.catalog();
  assert.equal(catalog.models.filter(m => m.value.providerId === id).length, 2);
  assert.ok(catalog.providers.find(p => p.id === id)?.value.available);
  assert.doesNotMatch(JSON.stringify(catalog), /test-provider-key/);
});
function agentGraph(template: string, label?: string): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{id:'task',label:'任务',default:'验证'}] } },
      {
        id: 'agent',
        type: 'agent',
        ...(label ? { label } : {}),
        config: { template, mode:'normal', followRole:true,inputs:[{id:'task',label:'任务'}] },
      },
      { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id:'in-task',kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
      { id:'out-text',kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
    ],
  };
}
function resourceFile(kind: 'workflow' | 'module', id: string, name: string, value: unknown, version = 1) {
  return {
    format: 'weave.resource/3',
    kind,
    id,
    name,
    version,
    value,
  };
}

test('工程库合并：工程覆盖全局、作用域/版本、引用位置含子图', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService();
  closeAfter(service);
  const info = service.projects.create({ name: '库工程', path: dir('library'), templateId: 'blank' });
  const initial = service.projects.libraryAgents(info.id).agents;
  assert.equal(
    initial.every((row) => row.scope === 'builtin'),
    true,
  );
  assert.equal(
    initial.every((row) => row.builtIn === true),
    true,
  );
  assert.equal(
    initial.every((row) => row.version === 1 && !('versions' in row)),
    true,
  );
  for (const id of [
    'analyst',
    'designer',
    'executor',
    'facilitator',
    'super-agent',
    'reviewer',
    'requirements-reviewer',
  ])
    assert.ok(
      initial.some((row) => row.id === id),
      '缺少内置角色 ' + id,
    );

  const local = service.projects.createAgent(info.id, {
    id: 'local',
    value: {
      name: '本地角色',
      systemPrompt: '本地指令',
      tools: ['read_file'],
      model: 'default',
    },
  });
  service.projects.updateAgent(info.id, 'local', {
    value: { ...local.value, name: '本地角色二' },
    expectedVersion: 1,
  });
  service.projects.createWorkflow(info.id, {
    id: 'direct',
    value: { name: '直接引用', graph: agentGraph('local', '本地节点') },
  });
  const nestedGraph: Graph = {
    nodes: [{ id: 'sub', type: 'module', config: { kind:'composite',graph: agentGraph('local', '子图节点') } }],
    edges: [],
  };
  service.projects.createWorkflow(info.id, {
    id: 'nested',
    value: { name: '子图引用', graph: nestedGraph },
  });
  service.projects.createWorkflow(info.id, {
    id: 'builtin-ref',
    value: { name: '内置引用', graph: agentGraph('reviewer', '内置节点') },
  });

  let agents = service.projects.libraryAgents(info.id).agents;
  const localEntry = agents.find((row) => row.id === 'local')!;
  assert.equal(localEntry.scope, 'project');
  assert.equal(localEntry.name, '本地角色二');
  assert.equal(localEntry.version, 2);
  assert.equal('versions' in localEntry, false);
  assert.equal(localEntry.modelId, 'default');
  assert.deepEqual(
    localEntry.references
      .map((row) => [row.workflowId, row.workflowName, row.nodeId, row.label])
      .sort(),
    [
      ['direct', '直接引用', 'agent', '本地节点'],
      ['nested', '子图引用', 'agent', '子图节点'],
    ],
  );
  const builtinReviewer = agents.find((row) => row.id === 'reviewer')!;
  assert.equal(builtinReviewer.scope, 'builtin');
  assert.deepEqual(builtinReviewer.references, [
    {
      workflowId: 'builtin-ref',
      workflowName: '内置引用',
      nodeId: 'agent',
      label: '内置节点',
    },
  ]);
  assert.deepEqual(service.projects.agentReferences(info.id, 'local'), {
    agentId: 'local',
    references: localEntry.references,
  });
  assert.equal(service.projects.agentReferences(info.id, 'reviewer').references.length, 1);

  // Publish to global, then reference it; copy it into the project and verify attribution moves.
  const published = service.projects.publishAgent(info.id, { agentId: 'local', globalId: 'shared' });
  assert.equal(published.id, 'shared');
  assert.equal(published.version, 1);
  assert.equal('builtIn' in published.value, false);
  agents = service.projects.libraryAgents(info.id).agents;
  const shared = agents.find((row) => row.id === 'shared')!;
  assert.equal(shared.scope, 'global');
  assert.equal('builtIn' in shared, false);
  assert.equal('versions' in shared, false);
  assert.equal(shared.modelId, 'default');
  service.projects.createWorkflow(info.id, {
    id: 'shared-ref',
    value: { name: '共享引用', graph: agentGraph('shared', '共享节点') },
  });
  assert.equal(
    service.projects.libraryAgents(info.id).agents.find((row) => row.id === 'shared')!.references.length,
    1,
  );
  const imported = service.projects.importAgent(info.id, {
    id: 'shared',
    scope: 'global',
    targetId: 'shared',
    name: '共享覆盖',
  });
  assert.equal(imported.version, 1);
  agents = service.projects.libraryAgents(info.id).agents;
  const overrides = agents.filter((row) => row.id === 'shared');
  assert.equal(overrides.length, 2);
  const projectOverride = overrides.find((row) => row.scope === 'project')!;
  const globalEntry = overrides.find((row) => row.scope === 'global')!;
  assert.equal(projectOverride.name, '共享覆盖');
  assert.equal(projectOverride.references.length, 1);
  assert.equal(projectOverride.references[0].workflowId, 'shared-ref');
  assert.deepEqual(globalEntry.references, [], '引用按实际生效来源归工程');
  assert.equal(service.projects.agentReferences(info.id, 'shared').references.length, 1);
});

test('从内置/全局复制角色：当前正文、旧版本拒绝、id/名称冲突与覆盖', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService();
  closeAfter(service);
  const info = service.projects.create({ name: '复制工程', path: dir('import'), templateId: 'blank' });
  const imported = service.projects.importAgent(info.id, { id: 'analyst', scope: 'builtin' });
  assert.equal(imported.id, 'analyst');
  assert.equal(imported.version, 1);
  assert.equal('builtIn' in imported.value, false);
  assert.equal(imported.value.name, '需求主持人');
  const stored = JSON.parse(readFileSync(join(info.path, '.weave/agents/analyst.json'), 'utf8'));
  assert.equal(stored.format, 'weave.resource/3');
  assert.equal(stored.kind, 'agent');
  assert.equal(stored.id, 'analyst');
  assert.equal(stored.name, '需求主持人');
  assert.equal(stored.version, 1);
  assert.equal('versions' in stored, false);
  assert.equal(stored.value.name, '需求主持人');
  let agents = service.projects.libraryAgents(info.id).agents;
  assert.equal(agents.filter((row) => row.id === 'analyst').length, 2);
  assert.equal(agents.find((row) => row.id === 'analyst' && row.scope === 'project')!.scope, 'project');

  // Existing target id conflicts with the current version.
  const updated = service.projects.updateAgent(info.id, 'analyst', {
    value: { ...imported.value, name: '需求主持人二' },
    expectedVersion: 1,
  });
  assert.equal(updated.version, 2);
  const exists = failure(() => service.projects.importAgent(info.id, { id: 'analyst', scope: 'builtin' }));
  assert.match(exists.message, /AGENT_EXISTS/);
  assert.equal((exists as Error & { currentVersion?: number }).currentVersion, 2);

  // targetId override avoids the id conflict.
  const designer = service.projects.importAgent(info.id, {
    id: 'designer',
    scope: 'builtin',
    targetId: 'designer2',
  });
  assert.equal(designer.id, 'designer2');
  assert.equal(designer.value.name, '设计规格编写者');

  const facilitator = agents.find((row) => row.id === 'facilitator')!;
  service.projects.createAgent(info.id, {
    id: 'holder',
    value: { name: facilitator.name, systemPrompt: '占位' },
  });
  const nameConflict = failure(() =>
    service.projects.importAgent(info.id, {
      id: 'facilitator',
      scope: 'builtin',
      targetId: 'facilitator2',
    }),
  );
  assert.match(nameConflict.message, /NAME_CONFLICT/);
  const renamed = service.projects.importAgent(info.id, {
    id: 'facilitator',
    scope: 'builtin',
    targetId: 'facilitator2',
    name: '新引导者',
  });
  assert.equal(renamed.value.name, '新引导者');

  // Publishing and copying always use the current definition; old version selectors are rejected.
  const source = service.projects.createAgent(info.id, {
    id: 'pub-source',
    value: { name: '发布源', systemPrompt: '第一版', tools: ['read_file'] },
  });
  service.projects.updateAgent(info.id, 'pub-source', {
    value: { ...source.value, name: '发布源二', systemPrompt: '第二版' },
    expectedVersion: 1,
  });
  const publishedSource = service.projects.publishAgent(info.id, {
    agentId: 'pub-source',
    globalId: 'gversion',
  });
  assert.equal(publishedSource.version, 1);
  assert.equal(publishedSource.value.name, '发布源二');
  assert.match(
    failure(() =>
      service.projects.publishAgent(info.id, {
        agentId: 'pub-source',
        version: 1,
        globalId: 'gversion-old',
      } as never),
    ).message,
    /INVALID_VERSION/,
  );
  assert.equal(service.db.resource('agent-templates', 'gversion-old'), undefined);
  const v1 = service.projects.importAgent(info.id, {
    id: 'gversion',
    scope: 'global',
    targetId: 'gv1',
    name: '版本一',
  });
  assert.equal(v1.value.name, '版本一');
  assert.equal(v1.value.systemPrompt, '第二版');
  assert.equal('builtIn' in v1.value, false);
  assert.match(
    failure(() =>
      service.projects.importAgent(info.id, {
        id: 'gversion',
        scope: 'global',
        version: 1,
        targetId: 'gv2',
        name: '版本二',
      } as never),
    ).message,
    /INVALID_VERSION/,
  );

  assert.match(
    failure(() => service.projects.importAgent(info.id, { id: 'ghost', scope: 'global' })).message,
    /RESOURCE_NOT_FOUND/,
  );
  assert.match(
    failure(() => service.projects.importAgent(info.id, { id: 'analyst', scope: 'global' })).message,
    /RESOURCE_NOT_FOUND/,
  );
});

test('发布角色到全局：覆盖当前正文、内置只读、并发校验与凭据拒绝', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService({ key: 'fixture-key' });
  closeAfter(service);
  const info = service.projects.create({ name: '发布工程', path: dir('publish'), templateId: 'blank' });
  const first = service.projects.createAgent(info.id, {
    id: 'pub',
    value: {
      name: '发布角色',
      systemPrompt: '第一版',
      tools: ['read_file'],
      builtIn: true,
    } as unknown as AgentDefinition,
  });
  assert.equal((service.projects.agent(info.id, 'pub').value as { builtIn?: unknown }).builtIn, true);
  const defaultGlobal = service.projects.publishAgent(info.id, { agentId: 'pub' });
  assert.equal(defaultGlobal.id, 'pub');
  assert.equal(defaultGlobal.version, 1);
  assert.equal('builtIn' in defaultGlobal.value, false);
  const dbRow = service.db.resource<AgentDefinition>('agent-templates', 'pub');
  assert.equal(dbRow?.version, 1);
  assert.equal((dbRow!.value as { builtIn?: unknown }).builtIn, undefined);

  const global = service.projects.publishAgent(info.id, { agentId: 'pub', globalId: 'global-pub' });
  assert.equal(global.id, 'global-pub');
  assert.equal(global.version, 1);
  assert.equal(global.value.name, '发布角色');
  let agents = service.projects.libraryAgents(info.id).agents;
  const globalEntry = agents.find((row) => row.id === 'global-pub')!;
  assert.equal(globalEntry.scope, 'global');
  assert.equal(globalEntry.version, 1);
  assert.equal('versions' in globalEntry, false);
  assert.equal('builtIn' in globalEntry, false);

  const second = service.projects.updateAgent(info.id, 'pub', {
    value: { ...first.value, name: '发布角色二', systemPrompt: '第二版' },
    expectedVersion: 1,
  });
  assert.equal(second.version, 2);
  const exists = failure(() =>
    service.projects.publishAgent(info.id, { agentId: 'pub', globalId: 'global-pub' }),
  );
  assert.match(exists.message, /^GLOBAL_EXISTS /);
  assert.ok(exists.message.includes('发布角色'));
  assert.equal((exists as Error & { currentVersion?: number }).currentVersion, 1);
  const conflict = failure(() =>
    service.projects.publishAgent(info.id, {
      agentId: 'pub',
      globalId: 'global-pub',
      expectedVersion: 0,
    }),
  );
  assert.match(conflict.message, /VERSION_CONFLICT/);
  assert.equal((conflict as Error & { currentVersion?: number }).currentVersion, 1);
  assert.match(
    failure(() =>
      service.projects.publishAgent(info.id, {
        agentId: 'pub',
        version: 2,
        globalId: 'global-pub',
        expectedVersion: 1,
      } as never),
    ).message,
    /INVALID_VERSION/,
  );
  const v2 = service.projects.publishAgent(info.id, {
    agentId: 'pub',
    globalId: 'global-pub',
    expectedVersion: 1,
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.value.name, '发布角色二');
  assert.equal('builtIn' in v2.value, false);
  const v3 = service.projects.publishAgent(info.id, {
    agentId: 'pub',
    globalId: 'global-pub',
    expectedVersion: 2,
    name: '全局新名',
  });
  assert.equal(v3.version, 3);
  assert.equal(v3.value.name, '全局新名');
  agents = service.projects.libraryAgents(info.id).agents;
  const listed = agents.find((row) => row.id === 'global-pub')!;
  assert.equal(listed.version, 3);
  assert.equal('versions' in listed, false);
  assert.equal(listed.name, '全局新名');

  // Built-in targets stay read-only, whether the id is the default or explicit.
  service.projects.createAgent(info.id, {
    id: 'analyst',
    value: { name: '副本主持', systemPrompt: '副本' },
  });
  assert.match(
    failure(() => service.projects.publishAgent(info.id, { agentId: 'analyst' })).message,
    /BUILTIN_READ_ONLY/,
  );
  assert.match(
    failure(() => service.projects.publishAgent(info.id, { agentId: 'analyst', globalId: 'analyst' }))
      .message,
    /BUILTIN_READ_ONLY/,
  );

  service.projects.createAgent(info.id, {
    id: 'leaky',
    value: { name: '泄露角色', systemPrompt: '含凭据 fixture-key 的内容' },
  });
  assert.match(
    failure(() => service.projects.publishAgent(info.id, { agentId: 'leaky', globalId: 'leaky-global' }))
      .message,
    /CREDENTIAL_IN_RESOURCE/,
  );
  assert.equal(service.db.resource('agent-templates', 'leaky-global'), undefined);
  assert.match(
    failure(() => service.projects.publishAgent(info.id, { agentId: 'missing-source' })).message,
    /RESOURCE_NOT_FOUND/,
  );
});

test('角色引用查询与删除替换：拒绝被引用、替换为工程角色并重写子图', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService();
  closeAfter(service);
  const info = service.projects.create({ name: '删除工程', path: dir('remove'), templateId: 'blank' });
  service.projects.createAgent(info.id, {
    id: 'target',
    value: { name: '目标角色', systemPrompt: '目标', tools: ['read_file'] },
  });
  const replacement = service.projects.createAgent(info.id, {
    id: 'replacement',
    value: { name: '替换角色', systemPrompt: '替换', tools: ['read_file'] },
  });
  service.projects.updateAgent(info.id, 'replacement', {
    value: { ...replacement.value, name: '替换角色二' },
    expectedVersion: 1,
  });
  service.projects.createWorkflow(info.id, {
    id: 'wf-direct',
    value: { name: '直接工作流', graph: agentGraph('target', '直接节点') },
  });
  const nested: Graph = {
    nodes: [{ id: 'sub', type: 'module', config: { kind:'composite',graph: agentGraph('target') } }],
    edges: [],
  };
  service.projects.createWorkflow(info.id, {
    id: 'wf-sub',
    value: { name: '子图工作流', graph: nested },
  });
  const references = service.projects.agentReferences(info.id, 'target').references;
  assert.deepEqual(references.map((row) => [row.workflowId, row.nodeId]).sort(), [
    ['wf-direct', 'agent'],
    ['wf-sub', 'agent'],
  ]);

  const blocked = failure(() => service.projects.removeAgent(info.id, 'target'));
  assert.match(blocked.message, /^AGENT_REFERENCED /);
  assert.ok(blocked.message.includes('wf-direct:agent'));
  assert.ok(blocked.message.includes('wf-sub:agent'));
  assert.equal(service.projects.agent(info.id, 'target').version, 1);
  assert.equal(service.projects.workflow(info.id, 'wf-direct').version, 1);

  assert.match(
    failure(() =>
      service.projects.removeAgent(info.id, 'target', {
        expectedVersion: 9,
        replacementId: 'replacement',
      }),
    ).message,
    /VERSION_CONFLICT/,
  );
  assert.match(
    failure(() => service.projects.removeAgent(info.id, 'target', { replacementId: 'ghost' })).message,
    /RESOURCE_NOT_FOUND/,
  );
  assert.match(
    failure(() => service.projects.removeAgent(info.id, 'target', { replacementId: 'target' })).message,
    /INVALID_REPLACEMENT/,
  );

  const removed = service.projects.removeAgent(info.id, 'target', {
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
  assert.match(failure(() => service.projects.agent(info.id, 'target')).message, /RESOURCE_NOT_FOUND/);
  const direct = service.projects.workflow(info.id, 'wf-direct');
  assert.equal(direct.version, 2);
  assert.equal(direct.value.graph.nodes.find(node=>node.id==='agent')!.config.template,'replacement');
  assert.equal(direct.value.graph.nodes.find((node) => node.id === 'agent')!.label, '直接节点');
  const subgraph = service.projects.workflow(info.id, 'wf-sub');
  assert.equal(subgraph.version, 2);
  const inner = (
    subgraph.value.graph.nodes.find((node) => node.id === 'sub')!.config.graph as Graph
  ).nodes.find((node) => node.id === 'agent')!;
  assert.equal(inner.config.template,'replacement');
  assert.deepEqual(
    service.projects
      .agentReferences(info.id, 'replacement')
      .references.map((row) => row.workflowId)
      .sort(),
    ['wf-direct', 'wf-sub'],
  );
  assert.match(
    failure(() => service.projects.agentReferences(info.id, 'target')).message,
    /RESOURCE_NOT_FOUND/,
  );

  const lone = service.projects.createAgent(info.id, {
    id: 'lone',
    value: { name: '独立角色', systemPrompt: '独立' },
  });
  assert.equal(lone.version, 1);
  assert.deepEqual(service.projects.removeAgent(info.id, 'lone'), {
    id: 'lone',
    deleted: true,
    workflows: [],
  });
  assert.match(failure(() => service.projects.agent(info.id, 'lone')).message, /RESOURCE_NOT_FOUND/);
});

test('删除角色替换为全局或内置角色时节点引用不带版本', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService();
  closeAfter(service);
  const info = service.projects.create({
    name: '全局替换',
    path: dir('replace-global'),
    templateId: 'blank',
  });
  service.projects.createAgent(info.id, {
    id: 'target-g',
    value: { name: '目标全局', systemPrompt: '目标' },
  });
  service.projects.createWorkflow(info.id, {
    id: 'wf-g',
    value: { name: '全局替换流程', graph: agentGraph('target-g') },
  });
  const removed = service.projects.removeAgent(info.id, 'target-g', { replacementId: 'reviewer' });
  assert.deepEqual(removed.workflows, [{ id: 'wf-g', version: 2 }]);
  const workflow = service.projects.workflow(info.id, 'wf-g');
  const node = workflow.value.graph.nodes.find((entry) => entry.id === 'agent')!;
  assert.equal(node.config.template, 'reviewer');
  assert.equal('version' in node.config, false);

  service.projects.createAgent(info.id, {
    id: 'g-src',
    value: { name: '全局源角色', systemPrompt: '全局源' },
  });
  service.projects.publishAgent(info.id, { agentId: 'g-src', globalId: 'global-replacement' });
  service.projects.createAgent(info.id, {
    id: 'target-g2',
    value: { name: '目标全局二', systemPrompt: '目标二' },
  });
  service.projects.createWorkflow(info.id, {
    id: 'wf-g2',
    value: { name: '自定义全局替换', graph: agentGraph('target-g2') },
  });
  const removed2 = service.projects.removeAgent(info.id, 'target-g2', {
    replacementId: 'global-replacement',
  });
  assert.deepEqual(removed2.workflows, [{ id: 'wf-g2', version: 2 }]);
  const node2 = service.projects
    .workflow(info.id, 'wf-g2')
    .value.graph.nodes.find((entry) => entry.id === 'agent')!;
  assert.equal(node2.config.template, 'global-replacement');
  assert.equal('version' in node2.config, false);
});

test('模块库：内置模块、工程模块覆盖与引用位置', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService();
  closeAfter(service);
  const projectPath = dir('modules');
  const info = service.projects.create({
    name: '模块工程',
    path: projectPath,
    templateId: 'software-development',
  });
  let modules = service.projects.libraryModules(info.id).modules;
  assert.deepEqual(
    modules.map((row) => row.id),
    [
      'requirement-analysis',
      'group-chat',
      'review-panel',
      'task-execution',
    ],
  );
  for (const row of modules) {
    assert.equal(row.scope, 'builtin');
    assert.equal(row.version, 1);
    assert.ok(row.name);
  }
  const byId = (id: string) => modules.find((row) => row.id === id)!;
  assert.equal(byId('review-panel').expandable,false);
  assert.equal(byId('requirement-analysis').name, '需求分析');
  assert.equal(byId('requirement-analysis').expandable,true);
  assert.deepEqual(byId('requirement-analysis').outputs,{requirement:'String',design:'String'});
  assert.deepEqual(byId('requirement-analysis').definition?.graph?.nodes.map(n=>n.id),['in','chat','designer','out']);
  assert.deepEqual(byId('requirement-analysis').references,[]);
  assert.deepEqual(byId('task-execution').references, []);
  assert.equal(byId('task-execution').definition?.graph?.nodes.find(n=>n.id==='lead')?.config.mode,'supervisor');
  assert.deepEqual(byId('review-panel').references, []);

  const modulesDir = join(projectPath, '.weave/modules');
  mkdirSync(modulesDir, { recursive: true });
  writeFileSync(
    join(modulesDir, 'requirement-analysis.json'),
    JSON.stringify(
      resourceFile(
        'module',
        'requirement-analysis',
        '工程需求模块',
        { name: '工程需求模块', description: '工程覆盖' },
        2,
      ),
      null,
      2,
    ),
  );
  writeFileSync(
    join(modulesDir, 'custom.json'),
    JSON.stringify(
      resourceFile('module', 'custom', '自定义模块', { name: '自定义模块', description: '工程模块' }, 1),
      null,
      2,
    ),
  );
  const workflowsDir = join(projectPath, '.weave/workflows');
  writeFileSync(
    join(workflowsDir, 'custom-flow.json'),
    JSON.stringify(
      resourceFile(
        'workflow',
        'custom-flow',
        '自定义流程',
        {
          name: '自定义流程',
          graph: {
            nodes: [{ id: 'm', type: 'module', config: { name: 'custom' } }],
            edges: [],
          },
        },
        1,
      ),
      null,
      2,
    ),
  );
  modules = service.projects.libraryModules(info.id).modules;
  const overridden = modules.filter((row) => row.id === 'requirement-analysis');
  assert.equal(overridden.length, 2);
  const projectModule = overridden.find((row) => row.scope === 'project')!;
  const builtinModule = overridden.find((row) => row.scope === 'builtin')!;
  assert.equal(projectModule.name, '工程需求模块');
  assert.equal(projectModule.version, 2);
  assert.equal(projectModule.references.length, 0,'组合实例不反查同名工程模块');
  assert.equal(builtinModule.name, '需求分析');
  assert.deepEqual(builtinModule.references, [], '模块引用按实际生效来源归工程');
  const custom = modules.find((row) => row.id === 'custom')!;
  assert.equal(custom.scope, 'project');
  assert.equal(custom.name, '自定义模块');
  assert.equal(custom.version, 1);
  assert.deepEqual(custom.references, [
    {
      workflowId: 'custom-flow',
      workflowName: '自定义流程',
      nodeId: 'm',
    },
  ]);
  assert.equal(
    modules.some((row) => row.id === 'design-spec' && row.scope === 'builtin'),
    false,
  );
});

test('缺失依赖修复：补模型/凭据/模块后 missing 清空', async (t) => {
  const { root, dir, createService, closeAfter } = setup(t);
  const projectPath = dir('missing-model');
  const noModel = createService({ defaults: false, db: 'nomodel.db', stateDir: 'nomodel-local' });
  const noModelInfo = noModel.projects.create({
    name: '缺模型',
    path: projectPath,
    templateId: 'requirement-analysis',
  });
  assert.ok(
    noModelInfo.missing.some((row) => row.kind === 'model' && row.id === 'default'),
    JSON.stringify(noModelInfo.missing),
  );
  await noModel.close();
  const withModel = createService({ db: 'nomodel.db', stateDir: 'nomodel-local', key: 'fix-key' });
  closeAfter(withModel);
  const repaired = withModel.projects.open({ path: projectPath });
  assert.deepEqual(repaired.missing, []);

  const credentialPath = dir('missing-credential');
  const noCredential = createService({ db: 'nocred.db', stateDir: 'nocred-local' });
  const noCredentialInfo = noCredential.projects.create({
    name: '缺凭据',
    path: credentialPath,
    templateId: 'requirement-analysis',
  });
  assert.deepEqual(
    noCredentialInfo.missing.map((row) => [row.kind, row.id]),
    [['credential', 'default']],
  );
  noCredential.library.setCredential(
    'default',
    noCredential.library.current('providers', 'default').version,
    'fix-key',
  );
  assert.deepEqual(noCredential.projects.info(noCredentialInfo.id).missing, []);
  await noCredential.close();

  const modulePath = dir('missing-module');
  const withTemplates = createService({ db: 'modules.db', stateDir: 'modules-local', key: 'fix-key' });
  const moduleInfo = withTemplates.projects.create({
    name: '缺模块',
    path: modulePath,
    templateId: 'software-development',
  });
  assert.deepEqual(moduleInfo.missing, []);
  await withTemplates.close();
  const noTemplates = createService({
    db: 'modules.db',
    stateDir: 'modules-local',
    key: 'fix-key',
    templates: false,
  });
  const missingModules = noTemplates.projects.open({ path: modulePath }).missing;
  const moduleIds = missingModules
    .filter((row) => row.kind === 'module')
    .map((row) => row.id)
    .sort();
  assert.deepEqual(moduleIds, [], '内联组合不依赖同名模板');
  await noTemplates.close();
  const restored = createService({ db: 'modules.db', stateDir: 'modules-local', key: 'fix-key' });
  closeAfter(restored);
  assert.deepEqual(restored.projects.open({ path: modulePath }).missing, []);
  assert.equal(root.length > 0, true);
});

test('缺失角色可修复：缺失时仍可保存，复制角色后校验通过', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService({ key: 'fixture-key' });
  closeAfter(service);
  const info = service.projects.create({ name: '缺角色', path: dir('missing-agent'), templateId: 'blank' });
  service.projects.createAgent(info.id, {
    id: 'temp',
    value: { name: '临时角色', systemPrompt: '临时', tools: ['read_file'] },
  });
  const workflow = service.projects.createWorkflow(info.id, {
    id: 'wf',
    value: { name: '引用流程', graph: agentGraph('temp') },
  });
  // Simulate a missing role (e.g. an older copy or a hard delete of the resource file).
  service.projects.deleteAgent(info.id, 'temp', 1);
  let infoNow = service.projects.info(info.id);
  assert.ok(infoNow.missing.some((row) => row.kind === 'agent' && row.id === 'temp'));
  // Editing must not be blocked while the dependency is missing.
  const edited = service.projects.updateWorkflow(info.id, 'wf', {
    value: { ...workflow.value, name: '缺失时仍可编辑' },
    expectedVersion: 1,
  });
  assert.equal(edited.version, 2);
  assert.equal(service.projects.update(info.id, { name: '缺失时仍可保存' }).name, '缺失时仍可保存');
  assert.match(
    failure(() => service.validateProject(info.id, edited.value.graph)).message,
    /RESOURCE_NOT_FOUND|MISSING_AGENT|VERSION_UNAVAILABLE/,
  );
  // Copy a built-in role under the missing id to repair the reference.
  service.projects.importAgent(info.id, {
    id: 'reviewer',
    scope: 'builtin',
    targetId: 'temp',
  });
  infoNow = service.projects.info(info.id);
  assert.deepEqual(infoNow.missing, []);
  assert.deepEqual(service.validateProject(info.id, edited.value.graph), { valid: true });
});

test('模型 tools:false 且角色需要工具：missing 标记且校验定位到节点，修复后清空', async (t) => {
  const { dir, createService, closeAfter } = setup(t);
  const service = createService({ key: 'fixture-key' });
  closeAfter(service);
  service.library.publish(
    'models',
    { ...defaults.model, id: 'notools', name: '无工具模型', tools: false },
    'notools',
  );
  const info = service.projects.create({ name: '工具能力', path: dir('tools'), templateId: 'blank' });
  const role = service.projects.createAgent(info.id, {
    id: 'role',
    value: { name: '工具角色', systemPrompt: '工具', tools: ['read_file'], model: 'default' },
  });
  const workflow = service.projects.createWorkflow(info.id, {
    id: 'tools-wf',
    value: { name: '工具流程', graph: agentGraph('role') },
  });
  service.projects.updateAgent(info.id, 'role', {
    value: { ...role.value, model: 'notools' },
    expectedVersion: 1,
  });
  let infoNow = service.projects.info(info.id);
  assert.ok(
    infoNow.missing.some(
      (row) =>
        row.kind === 'model' && row.id === 'notools' && row.reason.includes('MODEL_TOOLS_UNSUPPORTED'),
    ),
    JSON.stringify(infoNow.missing),
  );
  const error = failure(() => service.validateProject(info.id, workflow.value.graph));
  assert.match(error.message, /TOOLS_NOT_SUPPORTED/);
  assert.match(error.message, /agent/);
  // The workflow can still be edited while the capability is missing.
  const edited = service.projects.updateWorkflow(info.id, 'tools-wf', {
    value: { ...workflow.value, name: '能力缺失时仍可编辑' },
    expectedVersion: 1,
  });
  assert.equal(edited.version, 2);
  const currentModel = service.library.current('models', 'notools');
  service.library.publish(
    'models',
    { ...currentModel.value, tools: true },
    'notools',
    currentModel.version,
  );
  infoNow = service.projects.info(info.id);
  assert.deepEqual(infoNow.missing, []);
  assert.deepEqual(service.validateProject(info.id, edited.value.graph), { valid: true });
});

test('供应商连接测试：成功、缺凭据、失败分类与响应不含密钥', async (t) => {
  const { createService, closeAfter } = setup(t);
  const requests: Request[] = [];
  const successClient = (m: Model): Client => ({
    model: m,
    complete: async (request) => {
      requests.push(request);
      return answer('pong');
    },
    stream: async () => answer(''),
  });
  const service = createService({
    client: successClient,
    stateDir: false,
    key: 'super-secret-key-123',
  });
  closeAfter(service);
  const ok = await service.testProvider('default', { modelId: 'default' });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, undefined);
  assert.equal(ok.message, '连接成功');
  assert.equal(ok.requestSent, true);
  assert.equal(typeof ok.durationMs, 'number');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].messages, [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }]);
  assert.equal(requests[0].maxOutput, 128);
  assert.equal(requests[0].tools, undefined);
  let serialized = JSON.stringify(ok);
  assert.equal(serialized.includes('super-secret-key-123'), false);
  assert.equal(serialized.includes('fixture-key'), false);

  // No client fixture and no saved key: report without throwing or sending.
  const missingService = createService({ client: false, stateDir: false });
  const missing = await missingService.testProvider('default', { modelId: 'default' });
  assert.deepEqual(
    { ok: missing.ok, code: missing.code, requestSent: missing.requestSent },
    { ok: false, code: 'MISSING_CREDENTIAL', requestSent: false },
  );
  assert.equal(missing.message, '缺少凭据');
  await missingService.close();

  const failed = (code: string): Reply => ({ status: 'failed', code, text: '', blocks: [] });
  const cases: [string, Reply | Error, string][] = [
    ['HTTP_401', failed('HTTP_401'), 'AUTH_FAILED'],
    ['status 403', Object.assign(Error('forbidden'), { status: 403 }), 'AUTH_FAILED'],
    ['HTTP_404', failed('HTTP_404'), 'MODEL_OR_ADDRESS_NOT_FOUND'],
    ['REQUEST_FAILED', failed('REQUEST_FAILED'), 'ADDRESS_UNREACHABLE'],
    ['TIMEOUT', failed('TIMEOUT'), 'ADDRESS_UNREACHABLE'],
    ['DISCONNECTED', failed('DISCONNECTED'), 'ADDRESS_UNREACHABLE'],
    ['connection error', Error('connect ECONNREFUSED 127.0.0.1'), 'ADDRESS_UNREACHABLE'],
    ['thrown REQUEST_FAILED', Error('REQUEST_FAILED'), 'ADDRESS_UNREACHABLE'],
    ['CONTEXT_LENGTH_EXCEEDED', failed('CONTEXT_LENGTH_EXCEEDED'), 'CAPABILITY_MISMATCH'],
    ['thrown TOOLS_NOT_SUPPORTED', Error('TOOLS_NOT_SUPPORTED'), 'CAPABILITY_MISMATCH'],
    ['TOOLS_NOT_SUPPORTED', failed('TOOLS_NOT_SUPPORTED'), 'CAPABILITY_MISMATCH'],
    ['HTTP_500', failed('HTTP_500'), 'PROVIDER_ERROR'],
    ['unknown error', Error('boom'), 'PROVIDER_ERROR'],
  ];
  for (const [label, outcome, expected] of cases) {
    const failing = createService({
      stateDir: false,
      key: 'super-secret-key-123',
      client: (m) => ({
        model: m,
        complete: async () => {
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
        stream: async () => {
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
      }),
    });
    const result = await failing.testProvider('default', { modelId: 'default' });
    assert.equal(result.ok, false, label);
    assert.equal(result.code, expected, label);
    assert.equal(result.requestSent, true, label);
    assert.equal(typeof result.durationMs, 'number', label);
    assert.equal(JSON.stringify(result).includes('super-secret-key'), false, label);
    await failing.close();
  }

  const providerError = await service
    .testProvider('missing-provider', { modelId: 'default' })
    .catch((error) => error);
  assert.match(providerError.message, /RESOURCE_NOT_FOUND/);
  const modelError = await service.testProvider('default', { modelId: 'missing' }).catch((error) => error);
  assert.match(modelError.message, /MODEL_NOT_FOUND/);
  assert.equal(modelError.status, 400);
  const invalidBody = await service
    .testProvider('default', {
      model: { ...defaults.model, providerId: 'other' },
    })
    .catch((error) => error);
  assert.match(invalidBody.message, /INVALID_MODEL/);
  assert.equal(invalidBody.status, 400);
  const noModel = await service.testProvider('default', {}).catch((error) => error);
  assert.match(noModel.message, /INVALID_MODEL/);
  assert.equal(noModel.status, 400);

  const inlineRequests: Request[] = [];
  const inlineService = createService({
    stateDir: false,
    key: 'super-secret-key-123',
    client: (m) => ({
      model: m,
      complete: async (request) => {
        inlineRequests.push(request);
        return answer('pong');
      },
      stream: async () => answer(''),
    }),
  });
  const inline = await inlineService.testProvider('default', {
    model: { ...defaults.model, id: 'inline-model', name: '内联模型' },
  });
  assert.equal(inline.ok, true);
  assert.equal(inlineRequests.length, 1);
  await inlineService.close();
});

test('重启刷新内置工作流模板，保留同 ID 的个人定义，未变化时不重复写入', t => {
  const { createService, closeAfter } = setup(t);
  const seed = createService({ templates: false });
  const graph = agentGraph('designer');
  seed.db.publish('workflows', 'requirement-analysis', 0, { name: '旧模板', builtIn: true, graph });
  seed.db.publish('workflows', 'group-chat', 0, { name: '个人工作流', graph });
  seed.close();
  const service = createService();
  assert.equal(service.library.current('workflows', 'requirement-analysis').value.name, '需求分析');
  assert.equal(service.library.current('workflows', 'group-chat').value.name, '个人工作流');
  service.close();
  const restart = createService();
  closeAfter(restart);
  assert.equal(restart.library.current('workflows', 'requirement-analysis').version, 2);
});

test('重启刷新内置编排器并撤下内置汇总者，保留同名用户角色', async t => {
  const { createService, closeAfter } = setup(t);
  for (const builtIn of [true, false]) {
    const db = 'roles-' + builtIn;
    const before = createService({ db, templates: false });
    for (const id of ['super-agent', 'integrator'])
      before.db.publish('agent-templates', id, 0, { name: id, systemPrompt: '原文', builtIn });
    await before.close();
    const after = createService({ db });
    closeAfter(after);
    const role = after.db.resource<AgentDefinition>('agent-templates', 'super-agent')!;
    assert.equal(after.db.resource('agent-templates', 'integrator')?.deleted, builtIn);
    if (builtIn) assert.ok(!role.value.tools?.includes('write_file'));
    else assert.equal(role.value.systemPrompt, '原文');
  }
});
