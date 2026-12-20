import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service, types } from '@weave/core';
import { createHttp } from '@weave/http';
import type {
  Graph,
} from '@weave/core/public';
import type { Model, Request } from '@weave/llm-api';
import { answer, call, scripted } from '../fixtures/model';

const defaults = {
  provider: { name: 'fixture', baseURL: 'https://api.deepseek.com', protocol: 'chat' as const },
  model: {
    name: 'fixture',
    providerId: 'default',
    id: 'fixture',
    window: 128000,
    maxOutput: 8000,
  },
};
const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));
function setup(
  t: TestContext,
  options: {
    client?: (m: Model) => ReturnType<typeof scripted>['client'];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'weave calls '));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const service = new Service({
    filename: join(root, 'state.db'),
    stateDir: join(root, 'local'),
    templates: TEMPLATES,
    defaults,
    ...(options.client ? { client: options.client } : {}),
  });
  t.after(async () => {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const project = service.projects.create({
    name: '调用工程',
    path: dir('project'),
    templateId: 'blank',
  });
  emptyRepository(project.path);
  return { root, service, project, projectPath: project.path };
}
async function serve(t: TestContext, service: Service) {
  const server = createHttp(service).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('NO_ADDRESS');
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
  const auth = await fetch(base + 'session');
  const headers = {
    Cookie: auth.headers.get('set-cookie')!.split(';')[0],
    'X-Weave-CSRF': (await auth.json()).csrf,
    'Content-Type': 'application/json',
  };
  const call = async (method: string, route: string, body?: unknown) =>
    fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { call };
}
function requestText(request: Request): string {
  let text = '';
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const item = block as { type?: string; text?: string; content?: string };
      if (item.type === 'text' && typeof item.text === 'string') text += item.text + '\n';
      else if (item.type === 'tool-result' && typeof item.content === 'string')
        text += item.content + '\n';
    }
  }
  return text;
}
function echoGraph(template: string): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      { id: 'tmpl', type: 'template', config: { template } },
      { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e104', kind: 'data', from: ['in', 'task'], to: ['tmpl', 'task'] },
      { id: 'e105', kind: 'data', from: ['tmpl', 'text'], to: ['out', 'text'] },
    ],
  };
}
function callGraph(workflowId: string): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      {
        id: 'call',
        type: 'call',
        config: { workflowId },
      },
      { id: 'after', type: 'template', config: { template: 'A:{{text}}' } },
      { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e122', kind: 'data', from: ['in', 'task'], to: ['call', 'task'] },
      { id: 'e123', kind: 'data', from: ['call', 'text'], to: ['after', 'text'] },
      { id: 'e124', kind: 'data', from: ['after', 'text'], to: ['out', 'text'] },
    ],
  };
}
function renamedOutputGraph(template: string, output: string): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      { id: 'tmpl', type: 'template', config: { template } },
      { id: 'out', type: 'end', config: { inputs: [{id:output,label:output}] } },
    ],
    edges: [
      { id: 'e136', kind: 'data', from: ['in', 'task'], to: ['tmpl', 'task'] },
      { id: 'e137', kind: 'data', from: ['tmpl', 'text'], to: ['out', output] },
    ],
  };
}
function legacyResourceFile(kind: 'module' | 'workflow', id: string, name: string, value: unknown) {
  return {
    format: 'weave.resource/1',
    kind,
    id,
    name,
    versions: [{ version: 1, createdAt: new Date().toISOString(), value }],
  };
}

