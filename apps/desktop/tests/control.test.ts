import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HostLifecycle,
  PROTOCOL_VERSION,
  canHostTransition,
  parseHostToMain,
  parseMainToHost,
  type HostPaths,
  type QuitSummary,
} from '../src/shared/control';

const generation = 'gen-1';
const requestId = 'req-1';
const credential = 'a'.repeat(64);
const token = 'b'.repeat(64);

const paths: HostPaths = {
  config: '/tmp/weave/config',
  data: '/tmp/weave/data',
  state: '/tmp/weave/state',
  cache: '/tmp/weave/cache',
  logs: '/tmp/weave/state/logs',
  worktrees: '/tmp/weave/state/worktrees',
  templates: '/opt/weave/templates',
  database: '/tmp/weave/data/workflows.sqlite',
};

const summary: QuitSummary = {
  activeRuns: null,
  pendingInteractions: null,
  pendingBackground: null,
  revision: 0,
};

function ready(overrides: Record<string, unknown> = {}) {
  return {
    type: 'ready',
    protocol: PROTOCOL_VERSION,
    generation,
    requestId,
    pid: 1234,
    address: 'http://127.0.0.1:43210',
    port: 43210,
    recovery: { pendingProjects: 0 },
    ...overrides,
  };
}

function init(overrides: Record<string, unknown> = {}) {
  return {
    type: 'init',
    protocol: PROTOCOL_VERSION,
    generation,
    requestId,
    paths,
    credential,
    limits: { active: 4, nodes: 8, models: 4 },
    ...overrides,
  };
}

test('生命周期状态按设计顺序迁移，并拒绝非法迁移', () => {
  const lifecycle = new HostLifecycle();
  assert.equal(lifecycle.state, 'starting');
  assert.equal(canHostTransition('starting', 'ready'), true);
  assert.equal(canHostTransition('starting', 'preparing'), false);
  assert.equal(canHostTransition('ready', 'stopped'), false);
  assert.equal(canHostTransition('stopped', 'starting'), false);
  assert.equal(canHostTransition('fault', 'ready'), false);

  lifecycle.transition('ready');
  lifecycle.transition('preparing');
  lifecycle.transition('ready');
  lifecycle.transition('preparing');
  lifecycle.transition('stopping');
  lifecycle.transition('stopped');
  assert.equal(lifecycle.state, 'stopped');
  assert.throws(() => lifecycle.transition('ready'), /INVALID_HOST_STATE_TRANSITION/);

  const faulted = new HostLifecycle();
  faulted.transition('fault');
  assert.throws(() => faulted.transition('ready'), /INVALID_HOST_STATE_TRANSITION/);
});

