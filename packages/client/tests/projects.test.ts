import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  Graph,
  ModelResource,
  ProjectInfo,
  ProjectTemplateSummary,
  Resource,
  Workflow,
} from '@weave/contracts';
import { projects } from '../src/api/projects';
import {
  copyConflictPath,
  createProjectProblem,
  entryWorkflowId,
  modelOptionLabel,
  nextWorkflowName,
  parseHash,
  pickWorkflow,
  prerequisiteLabel,
  projectHash,
  projectPageHash,
  projectRunHash,
  templateSourceLabel,
  workflowNameProblem,
} from '../src/projects/logic';

const graph = (): Graph => ({ nodes: [], edges: [] });
const workflow = (id: string, name = id, version = 1): Resource<Workflow> => ({
  id,
  version,
  value: { name, graph: graph() },
});
const template = (
  id: string,
  defaultWorkflow: string,
  overrides: Partial<ProjectTemplateSummary> = {},
): ProjectTemplateSummary => ({
  id,
  name: id,
  description: '',
  workflows: [],
  agents: [],
  prerequisites: [],
  defaultWorkflow,
  ...overrides,
});
const project = (overrides: Partial<ProjectInfo> = {}): ProjectInfo => ({
  id: 'project-1',
  name: '示例工程',
  path: '/tmp/example',
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
  workflows: [],
  agents: [],
  modules: [],
  runs: [],
  missing: [],
  workspaceVersion: 1,
  ...overrides,
});

test('工程 hash 路由与编码可以往返，未知 hash 回到欢迎页', () => {
  assert.deepEqual(parseHash(''), { screen: 'welcome' });
  assert.deepEqual(parseHash('#'), { screen: 'welcome' });
  assert.deepEqual(parseHash('#welcome'), { screen: 'welcome' });
  assert.deepEqual(parseHash('#project/p1'), {
    screen: 'project',
    projectId: 'p1',
    view: 'workflow',
  });
  assert.deepEqual(parseHash('#project/p1/workflow/w1'), {
    screen: 'project',
    projectId: 'p1',
    view: 'workflow',
    workflowId: 'w1',
  });
  assert.deepEqual(parseHash('#/project/a%20b/workflow/w%2F1'), {
    screen: 'project',
    projectId: 'a b',
    view: 'workflow',
    workflowId: 'w/1',
  });
  const hash = projectHash('a/b', 'w?1');
  assert.equal(hash, 'project/a%2Fb/workflow/w%3F1');
  assert.deepEqual(parseHash('#' + hash), {
    screen: 'project',
    projectId: 'a/b',
    view: 'workflow',
    workflowId: 'w?1',
  });
  assert.equal(projectHash('p1'), 'project/p1');
  assert.deepEqual(parseHash('#project/p1/models'), {
    screen: 'project',
    projectId: 'p1',
    view: 'models',
  });
  assert.deepEqual(parseHash('#project/p1/global'), parseHash('#project/p1'));
  assert.deepEqual(parseHash('#project/p1/settings'), {
    screen: 'project',
    projectId: 'p1',
    view: 'settings',
  });
  // `/run/:runId` is a deep link: it resolves to the workflow canvas (active) or snapshot.
  assert.deepEqual(parseHash('#project/p1/run/r%201'), {
    screen: 'project',
    projectId: 'p1',
    view: 'workflow',
    runId: 'r 1',
  });
  assert.equal(projectPageHash('p1', 'agents'), 'project/p1/agents');
  assert.equal(projectRunHash('p1', 'r/1'), 'project/p1/run/r%2F1');
  assert.deepEqual(parseHash('#' + projectRunHash('p1', 'r/1')), {
    screen: 'project',
    projectId: 'p1',
    view: 'workflow',
    runId: 'r/1',
  });
});