test('工程模块：CRUD/单份当前定义/端口/库条目/旧格式拒绝与副本独立调用', async (t) => {
  const { service, project, projectPath } = setup(t);
  const { call: http } = await serve(t, service);
  const graphV1 = echoGraph('v1:{{task}}');
  const graphV2 = echoGraph('v2:{{task}}');
  let response = await http('POST', `projects/${project.id}/modules`, {
    id: 'echo',
    value: {
      name: '回显模块',
      description: '初版',
      graph: graphV1,
      layout: { tmpl: { x: 10, y: 20 } },
    },
    note: '初版',
  });
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.equal(body.id, 'echo');
  assert.equal(body.version, 1);
  assert.equal(body.value.name, '回显模块');
  assert.deepEqual(body.value.layout, { tmpl: { x: 10, y: 20 } });

  for (const invalid of [
    { name: '无图模块' },
    { name: '无入口', graph: { nodes: [{ id: 'out', type: 'end', config: { inputs: {} } }], edges: [] } },
    { name: '无出口', graph: { nodes: [{ id: 'in', type: 'start', config: { outputs: {} } }], edges: [] } },
    { name: '未知字段', graph: graphV1, form: {} },
    { name: '坏端口', graph: { nodes: [], edges: [] } },
  ]) {
    response = await http('POST', `projects/${project.id}/modules`, { value: invalid });
    assert.equal(response.status, 400, JSON.stringify(invalid));
  }
  assert.equal(service.projects.modules(project.id).length, 1);

  response = await http('PUT', `projects/${project.id}/modules/echo`, {
    value: { name: '回显模块二', description: '二版', graph: graphV2 },
    expectedVersion: 1,
  });
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(body.version, 2);
  assert.equal(body.value.name, '回显模块二');
  response = await http('PUT', `projects/${project.id}/modules/echo`, {
    value: { name: '回显模块三', graph: graphV2 },
    expectedVersion: 1,
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'VERSION_CONFLICT');

  assert.equal((await (await http('GET', `projects/${project.id}/modules`)).json()).length, 1);
  const versionedModule = await http('GET', `projects/${project.id}/modules/echo?version=1`);
  assert.equal(versionedModule.status, 400);
  assert.equal((await versionedModule.json()).code, 'INVALID_VERSION');
  assert.equal(
    (await (await http('GET', `projects/${project.id}/modules/echo`)).json()).version,
    2,
  );
  const info = service.projects.info(project.id);
  assert.deepEqual(info.modules.map((row) => [row.id, row.version]), [['echo', 2]]);
  assert.equal('moduleHistory' in info, false);
  assert.equal('workflowHistory' in info, false);

  let modules = service.projects.libraryModules(project.id).modules;
  const echo = modules.find((row) => row.id === 'echo')!;
  assert.equal(echo.scope, 'project');
  assert.equal(echo.version, 2);
  assert.equal('versions' in echo, false);
  assert.equal(echo.editable, true);
  assert.deepEqual(echo.inputs, { task: 'String' });
  assert.deepEqual(echo.outputs, { text: 'String' });
  const builtin = modules.find((row) => row.id === 'requirement-analysis')!;
  assert.equal(builtin.scope, 'builtin');
  assert.equal(builtin.editable, false);
  assert.equal('versions' in builtin, false);
  assert.deepEqual(builtin.inputs, { brief: 'String' });
  assert.deepEqual(builtin.outputs, { requirement: 'String',design:'String' });

  // Old multi-version resources are rejected and left untouched, never auto-reset.
  mkdirSync(join(projectPath, '.weave', 'modules'), { recursive: true });
  const legacyFile = join(projectPath, '.weave', 'modules', 'legacy.json');
  const legacyBytes = JSON.stringify(
    legacyResourceFile('module', 'legacy', '旧模块', { name: '旧模块', description: '旧' }),
    null,
    2,
  );
  writeFileSync(legacyFile, legacyBytes);
  assert.throws(
    () => service.projects.info(project.id),
    /RESOURCE_FORMAT_UNSUPPORTED module\/legacy/,
  );
  assert.throws(
    () => service.projects.libraryModules(project.id),
    /RESOURCE_FORMAT_UNSUPPORTED module\/legacy/,
  );
  assert.equal(readFileSync(legacyFile, 'utf8'), legacyBytes);
  rmSync(legacyFile);

  const instance=callGraph('echo');
  instance.nodes[1]={id:'call',type:'module',config:{kind:'composite',sourceId:'echo',graph:graphV1}};
  service.projects.createWorkflow(project.id,{id:'copied',value:{name:'独立副本',graph:instance}});
  const run=await service.startProject(project.id,{workflowId:'copied'});
  await service.idle();
  assert.deepEqual(service.snapshot(run.id).output,{text:'A:v1:hello'});
  service.projects.createModule(project.id, { id: 'temp', value: { name: '临时模块', graph: graphV2 } });
  response = await http('DELETE', `projects/${project.id}/modules/temp?expectedVersion=1`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 'temp', deleted: true });
  assert.equal((await http('GET', `projects/${project.id}/modules/temp`)).status, 404);
});

