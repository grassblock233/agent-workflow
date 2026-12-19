import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { McpError, type McpClientOptions, type McpConnection, type McpToolCatalog } from '@weave/mcp-client';
import {
  McpManager,
  McpManagerError,
  targetFingerprint,
  type McpManagerClock,
  type McpManagerOptions,
  type McpServerConfigInput,
} from '@weave/mcp-manager';

const script = fileURLToPath(new URL('../../mcp-client/tests/fixtures/stdio-server.mjs', import.meta.url));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const managers: McpManager[] = [];
function manager(options: McpManagerOptions = {}): McpManager {
  const instance = new McpManager(options);
  managers.push(instance);
  return instance;
}
test.afterEach(async () => {
  for (const instance of managers.splice(0)) await instance.dispose().catch(() => undefined);
});

function stdioInput(connectionId = 'conn-1', profile = 'normal', env: Record<string, string> = {}): McpServerConfigInput {
  return {
    connectionId,
    version: 1,
    enabled: true,
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [script],
      env: { MCP_MOCK_PROFILE: profile, ...env },
    },
    startupTimeoutMs: 2_000,
    toolCallTimeoutMs: 1_000,
    closeTimeoutMs: 500,
  };
}

type Behavior = {
  connectFailures: number;
  closePending: boolean;
  revision: string;
  listIncomplete: boolean;
};

function fakeFactory(overrides: Partial<Behavior> = {}) {
  const behavior: Behavior = { connectFailures: 0, closePending: false, revision: 'rev-1', listIncomplete: false, ...overrides };
  const instances: FakeConnection[] = [];
  const createClient = (options: McpClientOptions): McpConnection => {
    const connection = new FakeConnection(options, behavior);
    instances.push(connection);
    return connection as unknown as McpConnection;
  };
  return { behavior, instances, createClient };
}

class FakeConnection {
  readonly options: McpClientOptions;
  readonly identity: McpClientOptions['identity'];
  state = 'idle';
  serverInfo = { name: 'fake', version: '1.0.0' };
  connectCalls = 0;
  listCalls = 0;
  callCalls = 0;
  closeCalls = 0;
  private readonly behavior: Behavior;

  constructor(options: McpClientOptions, behavior: Behavior) {
    this.options = options;
    this.identity = options.identity;
    this.behavior = behavior;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    this.connectCalls += 1;
    if (signal?.aborted === true) throw new McpError('MCP_ABORTED', 'aborted');
    if (this.behavior.connectFailures > 0) {
      this.behavior.connectFailures -= 1;
      this.state = 'failed';
      throw new McpError('MCP_CONNECT_FAILED', 'fake connect failed');
    }
    this.state = 'connected';
  }

  async listTools(_options?: unknown): Promise<McpToolCatalog> {
    this.listCalls += 1;
    const revision = this.behavior.revision;
    return {
      tools: [{
        rawName: 'echo',
        publicName: `mcp__${this.identity.serverId}__echo`,
        description: 'echo',
        inputSchema: { type: 'object' },
        digest: `sha256:${'a'.repeat(63)}1`,
      }],
      complete: !this.behavior.listIncomplete,
      truncated: false,
      pages: 1,
      revision,
      diagnostics: this.behavior.listIncomplete ? [{ code: 'MCP_TIMEOUT', message: 'fake list failed' }] : [],
      rejected: [],
    };
  }

  async callTool(rawName: string, _args?: Record<string, unknown>, options?: { operationId?: string }): Promise<unknown> {
    this.callCalls += 1;
    return {
      ok: true,
      outcome: 'completed',
      sent: true,
      operationId: options?.operationId ?? 'op',
      rawName,
      durationMs: 0,
      result: { modelContent: 'fake ok', originalChars: 7, truncated: false, blocks: [], diagnostics: [] },
    };
  }

