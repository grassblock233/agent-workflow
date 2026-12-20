import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { Service, defaultGrants, DEFAULT_MODEL_WINDOW, DEFAULT_MAX_OUTPUT } from '@weave/core';
import { AGENT_TOOL_GROUPS } from '@weave/client/agent-tools';
import { createHttp } from '@weave/http';
import type { Graph, Interaction } from '@weave/core/public';
import { model, scripted, answer, call } from '../fixtures/model';
test('角色编辑器工具分组完整覆盖服务端默认授权工具', async (t) => {
  const service = new Service();
  t.after(() => service.close());
  assert.deepEqual(
    AGENT_TOOL_GROUPS.flatMap(({ tools }) => tools).sort(),
    [...service.nodeCatalog().tools].sort(),
  );
});

const graph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
    {
      id: 'agent',
      type: 'agent',
      config: { mode:'normal',inputs:[{id:'task',label:'任务'}],
        definition: {
          name: 'editor',
          systemPrompt: '编辑标题',
          tools: ['read_file', 'ask_user', 'write_file'],
        },
      },
    },
    { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
  ],
  edges: [
    { id: 'e39', kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
    { id: 'e40', kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
  ],
};
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'weave service '));
  emptyRepository(dir);
  const filename = join(dir, 'state.db');
  const path = '笔记.txt';
  writeFileSync(join(dir, path), ' title ');
  const { client, requests } = scripted(
    answer(
      '操作',
      call('read_file', { path }),
      call('ask_user', { questions: [{ type: 'text', question: '如何处理？' }] }),
      call('write_file', { path, content: 'title' }),
    ),
    answer('好了', call('finish_task')),
  );
  const create = () =>
    new Service({
      filename,
      client: (m) => ({ ...client, model: m }),
      defaults: {
        provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' },
        model: {
          name: 'fixture',
          providerId: 'default',
          id: 'fixture',
          window: model.window,
          maxOutput: model.maxOutput,
        },
        key: 'fixture-key',
      },
    });
  const s = create();
  const w = s.library.publish('workspaces', { name: '笔记', path: dir, grants: defaultGrants });
  const flow = s.library.publish('workflows', { name: '保存标题', graph });
  const input = {
    workflowId: flow.id,
    workspaceId: w.id,
  };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { s, input, create, requests, dir, path: join(dir, path) };
}
const replies = (q: Interaction) => ({ [q.questions[0].id]: { text: '拒绝保存' } });
test('跨进程检查点，提交回答后丢通知，禁止重复消费和重放，重启沿用模板', async (t) => {
  const { s, input, requests, create, path } = setup(t);
  const id = (await s.start(input)).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'waiting', view.reason);
  assert.equal(requests.length, 1);
  const q = view.interactions[0];
  s.answer(q.id, 1, replies(q), true);
  assert.throws(() => s.answer(q.id, 1, replies(q)));
  await s.close();
  const second = create();
  second.recover();
  second.answer(q.id, 2, replies(q));
  assert.throws(() => second.answer(q.id, 3, replies(q)));
  await second.close();
  const third = create();
  third.recover();
  await third.idle();
  const final = third.snapshot(id);
  assert.equal(final.status, 'completed', final.reason);
  assert.equal(final.interactions[0].status, 'Consumed');
  assert.equal(requests.length, 2);
  assert.equal(readFileSync(path, 'utf8'), 'title');
  assert.equal(final.operations[0].status, 'confirmed');
  assert.doesNotMatch(JSON.stringify(third.trace(id)), /fixture-key/);
  await third.close();
});
test('故障注入：写入后终态落库前断电，恢复只读核对', async (t) => {
  const { s, input, create, path } = setup(t);
  const id = (await s.start(input)).id;
  await s.idle();
  const q = s.snapshot(id).interactions[0];
  const save = s.db.save.bind(s.db);
  let interrupted = false;
  s.db.save = (w) => {
    if (readFileSync(path, 'utf8') === 'title') {
      interrupted = true;
      throw Error('POWER_LOSS');
    }
    return save(w);
  };
  s.answer(q.id, 1, replies(q));
  await s.idle();
  assert.equal(interrupted, true);
  assert.equal(s.load(id).run.status, 'running');
  const inode = statSync(path).ino;
  await s.close();
  const second = create();
  second.recover();
  await second.idle();
  const final = second.snapshot(id);
  assert.equal(final.status, 'completed', final.reason);
  assert.equal(statSync(path).ino, inode);
  assert.equal(final.operations[0].status, 'confirmed');
  await second.close();
});
test('HTTP 来源、会话、重复启动、暂停期间提交、游标补读与冲突', async (t) => {
  const { s, input } = setup(t);
  const server = createHttp(s).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await s.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
  assert.equal((await fetch(base + 'runs')).status, 403);
  assert.equal((await fetch(base + 'session', { headers: { Origin: 'http://example.org' } })).status, 403);
  const auth = await fetch(base + 'session');
  const headers = {
    Cookie: auth.headers.get('set-cookie')!.split(';')[0],
    'X-Weave-CSRF': (await auth.json()).csrf,
    'Content-Type': 'application/json',
  };
  const post = (route: string, key: string, body: unknown) =>
    fetch(base + route, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });
  const missing = await fetch(base + 'runs/missing/events', { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'RUN_NOT_FOUND');
  const started = await (await post('runs', 'start', input)).json();
  assert.ok(started.id, JSON.stringify(started));
  await s.idle();
  assert.deepEqual(await (await post('runs', 'start', input)).json(), started);
  assert.equal((await post('runs', 'start', { ...input, title: 'other' })).status, 409);
  const id = started.id,
    view = s.snapshot(id),
    q = view.interactions[0];
  const res = await fetch(base + 'runs/' + id + '/events?after=0', {
    headers: { ...headers, 'Last-Event-ID': '1' },
  });
  const reader = res.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /^id: 2\n/);
  await reader.cancel();
  assert.equal(
    (await post('runs/' + id + '/pause', 'pause', { expectedVersion: view.version })).status,
    200,
  );
  await s.idle();
  assert.equal(
    (await post('interactions/' + q.id + '/answer', 'answer', { expectedVersion: 1, answers: replies(q) }))
      .status,
    200,
  );
  await s.idle();
  const paused = s.snapshot(id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.interactions[0].status, 'Answered');
  await post('runs/' + id + '/resume', 'resume', { expectedVersion: paused.version });
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed');
});

