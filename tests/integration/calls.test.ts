import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service, createHttp, types } from '@weave/core';
import type {
  Graph,
} from '@weave/core/public';
import type { Model, Request } from '@weave/llm-api';
import { answer, scripted } from '../fixtures/model';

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
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  t.after(() => service.close());
  const project = service.projects.create({
    name: '调用工程',
    path: dir('project'),
    templateId: 'blank',
  });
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
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'tmpl', type: 'template', config: { template } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['tmpl', 'task'] },
      { kind: 'data', from: ['tmpl', 'text'], to: ['out', 'text'] },
    ],
  };
}
function moduleCallerGraph(module: string, implementation?: number): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'mod',
        type: 'module',
        config: {
          name: module,
          ...(implementation !== undefined ? { implementation } : {}),
          projectModule: true,
        },
      },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['mod', 'task'] },
      { kind: 'data', from: ['mod', 'text'], to: ['out', 'text'] },
    ],
  };
}
function callGraph(workflowId: string, version?: number): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'call',
        type: 'call',
        config: { workflowId, ...(version !== undefined ? { version } : {}) },
      },
      { id: 'after', type: 'template', config: { template: 'A:{{text}}' } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['call', 'task'] },
      { kind: 'data', from: ['call', 'text'], to: ['after', 'text'] },
      { kind: 'data', from: ['after', 'text'], to: ['out', 'text'] },
    ],
  };
}
function renamedOutputGraph(template: string, output: string): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'tmpl', type: 'template', config: { template } },
      { id: 'out', type: 'end', config: { inputs: { [output]: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['tmpl', 'task'] },
      { kind: 'data', from: ['tmpl', 'text'], to: ['out', output] },
    ],
  };
}
function resourceFile(kind: 'module' | 'workflow', id: string, name: string, value: unknown) {
  return {
    format: 'weave.resource/1',
    kind,
    id,
    name,
    versions: [{ version: 1, createdAt: new Date().toISOString(), value }],
  };
}