test('call 节点：A 调 B 输出映射、旧版本拒绝并检测目标端口变化', async (t) => {
  const { service, project } = setup(t);
  const { call: http } = await serve(t, service);
  const callType = types(service.ext).find((node) => node.type === 'call')!;
  assert.equal(callType.title, '工作流调用');
  assert.deepEqual(callType.inputs, {});
  assert.deepEqual(callType.outputs, {});
  service.projects.createWorkflow(project.id, {
    id: 'B',
    value: { name: 'B流程', graph: echoGraph('B1:{{task}}') },
  });
  const versionedCall: Graph = structuredClone(callGraph('B'));
  versionedCall.nodes.find((node) => node.id === 'call')!.config = {
    ...versionedCall.nodes.find((node) => node.id === 'call')!.config,
    version: 1,
  };
  assert.throws(
    () =>
      service.projects.createWorkflow(project.id, {
        id: 'versioned-call',
        value: { name: '旧版调用', graph: versionedCall },
      }),
    /INVALID_FIELD version/,
  );
  service.projects.createWorkflow(project.id, {
    id: 'A',
    value: { name: 'A流程', graph: callGraph('B') },
  });
  let run = await service.startProject(project.id, { workflowId: 'A' });
  await service.idle();
  let view = service.snapshot(run.runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { text: 'A:B1:hello' });
  assert.deepEqual(service.validateProject(project.id, callGraph('B'), 'run', 'A'), {
    valid: true,
  });

  service.projects.updateWorkflow(project.id, 'B', {
    value: { name: 'B流程二', graph: renamedOutputGraph('B2:{{task}}', 'result') },
    expectedVersion: 1,
  });
  await assert.rejects(() => service.startProject(project.id, { workflowId: 'A' }), /INVALID_PORT/);
  assert.deepEqual(service.snapshot(run.runId).output, { text: 'A:B1:hello' });

  const latest = callGraph('B');
  assert.throws(
    () => service.validateProject(project.id, latest, 'run', 'A'),
    /INVALID_PORT/,
  );
  const httpLatest = await http('POST', `projects/${project.id}/validate`, {
    graph: latest,
    workflowId: 'A',
  });
  assert.equal(httpLatest.status, 400);
  assert.match((await httpLatest.json()).message, /INVALID_PORT/);

  const history = service.projects.info(project.id).workflows;
  assert.ok(!history.some((row) => row.id === 'B' && row.version === 1));
  assert.ok(history.some((row) => row.id === 'B' && row.version === 2));
  assert.ok(history.some((row) => row.id === 'A' && row.version === 1));
  assert.ok(history.some((row) => row.id === 'main' && row.version === 1));

  assert.throws(
    () => service.validateProject(project.id, callGraph('ghost'), 'run', 'A'),
    /MISSING_GRAPH/,
  );
  assert.throws(
    () => service.validateProject(project.id, versionedCall, 'run', 'A'),
    /INVALID_FIELD version/,
  );
  service.projects.createWorkflow(project.id, {
    id: 'const-call',
    value: {
      name: '常量调用',
      graph: {
        nodes: [
          { id: 'call', type: 'call', config: { workflowId: 'B' } },
          { id: 'out', type: 'end', config: { inputs: [{id:'result',label:'结果'}] } },
        ],
        edges: [{ id: 'e340', kind: 'data', from: ['call', 'result'], to: ['out', 'result'] }],
      },
    },
  });
  run = await service.startProject(project.id, { workflowId: 'const-call' });
  await service.idle();
  assert.deepEqual(service.snapshot(run.runId).output, { result: 'B2:hello' });
});

test('未保存的根图经内联副本调用自己时定位完整路径',async(t)=>{
  const {service,project}=setup(t);
  const graph=callGraph('self');
  graph.nodes[1]={id:'call',type:'module',config:{kind:'composite',graph:callGraph('self')}};
  assert.throws(()=>service.validateProject(project.id,graph,'run','self'),/root\/call\/call RECURSIVE_CALL/);
  assert.throws(()=>service.validateProject(project.id,graph,'run','another'),/MISSING_GRAPH/);
});

