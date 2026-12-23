import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import type { Graph } from '@weave/core/public';
import type { Client, Model, Reply, Request } from '@weave/llm-api';
import { answer, model } from '../fixtures/model';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));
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
function harness(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave library http '));
  const shutdown: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of shutdown) await close();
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
      stateDir?: string;
      key?: string;
      client?: false | ((m: Model) => Client);
      templates?: string | false;
      defaults?: boolean;
    } = {},
  ) => {
    return new Service({
      filename: join(root, options.db ?? 'state.db'),
      stateDir:
        options.stateDir && isAbsolute(options.stateDir)
          ? options.stateDir
          : join(root, options.stateDir ?? 'local'),
      ...(options.templates === false ? {} : { templates: options.templates ?? TEMPLATES }),
      ...(options.defaults === false
        ? {}
        : { defaults: { ...defaults, ...(options.key !== undefined ? { key: options.key } : {}) } }),
      ...(options.client ? { client: options.client } : {}),
    });
  };
  const serve = async (service: Service) => {
    const server = createHttp(service).listen(0, '127.0.0.1');
    await once(server, 'listening');
    shutdown.push(async () => {
      server.closeAllConnections();
      server.close();
      await service.close();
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
    const call = async (method: string, route: string, body?: unknown, key?: string) =>
      fetch(base + route, {
        method,
        headers: key ? { ...headers, 'Idempotency-Key': key } : headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { base, call };
  };
  return { root, dir, createService, serve, closeAfter: (service: Service) => shutdown.push(() => service.close()) };
}

test('模型配置：拒绝密钥冲突，旧配置脱敏后仍能删除，默认提供商可清空', async t => {
  const { createService, serve } = harness(t);
  const service = createService();
  const { call } = await serve(service);
  const value = { ...defaults.provider, name: 'test', baseURL: 'https://example.org/v1' };
  const model = { ...defaults.model, name: 'test', id: 'test', providerId: 'test' };
  const config = { id: 'test', expectedVersion: 0, value, key: 'test', models: [{ expectedVersion: 0, value: model }] };
  const invalid = await call('POST', 'providers', { ...config, value: { ...value, baseURL: 'test' } }, 'bad-url');
  assert.equal((await invalid.json()).code, 'INVALID_PROVIDER');
  const conflict = await call('POST', 'providers', config, 'bad-key');
  assert.equal((await conflict.json()).code, 'INVALID_CREDENTIAL');
  assert.equal(service.library.catalog().providers.length, 1);

  // Simulate a configuration persisted before short key collisions were checked.
  service.library.publish('providers', value, 'test');
  service.library.publish('models', model);
  service.local.setCredential(JSON.stringify(['test', value.baseURL, value.protocol]), 'test');
  const rows = await (await call('GET', 'providers')).json();
  assert.doesNotMatch(JSON.stringify(rows), /test/);
  const masked = rows.find((row: {id: string}) => row.id.startsWith('~'));
  const models = await (await call('GET', 'models')).json();
  assert.ok(models.some((row: {value: typeof model}) => row.value.providerId === masked.id));
  const remove = (id: string, expectedVersion: number) =>
    call('DELETE', 'providers/' + id, { expectedVersion }, crypto.randomUUID());
  assert.equal((await remove(masked.id, 99)).status, 409);
  assert.equal(service.library.catalog().models.length, 2);
  assert.equal(service.library.credential('test', value), 'test');
  assert.ok((await remove(masked.id, masked.version)).ok);
  assert.equal(service.library.credential('test', value), undefined);
  assert.deepEqual(service.library.catalog().models.map(m => m.id), ['default']);
  assert.ok((await remove('default', 1)).ok);
  const reopened = createService();
  try {
    assert.deepEqual(reopened.library.catalog().providers, []);
    assert.deepEqual(reopened.library.catalog().models, []);
    assert.equal(reopened.library.credential('test', value), undefined);
  } finally {
    await reopened.close();
  }
  assert.ok((await call('POST', 'providers', { ...config, key: '' }, 'recreate')).ok);
  const duplicate = await call('POST', 'providers', { ...config, key: 'another-key' }, 'duplicate');
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'PROVIDER_ID_EXISTS');
  assert.equal(service.library.catalog().models.length, 1);
  assert.equal(service.library.credential('test', value), undefined);
  const stale = await remove('test', masked.version);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'VERSION_CONFLICT');
});

test('HTTP：角色与模块库合并、复制、发布、引用与替换删除', async (t) => {
  const { dir, createService, serve } = harness(t);
  const service = createService({
    key: 'fixture-key',
    client: (m) => ({ model: m, complete: async () => answer('pong'), stream: async () => answer('') }),
  });
  const { call } = await serve(service);
  const projectPath = dir('library-http');
  const info = await (
    await call('POST', 'projects', {
      name: '库工程',
      path: projectPath,
      templateId: 'blank',
    })
  ).json();

  let response = await call('GET', `projects/${info.id}/library/agents`);
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.ok(
    body.agents.some(
      (row: { id: string; scope: string; builtIn?: boolean }) =>
        row.id === 'analyst' && row.scope === 'builtin' && row.builtIn === true,
    ),
  );

  response = await call('POST', `projects/${info.id}/library/agents/import`, {
    id: 'analyst',
    scope: 'builtin',
  });
  assert.equal(response.status, 200);
  const imported = await response.json();
  assert.equal(imported.id, 'analyst');
  assert.equal(imported.version, 1);
  assert.equal('builtIn' in imported.value, false);

  response = await call('POST', `projects/${info.id}/library/agents/import`, {
    id: 'analyst',
    scope: 'builtin',
  });
  assert.equal(response.status, 409);
  body = await response.json();
  assert.equal(body.code, 'AGENT_EXISTS');
  assert.equal(body.currentVersion, 1);

  response = await call('POST', `projects/${info.id}/library/agents/import`, {
    id: 'analyst',
    scope: 'builtin',
    targetId: 'analyst2',
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'NAME_CONFLICT');
  response = await call('POST', `projects/${info.id}/library/agents/import`, {
    id: 'analyst',
    scope: 'builtin',
    targetId: 'analyst2',
    name: '副本主持',
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, 'analyst2');

  response = await call('POST', `projects/${info.id}/library/agents/publish`, {
    agentId: 'analyst',
    globalId: 'global-analyst',
  });
  assert.equal(response.status, 200);
  let published = await response.json();
  assert.equal(published.id, 'global-analyst');
  assert.equal(published.version, 1);
  assert.equal('builtIn' in published.value, false);

  response = await call('POST', `projects/${info.id}/library/agents/publish`, {
    agentId: 'analyst',
    globalId: 'global-analyst',
  });
  assert.equal(response.status, 409);
  body = await response.json();
  assert.equal(body.code, 'GLOBAL_EXISTS');
  assert.equal(body.currentVersion, 1);
  assert.ok(body.message.includes('需求主持人'));

  response = await call('POST', `projects/${info.id}/library/agents/publish`, {
    agentId: 'analyst',
    globalId: 'global-analyst',
    expectedVersion: 1,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).version, 2);

  response = await call('POST', `projects/${info.id}/library/agents/publish`, {
    agentId: 'analyst2',
    globalId: 'analyst',
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'BUILTIN_READ_ONLY');

  response = await call('POST', `projects/${info.id}/workflows`, {
    id: 'wf',
    value: { name: '角色流程', graph: agentGraph('analyst', '流程节点') },
  });
  assert.equal(response.status, 200);
  response = await call('GET', `projects/${info.id}/library/agents/analyst/references`);
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(body.agentId, 'analyst');
  assert.deepEqual(body.references, [
    { workflowId: 'wf', workflowName: '角色流程', nodeId: 'agent', label: '流程节点' },
  ]);
  response = await call('GET', `projects/${info.id}/library/agents`);
  assert.equal(
    (await response.json()).agents.find(
      (row: { id: string; scope: string }) => row.id === 'analyst' && row.scope === 'project',
    ).references.length,
    1,
  );

  response = await call('POST', `projects/${info.id}/library/agents/analyst/remove`, {});
  assert.equal(response.status, 409);
  body = await response.json();
  assert.equal(body.code, 'AGENT_REFERENCED');
  assert.ok(body.message.includes('wf:agent'));

  response = await call('POST', `projects/${info.id}/library/agents/import`, {
    id: 'reviewer',
    scope: 'builtin',
    targetId: 'reviewer-copy',
    name: '替换审查',
  });
  assert.equal(response.status, 200);
  response = await call('POST', `projects/${info.id}/library/agents/analyst/remove`, {
    replacementId: 'reviewer-copy',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id: 'analyst',
    deleted: true,
    workflows: [{ id: 'wf', version: 2 }],
  });
  const workflow = await (await call('GET', `projects/${info.id}/workflows/wf`)).json();
  assert.equal(workflow.version, 2);
  const node = workflow.value.graph.nodes.find((row: { id: string }) => row.id === 'agent');
  assert.equal(node.config.template, 'reviewer-copy');
  assert.equal('version' in node.config, false);
  assert.equal(node.label, '流程节点');
  assert.equal((await call('GET', `projects/${info.id}/agents/analyst`)).status, 404);

  response = await call('GET', `projects/${info.id}/library/modules`);
  assert.equal(response.status, 200);
  body = await response.json();
  assert.deepEqual(
    body.modules.map((row: { id: string }) => row.id),
    [
      'requirement-analysis',
      'group-chat',
      'review-panel',
      'task-execution',
    ],
  );
  assert.ok(body.modules.every((row: { scope: string }) => row.scope === 'builtin'));

  const software = await (
    await call('POST', 'projects', {
      name: '软件工程',
      path: dir('software-http'),
      templateId: 'software-development',
    })
  ).json();
  const modules = (await (await call('GET', `projects/${software.id}/library/modules`)).json()).modules as {
    id: string;
    scope: string;
    references: unknown[];
  }[];
  const requirement = modules.find((row) => row.id === 'requirement-analysis')!;
  assert.equal(requirement.scope, 'builtin');
  assert.equal(requirement.references.length, 0);
});

test('HTTP：供应商连接测试成功、缺凭据、失败分类与密钥不泄露', async (t) => {
  const { createService, serve } = harness(t);
  const requests: Request[] = [];
  const service = createService({
    key: 'fixture-key',
    client: (m) => ({
      model: m,
      complete: async (request) => {
        requests.push(request);
        return answer('pong');
      },
      stream: async () => answer(''),
    }),
  });
  const main = await serve(service);
  let response = await main.call('POST', 'providers/default/test', { modelId: 'default' });
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.code, undefined);
  assert.equal(body.message, '连接成功');
  assert.equal(body.requestSent, true);
  assert.equal(typeof body.durationMs, 'number');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].maxOutput, 128);
  assert.equal(requests[0].tools, undefined);
  assert.equal(JSON.stringify(body).includes('fixture-key'), false);

  response = await main.call('POST', 'providers/default/test', {
    model: { ...defaults.model, id: 'inline', name: '内联模型' },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);

  response = await main.call('POST', 'providers/default/test', { modelId: 'missing' });
  assert.equal(response.status, 400);
  body = await response.json();
  assert.equal(body.code, 'MODEL_NOT_FOUND');
  assert.equal(JSON.stringify(body).includes('fixture-key'), false);

  response = await main.call('POST', 'providers/missing/test', { modelId: 'default' });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, 'RESOURCE_NOT_FOUND');

  const missing = createService({ db: 'missing.db', stateDir: 'missing-local', client: false });
  const missingServer = await serve(missing);
  response = await missingServer.call('POST', 'providers/default/test', { modelId: 'default' });
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.code, 'MISSING_CREDENTIAL');
  assert.equal(body.requestSent, false);
  assert.equal(body.message, '缺少凭据');

  let failure: Reply | Error = { status: 'failed', code: 'HTTP_401', text: '', blocks: [] };
  const failing = createService({
    db: 'failing.db',
    stateDir: 'failing-local',
    key: 'super-secret-key-123',
    client: (m) => ({
      model: m,
      complete: async () => {
        if (failure instanceof Error) throw failure;
        return failure;
      },
      stream: async () => {
        if (failure instanceof Error) throw failure;
        return failure;
      },
    }),
  });
  const failingServer = await serve(failing);
  const cases: [Reply | Error, string][] = [
    [{ status: 'failed', code: 'HTTP_401', text: '', blocks: [] }, 'AUTH_FAILED'],
    [{ status: 'failed', code: 'REQUEST_FAILED', text: '', blocks: [] }, 'ADDRESS_UNREACHABLE'],
    [{ status: 'failed', code: 'TIMEOUT', text: '', blocks: [] }, 'ADDRESS_UNREACHABLE'],
    [{ status: 'failed', code: 'CAPABILITY_MISMATCH', text: '', blocks: [] }, 'PROVIDER_ERROR'],
    [{ status: 'failed', code: 'CONTEXT_LENGTH_EXCEEDED', text: '', blocks: [] }, 'CAPABILITY_MISMATCH'],
    [{ status: 'failed', code: 'TOOLS_NOT_SUPPORTED', text: '', blocks: [] }, 'CAPABILITY_MISMATCH'],
    [Object.assign(Error('auth failed for super-secret-key-123'), { status: 401 }), 'AUTH_FAILED'],
    [Error('connect ECONNREFUSED for super-secret-key-123'), 'ADDRESS_UNREACHABLE'],
  ];
  for (const [outcome, code] of cases) {
    failure = outcome;
    response = await failingServer.call('POST', 'providers/default/test', { modelId: 'default' });
    assert.equal(response.status, 200);
    body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, code);
    assert.equal(body.requestSent, true);
    assert.equal(JSON.stringify(body).includes('super-secret-key-123'), false);
  }
});