  async close(): Promise<{ closed: boolean; cleanupPending: boolean; durationMs: number; error?: McpError }> {
    this.closeCalls += 1;
    if (this.behavior.closePending) {
      return { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', 'fake close pending') };
    }
    this.state = 'closed';
    return { closed: true, cleanupPending: false, durationMs: 0 };
  }

  disconnected(): void {
    this.state = 'disconnected';
    this.options.onStateChange?.('disconnected');
  }
}

function fakeClock(start = 1_000) {
  let now = start;
  let next = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: McpManagerClock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle) => { timers.delete(handle as number); },
  };
  return {
    clock,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, timer] = due[0]!;
        timers.delete(id);
        now = timer.at;
        timer.callback();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

function fakeInput(connectionId = 'conn-fake', extra: Partial<McpServerConfigInput> = {}): McpServerConfigInput {
  return {
    connectionId,
    version: 1,
    enabled: true,
    transport: { type: 'stdio', command: 'fake-cmd', args: [], env: {} },
    reconnect: { enabled: true, maxAttempts: 2, initialDelayMs: 100, maxDelayMs: 300 },
    ...extra,
  };
}

test('validate normalizes defaults without resolving credentials', () => {
  let calls = 0;
  const instance = manager({ credentialResolver: () => { calls += 1; return 'secret'; } });
  const result = instance.validate({
    connectionId: 'c1',
    transport: { type: 'stdio', command: 'node', args: ['server.js'], env: { TOKEN: '${credential:token}' } },
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 0);
  assert.equal(result.config?.enabled, false);
  assert.equal(result.config?.version, 1);
  assert.deepEqual(result.config?.reconnect, { enabled: true, maxAttempts: 10, initialDelayMs: 500, maxDelayMs: 30_000 });
  assert.equal(result.config?.toolLoading, 'eager');

  const invalidCases: unknown[] = [
    { connectionId: 'bad id', transport: { type: 'stdio', command: 'node' } },
    { connectionId: 'c', transport: { type: 'stdio', command: '' } },
    { connectionId: 'c', transport: { type: 'stdio', command: 'node', args: ['${credential:token}'] } },
    { connectionId: 'c', transport: { type: 'streamable-http', url: 'http://example.com/mcp' } },
    { connectionId: 'c', transport: { type: 'streamable-http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${credential:}' } } },
    { connectionId: 'c', transport: { type: 'stdio', command: 'node' }, reconnect: { initialDelayMs: 500, maxDelayMs: 100 } },
    { connectionId: 'c', transport: { type: 'stdio', command: 'node' }, extra: true },
  ];
  for (const input of invalidCases) assert.equal(instance.validate(input).ok, false, JSON.stringify(input));
  assert.equal(calls, 0);
});

test('target fingerprint ignores display names but includes transport and credential reference identity', () => {
  const base = manager().validate(stdioInput('c1', 'normal', { TOKEN: '${credential:token}' })).config!;
  assert.equal(targetFingerprint(base), targetFingerprint({ ...base, name: 'renamed', version: 9, enabled: false }));
  assert.notEqual(targetFingerprint(base), targetFingerprint({ ...base, transport: { ...base.transport, args: ['other'] } as typeof base.transport }));
  assert.notEqual(targetFingerprint(base), targetFingerprint({ ...base, transport: { ...base.transport, env: { TOKEN: '${credential:other}' } } as typeof base.transport }));
  assert.equal(targetFingerprint(base), targetFingerprint({ ...base, transport: { ...base.transport, env: { ...((base.transport as { env: Record<string, string> }).env) } } as typeof base.transport }));
});