test('Host 到主进程消息：版本、代号、子进程身份与请求编号校验', () => {
  const hello = parseHostToMain(
    { type: 'hello', protocol: PROTOCOL_VERSION, generation, pid: 1234 },
    { generation, pid: 1234 },
  );
  assert.equal(hello.ok, true);
  if (hello.ok) assert.equal(hello.value.type, 'hello');

  assert.equal(
    parseHostToMain(
      { type: 'hello', protocol: PROTOCOL_VERSION, generation, pid: 1234 },
      { generation: 'other', pid: 1234 },
    ).ok,
    false,
  );

  const badProtocol = parseHostToMain(
    { type: 'hello', protocol: PROTOCOL_VERSION + 1, generation, pid: 1234 },
    { generation },
  );
  assert.deepEqual(badProtocol, { ok: false, code: 'PROTOCOL_VERSION_MISMATCH' });

  const badGeneration = parseHostToMain(
    { type: 'hello', protocol: PROTOCOL_VERSION, generation: 'other', pid: 1234 },
    { generation },
  );
  assert.deepEqual(badGeneration, { ok: false, code: 'GENERATION_MISMATCH' });

  const badPid = parseHostToMain(
    { type: 'hello', protocol: PROTOCOL_VERSION, generation, pid: 999 },
    { generation, pid: 1234 },
  );
  assert.deepEqual(badPid, { ok: false, code: 'PID_MISMATCH' });

  const readyParsed = parseHostToMain(ready(), {
    generation,
    pid: 1234,
    requestId,
  });
  assert.equal(readyParsed.ok, true);
  if (readyParsed.ok && readyParsed.value.type === 'ready') {
    assert.equal(readyParsed.value.port, 43210);
    assert.equal(readyParsed.value.address, 'http://127.0.0.1:43210');
    assert.equal(readyParsed.value.recovery.pendingProjects, 0);
  }

  assert.deepEqual(
    parseHostToMain(ready({ requestId: 'wrong' }), { generation, pid: 1234, requestId }),
    { ok: false, code: 'REQUEST_ID_MISMATCH' },
  );
  assert.deepEqual(
    parseHostToMain(ready({ address: 'http://127.0.0.1:1' }), {
      generation,
      pid: 1234,
      requestId,
    }),
    { ok: false, code: 'INVALID_ADDRESS' },
  );
  assert.deepEqual(
    parseHostToMain(ready({ address: 'http://localhost:43210' }), {
      generation,
      pid: 1234,
      requestId,
    }),
    { ok: false, code: 'INVALID_ADDRESS' },
  );
  assert.deepEqual(
    parseHostToMain(ready({ recovery: { pendingProjects: -1 } }), {
      generation,
      pid: 1234,
      requestId,
    }),
    { ok: false, code: 'INVALID_SUMMARY' },
  );
});

test('Host 到主进程消息：fatal、notice、退出与退出前摘要', () => {
  const fatal = parseHostToMain(
    {
      type: 'fatal',
      protocol: PROTOCOL_VERSION,
      generation,
      stage: 'init',
      code: 'TEMPLATES_MISSING',
      diagnosticId: 'ABCD1234',
    },
    { generation },
  );
  assert.equal(fatal.ok, true);
  if (fatal.ok && fatal.value.type === 'fatal') {
    assert.equal(fatal.value.code, 'TEMPLATES_MISSING');
  }
  assert.deepEqual(
    parseHostToMain(
      {
        type: 'fatal',
        protocol: PROTOCOL_VERSION,
        generation,
        stage: 'nowhere',
        code: 'TEMPLATES_MISSING',
        diagnosticId: 'ABCD1234',
      },
      { generation },
    ),
    { ok: false, code: 'INVALID_MESSAGE' },
  );
  assert.deepEqual(
    parseHostToMain(
      {
        type: 'fatal',
        protocol: PROTOCOL_VERSION,
        generation,
        stage: 'init',
        code: 'templates_missing',
        diagnosticId: 'ABCD1234',
      },
      { generation },
    ),
    { ok: false, code: 'INVALID_MESSAGE' },
  );

  const notice = parseHostToMain(
    {
      type: 'notice',
      protocol: PROTOCOL_VERSION,
      generation,
      projectId: 'project-1',
      runId: 'run-1',
      kind: 'approval-pending',
      eventKey: 'event-1',
      interactionId: 'interaction-1',
    },
    { generation },
  );
  assert.equal(notice.ok, true);

  const prepared = parseHostToMain(
    {
      type: 'prepared',
      protocol: PROTOCOL_VERSION,
      generation,
      requestId,
      token,
      summary,
    },
    { generation, requestId },
  );
  assert.equal(prepared.ok, true);
  assert.deepEqual(
    parseHostToMain(
      {
        type: 'prepared',
        protocol: PROTOCOL_VERSION,
        generation,
        requestId,
        token: 'short',
        summary,
      },
      { generation, requestId },
    ),
    { ok: false, code: 'INVALID_TOKEN' },
  );

  assert.equal(
    parseHostToMain(
      {
        type: 'stopped',
        protocol: PROTOCOL_VERSION,
        generation,
        requestId,
      },
      { generation, requestId },
    ).ok,
    true,
  );
  const quit = parseHostToMain(
    {
      type: 'quitSummary',
      protocol: PROTOCOL_VERSION,
      generation,
      requestId,
      known: false,
      summary,
    },
    { generation, requestId },
  );
  assert.equal(quit.ok, true);
  assert.deepEqual(
    parseHostToMain(
      {
        type: 'quitSummary',
        protocol: PROTOCOL_VERSION,
        generation,
        requestId,
        known: 'no',
        summary,
      },
      { generation, requestId },
    ),
    { ok: false, code: 'INVALID_MESSAGE' },
  );

  assert.deepEqual(parseHostToMain({ type: 'what', protocol: 1, generation }, { generation }), {
    ok: false,
    code: 'UNKNOWN_MESSAGE',
  });
  assert.deepEqual(parseHostToMain(null, { generation }), {
    ok: false,
    code: 'INVALID_MESSAGE',
  });
});