test('供应商连接测试真实客户端：本地 HTTP 服务成功与认证失败', async (t) => {
  const { root, closeAfter } = harness(t);
  let mode: 'ok' | '401' = 'ok';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (req.url?.endsWith('/chat/completions') === false) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      if (mode === '401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid api key', type: 'authentication_error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'local-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('NO_ADDRESS');
  const baseURL = 'http://127.0.0.1:' + address.port;
  const service = new Service({
    filename: join(root, 'local-provider.db'),
    stateDir: join(root, 'local-provider-state'),
  });
  closeAfter(service);
  const provider = service.library.publish(
    'providers',
    { name: '本地供应商', baseURL, protocol: 'chat' },
    'local',
  );
  service.library.publish(
    'models',
    { ...defaults.model, id: 'local-model', name: '本地模型', providerId: 'local' },
    'local-model',
  );
  service.library.setCredential('local', provider.version, 'local-secret-key');
  const ok = await service.testProvider('local', { modelId: 'local-model' });
  assert.equal(ok.ok, true);
  assert.equal(ok.requestSent, true);
  assert.equal(ok.message, '连接成功');
  mode = '401';
  const auth = await service.testProvider('local', { modelId: 'local-model' });
  assert.equal(auth.ok, false);
  assert.equal(auth.code, 'AUTH_FAILED');
  assert.equal(auth.requestSent, true);
  assert.equal(JSON.stringify(auth).includes('local-secret-key'), false);
});