test('工程校验允许空白草稿，拒绝旧模块和旧端口，运行帧不能另存',async t=>{
  const {service,project}=setup(t);
  const {call}=await serve(t,service);
  const prefix='projects/'+project.id;
  const validate=(nodes:unknown[])=>call('POST',prefix+'/validate',{mode:'draft',graph:{nodes,edges:[]}});
  assert.equal((await validate([])).status,200);
  for(const node of [
    {id:'old',type:'module',config:{name:'planner',implementation:1}},
    {id:'old',type:'start',config:{outputs:{spec:'Specification'}}},
  ]) {
    const response=await validate([node]);
    assert.ok(response.status>=400&&response.status<500);
    assert.match(await response.text(),/root\/old/);
  }
  assert.equal((await call('POST',prefix+'/runs/any/save-module',{name:'运行图'})).status,400);
});

test('同一模块调用两次：画布记忆池按模块实例隔离', async (t) => {
  const transport = scripted(
    answer('', call('memory_write', { text: '甲记忆' }, 'write-a')),
    answer('甲结果'),
    answer('', call('memory_read', {}, 'read-b')),
    answer('', call('memory_write', { text: '乙记忆' }, 'write-b')),
    answer('乙结果'),
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const moduleGraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      {
        id: 'pool',
        type: 'memory',
        config: { name: '局部池' },
      },
      {
        id: 'agent',
        type: 'agent',
        config: { mode:'normal',inputs:[{id:'task',label:'任务'}],
          definition: {
            name: '模块代理',
            systemPrompt: '模块代理',
            tools: [],
            inputs: [{ name: 'task', type: 'String', required: true }],
          },
        },
      },
      { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e390', kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
      { id:'poolEdge',kind: 'memory', from: ['pool', 'readwrite'], to: ['agent', 'memory'] },
      { id: 'e392', kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
    ],
  };
  service.projects.createModule(project.id, {
    id: 'localmod',
    value: { name: '局部模块', graph: moduleGraph },
  });
  const workflow: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      {
        id: 'm1',
        type: 'module',
        config: { kind:'composite',graph:moduleGraph },
      },
      {
        id: 'm2',
        type: 'module',
        config: { kind:'composite',graph:moduleGraph },
      },
      { id: 'out', type: 'end', config: { inputs: [{id:'a',label:'甲'},{id:'b',label:'乙'}] } },
    ],
    edges: [
      { id: 'e415', kind: 'data', from: ['in', 'task'], to: ['m1', 'task'] },
      { id: 'e416', kind: 'data', from: ['m1', 'text'], to: ['m2', 'task'] },
      { id: 'e417', kind: 'data', from: ['m1', 'text'], to: ['out', 'a'] },
      { id: 'e418', kind: 'data', from: ['m2', 'text'], to: ['out', 'b'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'twice',
    value: { name: '同模块两次', graph: workflow },
  });
  const run = await service.startProject(project.id, {
    workflowId: 'twice',
  });
  await service.idle();
  const view = service.snapshot(run.runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { a: '甲结果', b: '乙结果' });
  assert.equal(transport.requests.length, 5);
  assert.doesNotMatch(requestText(transport.requests[3]), /甲记忆/);
  const pools = view.memoryPools ?? [];
  assert.equal(pools.length, 2);
  assert.notEqual(pools[0].frameId, pools[1].frameId);
  assert.deepEqual(pools.map((pool) => pool.entries.map((entry) => entry.text)).sort(), [
    ['乙记忆'],
    ['甲记忆'],
  ]);
});

test('call/module 展开后的等待、最终结果与取消状态可追踪', async (t) => {
  const { service, project } = setup(t);
  const askGraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      {
        id: 'ask',
        type: 'question',
        config: { question: '继续？', type: 'text', required: true, title: '请确认' },
      },
      { id: 'out', type: 'end', config: { inputs: [{id:'answer',label:'答复'}] } },
    ],
    edges: [
      { id: 'e456', kind: 'control', from: 'in', to: 'ask' },
      { id: 'e457', kind: 'data', from: ['ask', 'answer'], to: ['out', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'ASK',
    value: { name: 'ASK流程', graph: askGraph },
  });
  const callAsk: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      { id: 'call', type: 'call', config: { workflowId: 'ASK' } },
      { id: 'out', type: 'end', config: { inputs: [{id:'answer',label:'答复'}] } },
    ],
    edges: [
      { id: 'e471', kind: 'data', from: ['in', 'task'], to: ['call', 'task'] },
      { id: 'e472', kind: 'data', from: ['call', 'answer'], to: ['out', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'CALL-ASK',
    value: { name: '调用提问流程', graph: callAsk },
  });
  const started = await service.startProject(project.id, {
    workflowId: 'CALL-ASK',
  });
  await service.idle();
  let view = service.snapshot(started.runId);
  assert.equal(view.status, 'waiting', view.reason);
  const pending = view.interactions.find((item) => item.status === 'Pending')!;
  assert.equal(pending.kind, 'question');
  const callSlot = view.graph.slots.find((slot) => slot.node === 'call')!;
  assert.equal(callSlot.status, 'expanded');
  assert.ok(callSlot.child);
  assert.equal(callSlot.child!.slots.find((slot) => slot.node === 'ask')?.status, 'waiting');
  const question = pending.questions[0];
  service.answer(pending.id, pending.revision, { [question.id]: { text: '继续' } });
  await service.idle();
  view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { answer: '继续' });
  const doneCall = view.graph.slots.find((slot) => slot.node === 'call')!;
  assert.equal(doneCall.status, 'completed');
  assert.deepEqual(doneCall.output, { answer: '继续' });

  const cancelledRun = await service.startProject(project.id, {
    workflowId: 'CALL-ASK',
  });
  await service.idle();
  let waiting = service.snapshot(cancelledRun.runId);
  assert.equal(waiting.status, 'waiting');
  assert.equal(
    waiting.graph.slots.find((slot) => slot.node === 'call')?.status,
    'expanded',
  );
  service.control(cancelledRun.runId, waiting.version, 'cancel');
  await service.idle();
  waiting = service.snapshot(cancelledRun.runId);
  assert.equal(waiting.status, 'cancelled');
  assert.equal(
    waiting.graph.slots.find((slot) => slot.node === 'call')?.status,
    'cancelled',
  );
  assert.equal(
    waiting.graph.slots.find((slot) => slot.node === 'call')?.child?.status,
    'cancelled',
  );

  service.projects.createModule(project.id, {
    id: 'askmod',
    value: { name: '提问模块', graph: askGraph },
  });
  const moduleAsk: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: 'hello' }] } },
      { id: 'mod', type: 'module', config: { kind:'composite',graph:askGraph } },
      { id: 'out', type: 'end', config: { inputs: [{id:'answer',label:'答复'}] } },
    ],
    edges: [
      { id: 'e535', kind: 'data', from: ['in', 'task'], to: ['mod', 'task'] },
      { id: 'e536', kind: 'data', from: ['mod', 'answer'], to: ['out', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'MOD-ASK',
    value: { name: '模块提问流程', graph: moduleAsk },
  });
  const moduleRun = await service.startProject(project.id, {
    workflowId: 'MOD-ASK',
  });
  await service.idle();
  let moduleView = service.snapshot(moduleRun.runId);
  assert.equal(moduleView.status, 'waiting', moduleView.reason);
  const moduleModSlot = moduleView.graph.slots.find((slot) => slot.node === 'mod')!;
  assert.equal(moduleModSlot.status, 'expanded');
  assert.ok(moduleModSlot.child);
  const modulePending = moduleView.interactions.find((item) => item.status === 'Pending')!;
  service.answer(modulePending.id, modulePending.revision, {
    [modulePending.questions[0].id]: { text: '模块继续' },
  });
  await service.idle();
  moduleView = service.snapshot(moduleRun.runId);
  assert.equal(moduleView.status, 'completed', moduleView.reason);
  assert.deepEqual(moduleView.output, { answer: '模块继续' });
  assert.deepEqual(
    moduleView.graph.slots.find((slot) => slot.node === 'mod')?.output,
    { answer: '模块继续' },
  );
});
