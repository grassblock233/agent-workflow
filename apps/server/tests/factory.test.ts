import { emptyRepository } from '../../../tests/fixtures/git';
import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createServerRequestGate, startServer } from '../src/factory';

// 生产代码对排空超时定时器调用 unref()，避免阻塞进程退出；node:test 在没有 ref 句柄时
// 会提前判定事件循环已结束。挂一个 ref 的保活定时器，让这些超时在测试里也能触发。
const keepAlive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepAlive));

const TEMPLATES = fileURLToPath(new URL('../../../templates', import.meta.url));

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'weave server '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, stateDir: join(dir, 'state') };
}

async function session(address: string) {
  const response = await fetch(address + '/api/v1/session');
  assert.equal(response.status, 200);
  const { csrf } = (await response.json()) as { csrf: string };
  return {
    cookie: response.headers.get('set-cookie')!.split(';')[0],
    csrf,
  };
}

function assertClosed(address: string) {
  return new Promise<void>((resolve, reject) => {
    const url = new URL(address);
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    socket.setTimeout(2000);
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error('端口仍可连接'));
    });
    socket.once('error', () => {
      socket.destroy();
      resolve();
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error('端口连接超时'));
    });
  });
}

test('工厂监听回环随机端口，使用显式模板与路径，重复和并发关闭安全', async (t) => {
  const { dir, stateDir } = directory(t);
  const database = join(dir, 'state.db');
  const handle = await startServer({
    templates: TEMPLATES,
    database,
    stateDir,
    listen: { host: '127.0.0.1', port: 0 },
    limits: { active: 2, nodes: 4, models: 2 },
  });
  t.after(() => handle.close());
  const url = new URL(handle.address);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(Number(url.port) > 0);

  const { cookie } = await session(handle.address);
  const workflows = await fetch(handle.address + '/api/v1/workflows', {
    headers: { Cookie: cookie },
  });
  assert.equal(workflows.status, 200);
  const workflowRows = (await workflows.json()) as { id: string }[];
  assert.ok(workflowRows.some((row) => row.id === 'requirement-analysis'));
  const agents = await fetch(handle.address + '/api/v1/agent-templates', {
    headers: { Cookie: cookie },
  });
  assert.equal(agents.status, 200);
  const agentRows = (await agents.json()) as { id: string }[];
  assert.ok(agentRows.some((row) => row.id === 'analyst'));
  assert.equal(existsSync(database), true);
  assert.equal(existsSync(join(stateDir, 'recent.json')), true);

  const held = connect({ host: url.hostname, port: Number(url.port) });
  held.on('error', () => {});
  await once(held, 'connect');
  const [first, second] = await Promise.all([handle.close(), handle.close()]);
  assert.equal(first, undefined);
  assert.equal(second, undefined);
  await handle.close();
  await assertClosed(handle.address);
  held.destroy();
});

test('工厂不读取 .env，也不修改进程环境', async (t) => {
  const { dir, stateDir } = directory(t);
  const cwd = process.cwd();
  const saved = { ...process.env };
  writeFileSync(
    join(dir, '.env'),
    'WEAVE_FACTORY_DOTENV_PROBE=from-dotenv\nPORT=not-a-number\nWEAVE_DB=/nonexistent/factory-dotenv.db\n',
  );
  process.chdir(dir);
  process.env.WEAVE_FACTORY_ENV_PROBE = 'before';
  process.env.PORT = 'not-a-number';
  const snapshot = { ...process.env };
  let handle: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    handle = await startServer({
      templates: TEMPLATES,
      database: join(dir, 'explicit.db'),
      stateDir,
      listen: { host: '127.0.0.1', port: 0 },
      auth: 'web',
    });
    assert.equal(process.env.WEAVE_FACTORY_DOTENV_PROBE, undefined);
    assert.equal(process.env.WEAVE_FACTORY_ENV_PROBE, 'before');
    assert.equal(existsSync(join(dir, 'explicit.db')), true);
    assert.equal(existsSync('/nonexistent/factory-dotenv.db'), false);
    assert.deepEqual({ ...process.env }, snapshot);
    assert.equal((await fetch(handle.address + '/api/v1/session')).status, 200);
    assert.deepEqual({ ...process.env }, snapshot);
  } finally {
    await handle?.close();
    process.chdir(cwd);
    for (const key of Object.keys(process.env))
      if (!(key in saved)) delete process.env[key];
    for (const [key, value] of Object.entries(saved)) process.env[key] = value;
  }
});

