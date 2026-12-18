import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service, createHttp } from '@weave/core';
import type {
  AgentDefinition,
  AgentTestResult,
  LibraryAgent,
} from '@weave/core/public';
import type { Client, Model } from '@weave/llm-api';
import { answer, call, model, scripted } from '../fixtures/model';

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
function setup(
  t: TestContext,
  options: { client?: (m: Model) => Client; templates?: string | false } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'weave agent test '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const service = new Service({
    filename: join(root, 'state.db'),
    stateDir: join(root, 'local'),
    ...(options.templates === false ? {} : { templates: options.templates ?? TEMPLATES }),
    defaults,
    ...(options.client ? { client: options.client } : {}),
  });
  t.after(() => service.close());
  const project = service.projects.create({
    name: 'Agent 工程',
    path: dir('project'),
    templateId: 'blank',
  });
  return { service, project, projectPath: project.path };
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

test('试运行只读模板：读文件成功、伪造写入被拒、finish_task 提交 verdict 且不产生运行记录', async (t) => {
  const transport = scripted(
    answer(
      '读取中',
      call('read_file', { path: 'sample.txt' }),
      call('write_file', { path: 'forged.txt', content: '不应写入' }),
    ),
    answer('审查完成', call('finish_task', { outputs: { verdict: { passed: true, issues: [] } } })),
  );
  const { service, project, projectPath } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  writeFileSync(join(projectPath, 'sample.txt'), 'one\ntwo\n');
  const result = await service.testAgent(project.id, {
    agentId: 'readonly-reviewer',
    inputs: { task: '审查 sample.txt' },
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.status, 'completed');
  assert.equal(result.completion, 'explicit');
  assert.equal(result.text, '审查完成');
  assert.equal(result.agent, '只读审查者');
  assert.equal(result.model, 'fixture');
  assert.equal(result.steps, 2);
  assert.deepEqual(result.outputs, {
    text: '审查完成',
    verdict: { passed: true, issues: [] },
  });
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.input.task, '审查 sample.txt');
  assert.deepEqual(result.input.values, { task: '审查 sample.txt' });
  assert.deepEqual(
    result.tools.map((row) => [row.name, row.status, row.code]),
    [
      ['read_file', 'success', undefined],
      ['write_file', 'error', 'TOOL_UNAVAILABLE'],
      ['finish_task', 'success', undefined],
    ],
  );
  assert.match(result.tools[0].text ?? '', /one/);
  assert.equal((result.tools[0].data as { path?: string }).path, 'sample.txt');
  assert.deepEqual(
    result.replies.map((row) => [row.step, row.kind, row.status]),
    [
      [1, 'business', 'completed'],
      [2, 'business', 'completed'],
    ],
  );
  assert.equal(result.replies[0].text, '读取中');
  assert.equal(result.replies[1].text, '审查完成');
  assert.equal(existsSync(join(projectPath, 'forged.txt')), false);
  assert.deepEqual(service.projects.runs(project.id), []);
  assert.deepEqual(readdirSync(join(projectPath, '.weave', 'runs')), []);
  assert.deepEqual(service.db.runs(), []);
});

test('试运行草稿定义优先，缺必填输出只报缺项不补值', async (t) => {
  const transport = scripted(answer('审查完毕'));
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const definition: AgentDefinition = {
    name: '草稿审查',
    systemPrompt: '只读检查',
    tools: ['read_file'],
    inputs: [{ name: 'task', type: 'String', required: true }],
    outputs: [{ name: 'verdict', type: 'JSON', required: true }],
  };
  const result = await service.testAgent(project.id, {
    definition,
    agentId: 'readonly-reviewer',
    inputs: { task: '检查' },
  });
  assert.equal(result.agent, '草稿审查');
  assert.equal(result.status, 'completed');
  assert.equal(result.ok, false);
  assert.equal(result.completion, 'natural');
  assert.equal(result.text, '审查完毕');
  assert.deepEqual(result.missing, ['verdict']);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.outputs, { text: '审查完毕' });
  assert.deepEqual(result.tools, []);
  assert.deepEqual(
    result.replies.map((row) => [row.step, row.kind, row.status]),
    [[1, 'business', 'completed']],
  );
});

