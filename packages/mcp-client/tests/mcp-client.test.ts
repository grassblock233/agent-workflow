import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  McpConnection,
  McpError,
  connectMcp,
  convertCallToolResult,
  convertToolDescriptor,
  createMcpConnection,
  createRedactor,
  createSdkTransport,
  probe,
  publicToolName,
  toolCatalogRevision,
  validateMcpClientConfig,
  validateToolInputSchema,
  type McpClientOptions,
  type McpTransportConfig,
} from '@weave/mcp-client';
import { startHttpMock, type HttpMock } from './fixtures/http-server.ts';

const script = fileURLToPath(new URL('./fixtures/stdio-server.mjs', import.meta.url));

function stdioTransport(profile = 'normal', env: Record<string, string> = {}): McpTransportConfig {
  return {
    type: 'stdio',
    command: process.execPath,
    args: [script],
    env: { MCP_MOCK_PROFILE: profile, ...env },
  };
}

function options(transport: McpTransportConfig, extra: Partial<McpClientOptions> = {}): McpClientOptions {
  return {
    identity: { serverId: 'srv', workspaceId: 'ws', configGeneration: 1 },
    transport,
    startupTimeoutMs: 3_000,
    toolCallTimeoutMs: 2_000,
    closeTimeoutMs: 1_500,
    ...extra,
  };
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const connections = new Set<McpConnection>();
const mocks = new Set<HttpMock>();
async function open(transport: McpTransportConfig, extra: Partial<McpClientOptions> = {}): Promise<McpConnection> {
  const connection = await connectMcp(options(transport, extra));
  connections.add(connection);
  return connection;
}
function openRaw(transport: McpTransportConfig, extra: Partial<McpClientOptions> = {}): McpConnection {
  const connection = createMcpConnection(options(transport, extra));
  connections.add(connection);
  return connection;
}
async function startMock(options: Parameters<typeof startHttpMock>[0] = {}): Promise<HttpMock> {
  const mock = await startHttpMock(options);
  mocks.add(mock);
  return mock;
}
function hangingCloseFactory(holder: { inner?: ReturnType<typeof createSdkTransport>; resolve?: () => void }) {
  return (transport: McpTransportConfig, hooks: { onStderr?: (chunk: string) => void; redact?: (text: string) => string }) => {
    const inner = createSdkTransport(transport, hooks);
    holder.inner = inner;
    return {
      get onclose() { return inner.onclose; },
      set onclose(value) { inner.onclose = value; },
      get onerror() { return inner.onerror; },
      set onerror(value) { inner.onerror = value; },
      get onmessage() { return inner.onmessage; },
      set onmessage(value) { inner.onmessage = value; },
      start: () => inner.start(),
      send: (message: Parameters<typeof inner.send>[0]) => inner.send(message),
      close: () => new Promise<void>((resolve) => { holder.resolve = resolve; }),
    };
  };
}
test.afterEach(async () => {
  for (const connection of [...connections]) await connection.close().catch(() => undefined);
  connections.clear();
  for (const mock of [...mocks]) await mock.close().catch(() => undefined);
  mocks.clear();
});

test('stdio connection lists tools, calls tools and keeps counters', async () => {
  const connection = openRaw(stdioTransport());
  await connection.connect();
  assert.equal(connection.state, 'connected');
  assert.equal(connection.stats().initialize, 1);
  assert.equal(connection.serverInfo?.name, 'mock-stdio');
  const catalog = await connection.listTools();
  assert.equal(catalog.complete, true);
  assert.equal(catalog.pages, 1);
  assert.equal(catalog.tools.some(tool => tool.rawName === 'echo'), true);
  assert.equal(connection.stats().toolsList, 1);
  const echo = catalog.tools.find(tool => tool.rawName === 'echo')!;
  assert.match(echo.publicName, /^mcp__srv__echo$/);
  assert.match(echo.digest, /^sha256:/);

  const success = await connection.callTool('echo', { text: 'hello', structured: { answer: 42 } });
  assert.equal(success.ok, true);
  assert.equal(success.outcome, 'completed');
  assert.equal(success.sent, true);
  assert.equal(success.result?.modelContent.includes('hello'), true);
  assert.deepEqual(success.result?.structuredContent, { answer: 42 });
  assert.equal(connection.stats().toolCalls, 1);

  const business = await connection.callTool('fail_business');
  assert.equal(business.ok, false);
  assert.equal(business.outcome, 'business_error');
  assert.equal(business.sent, true);
  assert.equal(business.error?.code, 'MCP_TOOL_ERROR');
  assert.ok(business.result?.modelContent.includes('business failed'));
  assert.equal(connection.stats().toolCalls, 2);

  const rpc = await connection.callTool('rpc_error');
  assert.equal(rpc.ok, false);
  assert.equal(rpc.outcome, 'business_error');
  assert.equal(rpc.error?.code, 'MCP_REQUEST_FAILED');
  assert.equal(connection.stats().toolCalls, 3);

  const invalid = await connection.callTool('', {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.outcome, 'not_sent');
  assert.equal(invalid.error?.code, 'MCP_INVALID_ARGUMENTS');
  await connection.close();
  const closedBefore = connection.state;
  assert.equal(closedBefore, 'closed');
  const notConnected = await connection.callTool('echo');
  assert.equal(notConnected.outcome, 'not_sent');
  assert.equal(notConnected.error?.code, 'MCP_NOT_CONNECTED');
});

test('pagination, repeated cursors and limits mark the catalog incomplete', async () => {
  const pagination = await open(stdioTransport('pagination'));
  const catalog = await pagination.listTools();
  assert.equal(catalog.complete, true);
  assert.equal(catalog.pages, 2);
  assert.equal(pagination.stats().toolsList, 2);
  assert.ok(catalog.tools.some(tool => tool.rawName === 'image'));
  assert.equal(catalog.tools.some(tool => tool.rawName === 'should-not-appear'), false);
  await pagination.close();

  const repeated = await open(stdioTransport('dup-cursor'));
  const repeatedCatalog = await repeated.listTools({ maxPages: 4 });
  assert.equal(repeatedCatalog.complete, false);
  assert.ok(repeatedCatalog.diagnostics.some(item => item.code === 'MCP_PAGINATION_CURSOR_REPEATED'));
  await repeated.close();

  const pageLimited = await open(stdioTransport('page-limit'));
  const limited = await pageLimited.listTools({ maxPages: 2 });
  assert.equal(limited.complete, false);
  assert.equal(limited.truncated, true);
  assert.equal(limited.pages, 2);
  assert.ok(limited.diagnostics.some(item => item.code === 'MCP_PAGE_LIMIT'));
  await pageLimited.close();

  const many = await open(stdioTransport('many'));
  const bounded = await many.listTools({ maxTools: 5 });
  assert.equal(bounded.complete, false);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.tools.length, 5);
  assert.ok(bounded.diagnostics.some(item => item.code === 'MCP_TOOL_LIMIT'));
  await many.close();
});

test('invalid schemas and duplicate names isolate rejected entries', async () => {
  const bad = await open(stdioTransport('bad-schema'));
  const catalog = await bad.listTools();
  assert.equal(catalog.complete, true);
  assert.deepEqual(catalog.tools.map(tool => tool.rawName), ['valid']);
  const codes = catalog.diagnostics.map(item => item.code);
  assert.ok(codes.includes('MCP_SCHEMA_EXTERNAL_REF'));
  assert.ok(codes.includes('MCP_SCHEMA_REF_CYCLE'));
  assert.ok(codes.includes('MCP_SCHEMA_TOO_DEEP'));
  assert.ok(codes.includes('MCP_SCHEMA_TOO_LARGE'));
  assert.ok(codes.includes('MCP_SCHEMA_UNSUPPORTED_KEYWORD'));
  assert.ok(catalog.rejected.some(item => item.rawName === 'external-ref'));
  await bad.close();

  const duplicates = await open(stdioTransport('dup-tools'));
  const dupCatalog = await duplicates.listTools();
  assert.deepEqual(dupCatalog.tools.map(tool => tool.rawName), ['unique']);
  assert.ok(dupCatalog.diagnostics.some(item => item.code === 'MCP_TOOL_DUPLICATE' && item.rawName === 'echo'));
  assert.equal(dupCatalog.complete, true);
  await duplicates.close();
});

test('public names normalize illegal, reserved, long and colliding names', async () => {
  assert.equal(publicToolName('github', 'get_issue'), 'mcp__github__get_issue');
  const illegal = publicToolName('srv', 'bad name!');
  assert.match(illegal, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(illegal, publicToolName('srv', 'bad name?'));
  const reserved = publicToolName('srv', 'load_tools');
  assert.notEqual(reserved, 'mcp__srv__load_tools');
  assert.match(reserved, /^mcp__srv__tool_load_tools_[0-9a-f]{12}$/);
  const long = publicToolName('srv', 'x'.repeat(80));
  assert.equal(long.length <= 64, true);
  assert.equal(publicToolName('srv', 'x'.repeat(80)), long);
  const converted = convertToolDescriptor('srv', { name: 'bad name!', description: 'd', inputSchema: { type: 'object' } });
  assert.equal(converted.ok, true);
  assert.equal(converted.ok && converted.tool.publicName, illegal);
  assert.equal(toolCatalogRevision([
    { publicName: 'a', digest: 'd1' }, { publicName: 'b', digest: 'd2' },
  ]), toolCatalogRevision([{ publicName: 'b', digest: 'd2' }, { publicName: 'a', digest: 'd1' }]));

  const collisionName = publicToolName('srv', 'load_tools');
  const collisionRaw = collisionName.slice('mcp__srv__'.length);
  const collision = await open(stdioTransport('collide', { MCP_COLLIDE_NAME: collisionRaw }));
  const catalog = await collision.listTools();
  assert.equal(catalog.tools.some(tool => tool.rawName === 'load_tools'), false);
  assert.equal(catalog.tools.some(tool => tool.rawName === collisionRaw), false);
  assert.equal(catalog.tools.some(tool => tool.rawName === 'echo'), true);
  assert.ok(catalog.diagnostics.some(item => item.code === 'MCP_TOOL_NAME_CONFLICT' && item.publicName === collisionName));
  await collision.close();

  assert.equal(validateToolInputSchema({ type: 'array' }).some(item => item.code === 'MCP_SCHEMA_NOT_OBJECT'), true);
  assert.equal(validateToolInputSchema({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }).length, 0);
});

test('result conversion bounds text, deduplicates structured JSON and hides binary content', () => {
  const converted = convertCallToolResult({
    content: [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
      { type: 'image', data: 'BASE64DATA', mimeType: 'image/png' },
      { type: 'audio', data: 'BASE64AUDIO', mimeType: 'audio/wav' },
      { type: 'resource', resource: { uri: 'file:///x.bin', blob: 'BASE64BLOB', mimeType: 'application/octet-stream' } },
      { type: 'resource', resource: { uri: 'file:///a.txt', text: 'resource text' } },
    ],
    structuredContent: { ok: true },
  });
  assert.equal(converted.modelContent, 'first\nsecond\n[unsupported image content: image/png]\n[unsupported audio content: audio/wav]\n[unsupported resource content: application/octet-stream]\nresource text\n{"ok":true}');
  assert.ok(!converted.modelContent.includes('BASE64'));
  const duplicate = convertCallToolResult({ content: [{ type: 'text', text: '{"b":2,"a":1}' }], structuredContent: { a: 1, b: 2 } });
  assert.equal(duplicate.modelContent, '{"b":2,"a":1}');
  assert.deepEqual(duplicate.structuredContent, { a: 1, b: 2 });
  const truncated = convertCallToolResult({ content: [{ type: 'text', text: 'x'.repeat(50) }] }, { maxChars: 20 });
  assert.equal(truncated.truncated, true);
  assert.ok(Array.from(truncated.modelContent).length <= 20);
  assert.ok(truncated.modelContent.endsWith('…[truncated]'));
  assert.equal(truncated.originalChars, 50);
  const invalidStructured = convertCallToolResult({ content: [], structuredContent: undefined });
  assert.equal(invalidStructured.structuredContent, undefined);
  // originalChars counts Unicode code points (not UTF-16 units) even after the count routine
  // was switched from Array.from(...).length to an allocation-free iteration.
  const emojiText = 'a\u{1F34E}b\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}c';
  const emojiResult = convertCallToolResult({ content: [{ type: 'text', text: emojiText }] });
  assert.equal(emojiResult.originalChars, Array.from(emojiText).length);
  assert.ok(emojiResult.originalChars < emojiText.length);
  const redactor = createRedactor(['supersecret', 'a b']);
  assert.equal(redactor('token=supersecret and a%20b'), 'token=[redacted] and [redacted]');
});

test('binary blocks, structured duplicates and result redaction work over stdio', async () => {
  const connection = await open(stdioTransport('normal', { MCP_SECRET: 'very-secret-token' }));
  const image = await connection.callTool('image');
  assert.equal(image.ok, true);
  assert.ok(image.result?.modelContent.includes('unsupported image'));
  assert.ok(!image.result?.modelContent.includes('ZmFrZQ=='));
  const structured = await connection.callTool('structured_dup');
  assert.equal(structured.result?.modelContent, '{"answer":42,"nested":{"ok":true}}');
  const leaked = await connection.callTool('fail_env');
  assert.equal(leaked.ok, false);
  assert.equal(leaked.outcome, 'business_error');
  assert.ok(!leaked.error?.message.includes('very-secret-token'));
  assert.ok(leaked.error?.message.includes('[redacted]'));
  assert.ok(!leaked.result?.modelContent.includes('very-secret-token'));
  await connection.close();
});

test('stderr is isolated, bounded and redacted; stdout is protocol only', async (t) => {
  const chunks: string[] = [];
  const connection = await open(stdioTransport('stderr', { MCP_SECRET: 'stderr-secret-token' }), { onStderr: chunk => chunks.push(chunk) });
  const catalog = await connection.listTools();
  assert.equal(catalog.complete, true);
  const echo = await connection.callTool('echo', { text: 'still works' });
  assert.equal(echo.ok, true);
  // stderr 和协议响应来自两条管道，等待测试服务写完最后一段诊断。
  await t.waitFor(() => assert.match(chunks.join(''), /final \[redacted\]/));
  const stderr = connection.stderr();
  assert.ok(stderr.bytes <= 8192);
  assert.equal(stderr.text.includes('stderr-secret-token'), false);
  assert.ok(stderr.text.includes('[redacted]'));
  assert.equal(stderr.truncated, true);
  assert.ok(chunks.join('').includes('[redacted]'));
  await connection.close();
});

test('timeouts, cancellation and lost responses are marked not_sent or unknown', async () => {
  const slowInit = openRaw(stdioTransport('slow-init'), { startupTimeoutMs: 40 });
  await assert.rejects(slowInit.connect(), (error: McpError) => error.code === 'MCP_TIMEOUT');
  const initClose = await slowInit.close();
  assert.equal(initClose.cleanupPending, false);

  const slowList = await open(stdioTransport('slow-list'), { listTimeoutMs: 40 });
  const catalog = await slowList.listTools();
  assert.equal(catalog.complete, false);
  assert.ok(catalog.diagnostics.some(item => item.code === 'MCP_TIMEOUT'));
  await slowList.close();

  const slowCall = await open(stdioTransport('normal'), { toolCallTimeoutMs: 40 });
  const timedOut = await slowCall.callTool('slow', { ms: 500 });
  assert.equal(timedOut.outcome, 'unknown');
  assert.equal(timedOut.sent, true);
  assert.equal(timedOut.error?.code, 'MCP_TIMEOUT');
  assert.equal(slowCall.stats().toolCalls, 1);
  await slowCall.close();

  const dropped = await open(stdioTransport('drop-call'), { toolCallTimeoutMs: 40 });
  const lost = await dropped.callTool('echo');
  assert.equal(lost.outcome, 'unknown');
  assert.equal(lost.sent, true);
  assert.equal(lost.error?.code, 'MCP_TIMEOUT');
  await dropped.close();

  const aborted = await open(stdioTransport('normal'), { toolCallTimeoutMs: 5_000 });
  const controller = new AbortController();
  const pending = aborted.callTool('slow', { ms: 500 }, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('user cancel')), 30);
  const cancelled = await pending;
  assert.equal(cancelled.outcome, 'unknown');
  assert.equal(cancelled.error?.code, 'MCP_ABORTED');
  await aborted.close();

  const beforeSend = await open(stdioTransport('normal'));
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const notSent = await beforeSend.callTool('echo', {}, { signal: alreadyAborted.signal });
  assert.equal(notSent.outcome, 'not_sent');
  assert.equal(notSent.sent, false);
  assert.equal(notSent.error?.code, 'MCP_ABORTED');
  await beforeSend.close();

  const exiting = await open(stdioTransport('exit-after-call'), { toolCallTimeoutMs: 2_000 });
  const closed = await exiting.callTool('echo', { text: 'x' });
  assert.equal(closed.sent, true);
  assert.equal(closed.outcome, 'unknown');
  assert.equal(closed.error?.code, 'MCP_CONNECTION_LOST');
  await exiting.close();
});

test('streamable HTTP transport works offline and supports cleanup timeout reporting', async () => {
  const mock: HttpMock = await startMock({ profile: 'normal' });
  try {
    const connection = await open({ type: 'streamable-http', url: mock.url });
    assert.equal(connection.state, 'connected');
    assert.equal(mock.stats.initialize, 1);
    const catalog = await connection.listTools();
    assert.equal(catalog.complete, true);
    assert.ok(catalog.tools.some(tool => tool.rawName === 'echo'));
    const echo = await connection.callTool('echo', { text: 'http hello' });
    assert.equal(echo.ok, true);
    assert.ok(echo.result?.modelContent.includes('http hello'));
    const business = await connection.callTool('fail_business');
    assert.equal(business.outcome, 'business_error');
    const closed = await connection.close();
    assert.equal(closed.closed, true);
  } finally {
    await mock.close();
  }

  const pagination = await startMock({ profile: 'pagination' });
  try {
    const connection = await open({ type: 'streamable-http', url: pagination.url });
    const catalog = await connection.listTools();
    assert.equal(catalog.pages, 2);
    assert.equal(catalog.complete, true);
    await connection.close();
  } finally {
    await pagination.close();
  }

  const holder: { inner?: ReturnType<typeof createSdkTransport>; resolve?: () => void } = {};
  const connection = await open(stdioTransport(), { closeTimeoutMs: 40, createTransport: hangingCloseFactory(holder) as never });
  const closeResult = await connection.close();
  assert.equal(closeResult.closed, false);
  assert.equal(closeResult.cleanupPending, true);
  assert.equal(closeResult.error?.code, 'MCP_CLEANUP_PENDING');
  assert.equal(connection.state, 'cleanup-pending');
  await holder.inner?.close();
  holder.resolve?.();
  const confirmed = await connection.close();
  assert.equal(confirmed.closed, true);

  const slowCall: HttpMock = await startMock({ profile: 'slow-call' });
  try {
    const connection = await open({ type: 'streamable-http', url: slowCall.url }, { toolCallTimeoutMs: 40 });
    const result = await connection.callTool('slow', { ms: 300 });
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.error?.code, 'MCP_TIMEOUT');
    await connection.close();
  } finally {
    await slowCall.close();
  }
});