test('回答和控制命令写入后回执失败，原内存实例仍可按原版本答复', async (t) => {
  const { s, input, requests, path } = setup(t);
  t.after(() => s.close());
  const id = (await s.start(input)).id;
  await s.idle();
  const view = s.snapshot(id),
    q = view.interactions[0];
  for (const action of ['draft', 'answer', 'pause', 'cancel'] as const) {
    assert.throws(
      () =>
        s.db.command({ subject: 'test', command: action, key: action, target: id, body: {} }, () => {
          if (action === 'draft' || action === 'answer') s.answer(q.id, 1, replies(q), action === 'draft');
          else s.control(id, view.version, action);
          throw Error('RECEIPT_FAILED');
        }),
      /RECEIPT_FAILED/,
    );
    await s.idle();
    assert.deepEqual(s.snapshot(id), view);
    assert.equal(requests.length, 1);
  }
  s.answer(q.id, 1, replies(q));
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed');
  assert.equal(readFileSync(path, 'utf8'), 'title');
  assert.equal(requests.length, 2);
});
test('四次运行全等待后第五次运行仍可推进', async (t) => {
  const { s, input } = setup(t);
  t.after(() => s.close());
  const graph: Graph = {
      nodes: [
        { id: 'in', type: 'start', config: { outputs: [] } },
        {
          id: 'q',
          type:'question',config:{question:'空标题？',type:'text'},
        },
        { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
      ],
      edges: [
        { id: 'e245', kind: 'control', from: 'in', to: 'q' },
        { id: 'e246', kind: 'data', from: ['q', 'answer'], to: ['out', 'text'] },
      ],
    };
  // 同一工作流只允许一个活动根运行，因此用五个独立工作流验证调度上限后的推进。
  const flows = Array.from({ length: 5 }, (_, index) =>
    s.library.publish('workflows', { name: '等回答' + index, graph }),
  );
  const ids = await Promise.all(flows.map(async (flow) => (await s.start({ ...input, workflowId: flow.id })).id));
  assert.equal(new Set(ids).size, 5);
  // 同一工作流已有活动根运行时不再创建第二个。
  assert.equal((await s.start({ ...input, workflowId: flows[0].id })).id, ids[0]);
  await s.idle();
  assert.deepEqual(
    ids.map((id) => s.snapshot(id).status),
    Array(5).fill('waiting'),
  );
  const q = s.snapshot(ids[4]).interactions[0];
  s.answer(q.id, 1, replies(q));
  await s.idle();
  assert.equal(s.snapshot(ids[4]).status, 'completed');
});

test('角色按当前定义解析，旧运行保留启动内容，旧版本节点与内部阶段不能导入', async (t) => {
  const { s, input, requests } = setup(t);
  t.after(() => s.close());
  const d = { name: '甲', systemPrompt: '原系统指令', tools: ['read_file', 'ask_user', 'write_file'] };
  const role = s.library.publish('agent-templates', d);
  const g = structuredClone(graph);
  const c = (g.nodes[1].config = { template: role.id,mode:'normal', inputs:[{id:'task',label:'任务'}] } as Record<string, unknown>);
  const saved = s.library.publish('workflows', { graph: g, name: '当前定义' });
  assert.deepEqual(s.validate(g), { valid: true });
  const id = (await s.start({ ...input, workflowId: saved.id })).id;
  await s.idle();
  assert.equal(Object.values(s.load(id).agents)[0].definition.systemPrompt, d.systemPrompt);
  // 更新角色后，旧运行固定启动时的内容；新运行读取当前定义。
  s.library.publish('agent-templates', { ...d, systemPrompt: '改后系统指令' }, role.id, 1);
  const latestFlow = s.library.publish('workflows', { graph: g, name: '当前定义二' });
  const latest = (await s.start({ ...input, workflowId: latestFlow.id })).id;
  await s.idle();
  assert.equal(Object.values(s.load(id).agents)[0].definition.systemPrompt, d.systemPrompt);
  assert.equal(
    JSON.stringify(requests[1].messages).includes('改后系统指令'),
    true,
  );
  assert.equal(requests.length, 2);
  // 节点固定旧版本或使用内部阶段仍被拒绝。
  c.version = 1;
  assert.throws(() => s.validate(g), /INVALID_FIELD version/);
  delete c.version;
  c.execution = true;
  assert.throws(() => s.validate(g), /INVALID_FIELD execution/);
  delete c.execution;
  c.parallel = -1;
  assert.throws(() => s.validate(g), /INVALID_FIELD parallel/);
  assert.throws(() =>
    s.library.publish('workflows', { name: '布局', graph, layout: { a: { x: Infinity, y: 0 } } }),
  );
});
test('重连后的图仍由服务端按端口类型校验', async (t) => {
  const { s } = setup(t);
  t.after(() => s.close());
  const changed = structuredClone(graph);
  changed.edges[1] = { id: 'e308', kind: 'data', from: ['agent', 'data'], to: ['out', 'text'] };
  assert.throws(() => s.validate(changed), /INVALID_PORT/);
  assert.deepEqual(s.validate(graph), { valid: true });
});
test('恢复时单独报告撤权，禁止消费旧授权的写入', async (t) => {
  const { s, create, input, path } = setup(t);
  const id = (await s.start(input)).id;
  await s.idle();
  const w = s.library.current('workspaces', input.workspaceId);
  s.library.publish('workspaces', { ...w.value, write: false }, w.id, w.version);
  await s.close();
  const recovered = create();
  t.after(() => recovered.close());
  recovered.recover();
  await recovered.idle();
  const v = recovered.snapshot(id);
  assert.equal(v.status, 'failed');
  assert.match(v.reason!, /TOOL_REVOKED/);
  assert.doesNotMatch(v.reason!, /INCOMPATIBLE_CHECKPOINT/);
  assert.equal(readFileSync(path, 'utf8'), ' title ');
});

test('供应商会话值不写入资源、回执、事件和公开轨迹，增量跨块并保持尾段类型', async (t) => {
  const { s, dir, input } = setup(t);
  t.after(() => s.close());
  const key = 'private-synthetic-marker-123';
  const provider = s.library.current('providers', 'default');
  s.db.command({ subject: 'test', command: 'key', target: 'default', key: 'once', body: { key } }, () => ({
    reply: s.library.setCredential(provider.id, 1, key),
  }));
  assert.throws(() =>
    s.library.publish('providers', { ...provider.value, token: key } as typeof provider.value),
  );
  assert.throws(() => s.library.publish('workflows', { name: key, graph }), /CREDENTIAL_IN_RESOURCE/);
  assert.doesNotMatch(JSON.stringify(s.library.catalog()), /private-synthetic-marker/);
  for (const name of ['state.db', 'state.db-wal'])
    assert.equal(readFileSync(join(dir, name)).includes(key), false);
  const alt = new Service({
    defaults: { provider: provider.value, model: s.library.current('models', 'default').value, key },
    client: (m) => ({
      model: m,
      complete: async () => answer('unused'),
      stream: async (r) => {
        for (const text of ['消息 pri', 'vate-synthe', 'tic-marker-123', ' 完成'])
          r.onEvent?.({ type: 'text', text });
        return answer('消息 ' + key + ' 完成', {
          type: 'provider-data',
          source: 'fixture',
          data: 'private-hidden-block',
        });
      },
    }),
  });
  t.after(() => alt.close());
  const w = alt.library.publish('workspaces', s.library.current('workspaces', input.workspaceId).value);
  const flow = alt.library.publish('workflows', { name: '公开轨迹', graph });
  const events: unknown[] = [];
  alt.events.publish = (e) => {
    events.push(e);
  };
  const { id } = await alt.start({ ...input, workspaceId: w.id, workflowId: flow.id });
  await alt.idle();
  assert.equal(alt.snapshot(id).status, 'completed');
  const publicData = JSON.stringify([alt.snapshot(id), alt.trace(id), events]);
  assert.doesNotMatch(publicData, /private-synthetic-marker|private-hidden-block/);
  assert.match(JSON.stringify(events), /"type":"text","text":"消息 \[REDACTED\] 完成"/);
});

test('终态补证要求操作版本，同键只追加一次说明，文件恢复后解锁且运行不复活', async (t) => {
  const { s, input, path, create, requests } = setup(t);
  const id = (await s.start(input)).id;
  await s.idle();
  const q = s.snapshot(id).interactions[0];
  const save = s.db.save.bind(s.db);
  s.db.save = (w) => {
    if (readFileSync(path, 'utf8') === 'title') throw Error('POWER_LOSS');
    return save(w);
  };
  s.answer(q.id, 1, replies(q));
  await s.idle();
  await s.close();
  writeFileSync(path, 'user edit');
  const next = create();
  next.recover();
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'waiting', v.reason);
  assert.equal(v.operations[0].canReconcile, false);
  next.control(id, v.version, 'cancel');
  await next.idle();
  const op = next.snapshot(id).operations[0];
  assert.equal(op.canReconcile, true);
  const server = createHttp(next).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await next.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = 'http://127.0.0.1:' + addr.port + '/api/v1/';
  const auth = await fetch(base + 'session');
  const csrf = (await auth.json()).csrf;
  const post = (key: string, expectedVersion: number, remark?: string) =>
    fetch(base + 'runs/' + id + '/operations/' + op.id + '/reconcile', {
      method: 'POST',
      headers: {
        Cookie: auth.headers.get('set-cookie')!.split(';')[0],
        'X-Weave-CSRF': csrf,
        'Idempotency-Key': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedVersion, remark }),
    });
  const first = await (await post('one', op.version, '用户确认')).json();
  assert.equal(first.status, 'unknown');
  assert.deepEqual(first.remarks, ['用户确认']);
  assert.deepEqual(await (await post('one', op.version, '用户确认')).json(), first);
  assert.equal((await post('two', op.version)).status, 409);
  assert.equal((await post('three', first.version)).status, 400);
  assert.deepEqual(next.snapshot(id).actions, []);
  assert.equal(readFileSync(path, 'utf8'), 'user edit');
  writeFileSync(path, 'title');
  const confirmed = await (await post('four', first.version)).json();
  assert.equal(confirmed.status, 'confirmed');
  assert.deepEqual(await (await post('four', first.version)).json(), confirmed);
  assert.equal(next.snapshot(id).status, 'cancelled');
  assert.deepEqual(next.snapshot(id).actions, []);
  assert.equal(requests.length, 1);
});

