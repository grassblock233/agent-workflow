import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import type { Graph } from '@weave/core/public';
import type { Model } from '@weave/llm-api';
import { answer, call, scripted } from '../fixtures/model';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));
const defaults = {
  provider: { name: 'fixture', baseURL: 'https://api.deepseek.com', protocol: 'chat' as const },
  model: { name: 'fixture', providerId: 'default', id: 'default', window: 128000, maxOutput: 8000 },
};
function harness(t: TestContext, options: { client?: boolean; key?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave workbench '));
  const transport = scripted();
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const create = (overrides: { client?: boolean; key?: string } = options) =>
    new Service({
      filename: join(root, 'state.db'),
      stateDir: join(root, 'local'),
      templates: TEMPLATES,
      defaults: { ...defaults, ...(overrides.key !== undefined ? { key: overrides.key } : {}) },
      ...(overrides.client
        ? { client: (model: Model) => ({ ...transport.client, model }) }
        : {}),
    });
  let service = create();
  t.after(async () => {
    try {
      await service.close();
    } catch {
      // A test may already have closed the active service.
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    dir,
    transport,
    get service() {
      return service;
    },
    use(next: Service) {
      service = next;
    },
  };
}
function askGraph(): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: [] } },
      { id: 'ask', type: 'question', config: { question: '继续吗？', type: 'text', title: '请确认' } },
      { id: 'end', type: 'end', config: { inputs: [{id:'answer',label:'回答'}] } },
    ],
    edges: [
      { id: 'e65', kind: 'control', from: 'start', to: 'ask' },
      { id: 'e66', kind: 'data', from: ['ask', 'answer'], to: ['end', 'answer'] },
    ],
  };
}
function agentGraph(): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
      { id: 'worker', type: 'agent', config: { mode:'normal',inputs:[{id:'task',label:'任务'}], template: 'assistant' } },
      { id: 'end', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e78', kind: 'data', from: ['start', 'task'], to: ['worker', 'task'] },
      { id: 'e79', kind: 'data', from: ['worker', 'text'], to: ['end', 'text'] },
    ],
  };
}
test('资源只保存当前定义，读取旧版本与选择旧实现被拒绝', async (t) => {
  const h = harness(t);
  const project = h.service.projects.create({
    name: '资源工程',
    path: h.dir('resource-project'),
    templateId: 'blank',
  });
  emptyRepository(project.path);
  const first = h.service.projects.workflow(project.id, 'main');
  const second = h.service.projects.updateWorkflow(project.id, 'main', {
    expectedVersion: first.version,
    value: { name: '主流程', graph: askGraph() },
  });
  const third = h.service.projects.updateWorkflow(project.id, 'main', {
    expectedVersion: second.version,
    value: { name: '主流程', graph: askGraph() },
  });
  assert.equal(third.version, 3);
  const raw = JSON.parse(readFileSync(join(h.dir('resource-project'), '.weave', 'workflows', 'main.json'), 'utf8')) as Record<string, unknown>;
  assert.equal('versions' in raw, false);
  assert.equal(raw.version, 3);
  assert.equal(raw.format, 'weave.resource/3');
  const manifest = JSON.parse(readFileSync(join(h.dir('resource-project'), '.weave', 'project.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest.format, 'weave.project/3');
  assert.equal('version' in ((manifest.template as Record<string, unknown>) ?? {}), false);

  assert.throws(
    () => (h.service.projects as unknown as { module(id: string, name: string, version: number): unknown }).module(project.id, 'missing', 1),
    /INVALID_VERSION|RESOURCE_NOT_FOUND/,
  );
  await assert.rejects(
    () => h.service.startProject(project.id, { workflowId: 'main', version: 1, inputs: {} } as never),
    /INVALID_VERSION/,
  );
  assert.equal('rerunFrom' in h.service, false);
  assert.equal('templateUpgradePreview' in h.service, false);

  // 旧格式资源样本报告不支持并保留原件，不自动创建同名空资源。
  const legacyDir = h.dir('legacy-project');
  h.service.projects.create({ name: '旧格式', path: legacyDir, templateId: 'blank' });
  const legacyFile = join(legacyDir, '.weave', 'workflows', 'main.json');
  const legacyRaw = JSON.stringify({
    format: 'weave.resource/1',
    kind: 'workflow',
    id: 'main',
    name: '旧',
    versions: [{ version: 1, createdAt: new Date().toISOString(), value: { name: '旧', graph: askGraph() } }],
  });
  writeFileSync(legacyFile, legacyRaw);
  const legacyProjectId = JSON.parse(readFileSync(join(legacyDir, '.weave', 'project.json'), 'utf8')).id as string;
  assert.throws(() => h.service.projects.workflows(legacyProjectId), /RESOURCE_FORMAT_UNSUPPORTED/);
  assert.equal(readFileSync(legacyFile, 'utf8'), legacyRaw);

  await h.service.close();
});

test('同一工作流已有活动根运行时重复启动返回原运行', async (t) => {
  const h = harness(t);
  const project = h.service.projects.create({
    name: '并行工程',
    path: h.dir('active-project'),
    templateId: 'blank',
  });
  emptyRepository(project.path);
  h.service.projects.createWorkflow(project.id, { id: 'ask-flow', value: { name: '等待流程', graph: askGraph() } });
  const first = await h.service.startProject(project.id, { workflowId: 'ask-flow' });
  await h.service.idle();
  for(const inputs of [{},null,[]]){
    const request={workflowId:'ask-flow',inputs};
    await assert.rejects(h.service.startProject(project.id,request),/INVALID_RUN_INPUTS/);
    await assert.rejects(h.service.start({...request,workspaceId:project.id}),/INVALID_RUN_INPUTS/);
  }
  const second = await h.service.startProject(project.id, { workflowId: 'ask-flow' });
  assert.equal(second.runId, first.runId);
  const view = h.service.projectRunView(project.id, first.runId);
  assert.equal(view.status, 'waiting');
  assert.deepEqual(view.actions, ['pause', 'cancel']);
  const pending = view.interactions.find((item) => item.status === 'Pending')!;
  h.service.answer(pending.id, pending.revision, {
    [pending.questions[0].id]: { selected: [], text: '继续' },
  });
  await h.service.idle();
  assert.equal(h.service.snapshot(first.runId).status, 'completed');
  await h.service.close();
});

test('终态运行归档释放私有材料，历史只读且不能再保存为模块', async (t) => {
  const h = harness(t);
  await h.service.close();
  const archiveTransport = scripted(answer('完成'));
  h.use(
    new Service({
      filename: join(h.root, 'archive.db'),
      stateDir: join(h.root, 'archive-state'),
      templates: TEMPLATES,
      defaults: { ...defaults, key: 'key' },
      client: (model: Model) => ({ ...archiveTransport.client, model }),
    }),
  );
  const project = h.service.projects.create({
    name: '归档工程',
    path: h.dir('archive-project'),
    templateId: 'blank',
  });
  emptyRepository(project.path);
  h.service.projects.createAgent(project.id, {
    id: 'assistant',
    value: { name: '助手', systemPrompt: '只输出结果。', tools: [] },
  });
  h.service.projects.createWorkflow(project.id, { id: 'agent-flow', value: { name: 'Agent 流程', graph: agentGraph() } });
  const started = await h.service.startProject(project.id, { workflowId: 'agent-flow' });
  await h.service.idle();
  const done = h.service.snapshot(started.runId);
  assert.equal(done.status, 'completed', done.reason);
  assert.deepEqual(done.actions, []);
  assert.deepEqual(done.archive, { state: 'done' });
  // 私有实例上下文已从本机检查点释放，但公开输入输出与轨迹仍可读。
  const stored = (h.service as unknown as { db: { load(id: string): { snapshot: Record<string, unknown> } } }).db.load(started.runId).snapshot;
  assert.deepEqual(stored.agents, {});
  assert.equal(stored.privateReleased, true);
  assert.ok(Array.isArray(stored.frozenTrace));
  const mirror = readFileSync(join(h.dir('archive-project'), '.weave', 'runs', started.runId + '.json'), 'utf8');
  assert.deepEqual(JSON.parse(mirror).snapshot.agents, {});
  const trace = h.service.trace(started.runId, 0, 50);
  assert.ok(trace.entries.length > 0);
  assert.equal('saveRunModule' in h.service, false);
  // 工程镜像不提供删除等写入能力。
  const mirrorRunId = 'mirror-only-run';
  h.service.projects.writeRun(
    project.id,
    { id: mirrorRunId, createdAt: done.createdAt, updatedAt: done.updatedAt },
    { ...done, id: mirrorRunId },
    { ...stored, run: { ...(stored.run as Record<string, unknown>), id: mirrorRunId } },
  );
  const mirrorView = h.service.projectRunView(project.id, mirrorRunId);
  assert.equal(mirrorView.live, false);
  assert.deepEqual(mirrorView.actions, []);
  assert.throws(() => h.service.removeProjectRun(project.id, mirrorRunId), /RUN_READ_ONLY/);
  await h.service.close();
});

for (const manual of [false, true])
test('恢复凭据后' + (manual ? '保留用户追加的手动暂停' : '自动继续原调用'), async (t) => {
  const transport = scripted(
    answer('', call('ask_user', { questions: [{ type: 'text', question: '稍后继续？' }] }, 'ask')),
    answer('完成'),
  );
  const h = harness(t);
  // Replace the service with one bound to the scripted model.
  await h.service.close();
  const openPauseService = () => new Service({
      filename: join(h.root, 'pause.db'),
      stateDir: join(h.root, 'pause-state'),
      templates: TEMPLATES,
      defaults: { ...defaults, key: 'initial-key' },
      client: (model: Model) => ({ ...transport.client, model }),
    });
  h.use(openPauseService());
  let service = h.service;
  const project = service.projects.create({
    name: '暂停工程',
    path: h.dir('pause-project'),
    templateId: 'blank',
  });
  emptyRepository(project.path);
  service.projects.createAgent(project.id, {
    id: 'assistant',
    value: { name: '助手', systemPrompt: '按需提问。', tools: ['ask_user'] },
  });
  service.projects.createWorkflow(project.id, { id: 'agent-flow', value: { name: 'Agent 流程', graph: agentGraph() } });
  const started = await service.startProject(project.id, { workflowId: 'agent-flow' });
  await service.idle();
  const waiting = service.snapshot(started.runId);
  const pending = waiting.interactions.find((item) => item.status === 'Pending' && item.kind === 'business')!;
  assert.ok(pending, waiting.reason);
  const provider = service.library.current('providers', 'default');
  service.library.setCredential('default', provider.version, '');
  service.answer(pending.id, pending.revision, {
    [pending.questions[0].id]: { selected: [], text: '好' },
  });
  await service.idle();
  const paused = service.snapshot(started.runId);
  assert.equal(paused.status, 'paused', paused.reason);
  assert.match(paused.reason ?? '', /^MODEL_UNAVAILABLE MISSING_CREDENTIAL/);
  const pausedVersion = paused.version;
  if (manual) {
    service.control(started.runId, paused.version, 'pause');
    await service.idle();
    const held = service.snapshot(started.runId);
    assert.equal(held.manualHold, true);
    assert.equal(held.reason, paused.reason);
    assert.throws(() => service.control(started.runId, held.version, 'resume'), /MODEL_UNAVAILABLE/);
    await service.close();
    h.use(openPauseService());
    service = h.service;
    assert.throws(() => service.control(started.runId, held.version, 'resume'), /PROJECT_RECOVERY_PENDING/);
    service.recover();
    await service.idle();
    assert.equal(service.snapshot(started.runId).manualHold, true);
  }
  service.library.setCredential('default', service.library.current('providers', 'default').version, 'restored-key');
  await service.idle();
  if (manual) {
    const held = service.snapshot(started.runId);
    assert.equal(held.status, 'paused');
    assert.equal(transport.requests.length, 1);
    service.control(started.runId, held.version, 'resume');
    await service.idle();
  }
  const resumed = service.snapshot(started.runId);
  assert.equal(resumed.status, 'completed', resumed.reason);
  assert.ok(resumed.version > pausedVersion);
  await service.close();
});

test('A07 两个启动均通过预检后只创建一个活动运行，预检期间更改定义则拒绝启动', async (t) => {
  const h = harness(t);
  const service = h.service;
  const project = service.projects.create({ name: '启动仲裁', path: h.dir('race'), templateId: 'blank' });
  emptyRepository(project.path);
  const flow = service.projects.createWorkflow(project.id, { id: 'ask', value: { name: '等待', graph: askGraph() } });
  const start = () => service.startProject(project.id, { workflowId: flow.id });
  const preflight = service.preflightRunCapabilities.bind(service);
  let count = 0;
  let arrive!: () => void;
  let release!: () => void;
  const both = new Promise<void>((resolve) => { arrive = resolve; });
  const ready = new Promise<void>((resolve) => { release = resolve; });
  service.preflightRunCapabilities = async (...args) => {
    const result = await preflight(...args);
    if (++count === 2) arrive();
    await ready;
    return result;
  };
  const starts = [start(), start()];
  await both;
  assert.equal(service.projects.runs(project.id).length, 0);
  release();
  const [a,b] = await Promise.all(starts);
  assert.equal(a.id,b.id);
  await service.idle();
  assert.equal(service.projects.runs(project.id).length,1);
  const bound = service.load(a.id).repository!;
  assert.equal(bound.root,project.path);
  assert.equal(bound.sha,(await service.repositories.inspect(project.id)).head);
  service.control(a.id,service.snapshot(a.id).version,'cancel');
  await service.idle();
  service.preflightRunCapabilities = async (...args) => {
    const result = await preflight(...args);
    service.projects.updateWorkflow(project.id, flow.id, { expectedVersion:flow.version, value:{...flow.value,name:'已修改'} });
    return result;
  };
  await assert.rejects(start(),/RUN_BINDING_CHANGED/);
  assert.equal(service.projects.runs(project.id).length,1);
});

test('等待后找不到原提交时暂停，恢复原仓库后沿用同一次运行', async (t) => {
  const h = harness(t);
  const service = h.service;
  const project = service.projects.create({ name: '恢复', path: h.dir('recover'), templateId: 'blank' });
  emptyRepository(project.path);
  service.projects.createWorkflow(project.id, { id: 'ask', value: { name: '提问', graph: askGraph() } });
  const {id} = await service.startProject(project.id,{workflowId:'ask'});
  await service.idle();
  const question=service.snapshot(id).interactions.find(item=>item.status==='Pending')!;
  const {renameSync}=await import('node:fs');
  const backup=join(h.root,'original');
  const git=join(project.path,'.git');
  renameSync(git,backup);
  service.answer(question.id,question.revision,{[question.questions[0].id]:{selected:[],text:'继续'}});
  await service.idle();
  assert.equal(service.snapshot(id).status,'paused');
  assert.equal(service.snapshot(id).reason,'GIT_BASE_UNAVAILABLE');
  renameSync(backup,git);
  service.retryRecovery(project.id);
  await service.idle();
  assert.equal(service.snapshot(id).status,'completed');
  assert.deepEqual(service.snapshot(id).output,{answer:'继续'});
});