test('试运行文件写入真实生效，ask 的 Shell 被拒绝而明确允许的 Shell 执行', async (t) => {
  const transport = scripted(
    answer(
      '写入',
      call('write_file', { path: 'out.txt', content: 'hello' }),
      call('shell', { command: `node -e "require('fs').writeFileSync('denied.txt','x')"` }),
    ),
    answer('完成', call('finish_task', { outputs: { report: 'done' } })),
    answer('执行', call('shell', { command: `node -e "require('fs').writeFileSync('allowed.txt','yes')"` })),
    answer('再次完成', call('finish_task', { outputs: { report: 'done' } })),
  );
  const { service, project, projectPath } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const definition: AgentDefinition = {
    name: '写入者',
    systemPrompt: '写文件',
    tools: ['write_file', 'shell'],
    inputs: [{ name: 'task', type: 'String', required: true }],
    outputs: [{ name: 'report', type: 'String', required: true }],
  };
  const first = await service.testAgent(project.id, { definition, inputs: { task: '写文件' } });
  assert.equal(first.ok, true, JSON.stringify(first.errors));
  assert.deepEqual(
    first.tools.map((row) => [row.name, row.status, row.code]),
    [
      ['write_file', 'success', undefined],
      ['shell', 'error', 'DENIED'],
      ['finish_task', 'success', undefined],
    ],
  );
  assert.equal(first.outputs.report, 'done');
  assert.equal(existsSync(join(projectPath, 'out.txt')), true);
  assert.equal(readdirSync(projectPath).includes('denied.txt'), false);
  const workspace = service.projects.ensureWorkspace(project.id);
  service.library.publish(
    'workspaces',
    { ...workspace.value, grants: { ...workspace.value.grants, shell: 'allow' } },
    project.id,
    workspace.version,
  );
  const second = await service.testAgent(project.id, { definition, inputs: { task: '执行命令' } });
  assert.equal(second.ok, true, JSON.stringify(second.errors));
  assert.deepEqual(
    second.tools.map((row) => [row.name, row.status, row.code]),
    [
      ['shell', 'success', undefined],
      ['finish_task', 'success', undefined],
    ],
  );
  assert.equal(existsSync(join(projectPath, 'allowed.txt')), true);
});

test('试运行步骤上限与业务提问返回等待或工具错误而不真实阻塞', async (t) => {
  const transport = scripted(
    answer('', call('read_file', { path: 'missing.txt' })),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '继续？' }] })),
    answer('完成'),
    { status: 'incomplete', text: '断流', blocks: [], code: 'DISCONNECTED' },
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const limited: AgentDefinition = {
    name: '限步角色',
    systemPrompt: '检查',
    tools: ['read_file'],
    maxSteps: 1,
    inputs: [{ name: 'task', type: 'String', required: true }],
    outputs: [{ name: 'verdict', type: 'JSON', required: true }],
  };
  const waiting = await service.testAgent(project.id, { definition: limited, inputs: { task: '检查' } });
  assert.equal(waiting.ok, false);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.reason, 'step_limit');
  assert.equal(waiting.completion, undefined);
  assert.equal(waiting.steps, 1);
  assert.deepEqual(
    waiting.replies.map((row) => [row.step, row.kind, row.status]),
    [[1, 'business', 'completed']],
  );
  assert.equal(waiting.tools[0].name, 'read_file');
  assert.deepEqual(waiting.missing, ['verdict']);
  assert.deepEqual(waiting.outputs, { text: '' });

  const asking: AgentDefinition = {
    name: '提问角色',
    systemPrompt: '提问',
    tools: ['ask_user'],
    inputs: [{ name: 'task', type: 'String', required: true }],
  };
  const replied = await service.testAgent(project.id, { definition: asking, inputs: { task: '提问' } });
  assert.equal(replied.ok, true, JSON.stringify(replied.errors));
  assert.equal(replied.status, 'completed');
  assert.equal(replied.completion, 'natural');
  assert.equal(replied.text, '完成');
  assert.deepEqual(
    replied.tools.map((row) => [row.name, row.status, row.code]),
    [['ask_user', 'error', 'TEST_INTERACTION_REQUIRED']],
  );
  assert.deepEqual(replied.outputs, { text: '完成', data: {} });

  const interrupted: AgentDefinition = {
    name: '中断角色',
    systemPrompt: '回答',
    tools: [],
    inputs: [{ name: 'task', type: 'String', required: true }],
  };
  const broken = await service.testAgent(project.id, {
    definition: interrupted,
    inputs: { task: '回答' },
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.status, 'waiting');
  assert.equal(broken.reason, 'model_interrupted');
  assert.equal(broken.text, '');
  assert.deepEqual(broken.errors, ['DISCONNECTED']);
  assert.deepEqual(
    broken.replies.map((row) => [row.step, row.status, row.code]),
    [[1, 'incomplete', 'DISCONNECTED']],
  );
});