test('旧默认模型以新版本提升额度，历史与显式能力限制保留', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-output-'));
  emptyRepository(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'state.db');
  const transport = scripted(answer('已完成'));
  const defaults = {
    provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' as const },
    model: { name: 'fixture', providerId: 'default', id: 'fixture', window: 128_000, maxOutput: 8192 },
  };
  const old = new Service({ filename, defaults });
  const custom = old.library.publish('models', { ...defaults.model, outputCapability: 8192 });
  await old.close();

  const create = () => new Service({
    filename,
    defaults: { ...defaults, model: { ...defaults.model, maxOutput: 65_536 } },
    client: (pinned) => ({ ...transport.client, model: pinned }),
  });
  const service = create();
  assert.equal(service.library.current('models', 'default').version, 2);
  assert.equal(
    service.library.current('models', 'default').value.maxOutput,
    65_536,
  );
  assert.equal(
    service.db.resource<typeof defaults.model>('models', 'default', 1),
    undefined,
    '单份当前定义不保留旧模型版本',
  );
  assert.equal(service.library.current('models', custom.id).value.maxOutput, 8192);
  assert.throws(
    () => service.library.publish('models', { ...defaults.model, outputCapability: 8192, maxOutput: 65_536 }),
    /MODEL_OUTPUT_LIMIT/,
  );
  const workspace = service.library.publish('workspaces', { name: '工作区', path: dir, grants: defaultGrants });
  const flow = service.library.publish('workflows', { name: '验证模型额度', graph });
  const run = await service.start({ workflowId: flow.id, workspaceId: workspace.id });
  await service.idle();
  assert.equal(transport.requests[0].maxOutput, 65_536);
  assert.equal(service.snapshot(run.id).usage.output, 10);
  await service.close();
  const reopened = create();
  assert.equal(reopened.library.current('models', 'default').version, 2);
  await reopened.close();
});