test('首开工作流优先使用模板的默认工作流，否则回退到列表首个', () => {
  const withDefault = project({
    template: { id: 'software-development', name: '软件开发' },
    workflows: [workflow('task-execution', '任务执行'), workflow('requirement-analysis', '需求分析')],
  });
  const templates = [template('software-development', 'requirement-analysis'), template('blank', 'main')];
  assert.equal(entryWorkflowId(withDefault, templates), 'requirement-analysis');
  assert.equal(entryWorkflowId(withDefault), 'task-execution');
  assert.equal(
    entryWorkflowId(
      project({ template: { id: 'blank', name: '空白' }, workflows: [workflow('main')] }),
      templates,
    ),
    'main',
  );
  assert.equal(entryWorkflowId(project({ workflows: [] }), templates), undefined);
  assert.equal(
    entryWorkflowId(
      project({ template: { id: 'blank', name: '空白' }, workflows: [workflow('x')] }),
      [template('blank', 'main')],
    ),
    'x',
  );
  const list = project({ workflows: [workflow('a'), workflow('b')] });
  assert.equal(pickWorkflow(list, 'b')?.id, 'b');
  assert.equal(pickWorkflow(list, 'missing')?.id, 'a');
  assert.equal(pickWorkflow(project(), 'a'), undefined);
});


test('模板名、模型名、前提说明、工作流名与表单校验', () => {
  const templates = [
    template('blank', 'main', { name: '空白工程' }),
    template('requirements', 'main', { name: '需求分析' }),
  ];
  assert.equal(templateSourceLabel('blank', templates), '空白工程');
  assert.equal(templateSourceLabel('missing', templates), 'missing');
  assert.equal(templateSourceLabel('blank', undefined), undefined);
  assert.equal(templateSourceLabel(undefined, templates), undefined);
  const model = (id: string, name: string): Resource<ModelResource> => ({
    id,
    version: 1,
    value: { id, name, providerId: 'default', window: 128000, maxOutput: 8192, tools: true },
  });
  assert.equal(modelOptionLabel(model('default', '默认模型')), '默认模型（default）');
  assert.equal(modelOptionLabel(model('deepseek', 'deepseek')), 'deepseek');
  assert.equal(prerequisiteLabel('model'), '可用的本机模型');
  assert.equal(prerequisiteLabel('credential'), '供应商凭据');
  assert.equal(prerequisiteLabel('git'), 'Git 仓库与提交权限');
  assert.equal(prerequisiteLabel('custom'), 'custom');
  assert.equal(nextWorkflowName([]), '新工作流');
  assert.equal(nextWorkflowName(['新工作流']), '新工作流 2');
  assert.equal(nextWorkflowName(['新工作流', '新工作流 2']), '新工作流 3');
  assert.equal(createProjectProblem({ name: '  ', path: '/tmp/x' }), '请输入工程名称。');
  assert.equal(createProjectProblem({ name: '演示', path: '' }), '请选择工程目录。');
  assert.equal(createProjectProblem({ name: '演示', path: '/tmp/x' }), undefined);
  assert.equal(workflowNameProblem('  '), '请输入工作流名称。');
  assert.equal(workflowNameProblem('新流程'), undefined);
});