test('apply versions configs and keeps connections for name-only updates', async () => {
  const fake = fakeFactory();
  const instance = manager({ createClient: fake.createClient });
  const first = await instance.apply(fakeInput());
  assert.equal(first.config.version, 1);
  assert.equal(first.status.state, 'idle');
  assert.ok(first.status.catalog);
  await assert.rejects(instance.apply({ ...fakeInput(), version: 1, enabled: false }, { expectedVersion: 2 }), (error: McpManagerError) => error.code === 'MCP_VERSION_CONFLICT');
  await assert.rejects(instance.apply({ ...fakeInput(), version: 1, enabled: false }), (error: McpManagerError) => error.code === 'MCP_VERSION_CONFLICT');
  const lease = await instance.acquire({ connectionId: 'conn-fake', purpose: 'business', workspaceId: 'ws', runId: 'run', instanceId: 'inst' });
  const connection = fake.instances.at(-1)!;
  const generation = lease.connectionGeneration;
  const renamed = await instance.apply(fakeInput('conn-fake', { name: 'new name', version: 2 }), { expectedVersion: 1 });
  assert.equal(renamed.config.version, 2);
  assert.equal(renamed.status.name, 'new name');
  assert.equal(lease.connectionGeneration, generation);
  assert.equal(fake.instances.at(-1), connection);
  const called = await lease.callTool('echo', {});
  assert.equal(called.ok, true);
  assert.equal(connection.callCalls, 1);
  assert.equal(instance.status('conn-fake')?.activeLeases, 1);
  await lease.release();

  // A target change rebuilds and invalidates the old lease.
  const secondLease = await instance.acquire({ connectionId: 'conn-fake', purpose: 'business', workspaceId: 'ws' });
  const oldConnection = fake.instances.at(-1)!;
  const changed = await instance.apply(fakeInput('conn-fake', { version: 3, transport: { type: 'stdio', command: 'other-cmd', args: [], env: {} } }), { expectedVersion: 2 });
  assert.equal(changed.status.state, 'idle');
  assert.equal(oldConnection.closeCalls >= 1, true);
  const stale = await secondLease.callTool('echo', {});
  assert.equal(stale.outcome, 'not_sent');
});

test('real stdio server integrates apply, catalog, business calls, disable and probe', async () => {
  const instance = manager();
  const applied = await instance.apply(stdioInput('conn-real'));
  assert.equal(applied.status.state, 'idle');
  assert.ok(applied.status.catalog);
  assert.ok(applied.status.lastVerifiedAt);
  const catalog = await instance.refresh('conn-real');
  assert.ok(catalog.tools.some(tool => tool.rawName === 'echo'));
  const lease = await instance.acquire({ connectionId: 'conn-real', purpose: 'business', workspaceId: 'ws', runId: 'run', instanceId: 'inst', expectedCatalogRevision: catalog.revision });
  assert.equal(lease.catalog.revision, catalog.revision);
  const echo = await lease.callTool('echo', { text: 'via manager' });
  assert.equal(echo.ok, true);
  assert.ok(echo.result?.modelContent.includes('via manager'));
  const business = await lease.callTool('fail_business');
  assert.equal(business.outcome, 'business_error');
  assert.equal(lease.released, false);
  await lease.release();
  assert.equal(lease.released, true);
  assert.equal(instance.status('conn-real')?.state, 'idle');

  const disabled = await instance.apply({ ...stdioInput('conn-real'), version: 2, enabled: false }, { expectedVersion: 1 });
  assert.equal(disabled.status.state, 'disabled');
  await assert.rejects(instance.acquire({ connectionId: 'conn-real', purpose: 'catalog' }), (error: McpManagerError) => error.code === 'MCP_DISABLED');

  const probeDraft = await instance.probe({ ...stdioInput('conn-draft', 'normal'), enabled: false });
  assert.equal(probeDraft.ok, true);
  assert.equal(probeDraft.closed, true);
  assert.ok(probeDraft.tools.includes('echo'));
  assert.equal(instance.status('conn-draft'), undefined);
  const probeSaved = await instance.probe('conn-real');
  assert.equal(probeSaved.ok, true);
  assert.equal(probeSaved.closed, true);
  assert.equal(instance.status('conn-real')?.state, 'disabled');
});