test('试运行前置错误：缺凭据、未知角色、缺输入与非法定义', async (t) => {
  const { service, project } = setup(t);
  const definition: AgentDefinition = {
    name: '草稿',
    systemPrompt: '检查',
    tools: ['read_file'],
    inputs: [{ name: 'task', type: 'String', required: true }],
  };
  await assert.rejects(
    service.testAgent(project.id, { agentId: 'readonly-reviewer', inputs: { task: '检查' } }),
    /MISSING_CREDENTIAL default/,
  );
  await assert.rejects(
    service.testAgent(project.id, { agentId: 'ghost', inputs: { task: '检查' } }),
    /RESOURCE_NOT_FOUND/,
  );
  await assert.rejects(
    service.testAgent(project.id, { definition, inputs: {} }),
    /MISSING_REQUIRED_INPUT task/,
  );
  await assert.rejects(
    service.testAgent(project.id, {
      definition: { ...definition, outputs: [{ name: 'text', type: 'String' }] },
      inputs: { task: '检查' },
    }),
    /INVALID_AGENT/,
  );
  await assert.rejects(
    service.testAgent(project.id, { definition: { ...definition, inputs: [{ name: 'x', type: 'Nope' }] }, inputs: {} }),
    /INVALID_AGENT/,
  );
});