test('新工程 API 使用约定路径，并保留错误码与幂等键', async () => {
  const storage = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
    key: () => null,
    length: 0,
  } as Storage;
  const originalStorage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
  const originalFetch = globalThis.fetch;
  let calls: { url: string; init?: RequestInit }[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    if (url.endsWith('/session'))
      return { ok: true, status: 200, json: async () => ({ csrf: 'test-csrf' }) };
    return {
      ok: reply.status < 400,
      status: reply.status,
      json: async () => structuredClone(reply.body),
    };
  };
  (globalThis as { sessionStorage?: Storage }).sessionStorage = fakeStorage;
  globalThis.fetch = fakeFetch as typeof fetch;
  try {
    const last = () => calls.filter((call) => !call.url.endsWith('/session')).at(-1)!;
    const call = async (invoke: () => Promise<unknown>) => {
      calls = [];
      reply = { status: 200, body: { ok: true } };
      await invoke();
      return last();
    };
    const value: Workflow = { name: '主流程', graph: graph() };

    let hit = await call(() => projects.templates());
    assert.equal(hit.url, '/api/v1/project-templates');
    assert.equal(hit.init?.method, 'GET');
    hit = await call(() => projects.recent());
    assert.equal(hit.url, '/api/v1/projects/recent');
    hit = await call(() => projects.create({ name: '演示', path: '/tmp/demo', templateId: 'blank' }));
    assert.equal(hit.url, '/api/v1/projects');
    assert.equal(hit.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(hit.init?.body)), {
      name: '演示',
      path: '/tmp/demo',
      templateId: 'blank',
    });
    assert.ok(hit.init?.headers instanceof Object);
    assert.ok((hit.init?.headers as Record<string, string>)['Idempotency-Key']);
    assert.equal((hit.init?.headers as Record<string, string>)['X-Weave-CSRF'], 'test-csrf');
    hit = await call(() => projects.open({ path: '/tmp/demo' }));
    assert.equal(hit.url, '/api/v1/projects/open');
    assert.equal(hit.init?.method, 'POST');
    hit = await call(() => projects.get('p 1'));
    assert.equal(hit.url, '/api/v1/projects/p%201');
    assert.equal(hit.init?.method, 'GET');
    hit = await call(() => projects.update('p1', { name: '新名称' }));
    assert.equal(hit.url, '/api/v1/projects/p1');
    assert.equal(hit.init?.method, 'PUT');
    hit = await call(() => projects.close('p1'));
    assert.equal(hit.url, '/api/v1/projects/p1/close');
    assert.equal(hit.init?.method, 'POST');
    hit = await call(() => projects.forgetRecent('p1'));
    assert.equal(hit.url, '/api/v1/projects/recent/p1');
    assert.equal(hit.init?.method, 'DELETE');
    hit = await call(() => projects.workflow('p1', 'w 1'));
    assert.equal(hit.url, '/api/v1/projects/p1/workflows/w%201');
    assert.equal(hit.init?.method, 'GET');
    hit = await call(() => projects.createWorkflow('p1', { value }));
    assert.equal(hit.url, '/api/v1/projects/p1/workflows');
    assert.equal(hit.init?.method, 'POST');
    hit = await call(() => projects.saveWorkflow('p1', 'w1', { value, expectedVersion: 2 }));
    assert.equal(hit.url, '/api/v1/projects/p1/workflows/w1');
    assert.equal(hit.init?.method, 'PUT');
    assert.deepEqual(JSON.parse(String(hit.init?.body)), { value, expectedVersion: 2 });
    hit = await call(() => projects.removeWorkflow('p1', 'w1', 3));
    assert.equal(hit.url, '/api/v1/projects/p1/workflows/w1?expectedVersion=3');
    assert.equal(hit.init?.method, 'DELETE');
    hit = await call(() => projects.validate('p1', graph()));
    assert.equal(hit.url, '/api/v1/projects/p1/validate');
    assert.equal(hit.init?.method, 'POST');
    hit = await call(() => projects.startRun('p1', { workflowId: 'w1', inputs: { task: '演示' } }));
    assert.equal(hit.url, '/api/v1/projects/p1/runs');
    assert.equal(hit.init?.method, 'POST');
    hit = await call(() => projects.run('p1', 'r1'));
    assert.equal(hit.url, '/api/v1/projects/p1/runs/r1');
    hit = await call(() => projects.runs('p1'));
    assert.equal(hit.url, '/api/v1/projects/p1/runs');

    calls = [];
    reply = {
      status: 409,
      body: { code: 'VERSION_CONFLICT', message: 'VERSION_CONFLICT', currentVersion: 4 },
    };
    await assert.rejects(
      () => projects.saveWorkflow('p1', 'w1', { value, expectedVersion: 2 }),
      (error: Error & { code?: string; currentVersion?: number }) => {
        assert.equal(error.code, 'VERSION_CONFLICT');
        assert.equal(error.currentVersion, 4);
        assert.match(error.message, /版本发生变化/);
        assert.equal(error.message.endsWith('VERSION_CONFLICT'), true);
        return true;
      },
    );
    calls = [];
    reply = {
      status: 409,
      body: { code: 'PROJECT_COPY_DETECTED', message: 'PROJECT_COPY_DETECTED /old/path' },
    };
    await assert.rejects(
      () => projects.open({ path: '/copy' }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'PROJECT_COPY_DETECTED');
        assert.equal(error.message, 'PROJECT_COPY_DETECTED /old/path');
        assert.equal(copyConflictPath(error), '/old/path');
        return true;
      },
    );
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw Error('connection lost');
    };
    await assert.rejects(projects.startRun('p1', { workflowId: 'w1', inputs: {} }), /核对运行历史/);
    assert.equal(attempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage === undefined) delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    else (globalThis as { sessionStorage?: Storage }).sessionStorage = originalStorage;
  }
});