test('credentials are resolved only at connection time, missing credentials wait without retries and rotation rebuilds', async () => {
  let token: string | undefined;
  let calls = 0;
  const fake = fakeFactory();
  const instance = manager({
    createClient: fake.createClient,
    credentialResolver: (ref) => { calls += 1; return ref === 'token' ? token : undefined; },
  });
  const input = fakeInput('conn-cred', { transport: { type: 'stdio', command: 'fake', args: [], env: { TOKEN: '${credential:token}', STATIC: 'plain' } } });
  instance.validate(input);
  assert.equal(calls, 0);
  const waiting = await instance.apply(input);
  assert.equal(waiting.status.state, 'waiting-credentials');
  assert.deepEqual(waiting.status.missingCredentials, ['token']);
  assert.equal(waiting.status.attempt, 0);
  assert.equal(fake.instances.length, 0);
  assert.ok(calls >= 1);
  await assert.rejects(instance.acquire({ connectionId: 'conn-cred', purpose: 'catalog' }), (error: McpManagerError) => error.code === 'MCP_CREDENTIALS_MISSING');
  const statusCalls = calls;
  instance.status();
  instance.catalog('conn-cred');
  assert.equal(calls, statusCalls);

  token = 'secret-one';
  const affected = await instance.credentialsChanged('token');
  assert.deepEqual(affected, ['conn-cred']);
  assert.equal(instance.status('conn-cred')?.state, 'idle');
  assert.equal(fake.instances.length, 1);
  const firstTransport = fake.instances[0]!.options.transport;
  assert.deepEqual(firstTransport.type === 'stdio' ? firstTransport.env : undefined, { TOKEN: 'secret-one', STATIC: 'plain' });
  assert.equal(JSON.stringify(instance.status()).includes('secret-one'), false);

  const lease = await instance.acquire({ connectionId: 'conn-cred', purpose: 'business', workspaceId: 'ws' });
  const beforeGeneration = lease.connectionGeneration;
  token = 'secret-two';
  const rotated = await instance.credentialsChanged('token');
  assert.deepEqual(rotated, ['conn-cred']);
  const latestTransport = fake.instances.at(-1)!.options.transport;
  assert.equal(latestTransport.type === 'stdio' ? latestTransport.env?.TOKEN : undefined, 'secret-two');
  assert.ok(lease.connectionGeneration > beforeGeneration);
  assert.equal(JSON.stringify(instance.status()).includes('secret-two'), false);
  assert.equal((await lease.callTool('echo', {})).ok, true);
  const callsBefore = calls;
  assert.deepEqual(await instance.credentialsChanged('unrelated'), []);
  assert.equal(calls, callsBefore);
  await lease.release();
});

test('real stdio secrets are redacted from results and diagnostics', async () => {
  const fakeSecret = 'super-secret-token-value';
  const instance = manager({ credentialResolver: () => fakeSecret });
  await instance.apply(stdioInput('conn-secret', 'normal', { MCP_SECRET: '${credential:token}' }));
  const lease = await instance.acquire({ connectionId: 'conn-secret', purpose: 'business', workspaceId: 'ws' });
  const result = await lease.callTool('fail_env');
  assert.equal(result.outcome, 'business_error');
  assert.ok(!result.error?.message.includes(fakeSecret));
  assert.ok(result.error?.message.includes('[redacted]'));
  assert.ok(!result.result?.modelContent.includes(fakeSecret));
  assert.ok(!JSON.stringify(instance.status()).includes(fakeSecret));
  await lease.release();
});