test('HTTP：试运行端点、内置角色模板、LibraryAgent.value 与发布复制保留新字段', async (t) => {
  const transport = scripted(
    answer('读取', call('read_file', { path: 'sample.txt' })),
    answer('审查完成', call('finish_task', { outputs: { verdict: { passed: true, issues: [] } } })),
  );
  const { service, project, projectPath } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const { call: http } = await serve(t, service);

  let response = await http('GET', `projects/${project.id}/library/agents`);
  assert.equal(response.status, 200);
  let agents = (await response.json()).agents as LibraryAgent[];
  const reviewer = agents.find((row) => row.id === 'readonly-reviewer')!;
  assert.equal(reviewer.scope, 'builtin');
  assert.equal(reviewer.builtIn, true);
  assert.deepEqual(
    reviewer.value,
    JSON.parse(readFileSync(join(TEMPLATES, 'agents', 'readonly-reviewer.json'), 'utf8')),
  );
  assert.equal(reviewer.value.name, '只读审查者');
  assert.deepEqual(reviewer.value.tools, ['read_file', 'glob', 'grep']);
  assert.equal(reviewer.value.tools!.includes('write_file'), false);
  assert.equal(reviewer.value.tools!.includes('shell'), false);
  assert.equal(reviewer.value.tools!.includes('ask_user'), false);
  assert.ok(
    reviewer.value.outputs?.some(
      (field) => field.name === 'verdict' && field.type === 'JSON' && field.required === true && field.kind === 'json',
    ),
  );
  assert.ok(reviewer.value.inputs?.some((field) => field.name === 'task' && field.required === true));
  const writer = agents.find((row) => row.id === 'code-writer')!;
  assert.deepEqual(
    writer.value,
    JSON.parse(readFileSync(join(TEMPLATES, 'agents', 'code-writer.json'), 'utf8')),
  );
  assert.equal(writer.value.name, '代码编写者');
  assert.deepEqual(writer.value.tools, [
    'read_file',
    'glob',
    'grep',
    'write_file',
    'apply_patch',
    'shell',
    'shell_stop',
  ]);
  assert.ok(
    writer.value.outputs?.some(
      (field) => field.name === 'files' && field.type === 'JSON' && field.required === true && field.kind === 'files',
    ),
  );
  assert.ok(
    writer.value.inputs?.some(
      (field) => field.name === 'role' && field.required === false && field.defaultValue === '实现者',
    ),
  );

  response = await http('POST', `projects/${project.id}/library/agents/import`, {
    id: 'code-writer',
    scope: 'builtin',
    targetId: 'writer',
  });
  assert.equal(response.status, 200);
  const imported = await response.json();
  assert.equal(imported.id, 'writer');
  assert.equal('builtIn' in imported.value, false);
  assert.deepEqual(imported.value.inputs, writer.value.inputs);
  assert.deepEqual(imported.value.outputs, writer.value.outputs);

  const custom: AgentDefinition = {
    name: '自定义审查',
    systemPrompt: '检查',
    tools: ['read_file'],
    inputs: [{ name: 'task', type: 'String', required: true }],
    outputs: [{ name: 'verdict', type: 'JSON', required: true, kind: 'json' }],
    agentManage: true,
  };
  response = await http('POST', `projects/${project.id}/agents`, { id: 'custom', value: custom });
  assert.equal(response.status, 200);
  const created = await response.json();
  assert.equal(created.version, 1);
  assert.deepEqual(created.value.inputs, custom.inputs);
  assert.deepEqual(created.value.outputs, custom.outputs);
  assert.equal(created.value.agentManage, true);

  response = await http('POST', `projects/${project.id}/library/agents/publish`, {
    agentId: 'custom',
    globalId: 'custom-global',
  });
  assert.equal(response.status, 200);
  const published = await response.json();
  assert.equal(published.version, 1);
  assert.equal('builtIn' in published.value, false);
  assert.deepEqual(published.value.outputs, custom.outputs);
  assert.equal(published.value.agentManage, true);

  response = await http('POST', `projects/${project.id}/library/agents/import`, {
    id: 'custom-global',
    scope: 'global',
    targetId: 'custom-copy',
    name: '副本审查',
  });
  assert.equal(response.status, 200);
  const copied = await response.json();
  assert.equal(copied.value.name, '副本审查');
  assert.deepEqual(copied.value.inputs, custom.inputs);
  assert.deepEqual(copied.value.outputs, custom.outputs);
  assert.equal(copied.value.agentManage, true);

  agents = (await (await http('GET', `projects/${project.id}/library/agents`)).json()).agents;
  const current = agents.find((row) => row.id === 'custom-copy' && row.scope === 'project')!;
  assert.equal(current.value.agentManage, true);
  assert.deepEqual(current.value.outputs, custom.outputs);

  writeFileSync(join(projectPath, 'sample.txt'), 'hello\n');
  response = await http('POST', `projects/${project.id}/agents/test`, {
    agentId: 'readonly-reviewer',
    inputs: { task: '审查 sample.txt' },
  });
  assert.equal(response.status, 200);
  const result = (await response.json()) as AgentTestResult;
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.agent, '只读审查者');
  assert.equal(result.text, '审查完成');
  assert.deepEqual(result.outputs.verdict, { passed: true, issues: [] });
  assert.deepEqual(
    result.tools.map((row) => [row.name, row.status]),
    [
      ['read_file', 'success'],
      ['finish_task', 'success'],
    ],
  );
  assert.deepEqual(service.projects.runs(project.id), []);

  response = await http('POST', `projects/${project.id}/agents/test`, {
    agentId: 'ghost',
    inputs: { task: '审查' },
  });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, 'RESOURCE_NOT_FOUND');
});