test('工程模块：CRUD/版本历史/端口/库条目/旧资源兼容与固定旧版本调用', async (t) => {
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
  assert.equal(
    (await (await http('GET', `projects/${project.id}/modules/echo?version=1`)).json()).value.name,
    '回显模块',
  );
  assert.equal(
    (await (await http('GET', `projects/${project.id}/modules/echo`)).json()).version,
    2,
  );
  const info = service.projects.info(project.id);
  assert.deepEqual(info.modules.map((row) => [row.id, row.version]), [['echo', 2]]);
  assert.deepEqual(
    info.moduleHistory?.map((row) => [row.id, row.version]),
    [
      ['echo', 1],
      ['echo', 2],
    ],
  );
  assert.equal('workflowHistory' in info, false);

  let modules = service.projects.libraryModules(project.id).modules;
  const echo = modules.find((row) => row.id === 'echo')!;
  assert.equal(echo.scope, 'project');
  assert.equal(echo.version, 2);
  assert.deepEqual(echo.versions, [1, 2]);
  assert.equal(echo.editable, true);
  assert.deepEqual(echo.inputs, { task: 'String' });
  assert.deepEqual(echo.outputs, { text: 'String' });
  const builtin = modules.find((row) => row.id === 'requirement-analysis')!;
  assert.equal(builtin.scope, 'builtin');
  assert.equal(builtin.editable, false);
  assert.deepEqual(builtin.versions, [1]);
  assert.deepEqual(builtin.inputs, { brief: 'String' });
  assert.deepEqual(builtin.outputs, { requirement: 'RequirementSpec' });

  mkdirSync(join(projectPath, '.weave', 'modules'), { recursive: true });
  writeFileSync(
    join(projectPath, '.weave', 'modules', 'legacy.json'),
    JSON.stringify(resourceFile('module', 'legacy', '旧模块', { name: '旧模块', description: '旧' })),
  );
  const legacyInfo = service.projects.info(project.id);
  assert.ok(legacyInfo.modules.some((row) => row.id === 'legacy'));
  assert.ok(legacyInfo.moduleHistory?.some((row) => row.id === 'legacy' && row.version === 1));
  modules = service.projects.libraryModules(project.id).modules;
  const legacy = modules.find((row) => row.id === 'legacy')!;
  assert.equal(legacy.editable, true);
  assert.deepEqual(legacy.versions, [1]);
  assert.equal(legacy.inputs, undefined);
  assert.equal(legacy.outputs, undefined);

  service.projects.createWorkflow(project.id, {
    id: 'pinned-wf',
    value: { name: '固定旧版调用', graph: moduleCallerGraph('echo', 1) },
  });
  let run = service.startProject(project.id, { workflowId: 'pinned-wf', inputs: { task: 'hello' } });
  await service.idle();
  assert.deepEqual(service.snapshot(run.runId).output, { text: 'v1:hello' });
  service.projects.createWorkflow(project.id, {
    id: 'latest-wf',
    value: { name: '最新版调用', graph: moduleCallerGraph('echo') },
  });
  run = service.startProject(project.id, { workflowId: 'latest-wf', inputs: { task: 'hello' } });
  await service.idle();
  assert.deepEqual(service.snapshot(run.runId).output, { text: 'v2:hello' });
  service.projects.createWorkflow(project.id, {
    id: 'const-wf',
    value: {
      name: '常量模块',
      graph: {
        nodes: [
          {
            id: 'mod',
            type: 'module',
            config: {
              name: 'echo',
              implementation: 1,
              projectModule: true,
              constants: { task: '常量' },
            },
          },
          { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
        ],
        edges: [{ kind: 'data', from: ['mod', 'text'], to: ['out', 'text'] }],
      },
    },
  });
  run = service.startProject(project.id, { workflowId: 'const-wf', inputs: {} });
  await service.idle();
  assert.deepEqual(service.snapshot(run.runId).output, { text: 'v1:常量' });
  const refs = service.projects
    .libraryModules(project.id)
    .modules.find((row) => row.id === 'echo')!.references;
  assert.ok(refs.some((row) => row.workflowId === 'pinned-wf' && row.nodeId === 'mod'));
  assert.ok(refs.some((row) => row.workflowId === 'latest-wf' && row.nodeId === 'mod'));
  assert.ok(refs.some((row) => row.workflowId === 'const-wf' && row.nodeId === 'mod'));

  service.projects.createWorkflow(project.id, {
    id: 'legacy-wf',
    value: {
      name: '旧模块调用',
      graph: {
        nodes: [
          { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
          { id: 'mod', type: 'module', config: { name: 'legacy', projectModule: true } },
          { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
        ],
        edges: [
          { kind: 'data', from: ['in', 'task'], to: ['mod', 'task'] },
          { kind: 'data', from: ['mod', 'text'], to: ['out', 'text'] },
        ],
      },
    },
  });
  assert.throws(
    () => service.startProject(project.id, { workflowId: 'legacy-wf', inputs: { task: 'x' } }),
    /UNKNOWN_HANDLER|INVALID_MODULE/,
  );

  service.projects.createModule(project.id, { id: 'temp', value: { name: '临时模块', graph: graphV2 } });
  response = await http('DELETE', `projects/${project.id}/modules/temp?expectedVersion=1`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 'temp', deleted: true });
  assert.equal((await http('GET', `projects/${project.id}/modules/temp`)).status, 404);
});

test('call 节点：A 调 B 输出映射、忽略旧版固定配置并检测目标端口变化', async (t) => {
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
  service.projects.createWorkflow(project.id, {
    id: 'A',
    value: { name: 'A流程', graph: callGraph('B', 1) },
  });
  let run = service.startProject(project.id, { workflowId: 'A', inputs: { task: 'hello' } });
  await service.idle();
  let view = service.snapshot(run.runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { text: 'A:B1:hello' });
  assert.deepEqual(service.validateProject(project.id, callGraph('B', 1), 'run', 'A'), {
    valid: true,
  });

  service.projects.updateWorkflow(project.id, 'B', {
    value: { name: 'B流程二', graph: renamedOutputGraph('B2:{{task}}', 'result') },
    expectedVersion: 1,
  });
  assert.throws(() => service.startProject(project.id, { workflowId: 'A', inputs: { task: 'hello' } }), /INVALID_PORT/);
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
    /RESOURCE_NOT_FOUND/,
  );
  assert.throws(
    () => service.validateProject(project.id, callGraph('B', 99), 'run', 'A'),
    /INVALID_PORT/,
  );
  service.projects.createWorkflow(project.id, {
    id: 'const-call',
    value: {
      name: '常量调用',
      graph: {
        nodes: [
          { id: 'call', type: 'call', config: { workflowId: 'B', version: 1, constants: { task: '常量' } } },
          { id: 'out', type: 'end', config: { inputs: { result: 'String' } } },
        ],
        edges: [{ kind: 'data', from: ['call', 'result'], to: ['out', 'result'] }],
      },
    },
  });
  run = service.startProject(project.id, { workflowId: 'const-call', inputs: {} });
  await service.idle();
  assert.deepEqual(service.snapshot(run.runId).output, { result: 'B2:常量' });
});

function directCallGraph(workflowId: string, version?: number): Graph {
  return {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'call',
        type: 'call',
        config: { workflowId, ...(version !== undefined ? { version } : {}) },
      },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['call', 'task'] },
      { kind: 'data', from: ['call', 'text'], to: ['out', 'text'] },
    ],
  };
}

