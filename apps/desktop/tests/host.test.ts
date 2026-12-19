import { emptyRepository } from '../../../tests/fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PROTOCOL_VERSION, type NoticeMessage } from '../src/shared/control';
import { BRIDGE_TOKEN_HEADER, openHostSession } from '../src/shared/host-http';
import { HostSession, type HostFault, type HostSessionEvents } from '../src/main/host-session';
import {
  HOST_ENV_ALLOWLIST,
  buildHostEnv,
  spawnHostProcess,
  type HostProcessHandle,
} from '../src/main/host-process';
import {
  ensureDesktopDirectories,
  hostPathsFor,
  resolveXdgPaths,
} from '../src/main/paths';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMPLATES = resolve(REPO_ROOT, 'templates');
const HOST_ENTRY = resolve(REPO_ROOT, 'apps', 'desktop', 'src', 'host', 'main.ts');
const TSX_LOADER = pathToFileURL(
  resolve(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
).href;

function makeWorkspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave desktop host '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveXdgPaths({}, join(root, 'home'));
  assert.deepEqual(ensureDesktopDirectories(paths), []);
  return { root, paths, hostPaths: hostPathsFor(paths, TEMPLATES) };
}

type SessionOptions = {
  paths: ReturnType<typeof hostPathsFor>;
  generation?: string;
  credential?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  cwd?: string;
  entry?: string;
  executable?: string;
  execArgv?: string[];
  startupTimeoutMs?: number;
  killGraceMs?: number;
  verifyReady?: (ready: { address: string }) => Promise<void>;
  events?: HostSessionEvents;
};

function makeSession(options: SessionOptions) {
  let handle: HostProcessHandle | undefined;
  const generation = options.generation ?? randomUUID();
  const credential = options.credential ?? randomBytes(32).toString('hex');
  const session = new HostSession({
    generation,
    paths: options.paths,
    credential,
    limits: { active: 4, nodes: 8, models: 4 },
    ...(options.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: options.startupTimeoutMs }
      : {}),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.verifyReady ? { verifyReady: options.verifyReady } : {}),
    ...(options.events ? { events: options.events } : {}),
    spawn: () => {
      handle = spawnHostProcess({
        executable: options.executable ?? process.execPath,
        entry: options.entry ?? HOST_ENTRY,
        generation,
        cwd: options.cwd ?? REPO_ROOT,
        envSource: options.env ?? process.env,
        execArgv: options.execArgv ?? ['--import', TSX_LOADER],
      });
      return handle;
    },
  });
  return { session, handle: () => handle, generation, credential };
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  throw Error('等待超时：' + label);
}