test('桌面 bridge 模式缺少或非法凭证时拒绝且不产生服务资源', async (t) => {
  const { dir, stateDir } = directory(t);
  const database = join(dir, 'state.db');
  await assert.rejects(
    startServer({
      templates: TEMPLATES,
      database,
      stateDir,
      listen: { host: '127.0.0.1', port: 0 },
      auth: 'bridge',
    }),
    /AUTH_BRIDGE_CREDENTIAL_REQUIRED/,
  );
  await assert.rejects(
    startServer({
      templates: TEMPLATES,
      database,
      stateDir,
      listen: { host: '127.0.0.1', port: 0 },
      auth: 'bridge',
      credential: 'not-a-credential',
    }),
    /AUTH_BRIDGE_CREDENTIAL_INVALID/,
  );
  assert.equal(existsSync(database), false);
  assert.equal(existsSync(stateDir), false);
});

test('桌面 bridge 模式校验凭证，同时保留会话与 CSRF 校验', async (t) => {
  const { dir, stateDir } = directory(t);
  const database = join(dir, 'bridge.db');
  const credential = randomBytes(32).toString('hex');
  const handle = await startServer({
    templates: TEMPLATES,
    database,
    stateDir,
    listen: { host: '127.0.0.1', port: 0 },
    auth: 'bridge',
    credential,
  });
  t.after(() => handle.close());
  const header = 'x-weave-desktop-token';

  const noCredential = await fetch(handle.address + '/api/v1/session');
  assert.equal(noCredential.status, 403);
  assert.equal(noCredential.headers.get('set-cookie'), null);
  assert.equal(((await noCredential.json()) as { code: string }).code, 'BRIDGE_AUTH_REQUIRED');
  const wrong = await fetch(handle.address + '/api/v1/session', {
    headers: { [header]: randomBytes(32).toString('hex') },
  });
  assert.equal(wrong.status, 403);
  await wrong.body?.cancel().catch(() => undefined);

  const opened = await fetch(handle.address + '/api/v1/session', {
    headers: { [header]: credential },
  });
  assert.equal(opened.status, 200);
  const rawCookie = opened.headers.get('set-cookie');
  assert.ok(rawCookie?.startsWith('weave_session='));
  const { csrf } = (await opened.json()) as { csrf: string };
  const cookie = rawCookie!.split(';')[0];

  const workflows = await fetch(handle.address + '/api/v1/workflows', {
    headers: { Cookie: cookie, [header]: credential },
  });
  assert.equal(workflows.status, 200);
  const rows = (await workflows.json()) as { id: string }[];
  assert.ok(rows.some((row) => row.id === 'requirement-analysis'));

  const cookieOnly = await fetch(handle.address + '/api/v1/workflows', {
    headers: { Cookie: cookie },
  });
  assert.equal(cookieOnly.status, 403);
  assert.equal(((await cookieOnly.json()) as { code: string }).code, 'BRIDGE_AUTH_REQUIRED');

  const credentialOnly = await fetch(handle.address + '/api/v1/workflows', {
    headers: { [header]: credential },
  });
  assert.equal(credentialOnly.status, 403);
  assert.equal(((await credentialOnly.json()) as { code: string }).code, 'SESSION_REQUIRED');

  const writeWithoutCsrf = await fetch(handle.address + '/api/v1/projects', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      [header]: credential,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(writeWithoutCsrf.status, 403);
  assert.equal(((await writeWithoutCsrf.json()) as { code: string }).code, 'SESSION_REQUIRED');

  const writeWithCsrf = await fetch(handle.address + '/api/v1/projects', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      [header]: credential,
      'Content-Type': 'application/json',
      'X-Weave-CSRF': csrf,
    },
    body: '{}',
  });
  assert.notEqual(writeWithCsrf.status, 403);
  await writeWithCsrf.body?.cancel().catch(() => undefined);
});