test('递归检测：A↔B、自调用、经工程模块与子图的环在启动/严格校验报完整路径，草稿保存允许', async (t) => {
  const { service, project } = setup(t);
  const { call: http } = await serve(t, service);
  service.projects.createWorkflow(project.id, {
    id: 'B',
    value: { name: 'B流程', graph: echoGraph('B:{{task}}') },
  });
  service.projects.createWorkflow(project.id, {
    id: 'A',
    value: { name: 'A流程', graph: directCallGraph('B') },
  });
  assert.deepEqual(service.validateProject(project.id, directCallGraph('B'), 'run', 'A'), {
    valid: true,
  });
  service.projects.updateWorkflow(project.id, 'B', {
    value: { name: 'B流程', graph: directCallGraph('A') },
    expectedVersion: 1,
  });
  const cyclic = directCallGraph('B');
  const error = (() => {
    try {
      service.validateProject(project.id, cyclic, 'run', 'A');
    } catch (cause) {
      return cause as Error;
    }
    throw Error('EXPECTED_FAILURE');
  })();
  assert.match(error.message, /^WORKFLOW_RECURSION /);
  assert.match(error.message, /A流程 \(A\) -> B流程 \(B\) -> A流程 \(A\)/);
  const runsBefore = service.projects.runs(project.id).length;
  assert.throws(
    () => service.startProject(project.id, { workflowId: 'A', inputs: { task: 'x' } }),
    /WORKFLOW_RECURSION .*A流程 \(A\) -> B流程 \(B\) -> A流程 \(A\)/,
  );
  assert.equal(service.projects.runs(project.id).length, runsBefore);
  assert.deepEqual(service.validateProject(project.id, cyclic, 'draft', 'A'), { valid: true });
  const httpRun = await http('POST', `projects/${project.id}/validate`, {
    graph: cyclic,
    workflowId: 'A',
  });
  assert.equal(httpRun.status, 400);
  const httpBody = await httpRun.json();
  assert.equal(httpBody.code, 'WORKFLOW_RECURSION');
  assert.match(httpBody.message, /A流程 \(A\) -> B流程 \(B\) -> A流程 \(A\)/);
  const httpDraft = await http('POST', `projects/${project.id}/validate`, {
    graph: cyclic,
    workflowId: 'A',
    mode: 'draft',
  });
  assert.equal(httpDraft.status, 200);
  assert.deepEqual(await httpDraft.json(), { valid: true });

  service.projects.createWorkflow(project.id, {
    id: 'C',
    value: { name: 'C流程', graph: echoGraph('C:{{task}}') },
  });
  service.projects.updateWorkflow(project.id, 'C', {
    value: { name: 'C流程', graph: directCallGraph('C') },
    expectedVersion: 1,
  });
  const selfError = (() => {
    try {
      service.validateProject(project.id, directCallGraph('C'), 'run', 'C');
    } catch (cause) {
      return cause as Error;
    }
    throw Error('EXPECTED_FAILURE');
  })();
  assert.equal(selfError.message, 'WORKFLOW_RECURSION C流程 (C) -> C流程 (C)');

  const moduleGraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'mod', type: 'module', config: { name: 'M', projectModule: true } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['mod', 'task'] },
      { kind: 'data', from: ['mod', 'text'], to: ['out', 'text'] },
    ],
  };
  service.projects.createModule(project.id, {
    id: 'M',
    value: { name: 'M模块', graph: echoGraph('M:{{task}}') },
  });
  service.projects.createWorkflow(project.id, {
    id: 'MA',
    value: { name: 'MA流程', graph: moduleGraph },
  });
  service.projects.updateModule(project.id, 'M', {
    value: { name: 'M模块', graph: directCallGraph('MA') },
    expectedVersion: 1,
  });
  const moduleError = (() => {
    try {
      service.validateProject(project.id, moduleGraph, 'run', 'MA');
    } catch (cause) {
      return cause as Error;
    }
    throw Error('EXPECTED_FAILURE');
  })();
  assert.match(
    moduleError.message,
    /^WORKFLOW_RECURSION MA流程 \(MA\) -> 模块 M模块 \(M\) -> MA流程 \(MA\)/,
  );

  const subgraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'sub', type: 'subgraph', config: { graph: directCallGraph('S') } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['sub', 'task'] },
      { kind: 'data', from: ['sub', 'text'], to: ['out', 'text'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'S',
    value: { name: 'S流程', graph: subgraph },
  });
  assert.throws(
    () => service.validateProject(project.id, subgraph, 'run', 'S'),
    /WORKFLOW_RECURSION S流程 \(S\) -> S流程 \(S\)/,
  );
});