function portOpen(address: string): Promise<boolean> {
  const url = new URL(address);
  return new Promise((resolvePromise) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(open);
    };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('Host 握手成功：恢复后监听，报告端口与摘要，支持准备退出与恢复', async (t) => {
  const { hostPaths } = makeWorkspace(t);
  const events: HostSessionEvents = { log: () => undefined };
  const { session, handle, generation, credential } = makeSession({ paths: hostPaths, events });
  try {
    const ready = await session.start();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.protocol, PROTOCOL_VERSION);
    assert.equal(ready.generation, generation);
    assert.equal(ready.pid, handle()?.pid);
    assert.match(ready.address, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(ready.address, `http://127.0.0.1:${ready.port}`);
    assert.equal(ready.recovery.pendingProjects, 0);
    assert.equal(session.state, 'ready');
    assert.equal(JSON.stringify(ready).includes(credential), false);
    if (process.platform === 'linux' && handle()?.pid) {
      const pid = handle()!.pid!;
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const environ = readFileSync(`/proc/${pid}/environ`, 'utf8');
      assert.equal(cmdline.includes('--generation'), true);
      assert.equal(cmdline.includes(credential), false, '凭证不得进入命令行');
      assert.equal(environ.includes(credential), false, '凭证不得进入环境变量');
    }

    const noCredential = await fetch(ready.address + '/api/v1/session');
    assert.equal(noCredential.status, 403);
    assert.equal(noCredential.headers.get('set-cookie'), null);
    assert.equal(((await noCredential.json()) as { code: string }).code, 'BRIDGE_AUTH_REQUIRED');
    const wrongCredential = await fetch(ready.address + '/api/v1/session', {
      headers: { [BRIDGE_TOKEN_HEADER]: randomBytes(32).toString('hex') },
    });
    assert.equal(wrongCredential.status, 403);

    const httpSession = await openHostSession(ready.address, credential, { timeoutMs: 3000 });
    const response = await fetch(ready.address + '/api/v1/workflows', {
      headers: { Cookie: httpSession.cookie, [BRIDGE_TOKEN_HEADER]: credential },
    });
    assert.equal(response.status, 200);
    const workflows = (await response.json()) as { id: string }[];
    assert.ok(workflows.some((row) => row.id === 'requirement-analysis'));
    const cookieWithoutCredential = await fetch(ready.address + '/api/v1/workflows', {
      headers: { Cookie: httpSession.cookie },
    });
    assert.equal(cookieWithoutCredential.status, 403);
    assert.equal(
      ((await cookieWithoutCredential.json()) as { code: string }).code,
      'BRIDGE_AUTH_REQUIRED',
    );
    const credentialWithoutSession = await fetch(ready.address + '/api/v1/workflows', {
      headers: { [BRIDGE_TOKEN_HEADER]: credential },
    });
    assert.equal(credentialWithoutSession.status, 403);
    assert.equal(
      ((await credentialWithoutSession.json()) as { code: string }).code,
      'SESSION_REQUIRED',
    );
    const writeWithoutCsrf = await fetch(ready.address + '/api/v1/projects', {
      method: 'POST',
      headers: {
        Cookie: httpSession.cookie,
        [BRIDGE_TOKEN_HEADER]: credential,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(writeWithoutCsrf.status, 403);
    assert.equal(((await writeWithoutCsrf.json()) as { code: string }).code, 'SESSION_REQUIRED');
    const writeWithCsrf = await fetch(ready.address + '/api/v1/projects', {
      method: 'POST',
      headers: {
        Cookie: httpSession.cookie,
        [BRIDGE_TOKEN_HEADER]: credential,
        'Content-Type': 'application/json',
        'X-Weave-CSRF': httpSession.csrf,
      },
      body: '{}',
    });
    assert.notEqual(writeWithCsrf.status, 403);
    await writeWithCsrf.body?.cancel().catch(() => undefined);
    assert.equal(existsSync(hostPaths.database), true);
    assert.equal(existsSync(join(hostPaths.data, 'recent.json')), true);
    assert.equal(existsSync(join(hostPaths.data, 'credentials.json')), true);

    const hostLog = readFileSync(join(hostPaths.logs, 'host.log'), 'utf8');
    assert.equal(hostLog.includes(credential), false);
    assert.equal(hostLog.includes('weave_session'), false);
    assert.equal(hostLog.includes('x-weave-desktop-token'), false);
    const records = hostLog
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; fields: Record<string, unknown> });
    assert.ok(
      records.some(
        (record) => record.event === 'host.ready' && record.fields.stage === 'listen',
      ),
    );

    const prepared = await session.prepareStop();
    assert.match(prepared.token, /^[0-9a-f]{64}$/);
    assert.equal(session.state, 'preparing');
    assert.equal(prepared.summary.activeRuns, 0);
    assert.equal(prepared.summary.pausedRuns, 0);
    assert.equal(prepared.summary.pendingApprovals, 0);
    assert.equal(prepared.summary.pendingInteractions, 0);
    assert.equal(prepared.summary.backgroundProcesses, 0);
    assert.deepEqual(prepared.summary.projects, []);
    assert.deepEqual(prepared.summary.runs, []);
    const summary = await session.inspectQuit();
    assert.equal(summary.known, true);
    assert.equal(summary.summary.activeRuns, 0);
    await session.resume();
    assert.equal(session.state, 'ready');
    const again = await session.prepareStop();
    await session.stop(again.token);
    assert.equal(session.state, 'stopped');
    assert.equal(await portOpen(ready.address), false);
    const finalLog = readFileSync(join(hostPaths.logs, 'host.log'), 'utf8');
    assert.match(finalLog, /host\.stopped/);
  } finally {
    await session.terminate().catch(() => undefined);
  }
});

test('Host 不读取 .env 或环境变量中的路径与供应商密钥', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weave desktop host env '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveXdgPaths({}, join(root, 'home'));
  assert.deepEqual(ensureDesktopDirectories(paths), []);
  const hostPaths = hostPathsFor(paths, TEMPLATES);
  const cwd = join(root, 'workdir');
  mkdirSync(cwd, { recursive: true });
  const fakeDatabase = join(root, 'dotenv', 'workflows.sqlite');
  const fakeState = join(root, 'dotenv-state');
  const providerSecret = 'sk-dotenv-provider-secret-1234567890';
  writeFileSync(
    join(cwd, '.env'),
    [
      'WEAVE_DB=' + fakeDatabase,
      'WEAVE_STATE_DIR=' + fakeState,
      'PORT=3999',
      'DEEPSEEK_API_KEY=' + providerSecret,
      'WEAVE_PROVIDER_URL=https://example.invalid',
      '',
    ].join('\n'),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WEAVE_DB: fakeDatabase,
    WEAVE_STATE_DIR: fakeState,
    PORT: '3999',
    DEEPSEEK_API_KEY: providerSecret,
    OPENAI_API_KEY: 'sk-env-provider-secret-1234567890',
    NODE_OPTIONS: '--require /nonexistent',
  };
  const built = buildHostEnv(env);
  assert.equal('DEEPSEEK_API_KEY' in built, false);
  assert.equal('OPENAI_API_KEY' in built, false);
  assert.equal('WEAVE_DB' in built, false);
  assert.equal('WEAVE_STATE_DIR' in built, false);
  assert.equal('PORT' in built, false);
  assert.equal('NODE_OPTIONS' in built, false);
  for (const key of Object.keys(built)) {
    assert.ok(
      (HOST_ENV_ALLOWLIST as readonly string[]).includes(key),
      '环境变量不在允许清单：' + key,
    );
  }

  const { session, credential } = makeSession({ paths: hostPaths, env, cwd });
  try {
    const ready = await session.start();
    assert.equal(ready.recovery.pendingProjects, 0);
    assert.equal(existsSync(fakeDatabase), false);
    assert.equal(existsSync(fakeState), false);
    assert.equal(existsSync(hostPaths.database), true);
    const prepared = await session.prepareStop();
    await session.stop(prepared.token);
    const hostLog = readFileSync(join(hostPaths.logs, 'host.log'), 'utf8');
    assert.equal(hostLog.includes(providerSecret), false);
    assert.equal(hostLog.includes('sk-env-provider-secret'), false);
    assert.equal(hostLog.includes(credential), false);
    assert.equal(hostLog.includes('weave_session'), false);
  } finally {
    await session.terminate().catch(() => undefined);
  }
});

test('启动超时按阶段终止子进程并报告诊断编号', async (t) => {
  const { hostPaths } = makeWorkspace(t);
  for (const [fixture, stage] of [
    ['host-silent.mjs', 'hello'],
    ['host-hang.mjs', 'init'],
  ] as const) {
    let handle: HostProcessHandle | undefined;
    const generation = randomUUID();
    const session = new HostSession({
      generation,
      paths: hostPaths,
      credential: randomBytes(32).toString('hex'),
      startupTimeoutMs: 250,
      killGraceMs: 100,
      spawn: () => {
        handle = spawnHostProcess({
          executable: process.execPath,
          entry: resolve(REPO_ROOT, 'apps', 'desktop', 'tests', 'fixtures', fixture),
          generation,
          cwd: REPO_ROOT,
          envSource: {},
          execArgv: [],
        });
        return handle;
      },
    });
    await assert.rejects(
      () => session.start(),
      (fault: unknown) => {
        const value = fault as HostFault;
        assert.equal(value.code, 'HOST_START_TIMEOUT');
        assert.equal(value.stage, stage);
        assert.match(value.diagnosticId, /^[0-9A-F]{8}$/);
        return true;
      },
    );
    assert.equal(session.state, 'fault');
    const pid = handle?.pid;
    assert.ok(pid);
    await waitUntil(() => !processAlive(pid!), 2000, '子进程退出');
    await session.terminate().catch(() => undefined);
  }
});

test('Host 意外退出进入故障态并通知', async (t) => {
  const { hostPaths } = makeWorkspace(t);
  let resolveFault: ((fault: HostFault) => void) | undefined;
  const faultPromise = new Promise<HostFault>((resolvePromise) => {
    resolveFault = resolvePromise;
  });
  let unexpectedExit: ((expected: boolean) => void) | undefined;
  const exitPromise = new Promise<boolean>((resolvePromise) => {
    unexpectedExit = resolvePromise;
  });
  const { session, handle } = makeSession({
    paths: hostPaths,
    events: {
      onFault: (fault) => resolveFault?.(fault),
      onExit: (info) => unexpectedExit?.(info.expected),
    },
  });
  try {
    await session.start();
    const pid = handle()?.pid;
    assert.ok(pid);
    process.kill(pid, 'SIGKILL');
    const fault = await withTimeout(faultPromise, 5000, '未收到故障通知');
    assert.equal(fault.code, 'HOST_EXITED');
    assert.equal(fault.stage, 'runtime');
    assert.equal(session.state, 'fault');
    assert.equal(await withTimeout(exitPromise, 3000, '未收到退出通知'), false);
  } finally {
    await session.terminate().catch(() => undefined);
  }
});

test('父进程断连后 Host 关闭监听并退出', async (t) => {
  const { hostPaths } = makeWorkspace(t);
  let resolveExit: (() => void) | undefined;
  const exitPromise = new Promise<void>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  const { session, handle } = makeSession({
    paths: hostPaths,
    events: { onExit: () => resolveExit?.() },
  });
  try {
    const ready = await session.start();
    const child = handle();
    assert.ok(child);
    const pid = child.pid;
    assert.ok(pid);
    child.disconnect();
    await withTimeout(exitPromise, 5000, '父进程断连后 Host 未退出');
    await waitUntil(() => !processAlive(pid), 3000, '父进程断连后子进程退出');
    await waitUntil(async () => !(await portOpen(ready.address)), 3000, '监听关闭');
  } finally {
    await session.terminate().catch(() => undefined);
  }
});

test('Host 启动失败通过私有通道报告稳定错误码与诊断编号', async (t) => {
  const { root, hostPaths } = makeWorkspace(t);
  const { session } = makeSession({
    paths: { ...hostPaths, templates: join(root, 'missing-templates') },
  });
  await assert.rejects(
    () => session.start(),
    (fault: unknown) => {
      const value = fault as HostFault;
      assert.equal(value.code, 'TEMPLATES_MISSING');
      assert.equal(value.stage, 'init');
      assert.match(value.diagnosticId, /^[0-9A-F]{8}$/);
      return true;
    },
  );
  assert.equal(session.state, 'fault');
});

test('重复 init 被 Host 拒绝为错误', async (t) => {
  const { hostPaths } = makeWorkspace(t);
  const generation = randomUUID();
  const child = spawnHostProcess({
    executable: process.execPath,
    entry: HOST_ENTRY,
    generation,
    cwd: REPO_ROOT,
    envSource: process.env,
    execArgv: ['--import', TSX_LOADER],
  });
  const messages: Record<string, any>[] = [];
  let exited = false;
  child.onMessage((message) => messages.push(message as Record<string, any>));
  child.onExit(() => {
    exited = true;
  });
  try {
    await waitUntil(() => messages.some((message) => message.type === 'hello'), 8000, 'hello');
    const init = {
      type: 'init',
      protocol: PROTOCOL_VERSION,
      generation,
      requestId: randomUUID(),
      paths: hostPaths,
      credential: randomBytes(32).toString('hex'),
      limits: { active: 4, nodes: 8, models: 4 },
    };
    assert.equal(child.send(init), true);
    await waitUntil(() => messages.some((message) => message.type === 'ready'), 12000, 'ready');
    assert.equal(child.send({ ...init, requestId: randomUUID() }), true);
    await waitUntil(() => messages.some((message) => message.type === 'fatal'), 5000, 'fatal');
    const fatal = messages.find((message) => message.type === 'fatal');
    assert.equal(fatal?.protocol, PROTOCOL_VERSION);
    assert.equal(fatal?.generation, generation);
    assert.equal(fatal?.stage, 'init');
    assert.equal(fatal?.code, 'DUPLICATE_INIT');
    assert.match(String(fatal?.diagnosticId), /^[0-9A-F]{8}$/);
    await waitUntil(() => exited, 5000, 'Host 退出');
  } finally {
    child.kill('SIGKILL');
  }
});

test('Host 退出控制消息返回真实摘要，prepareStop 冻结写入并允许读，resume 恢复', async (t) => {
  const { root, hostPaths } = makeWorkspace(t);
  const { session, credential } = makeSession({ paths: hostPaths });
  const waitGraph = {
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
  try {
    const ready = await session.start();
    const httpSession = await openHostSession(ready.address, credential, { timeoutMs: 3000 });
    const headers = {
      Cookie: httpSession.cookie,
      [BRIDGE_TOKEN_HEADER]: credential,
      'Content-Type': 'application/json',
      'X-Weave-CSRF': httpSession.csrf,
    };
    const call = (method: string, route: string, body?: unknown) =>
      fetch(ready.address + '/api/v1/' + route, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const projectDir = join(root, 'host-project');
    mkdirSync(projectDir, { recursive: true });
    emptyRepository(projectDir);
    const created = await call('POST', 'projects', {
      name: '主机工程',
      path: projectDir,
      templateId: 'blank',
    });
    assert.equal(created.status, 200);
    const project = (await created.json()) as { id: string };
    const workflow = await call('POST', `projects/${project.id}/workflows`, {
      id: 'wait-flow',
      value: { name: '等待流程', graph: waitGraph },
    });
    assert.equal(workflow.status, 200);
    const started = await call('POST', `projects/${project.id}/runs`, {
      workflowId: 'wait-flow',
      inputs: {},
    });
    assert.equal(started.status, 200);
    const { runId } = (await started.json()) as { runId: string };
    await waitUntil(
      async () => {
        const response = await call('GET', `runs/${runId}`);
        if (response.status !== 200) return false;
        return ((await response.json()) as { status: string }).status === 'waiting';
      },
      8000,
      '运行进入等待',
    );

    const inspected = await session.inspectQuit();
    assert.equal(inspected.known, true);
    assert.equal(inspected.summary.activeRuns, 1);
    assert.equal(inspected.summary.pausedRuns, 0);
    assert.equal(inspected.summary.pendingApprovals, 0);
    assert.equal(inspected.summary.pendingInteractions, 1);
    assert.equal(inspected.summary.backgroundProcesses, 0);
    assert.deepEqual(inspected.summary.projects, [{ projectId: project.id, name: '主机工程' }]);
    assert.equal(inspected.summary.runs?.[0]?.runId, runId);
    assert.equal(inspected.summary.runs?.[0]?.status, 'waiting');
    assert.equal(inspected.summary.runs?.[0]?.pendingInteractions, 1);

    const prepared = await session.prepareStop();
    assert.equal(session.state, 'preparing');
    assert.equal(prepared.summary.activeRuns, 1);
    assert.equal(prepared.summary.pendingInteractions, 1);
    assert.equal(prepared.summary.projects?.[0]?.name, '主机工程');

    const blocked = await call('POST', 'projects', {
      name: '冻结期间不可创建',
      path: join(root, 'blocked-project'),
      templateId: 'blank',
    });
    assert.equal(blocked.status, 503);
    assert.deepEqual(await blocked.json(), { code: 'HOST_STOPPING' });

    const reads = await call('GET', 'runs');
    assert.equal(reads.status, 200);
    assert.ok(((await reads.json()) as { id: string }[]).some((row) => row.id === runId));
    const snapshot = await call('GET', `runs/${runId}`);
    assert.equal(snapshot.status, 200);
    assert.equal(((await snapshot.json()) as { status: string }).status, 'waiting');
    const readOnlyPost = await call('POST', 'workflows/validate', {
      graph: { nodes: [], edges: [] },
    });
    assert.notEqual(readOnlyPost.status, 503);
    await readOnlyPost.body?.cancel().catch(() => undefined);

    const during = await session.inspectQuit();
    assert.equal(during.known, true);
    assert.equal(during.summary.activeRuns, 1);
    assert.equal(during.summary.pendingInteractions, 1);

    await session.resume();
    assert.equal(session.state, 'ready');
    mkdirSync(join(root, 'after-resume'), { recursive: true });
    const allowed = await call('POST', 'projects', {
      name: '恢复后可创建',
      path: join(root, 'after-resume'),
      templateId: 'blank',
    });
    assert.equal(allowed.status, 200);
    await allowed.body?.cancel().catch(() => undefined);

    const secondPrepared = await session.prepareStop();
    assert.notEqual(secondPrepared.token, prepared.token);
    assert.equal(secondPrepared.summary.activeRuns, 1);
    await session.stop(secondPrepared.token);
    assert.equal(session.state, 'stopped');
    assert.equal(await portOpen(ready.address), false);
  } finally {
    await session.terminate().catch(() => undefined);
  }
});

test('Host 将新审批与根运行终态通知意图转发给主进程', async (t) => {
  const { root, hostPaths } = makeWorkspace(t);
  const notices: NoticeMessage[] = [];
  const { session, credential } = makeSession({
    paths: hostPaths,
    events: { onNotice: (notice) => notices.push(notice) },
  });
  try {
    const ready = await session.start();
    const httpSession = await openHostSession(ready.address, credential, { timeoutMs: 3000 });
    const headers = {
      Cookie: httpSession.cookie,
      [BRIDGE_TOKEN_HEADER]: credential,
      'Content-Type': 'application/json',
      'X-Weave-CSRF': httpSession.csrf,
    };
    const call = (method: string, route: string, body?: unknown, extra: Record<string, string> = {}) =>
      fetch(ready.address + '/api/v1/' + route, {
        method,
        headers: { ...headers, ...extra },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const projectDir = join(root, 'notice-project');
    mkdirSync(projectDir, { recursive: true });
    emptyRepository(projectDir);
    const created = await call('POST', 'projects', {
      name: '通知工程',
      path: projectDir,
      templateId: 'blank',
    });
    assert.equal(created.status, 200);
    const project = (await created.json()) as { id: string };
    const workflow = await call('POST', `projects/${project.id}/workflows`, {
      id: 'notice-flow',
      value: {
        name: '通知流程',
        graph: {
          nodes: [
            { id: 'in', type: 'start', config: { outputs: {} } },
            {
              id: 's',
              type: 'tool',
              config: { name: 'shell', arguments: { command: 'echo host-notice-secret' } },
            },
            { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
          ],
          edges: [
            { kind: 'control', from: 'in', to: 's' },
            { kind: 'data', from: ['s', 'text'], to: ['out', 'text'] },
          ],
        },
      },
    });
    assert.equal(workflow.status, 200);
    const started = await call('POST', `projects/${project.id}/runs`, {
      workflowId: 'notice-flow',
      inputs: {},
    });
    assert.equal(started.status, 200);
    const { runId } = (await started.json()) as { runId: string };
    await waitUntil(
      () => notices.some((notice) => notice.kind === 'approval-pending'),
      8000,
      '审批通知',
    );
    const approval = notices.find((notice) => notice.kind === 'approval-pending');
    assert.ok(approval);
    assert.equal(approval?.generation, session.generation);
    assert.equal(approval?.projectId, project.id);
    assert.equal(approval?.projectName, '通知工程');
    assert.equal(approval?.runId, runId);
    assert.match(String(approval?.interactionId), /^[0-9a-f-]{8,}$/);
    assert.equal(approval?.terminalSeq, undefined);
    assert.equal(approval?.eventKey, 'approval-pending:' + approval?.interactionId);
    assert.equal(approval?.summary, '需要执行终端命令');
    assert.equal(JSON.stringify(approval).includes('echo host-notice-secret'), false);

    const snapshot = await call('GET', `runs/${runId}`);
    assert.equal(snapshot.status, 200);
    const view = (await snapshot.json()) as {
      status: string;
      interactions: { id: string; revision: number; kind: string; status: string }[];
    };
    assert.equal(view.status, 'waiting');
    const pending = view.interactions.find((item) => item.status === 'Pending');
    assert.equal(pending?.kind, 'shell_approval');
    const answered = await call(
      'POST',
      `interactions/${pending!.id}/answer`,
      { expectedVersion: pending!.revision, decision: 'approve' },
      { 'Idempotency-Key': 'approve-notice-run' },
    );
    assert.equal(answered.status, 200);
    await waitUntil(
      () => notices.some((notice) => notice.kind === 'run-completed'),
      8000,
      '完成通知',
    );
    const completed = notices.find((notice) => notice.kind === 'run-completed');
    assert.ok(completed);
    assert.equal(completed?.generation, session.generation);
    assert.equal(completed?.projectId, project.id);
    assert.equal(completed?.runId, runId);
    assert.equal(completed?.interactionId, undefined);
    assert.equal(typeof completed?.terminalSeq, 'number');
    assert.equal(completed?.eventKey, 'run-completed:' + completed?.terminalSeq);
    assert.equal(typeof completed?.summary, 'string');
    assert.equal(JSON.stringify(completed).includes('echo host-notice-secret'), false);
    assert.equal(notices.filter((notice) => notice.kind === 'approval-pending').length, 1);
    assert.equal(notices.filter((notice) => notice.kind === 'run-completed').length, 1);
  } finally {
    await session.terminate().catch(() => undefined);
  }
});
