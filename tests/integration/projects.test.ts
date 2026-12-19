import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import type { Graph } from '@weave/core/public';
import { answer, scripted, model } from '../fixtures/model';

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
const agentGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    {
      id: 'agent',
      type: 'agent',
      config: { definition: { name: 'editor', systemPrompt: '编辑任务', tools: ['read_file'] } },
    },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
    { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
  ],
};
const waitGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: {} } },
    {
      id: 'q',
      type: 'tool',
      config: { name: 'ask_user', arguments: { questions: [{ question: '继续？', type: 'text' }] } },
    },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'control', from: 'in', to: 'q' },
    { kind: 'data', from: ['q', 'text'], to: ['out', 'text'] },
  ],
};
function harness(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave project http '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const create = (options: { db?: string; stateDir?: string; client?: boolean } = {}) => {
    const transport =
      options.client === false ? undefined : scripted(answer('完成'), answer('完成'), answer('完成'));
    return new Service({
      filename: join(root, options.db ?? 'state.db'),
      stateDir: join(root, options.stateDir ?? 'local'),
      templates: TEMPLATES,
      defaults: { ...defaults, key: 'fixture-key' },
      ...(transport ? { client: (m) => ({ ...transport.client, model: m }) } : {}),
    });
  };
  const serve = async (service: Service) => {
    const server = createHttp(service).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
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
    const call = async (
      method: string,
      route: string,
      body?: unknown,
      extra: Record<string, string> = {},
    ) =>
      fetch(base + route, {
        method,
        headers: { ...headers, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { base, headers, call, service };
  };
  return { root, dir, create, serve };
}

test('HTTP：模板、工程创建更新、工作流与角色当前定义、校验、关闭与最近记录', async (t) => {
  const { dir, create, serve } = harness(t);
  const service = create();
  const { base, call } = await serve(service);
  assert.equal((await fetch(base + 'project-templates')).status, 403);
  const templates = (await (await call('GET', 'project-templates')).json()) as {
    id: string;
    defaultWorkflow: string;
  }[];
  assert.deepEqual(
    templates.map((row) => row.id),
    ['agent-execution', 'blank', 'group-chat', 'requirement-analysis', 'software-development'],
  );

  const projectDir = dir('http-project');
  writeFileSync(join(projectDir, '业务.txt'), '保持');
  const createdRes = await call('POST', 'projects', {
    name: 'HTTP 工程',
    path: projectDir,
    templateId: 'blank',
  });
  assert.equal(createdRes.status, 200);
  const info = await createdRes.json();
  assert.equal(info.name, 'HTTP 工程');
  assert.equal(info.path, projectDir);
  assert.deepEqual(
    info.workflows.map((row: { id: string }) => row.id),
    ['main'],
  );
  assert.equal(readFileSync(join(projectDir, '业务.txt'), 'utf8'), '保持');
  assert.equal((await call('POST', 'projects', { name: '重复', path: projectDir })).status, 409);

  const recent = (await (await call('GET', 'projects/recent')).json()) as {
    projectId: string;
    exists: boolean;
    templateId?: string;
  }[];
  assert.deepEqual(
    recent.map((row) => [row.projectId, row.exists, row.templateId]),
    [[info.id, true, 'blank']],
  );
  assert.equal((await call('GET', 'projects/' + info.id)).status, 200);
  assert.equal((await call('GET', 'projects/nope')).status, 404);

  const updated = (await (
    await call('PUT', 'projects/' + info.id, { name: '改名工程', defaultModelId: 'default' })
  ).json()) as { name: string; defaultModelId?: string };
  assert.equal(updated.name, '改名工程');
  assert.equal(updated.defaultModelId, 'default');
  const cleared = (await (await call('PUT', 'projects/' + info.id, { defaultModelId: null })).json()) as {
    defaultModelId?: string;
  };
  assert.equal(cleared.defaultModelId, undefined);
  assert.equal(
    ((await (await call('GET', 'projects/recent')).json()) as { name: string }[])[0].name,
    '改名工程',
  );

  const main = info.workflows[0];
  const createdFlow = await call('POST', `projects/${info.id}/workflows`, {
    id: 'extra',
    value: { name: '额外流程', graph: main.value.graph },
  });
  assert.equal(createdFlow.status, 200);
  const flow = await createdFlow.json();
  assert.deepEqual(Object.keys(flow).sort(), ['id', 'value', 'version']);
  assert.equal(flow.id, 'extra');
  assert.equal(flow.version, 1);
  const savedFlow = await (
    await call('PUT', `projects/${info.id}/workflows/extra`, {
      value: { name: '额外流程二', graph: main.value.graph },
      expectedVersion: 1,
      note: '第二版',
    })
  ).json();
  assert.equal(savedFlow.version, 2);
  const conflict = await call('PUT', `projects/${info.id}/workflows/extra`, {
    value: { name: '冲突', graph: main.value.graph },
    expectedVersion: 1,
  });
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.code, 'VERSION_CONFLICT');
  assert.equal(conflictBody.currentVersion, 2);
  const versionedFlow = await call('GET', `projects/${info.id}/workflows/extra?version=1`);
  assert.equal(versionedFlow.status, 400);
  assert.equal((await versionedFlow.json()).code, 'INVALID_VERSION');

  const createdAgent = await call('POST', `projects/${info.id}/agents`, {
    id: 'role',
    value: { name: '角色', systemPrompt: '角色指令', tools: ['read_file'], maxSteps: 2 },
    note: '初版',
  });
  assert.equal(createdAgent.status, 200);
  const agent = await createdAgent.json();
  assert.equal(agent.version, 1);
  const savedAgent = await (
    await call('PUT', `projects/${info.id}/agents/role`, {
      value: { ...agent.value, name: '角色二' },
      expectedVersion: 1,
    })
  ).json();
  assert.equal(savedAgent.version, 2);
  const badAgent = await call('PUT', `projects/${info.id}/agents/role`, {
    value: { ...agent.value, tools: ['bad_tool'] },
    expectedVersion: 2,
  });
  assert.equal(badAgent.status, 400);
  assert.equal((await badAgent.json()).code, 'INVALID_AGENT_TEMPLATE');
  const staleAgent = await call('DELETE', `projects/${info.id}/agents/role?expectedVersion=1`);
  assert.equal(staleAgent.status, 409);
  assert.equal((await staleAgent.json()).currentVersion, 2);
  assert.equal((await call('DELETE', `projects/${info.id}/agents/role?expectedVersion=2`)).status, 200);
  assert.equal((await call('GET', `projects/${info.id}/agents/role`)).status, 404);

  assert.deepEqual(
    await (await call('POST', `projects/${info.id}/validate`, { graph: main.value.graph })).json(),
    { valid: true },
  );
  assert.equal(
    (await call('POST', `projects/${info.id}/validate`, { graph: { nodes: [], edges: [] } })).status,
    400,
  );
  assert.deepEqual(await (await call('POST', `projects/${info.id}/close`)).json(), {
    id: info.id,
    closed: true,
    terminals: { projectId: info.id, closed: [], failed: [] },
  });
  assert.deepEqual(await (await call('DELETE', `projects/recent/${info.id}`)).json(), {
    projectId: info.id,
    forgotten: true,
  });
  assert.equal(existsSync(projectDir), true);
  assert.equal(((await (await call('GET', 'projects/recent')).json()) as unknown[]).length, 0);
  // Forgetting the recent entry does not revoke access through the local workspace record.
  assert.equal((await call('GET', 'projects/' + info.id)).status, 200);
});

test('HTTP：复制件冲突、另存为、目录迁移预览与执行', async (t) => {
  const { root, dir, create, serve } = harness(t);
  const service = create();
  const { call } = await serve(service);
  const projectDir = dir('copy-source');
  const created = await (
    await call('POST', 'projects', {
      name: '原件',
      path: projectDir,
      templateId: 'blank',
    })
  ).json();
  const copyDir = join(root, 'copy-target');
  cpSync(projectDir, copyDir, { recursive: true });
  const conflict = await call('POST', 'projects/open', { path: copyDir });
  assert.equal(conflict.status, 409);
  const body = await conflict.json();
  assert.equal(body.code, 'PROJECT_COPY_DETECTED');
  assert.ok(body.message.includes(projectDir));
  const saved = await (await call('POST', 'projects/open', { path: copyDir, saveAs: true })).json();
  assert.notEqual(saved.id, created.id);
  assert.equal(saved.path, copyDir);

  const targetDir = dir('move-target');
  writeFileSync(join(targetDir, '目标业务.txt'), '保留');
  const preview = await (
    await call('GET', `projects/${created.id}/move-preview?path=${encodeURIComponent(targetDir)}`)
  ).json();
  assert.equal(preview.projectId, created.id);
  assert.equal(preview.from, projectDir);
  assert.equal(preview.to, targetDir);
  assert.deepEqual(preview.contents, ['agents', 'project.json', 'runs', 'workflows']);
  assert.ok(preview.kept.some((row: string) => row.includes('.weave.bak')));
  assert.deepEqual(preview.requiresReauth, ['目录授权', '工具授权']);
  assert.equal(preview.activeRuns, 0);
  const current = await (await call('GET', `projects/${created.id}`)).json();
  const moved = await (
    await call('POST', `projects/${created.id}/move`, {
      path: targetDir,
      expectedVersion: current.workspaceVersion,
    })
  ).json();
  assert.equal(moved.path, targetDir);
  assert.equal(existsSync(join(targetDir, '.weave/project.json')), true);
  assert.equal(existsSync(join(projectDir, '.weave')), false);
  assert.equal(existsSync(join(projectDir, '.weave.bak')), true);
  assert.equal(readFileSync(join(targetDir, '目标业务.txt'), 'utf8'), '保留');

  const otherDir = dir('occupied-target');
  const other = await (
    await call('POST', 'projects', {
      name: '目标已有工程',
      path: otherDir,
      templateId: 'blank',
    })
  ).json();
  const occupied = await call('POST', `projects/${created.id}/move`, {
    path: otherDir,
    expectedVersion: (await (await call('GET', `projects/${created.id}`)).json()).workspaceVersion,
  });
  assert.equal(occupied.status, 409);
  const occupiedBody = await occupied.json();
  assert.equal(occupiedBody.code, 'PROJECT_EXISTS');
  assert.ok(occupiedBody.message.includes(other.id));
});

test('HTTP：运行启动、镜像、实时优先、仅文件恢复与活动运行删除限制', async (t) => {
  const { root, dir, create, serve } = harness(t);
  const service = create();
  const { call } = await serve(service);
  const projectDir = dir('runs-http');
  emptyRepository(projectDir);
  const info = await (
    await call('POST', 'projects', {
      name: '运行工程',
      path: projectDir,
      templateId: 'blank',
    })
  ).json();
  assert.equal(
    (
      await call('POST', `projects/${info.id}/workflows`, {
        id: 'agent-flow',
        value: { name: '代理流程', graph: agentGraph },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('POST', `projects/${info.id}/workflows`, {
        id: 'wait-flow',
        value: { name: '等待流程', graph: waitGraph },
      })
    ).status,
    200,
  );

  const agentStart = await call('POST', `projects/${info.id}/runs`, {
    workflowId: 'agent-flow',
    inputs: { task: '做件事' },
  });
  assert.equal(agentStart.status, 200);
  const agentRun = await agentStart.json();
  assert.equal(agentRun.runId, agentRun.id);
  await service.idle();
  const waitStart = await call('POST', `projects/${info.id}/runs`, {
    workflowId: 'wait-flow',
    inputs: {},
  });
  const waitRun = await waitStart.json();
  await service.idle();
  assert.equal((await service.snapshot(agentRun.runId)).status, 'completed');
  assert.equal((await service.snapshot(waitRun.runId)).status, 'waiting');
  const agentFile = join(projectDir, '.weave/runs', agentRun.runId + '.json');
  const waitFile = join(projectDir, '.weave/runs', waitRun.runId + '.json');
  assert.equal(existsSync(agentFile), true);
  assert.equal(existsSync(waitFile), true);
  assert.equal(readFileSync(agentFile, 'utf8').includes('fixture-key'), false);

  // The database snapshot wins even when the mirror file is stale.
  const stale = JSON.parse(readFileSync(waitFile, 'utf8'));
  stale.summary.status = 'failed';
  stale.snapshot.run.status = 'failed';
  writeFileSync(waitFile, JSON.stringify(stale));
  const liveRuns = (await (await call('GET', `projects/${info.id}/runs`)).json()) as {
    id: string;
    live: boolean;
    status: string;
  }[];
  assert.deepEqual(
    liveRuns.map((row) => [row.id, row.live, row.status]).sort(),
    [
      [agentRun.runId, true, 'completed'],
      [waitRun.runId, true, 'waiting'],
    ].sort(),
  );
  const liveView = await (await call('GET', `projects/${info.id}/runs/${waitRun.runId}`)).json();
  assert.equal(liveView.live, true);
  assert.equal(liveView.status, 'waiting');
  const activeDelete = await call('DELETE', `projects/${info.id}/runs/${waitRun.runId}`);
  assert.equal(activeDelete.status, 409);
  assert.equal((await activeDelete.json()).code, 'RUN_ACTIVE');

  // A fresh machine sees only the mirror files.
  // 新机器对应独立目录副本；原目录仍有等待中的运行持有工程锁。
  const freshDir = join(root, 'fresh-project');
  cpSync(projectDir, freshDir, { recursive: true });
  const freshAgentFile = join(freshDir, '.weave/runs', agentRun.runId + '.json');
  const fresh = create({ db: 'fresh.db', stateDir: 'fresh-local', client: false });
  const freshServer = await serve(fresh);
  const opened = await (await freshServer.call('POST', 'projects/open', { path: freshDir })).json();
  assert.equal(opened.id, info.id);
  const fileRuns = (await (await freshServer.call('GET', `projects/${info.id}/runs`)).json()) as {
    id: string;
    live: boolean;
    status: string;
  }[];
  assert.deepEqual(
    fileRuns.map((row) => [row.id, row.live, row.status]).sort(),
    [
      [agentRun.runId, false, 'completed'],
      [waitRun.runId, false, 'failed'],
    ].sort(),
  );
  const fileAgent = await (
    await freshServer.call('GET', `projects/${info.id}/runs/${agentRun.runId}`)
  ).json();
  assert.equal(fileAgent.live, false);
  assert.equal(fileAgent.status, 'completed');
  assert.equal(fileAgent.workflow.name, '代理流程');
  const fileTrace = (await (
    await freshServer.call('GET', `projects/${info.id}/runs/${agentRun.runId}/trace?after=0&limit=100`)
  ).json()) as { entries: { type: string }[]; more: boolean; next: number };
  assert.ok(fileTrace.entries.some((row) => row.type === 'invocation'));
  assert.equal(typeof fileTrace.more, 'boolean');
  assert.equal(typeof fileTrace.next, 'number');
  const fileWait = await (
    await freshServer.call('GET', `projects/${info.id}/runs/${waitRun.runId}`)
  ).json();
  assert.equal(fileWait.live, false);
  assert.equal(fileWait.status, 'failed');

  // Mirror-only records are read-only, including direct delete requests.
  const mirrorDelete = await freshServer.call('DELETE', `projects/${info.id}/runs/${agentRun.runId}`);
  assert.equal(mirrorDelete.status, 403);
  assert.equal((await mirrorDelete.json()).code, 'RUN_READ_ONLY');
  assert.equal(existsSync(freshAgentFile), true);
  assert.equal(existsSync(agentFile), true);

  // The original machine still has its database run and can cancel, then delete it.
  const view = await (await call('GET', `projects/${info.id}/runs/${waitRun.runId}`)).json();
  assert.equal(view.live, true);
  assert.equal(view.status, 'waiting');
  const cancel = await call(
    'POST',
    `runs/${waitRun.runId}/cancel`,
    { expectedVersion: view.version },
    { 'Idempotency-Key': 'cancel-waiting-run' },
  );
  assert.equal(cancel.status, 200);
  await service.idle();
  const cancelled = await (await call('GET', `projects/${info.id}/runs/${waitRun.runId}`)).json();
  assert.equal(cancelled.live, true);
  assert.equal(cancelled.status, 'cancelled');
  const deleted = await call('DELETE', `projects/${info.id}/runs/${waitRun.runId}`);
  assert.equal(deleted.status, 200);
  const afterDelete = (await (await call('GET', `projects/${info.id}/runs`)).json()) as {
    id: string;
  }[];
  assert.equal(
    afterDelete.some((row) => row.id === waitRun.runId),
    false,
  );
  assert.equal(existsSync(waitFile), false);
  assert.equal((await call('GET', `projects/${info.id}/runs/${waitRun.runId}`)).status, 404);
});

test('HTTP：草稿保存、运行表单、input/template/result 与混合入口运行、重新启动', async (t) => {
  const { dir, create, serve } = harness(t);
  const service = create();
  const { call } = await serve(service);
  const projectDir = dir('flow-http');
  emptyRepository(projectDir);
  const info = await (
    await call('POST', 'projects', { name: '流程工程', path: projectDir, templateId: 'blank' })
  ).json();
  const flowBase = `projects/${info.id}/workflows`;

  // Draft graphs may omit required connections; strict validation still rejects them.
  const incomplete = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [],
  };
  assert.equal(
    (
      await call('POST', flowBase, {
        id: 'draft',
        value: { name: '草稿流程', graph: incomplete },
      })
    ).status,
    200,
  );
  assert.equal((await call('POST', `projects/${info.id}/validate`, { graph: incomplete })).status, 400);
  const draftForm = (await (await call('GET', `${flowBase}/draft/form`)).json()) as {
    key: string;
    source: string;
    required: boolean;
  }[];
  assert.deepEqual(
    draftForm.map((row) => [row.key, row.source, row.required]),
    [['task', 'start', true]],
  );
  const missingInput = await call('POST', `projects/${info.id}/runs`, {
    workflowId: 'draft',
    inputs: {},
  });
  assert.equal(missingInput.status, 400);
  assert.equal((await missingInput.json()).code, 'MISSING_REQUIRED_INPUT');

  // input/template/result graph without a start node.
  const formGraph = {
    nodes: [
      { id: 'user', type: 'input', config: { name: 'name', inputType: 'String', description: '名字' } },
      { id: 'tone', type: 'input', config: { name: 'tone', inputType: 'String', defaultValue: '！' } },
      { id: 'greet', type: 'template', config: { template: '你好，{{name}}{{tone}}' } },
      { id: 'show', type: 'result', config: {} },
      { id: 'done', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['user', 'value'], to: ['greet', 'name'] },
      { kind: 'data', from: ['tone', 'value'], to: ['greet', 'tone'] },
      { kind: 'data', from: ['greet', 'text'], to: ['show', 'text'] },
      { kind: 'data', from: ['greet', 'text'], to: ['done', 'text'] },
    ],
  };
  assert.equal(
    (
      await call('POST', flowBase, {
        id: 'form-flow',
        value: { name: '表单流程', graph: formGraph },
      })
    ).status,
    200,
  );
  const form = (await (await call('GET', `${flowBase}/form-flow/form`)).json()) as {
    key: string;
    source: string;
    defaultValue?: unknown;
  }[];
  assert.deepEqual(
    form.map((row) => [row.key, row.source, row.defaultValue]),
    [
      ['name', 'input', undefined],
      ['tone', 'input', '！'],
    ],
  );
  const versionedForm = await call('GET', `${flowBase}/form-flow/form?version=1`);
  assert.equal(versionedForm.status, 400);
  assert.equal((await versionedForm.json()).code, 'INVALID_VERSION');
  const staleForm = await call('GET', `${flowBase}/form-flow/form?version=99`);
  assert.equal(staleForm.status, 400);
  assert.equal((await staleForm.json()).code, 'INVALID_VERSION');
  const formRun = await (
    await call('POST', `projects/${info.id}/runs`, {
      workflowId: 'form-flow',
      inputs: { name: '世界' },
    })
  ).json();
  await service.idle();
  const formView = await (await call('GET', `projects/${info.id}/runs/${formRun.runId}`)).json();
  assert.equal(formView.status, 'completed');
  assert.deepEqual(formView.output, { text: '你好，世界！' });
  const formFile = JSON.parse(
    readFileSync(join(projectDir, '.weave/runs', formRun.runId + '.json'), 'utf8'),
  );
  assert.equal('startInputs' in formFile.snapshot, false, '公开镜像不保存私有执行输入');
  assert.equal(
    formFile.snapshot.workflow.graph.nodes.find((node: { id: string }) => node.id === 'user').config.value,
    '世界',
  );

  // start and input nodes can coexist; colliding form keys are disambiguated.
  const mixedGraph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { name: 'String' } } },
      { id: 'user', type: 'input', config: { name: 'name', inputType: 'String' } },
      { id: 'greet', type: 'template', config: { template: '{{name}}-{{other}}' } },
      { id: 'done', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'name'], to: ['greet', 'name'] },
      { kind: 'data', from: ['user', 'value'], to: ['greet', 'other'] },
      { kind: 'data', from: ['greet', 'text'], to: ['done', 'text'] },
    ],
  };
  assert.equal(
    (
      await call('POST', flowBase, {
        id: 'mixed',
        value: { name: '混合入口', graph: mixedGraph },
      })
    ).status,
    200,
  );
  const mixedForm = (await (await call('GET', `${flowBase}/mixed/form`)).json()) as {
    key: string;
    source: string;
  }[];
  assert.deepEqual(
    mixedForm.map((row) => [row.key, row.source]),
    [
      ['name', 'start'],
      ['user.name', 'input'],
    ],
  );
  const mixedRun = await (
    await call('POST', `projects/${info.id}/runs`, {
      workflowId: 'mixed',
      inputs: { name: '入口', 'user.name': '输入' },
    })
  ).json();
  await service.idle();
  const mixedView = await (await call('GET', `projects/${info.id}/runs/${mixedRun.runId}`)).json();
  assert.equal(mixedView.status, 'completed');
  assert.deepEqual(mixedView.output, { text: '入口-输入' });

  // The original start-only template behavior is unchanged.
  const mainForm = (await (await call('GET', `${flowBase}/main/form`)).json()) as {
    key: string;
    source: string;
  }[];
  assert.deepEqual(
    mainForm.map((row) => [row.key, row.source]),
    [['task', 'start']],
  );
  const mainRun = await (
    await call('POST', `projects/${info.id}/runs`, {
      workflowId: 'main',
      inputs: { task: '旧模板' },
    })
  ).json();
  await service.idle();
  const mainView = await (await call('GET', `projects/${info.id}/runs/${mainRun.runId}`)).json();
  assert.equal(mainView.status, 'completed');
  assert.deepEqual(mainView.output, { task: '旧模板' });

  // A failed project run can only be followed by a brand-new run from the current definition.
  const failingGraph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: {} } },
      { id: 'read', type: 'tool', config: { name: 'read_file', arguments: { path: 'missing.txt' } } },
      { id: 'done', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'control', from: 'start', to: 'read' },
      { kind: 'data', from: ['read', 'text'], to: ['done', 'text'] },
    ],
  };
  assert.equal(
    (
      await call('POST', flowBase, {
        id: 'failing',
        value: { name: '读取失败', graph: failingGraph },
      })
    ).status,
    200,
  );
  const failedRun = await (
    await call('POST', `projects/${info.id}/runs`, { workflowId: 'failing', inputs: {} })
  ).json();
  await service.idle();
  const failed = await (await call('GET', `projects/${info.id}/runs/${failedRun.runId}`)).json();
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.actions, []);
  const rerunRes = await call(
    'POST',
    `runs/${failedRun.runId}/rerun`,
    { expectedVersion: failed.version },
    { 'Idempotency-Key': 'rerun-project-run' },
  );
  assert.equal(rerunRes.status, 404);
  const freshRun = await (
    await call('POST', `projects/${info.id}/runs`, { workflowId: 'failing', inputs: {} })
  ).json();
  assert.notEqual(freshRun.runId, failedRun.runId);
  assert.equal(freshRun.workspaceId, info.id);
  await service.idle();
  assert.equal((await service.snapshot(freshRun.runId)).status, 'failed');
});