test('同一模块调用两次：局部 run 上下文池按模块实例隔离，互不注入对方条目', async (t) => {
  const transport = scripted(answer('甲结果'), answer('乙结果'));
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const moduleGraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'pool',
        type: 'context',
        config: {
          poolId: 'local',
          name: '局部池',
          scope: 'run',
          initial: 'L0',
          rules: { read: 'each', write: ['final_reply'] },
        },
      },
      {
        id: 'agent',
        type: 'agent',
        config: {
          definition: {
            name: '模块代理',
            systemPrompt: '模块代理',
            tools: [],
            inputs: [{ name: 'task', type: 'String', required: true }],
            contexts: [{ name: 'shared', access: 'readwrite' }],
          },
        },
      },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['pool', 'readwrite'], to: ['agent', 'shared'] },
      { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
    ],
  };
  service.projects.createModule(project.id, {
    id: 'localmod',
    value: { name: '局部模块', graph: moduleGraph },
  });
  const workflow: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'm1',
        type: 'module',
        config: { name: 'localmod', implementation: 1, projectModule: true },
      },
      {
        id: 'm2',
        type: 'module',
        config: { name: 'localmod', implementation: 1, projectModule: true },
      },
      { id: 'out', type: 'end', config: { inputs: { a: 'String', b: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['m1', 'task'] },
      { kind: 'data', from: ['m1', 'text'], to: ['m2', 'task'] },
      { kind: 'data', from: ['m1', 'text'], to: ['out', 'a'] },
      { kind: 'data', from: ['m2', 'text'], to: ['out', 'b'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'twice',
    value: { name: '同模块两次', graph: workflow },
  });
  const run = service.startProject(project.id, {
    workflowId: 'twice',
    inputs: { task: '甲任务' },
  });
  await service.idle();
  const view = service.snapshot(run.runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { a: '甲结果', b: '乙结果' });
  assert.equal(transport.requests.length, 2);
  assert.match(requestText(transport.requests[0]), /L0/);
  const loaded = service.load(view.id);
  const agents = Object.values(loaded.agents);
  const first = agents.find((agent) => agent.invocations[0].input === '甲任务')!;
  const second = agents.find((agent) => agent.invocations[0].input === '甲结果')!;
  assert.ok(first && second, '两个模块实例应各自创建 Agent 实例');
  const firstInjections = first.invocations[0].requests[0].injections ?? [];
  const secondInjections = second.invocations[0].requests[0].injections ?? [];
  assert.ok(firstInjections.some((row) => row.text.includes('L0')));
  assert.ok(secondInjections.some((row) => row.text.includes('L0')));
  assert.equal(secondInjections.some((row) => row.text.includes('甲结果')), false);
  const pools = view.contexts ?? [];
  const byText = (text: string) =>
    pools.filter((pool) => pool.entries.some((entry) => entry.text === text));
  const poolsA = byText('甲结果');
  const poolsB = byText('乙结果');
  assert.equal(poolsA.length, 1);
  assert.equal(poolsB.length, 1);
  assert.notEqual(poolsA[0].id, poolsB[0].id);
  assert.match(poolsA[0].id, /:local$/);
  assert.match(poolsB[0].id, /:local$/);
  assert.equal(poolsA[0].entries.some((entry) => entry.text === '乙结果'), false);
  assert.equal(poolsB[0].entries.some((entry) => entry.text === '甲结果'), false);
});