test('Web 模式忽略桌面凭证头，原有会话与 CSRF 校验不变', async (t) => {
  const { dir, stateDir } = directory(t);
  const handle = await startServer({
    templates: TEMPLATES,
    database: join(dir, 'web.db'),
    stateDir,
    listen: { host: '127.0.0.1', port: 0 },
    auth: 'web',
  });
  t.after(() => handle.close());
  const header = 'x-weave-desktop-token';
  const fakeCredential = randomBytes(32).toString('hex');
  const opened = await fetch(handle.address + '/api/v1/session', {
    headers: { [header]: fakeCredential },
  });
  assert.equal(opened.status, 200);
  const rawCookie = opened.headers.get('set-cookie');
  assert.ok(rawCookie?.startsWith('weave_session='));
  const { csrf } = (await opened.json()) as { csrf: string };
  const cookie = rawCookie!.split(';')[0];

  const headerOnly = await fetch(handle.address + '/api/v1/workflows', {
    headers: { [header]: fakeCredential },
  });
  assert.equal(headerOnly.status, 403);
  assert.equal(((await headerOnly.json()) as { code: string }).code, 'SESSION_REQUIRED');

  const withSession = await fetch(handle.address + '/api/v1/workflows', {
    headers: { Cookie: cookie, [header]: fakeCredential },
  });
  assert.equal(withSession.status, 200);
  await withSession.body?.cancel().catch(() => undefined);

  const writeWithoutCsrf = await fetch(handle.address + '/api/v1/projects', {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(writeWithoutCsrf.status, 403);
  assert.equal(((await writeWithoutCsrf.json()) as { code: string }).code, 'SESSION_REQUIRED');
  const writeWithCsrf = await fetch(handle.address + '/api/v1/projects', {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-Weave-CSRF': csrf,
    },
    body: '{}',
  });
  assert.notEqual(writeWithCsrf.status, 403);
  await writeWithCsrf.body?.cancel().catch(() => undefined);
});

test('静态目录提供页面与 SPA 回退，注入中间件在关闭时清理', async (t) => {
  const { dir, stateDir } = directory(t);
  const webRoot = join(dir, 'web');
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, 'index.html'), '<div id="root">fallback</div>');
  writeFileSync(join(webRoot, 'app.js'), 'console.log(1);');
  const staticServer = await startServer({
    templates: TEMPLATES,
    database: ':memory:',
    stateDir,
    listen: { host: '127.0.0.1', port: 0 },
    web: { static: webRoot },
  });
  try {
    assert.equal(await (await fetch(staticServer.address + '/app.js')).text(), 'console.log(1);');
    assert.equal(
      await (await fetch(staticServer.address + '/project/example')).text(),
      '<div id="root">fallback</div>',
    );
    assert.equal((await fetch(staticServer.address + '/api/v1/session')).status, 200);
  } finally {
    await staticServer.close();
  }

  let cleaned = false;
  let receivedHttp = false;
  const mounted = await startServer({
    templates: TEMPLATES,
    database: ':memory:',
    stateDir,
    listen: { host: '127.0.0.1', port: 0 },
    web: {
      mount: (app, http) => {
        receivedHttp = Boolean(http);
        app.get('/injected', (_, res) => res.type('text').send('ok'));
        return async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          cleaned = true;
        };
      },
    },
  });
  try {
    assert.equal(receivedHttp, true);
    assert.equal(await (await fetch(mounted.address + '/injected')).text(), 'ok');
    const closing = mounted.close();
    assert.equal(cleaned, false);
    await closing;
    assert.equal(cleaned, true);
  } finally {
    await mounted.close();
  }
  await assertClosed(mounted.address);
});