test('主进程到 Host 消息：init 的绝对目录、凭证与限制', () => {
  const parsed = parseMainToHost(init(), { generation, requestId });
  assert.equal(parsed.ok, true);
  if (parsed.ok && parsed.value.type === 'init') {
    assert.equal(parsed.value.paths.database, paths.database);
    assert.equal(parsed.value.credential, credential);
  }

  assert.deepEqual(parseMainToHost(init({ paths: { ...paths, database: 'data/workflows.sqlite' } }), { generation }), {
    ok: false,
    code: 'INVALID_PATHS',
  });
  assert.deepEqual(parseMainToHost(init({ paths: { ...paths, logs: '' } }), { generation }), {
    ok: false,
    code: 'INVALID_PATHS',
  });
  assert.deepEqual(parseMainToHost(init({ credential: 'not-a-credential' }), { generation }), {
    ok: false,
    code: 'INVALID_CREDENTIAL',
  });
  assert.deepEqual(parseMainToHost(init({ limits: { active: 0 } }), { generation }), {
    ok: false,
    code: 'INVALID_LIMITS',
  });
  assert.deepEqual(parseMainToHost(init({ requestId: 'bad id' }), { generation }), {
    ok: false,
    code: 'INVALID_MESSAGE',
  });
  assert.deepEqual(parseMainToHost(init({ protocol: 2 }), { generation }), {
    ok: false,
    code: 'PROTOCOL_VERSION_MISMATCH',
  });
  assert.deepEqual(parseMainToHost(init({ generation: 'other' }), { generation }), {
    ok: false,
    code: 'GENERATION_MISMATCH',
  });
  assert.deepEqual(parseMainToHost(init(), { generation, requestId: 'other' }), {
    ok: false,
    code: 'REQUEST_ID_MISMATCH',
  });
});

test('主进程到 Host 消息：准备退出、恢复、停止与令牌', () => {
  for (const type of ['prepareStop', 'resume', 'inspectQuit'] as const) {
    const parsed = parseMainToHost(
      { type, protocol: PROTOCOL_VERSION, generation, requestId },
      { generation, requestId },
    );
    assert.equal(parsed.ok, true, type);
  }
  const stop = parseMainToHost(
    { type: 'stop', protocol: PROTOCOL_VERSION, generation, requestId, token },
    { generation, requestId },
  );
  assert.equal(stop.ok, true);
  assert.deepEqual(
    parseMainToHost(
      { type: 'stop', protocol: PROTOCOL_VERSION, generation, requestId, token: 'bad' },
      { generation, requestId },
    ),
    { ok: false, code: 'INVALID_TOKEN' },
  );
  assert.deepEqual(
    parseMainToHost(
      { type: 'prepareStop', protocol: PROTOCOL_VERSION, generation },
      { generation },
    ),
    { ok: false, code: 'INVALID_MESSAGE' },
  );
  assert.deepEqual(
    parseMainToHost(
      { type: 'stop', protocol: PROTOCOL_VERSION, generation, requestId, token },
      { generation, requestId: 'other' },
    ),
    { ok: false, code: 'REQUEST_ID_MISMATCH' },
  );
});