test('模块实例显式连接同一工程池时共享条目，不按实例隔离', async (t) => {
  const transport = scripted(answer('共享甲'), answer('共享乙'));
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const moduleGraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'pool',
        type: 'context',
        config: {
          poolId: 'sharedpool',
          name: '共享池',
          scope: 'project',
          initial: 'S0',
          rules: { read: 'each', write: ['final_reply'] },
        },
      },
      {
        id: 'agent',
        type: 'agent',
        config: {
          definition: {
            name: '共享代理',
            systemPrompt: '共享代理',
            tools: [],
            inputs: [{ name: 'task', type: 'String', required: true }],
            contexts: [{ name: 'shared', access: 'readwrite' }],
          },
        },
      },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['pool', 'readwrite'], to: ['agent', 'shared'] },
      { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
    ],
  };
  service.projects.createModule(project.id, {
    id: 'sharedmod',
    value: { name: '共享模块', graph: moduleGraph },
  });
  const workflow: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'm1',
        type: 'module',
        config: { name: 'sharedmod', implementation: 1, projectModule: true },
      },
      {
        id: 'm2',
        type: 'module',
        config: { name: 'sharedmod', implementation: 1, projectModule: true },
      },
      { id: 'out', type: 'end', config: { inputs: { a: 'String', b: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['m1', 'task'] },
      { kind: 'data', from: ['m1', 'text'], to: ['m2', 'task'] },
      { kind: 'data', from: ['m1', 'text'], to: ['out', 'a'] },
      { kind: 'data', from: ['m2', 'text'], to: ['out', 'b'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'shared-wf',
    value: { name: '共享池模块', graph: workflow },
  });
  const run = service.startProject(project.id, {
    workflowId: 'shared-wf',
    inputs: { task: '甲任务' },
  });
  await service.idle();
  const view = service.snapshot(run.runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { a: '共享甲', b: '共享乙' });
  const loaded = service.load(view.id);
  const agents = Object.values(loaded.agents);
  const second = agents.find((agent) => agent.invocations[0].input === '共享甲')!;
  const secondInjections = second.invocations[0].requests[0].injections ?? [];
  assert.ok(secondInjections.some((row) => row.text.includes('S0')));
  assert.ok(secondInjections.some((row) => row.text.includes('共享甲')));
  const resource = service.context(project.id, 'sharedpool').value;
  assert.deepEqual(
    resource.entries.map((entry) => entry.text),
    ['S0', '共享甲', '共享乙'],
  );
  const pool = view.contexts!.find((row) => row.id === 'sharedpool')!;
  assert.deepEqual(
    pool.entries.map((entry) => entry.text),
    ['S0', '共享甲', '共享乙'],
  );
  assert.equal(
    (view.contexts ?? []).some((row) => row.id.includes(':sharedpool')),
    false,
  );
});

test('call/module 展开后的等待、最终结果与取消状态可追踪', async (t) => {
  const { service, project } = setup(t);
  const askGraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'ask',
        type: 'question',
        config: { question: '继续？', type: 'text', required: true, title: '请确认' },
      },
      { id: 'out', type: 'end', config: { inputs: { answer: 'String' } } },
    ],
    edges: [
      { kind: 'control', from: 'in', to: 'ask' },
      { kind: 'data', from: ['ask', 'answer'], to: ['out', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'ASK',
    value: { name: 'ASK流程', graph: askGraph },
  });
  const callAsk: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'call', type: 'call', config: { workflowId: 'ASK' } },
      { id: 'out', type: 'end', config: { inputs: { answer: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['call', 'task'] },
      { kind: 'data', from: ['call', 'answer'], to: ['out', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'CALL-ASK',
    value: { name: '调用提问流程', graph: callAsk },
  });
  const started = service.startProject(project.id, {
    workflowId: 'CALL-ASK',
    inputs: { task: '启动' },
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
  assert.equal(view.contextInjections, undefined);

  const cancelledRun = service.startProject(project.id, {
    workflowId: 'CALL-ASK',
    inputs: { task: '取消测试' },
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
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'mod', type: 'module', config: { name: 'askmod', projectModule: true } },
      { id: 'out', type: 'end', config: { inputs: { answer: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['mod', 'task'] },
      { kind: 'data', from: ['mod', 'answer'], to: ['out', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'MOD-ASK',
    value: { name: '模块提问流程', graph: moduleAsk },
  });
  const moduleRun = service.startProject(project.id, {
    workflowId: 'MOD-ASK',
    inputs: { task: '模块启动' },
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