test('probe always closes and reports connect/list and cleanup separately', async () => {
  const ok = await probe(options(stdioTransport()));
  assert.equal(ok.ok, true);
  assert.equal(ok.connected, true);
  assert.equal(ok.listed, true);
  assert.equal(ok.closed, true);
  assert.equal(ok.cleanupPending, false);
  assert.ok(ok.tools.includes('echo'));
  assert.equal(ok.serverInfo?.name, 'mock-stdio');

  const failed = await probe(options(stdioTransport('exit-init')));
  assert.equal(failed.ok, false);
  assert.equal(failed.connected, false);
  assert.equal(failed.stage, 'connect');
  assert.ok(failed.error?.code === 'MCP_CONNECT_FAILED' || failed.error?.code === 'MCP_TIMEOUT');
  assert.equal(failed.closed, true);

  const holder: { inner?: ReturnType<typeof createSdkTransport>; resolve?: () => void } = {};
  const cleanup = await probe(options(stdioTransport(), { closeTimeoutMs: 40, createTransport: hangingCloseFactory(holder) as never }), { timeoutMs: 500 });
  assert.equal(cleanup.ok, true);
  assert.equal(cleanup.closed, false);
  assert.equal(cleanup.cleanupPending, true);
  await holder.inner?.close();
  holder.resolve?.();
});