test('reconnect backoff doubles, jitters within bounds, resets after stability and manual restart', async () => {
  const clock = fakeClock();
  const fake = fakeFactory();
  const instance = manager({ createClient: fake.createClient, clock: clock.clock, random: () => 0.5, stableResetMs: 60_000 });
  await instance.apply(fakeInput('conn-backoff'));
  assert.equal(fake.instances.length, 1);
  const lease = await instance.acquire({ connectionId: 'conn-backoff', purpose: 'business', workspaceId: 'ws' });
  const active = fake.instances.at(-1)!;
  active.disconnected();
  let status = instance.status('conn-backoff')!;
  assert.equal(status.state, 'reconnecting');
  assert.equal(status.attempt, 1);
  clock.advance(99);
  assert.equal(fake.instances.length, 2);
  clock.advance(1);
  await delay(0);
  assert.equal(fake.instances.length, 3);
  status = instance.status('conn-backoff')!;
  assert.equal(status.state, 'connected');
  assert.equal(status.attempt, 1);
  clock.advance(59_999);
  assert.equal(instance.status('conn-backoff')?.attempt, 1);
  clock.advance(1);
  assert.equal(instance.status('conn-backoff')?.attempt, 0);

  // Exhaustion with maxAttempts=2: initial retry (attempt 1), retry (attempt 2), then failure (attempt 3).
  fake.behavior.connectFailures = 2;
  fake.instances.at(-1)!.disconnected();
  assert.equal(instance.status('conn-backoff')?.state, 'reconnecting');
  clock.advance(100);
  await delay(0);
  assert.equal(instance.status('conn-backoff')?.state, 'reconnecting');
  assert.equal(instance.status('conn-backoff')?.attempt, 2);
  clock.advance(200);
  await delay(0);
  status = instance.status('conn-backoff')!;
  assert.equal(status.state, 'failed');
  assert.equal(status.attempt, 3);

  // Old generation events are ignored.
  fake.instances.at(-1)!.disconnected();
  const instancesBefore = fake.instances.length;
  clock.advance(1_000);
  await delay(0);
  assert.equal(fake.instances.length, instancesBefore);

  // Manual restart clears the budget and reconnects.
  const restarted = await instance.restart('conn-backoff');
  assert.equal(restarted.state, 'connected');
  assert.equal(restarted.attempt, 0);
  assert.equal((await lease.callTool('echo', {})).ok, true);
  await lease.release();
});

test('cleanup timeouts block restart and unlock after confirmed close', async () => {
  const fake = fakeFactory();
  const instance = manager({ createClient: fake.createClient });
  await instance.apply(fakeInput('conn-clean'));
  const lease = await instance.acquire({ connectionId: 'conn-clean', purpose: 'business', workspaceId: 'ws' });
  fake.behavior.closePending = true;
  const disabled = await instance.apply({ ...fakeInput('conn-clean'), version: 2, enabled: false }, { expectedVersion: 1 });
  assert.equal(disabled.status.state, 'cleanup-pending');
  assert.ok(disabled.status.cleanupPending);
  await assert.rejects(instance.acquire({ connectionId: 'conn-clean', purpose: 'catalog' }), (error: McpManagerError) => error.code === 'MCP_CLEANUP_PENDING');
  await assert.rejects(instance.restart('conn-clean'), (error: McpManagerError) => error.code === 'MCP_CLEANUP_PENDING');
  await assert.rejects(instance.apply({ ...fakeInput('conn-clean'), version: 3, enabled: true }), (error: McpManagerError) => error.code === 'MCP_CLEANUP_PENDING');
  fake.behavior.closePending = false;
  const enabled = await instance.apply({ ...fakeInput('conn-clean'), version: 4, enabled: true });
  assert.equal(enabled.status.state, 'idle');
  assert.equal(enabled.status.cleanupPending, undefined);
  assert.equal(lease.released, false);
  await lease.release();
});