test('DeepSeek 初始默认模型同步提升窗口和输出，保留编辑记录与第三方连接', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-flash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const provider = { name: 'DeepSeek', baseURL: 'https://api.deepseek.com', protocol: 'chat' as const };
  const next = {
    name: '默认模型', providerId: 'default', id: 'deepseek-flash', tools: true,
    window: DEFAULT_MODEL_WINDOW, maxOutput: DEFAULT_MAX_OUTPUT,
  };
  for (const scenario of ['initial', 'old', 'edited', 'gateway', 'custom-window']) {
    const filename = join(dir, scenario + '.db');
    const prior = {
      ...next,
      window: scenario === 'custom-window' ? 200_000 : 128_000,
      maxOutput: scenario === 'old' ? 8192 : 65_536,
    };
    const connection = scenario === 'gateway' ? { ...provider, baseURL: 'https://gateway.example' } : provider;
    const old = new Service({ filename, defaults: { provider: connection, model: prior } });
    if (scenario === 'edited') old.library.publish('models', prior, 'default', 1);
    await old.close();
    const upgrade = scenario === 'initial' || scenario === 'old';
    for (let i = 0; i < 2; i++) {
      const service = new Service({ filename, defaults: { provider, model: next } });
      const row = service.library.current('models', 'default');
      assert.deepEqual(row.value, upgrade ? next : prior, scenario);
      assert.equal(row.version, upgrade || scenario === 'edited' ? 2 : 1, scenario);
      await service.close();
    }
  }
});