test('config validation rejects unsafe credentials, URLs and limits', () => {
  const insecure = validateMcpClientConfig({ transport: { type: 'streamable-http', url: 'http://example.com/mcp' } });
  assert.equal(insecure.ok, false);
  assert.ok(insecure.diagnostics.some(item => item.code === 'MCP_INVALID_CONFIG'));
  assert.equal(validateMcpClientConfig({ transport: { type: 'streamable-http', url: 'http://127.0.0.1:3000/mcp' } }).ok, true);
  const templateUrl = validateMcpClientConfig({ transport: { type: 'streamable-http', url: 'https://example.com/${credential:token}' } });
  assert.equal(templateUrl.ok, false);
  const unresolved = validateMcpClientConfig({ transport: { type: 'streamable-http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${credential:token}' } } });
  assert.equal(unresolved.ok, false);
  assert.ok(unresolved.diagnostics.some(item => item.code === 'MCP_CREDENTIALS_UNRESOLVED'));
  const args = validateMcpClientConfig({ transport: { type: 'stdio', command: 'node', args: ['${credential:token}'] } });
  assert.equal(args.ok, false);
  const timeout = validateMcpClientConfig({ transport: { type: 'stdio', command: 'node' }, startupTimeoutMs: 0 });
  assert.equal(timeout.ok, false);
});
