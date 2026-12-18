import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/factory';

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

test('桌面 bridge 鉴权模式明确拒绝且不产生服务资源', async (t) => {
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
    /AUTH_BRIDGE_UNIMPLEMENTED/,
  );
  assert.equal(existsSync(database), false);
  assert.equal(existsSync(stateDir), false);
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