test('停止状态机：冻结拒绝写并允许读与只读校验，resume 恢复，prepareStop/stop 幂等', async (t) => {
  const { dir, stateDir } = directory(t);
  const handle = await startServer({
    templates: TEMPLATES,
    database: join(dir, 'stop.db'),
    stateDir,
    listen: { host: '127.0.0.1', port: 0 },
    auth: 'web',
  });
  t.after(() => handle.close());
  const { cookie, csrf } = await session(handle.address);
  const headers = {
    Cookie: cookie,
    'Content-Type': 'application/json',
    'X-Weave-CSRF': csrf,
  };
  const call = (method: string, route: string, body?: unknown) =>
    fetch(handle.address + '/api/v1/' + route, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const initial = handle.quitSummary();
  assert.equal(initial.activeRuns, 0);
  assert.deepEqual(initial.projects, []);
  assert.deepEqual(initial.runs, []);
  assert.equal(handle.writesFrozen(), false);
  assert.equal(handle.stopState(), 'ready');

  const projectDir = join(dir, 'stop-project');
  mkdirSync(projectDir, { recursive: true });
  emptyRepository(projectDir);
  const created = await call('POST', 'projects', {
    name: '停止验证',
    path: projectDir,
    templateId: 'blank',
  });
  assert.equal(created.status, 200);
  const project = (await created.json()) as { id: string };
  const workflow = await call('POST', `projects/${project.id}/workflows`, {
    id: 'wait-flow',
    value: {
      name: '等待流程',
      graph: {
        nodes: [
          { id: 'in', type: 'start', config: { outputs: [] } },
          {
            id: 'q',
            type:'question',config:{question:'继续？',type:'text'},
          },
          { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
        ],
        edges: [
          { id: 'e401', kind: 'control', from: 'in', to: 'q' },
          { id: 'e402', kind: 'data', from: ['q', 'answer'], to: ['out', 'text'] },
        ],
      },
    },
  });
  assert.equal(workflow.status, 200);
  const started = await call('POST', `projects/${project.id}/runs`, {
    workflowId: 'wait-flow',
  });
  assert.equal(started.status, 200);
  const { runId } = (await started.json()) as { runId: string };
  const deadline = Date.now() + 5000;
  let waiting = false;
  while (!waiting && Date.now() < deadline) {
    const response = await call('GET', `runs/${runId}`);
    waiting = response.status === 200 && ((await response.json()) as { status: string }).status === 'waiting';
    if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(waiting, true, '运行应在等待交互');

  // 打开事件流，准备退出不应等待这类长连接；最终停止时才关闭。
  const sse = await fetch(handle.address + '/api/v1/runs/' + runId + '/events', {
    headers: { Cookie: cookie },
  });
  assert.equal(sse.status, 200);
  const sseEnded = sse.text();

  const before = handle.quitSummary();
  assert.equal(before.activeRuns, 1);
  assert.equal(before.pendingInteractions, 1);
  assert.equal(before.pendingApprovals, 0);
  assert.deepEqual(before.projects, [{ projectId: project.id, name: '停止验证' }]);
  assert.equal(before.runs?.[0]?.runId, runId);

  const startedAt = Date.now();
  const prepared = await handle.prepareStop({ drainTimeoutMs: 200 });
  assert.ok(Date.now() - startedAt < 1500, 'prepareStop 不应等待事件流长连接');
  assert.match(prepared.token, /^[0-9a-f]{64}$/);
  assert.equal(handle.stopState(), 'preparing');
  assert.equal(handle.writesFrozen(), true);
  assert.equal(prepared.summary.activeRuns, 1);
  assert.equal(prepared.summary.pendingInteractions, 1);
  const repeated = await handle.prepareStop({ drainTimeoutMs: 0 });
  assert.equal(repeated.token, prepared.token);

  // 冻结期间：GET 与只读 POST 仍可用；新的外部写请求返回稳定错误码。
  const read = await call('GET', 'runs');
  assert.equal(read.status, 200);
  assert.ok(((await read.json()) as { id: string }[]).some((row) => row.id === runId));
  const snapshot = await call('GET', `runs/${runId}`);
  assert.equal(snapshot.status, 200);
  const readOnly = await call('POST', 'workflows/validate', {
    graph: { nodes: [], edges: [] },
  });
  assert.notEqual(readOnly.status, 503);
  await readOnly.body?.cancel().catch(() => undefined);
  const projectBlocked = await call('POST', 'projects', {
    name: '冻结期间不可创建',
    path: join(dir, 'blocked'),
    templateId: 'blank',
  });
  assert.equal(projectBlocked.status, 503);
  assert.deepEqual(await projectBlocked.json(), { code: 'HOST_STOPPING' });
  const writeBlocked = await call('POST', `projects/${project.id}/runs`, {
    workflowId: 'wait-flow',
  });
  assert.equal(writeBlocked.status, 503);
  assert.deepEqual(await writeBlocked.json(), { code: 'HOST_STOPPING' });

  handle.resume();
  assert.equal(handle.stopState(), 'ready');
  assert.equal(handle.writesFrozen(), false);
  mkdirSync(join(dir, 'after-resume'), { recursive: true });
  const allowed = await call('POST', 'projects', {
    name: '恢复后可创建',
    path: join(dir, 'after-resume'),
    templateId: 'blank',
  });
  assert.equal(allowed.status, 200);
  await allowed.body?.cancel().catch(() => undefined);

  // 低层冻结接口与 resume 一致，并仍阻止写入。
  assert.equal(handle.freezeWrites(true), true);
  const frozenWrite = await call('POST', 'projects', { name: '不应创建' });
  assert.equal(frozenWrite.status, 503);
  assert.equal(handle.freezeWrites(false), false);
  assert.equal(handle.writesFrozen(), false);

  const secondPrepared = await handle.prepareStop({ drainTimeoutMs: 0 });
  assert.notEqual(secondPrepared.token, prepared.token);
  await handle.stop(secondPrepared.token, { drainTimeoutMs: 0 });
  assert.equal(handle.stopState(), 'stopped');
  assert.equal(await sseEnded.then((text) => text.length >= 0), true);
  assert.equal(await portOpen(handle.address), false);
  await handle.stop(secondPrepared.token);
  await assert.rejects(() => handle.stop('a'.repeat(64)), /INVALID_STOP_TOKEN/);
  await handle.close();
});

function portOpen(address: string): Promise<boolean> {
  const url = new URL(address);
  return new Promise((resolve) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

test('请求门只排空调用时已进入应用的有限请求，之后到达的请求与长连接不阻塞', async () => {
  let writes = true;
  const { gate, waitForAcceptedFinite } = createServerRequestGate(() => writes);
  assert.equal(gate.acceptsWrites(), true);
  writes = false;
  assert.equal(gate.acceptsWrites(), false);

  const first = gate.started(false);
  const second = gate.started(false);
  assert.equal(typeof first, 'number');
  assert.equal(typeof second, 'number');
  assert.equal(gate.started(true), undefined, '长连接不登记为有限请求');

  let drained = false;
  const waiting = waitForAcceptedFinite(1000).then(() => {
    drained = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(drained, false);
  // 排空开始后新进入的有限请求不在等待集合内。
  const late = gate.started(false);
  gate.finished(false, first);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(drained, false);
  gate.finished(false, second);
  await waiting;
  assert.equal(drained, true);
  gate.finished(false, late);
  gate.finished(true, undefined);
  assert.equal(await waitForAcceptedFinite(0), undefined);

  // 已接收请求一直未完成时按上限结束排空，不无限挂起。
  const stuck = gate.started(false);
  const startedAt = Date.now();
  await waitForAcceptedFinite(15);
  assert.ok(Date.now() - startedAt < 1000);
  gate.finished(false, stuck);
});