test('connection purposes, reference counting and catalog revision checks are isolated', async () => {
  const fake = fakeFactory();
  const instance = manager({ createClient: fake.createClient });
  await instance.apply(fakeInput('conn-a'));
  const initialInstances = fake.instances.length;
  const catalogLease1 = await instance.acquire({ connectionId: 'conn-a', purpose: 'catalog' });
  assert.equal(fake.instances.length, initialInstances + 1);
  const catalogLease2 = await instance.acquire({ connectionId: 'conn-a', purpose: 'catalog' });
  assert.equal(fake.instances.length, initialInstances + 1);
  assert.equal(instance.status('conn-a')?.activeLeases, 2);
  await catalogLease1.release();
  assert.equal(instance.status('conn-a')?.state, 'connected');
  assert.equal(instance.status('conn-a')?.activeLeases, 1);
  await catalogLease2.release();
  assert.equal(instance.status('conn-a')?.state, 'idle');

  const ws1 = await instance.acquire({ connectionId: 'conn-a', purpose: 'business', workspaceId: 'ws1', runId: 'r1', instanceId: 'i1' });
  const ws2 = await instance.acquire({ connectionId: 'conn-a', purpose: 'business', workspaceId: 'ws2', runId: 'r1', instanceId: 'i1' });
  assert.notEqual(ws1.connectionGeneration, ws2.connectionGeneration);
  const last = fake.instances.at(-1)!;
  assert.deepEqual(last.identity, {
    serverId: 'conn-a',
    connectionId: 'conn-a',
    workspaceId: 'ws2',
    runId: 'r1',
    instanceId: 'i1',
    configGeneration: 1,
  });
  await ws1.release();
  await ws2.release();

  fake.behavior.revision = 'rev-2';
  const staleCatalog = await instance.acquire({ connectionId: 'conn-a', purpose: 'catalog' });
  assert.equal(staleCatalog.catalog.revision, 'rev-2');
  await staleCatalog.release();
  await assert.rejects(
    instance.acquire({ connectionId: 'conn-a', purpose: 'business', workspaceId: 'ws3', expectedCatalogRevision: 'rev-1' }),
    (error: McpManagerError) => error.code === 'MCP_CATALOG_CHANGED',
  );
});

test('exclusive resource keys queue waiters and support cancellation', async () => {
  const fake = fakeFactory();
  const instance = manager({ createClient: fake.createClient });
  await instance.apply(fakeInput('conn-x', { exclusiveResourceKey: 'local-dir' }));
  await instance.apply(fakeInput('conn-y', { exclusiveResourceKey: 'local-dir' }));
  const leaseX = await instance.acquire({ connectionId: 'conn-x', purpose: 'business', workspaceId: 'ws' });
  const countBefore = fake.instances.length;
  const controller = new AbortController();
  const queued = instance.acquire({ connectionId: 'conn-y', purpose: 'business', workspaceId: 'ws', signal: controller.signal });
  await delay(10);
  assert.equal(fake.instances.length, countBefore);
  controller.abort(new Error('cancel'));
  await assert.rejects(queued, (error: McpManagerError) => error.code === 'MCP_ABORTED');
  assert.equal(fake.instances.length, countBefore);
  const waiting = instance.acquire({ connectionId: 'conn-y', purpose: 'business', workspaceId: 'ws' });
  await delay(10);
  assert.equal(fake.instances.length, countBefore);
  await leaseX.release();
  const leaseY = await waiting;
  assert.ok(fake.instances.length > countBefore);
  assert.equal(leaseY.connectionId, 'conn-y');
  await leaseY.release();
});

test('status reflects disabled, cleanup and dispose states and reject operations after dispose', async () => {
  const fake = fakeFactory();
  const instance = manager({ createClient: fake.createClient });
  await instance.apply(fakeInput('conn-dispose'));
  assert.deepEqual(instance.status().map(item => item.connectionId), ['conn-dispose']);
  const disposed = await instance.dispose();
  assert.deepEqual(disposed.cleanupPending, []);
  await assert.rejects(instance.acquire({ connectionId: 'conn-dispose', purpose: 'catalog' }), (error: McpManagerError) => error.code === 'MCP_DISPOSED');
  await assert.rejects(instance.apply(fakeInput('conn-dispose')), (error: McpManagerError) => error.code === 'MCP_DISPOSED');
  await assert.rejects(instance.restart('conn-dispose'), (error: McpManagerError) => error.code === 'MCP_DISPOSED');
});
