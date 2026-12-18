import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HostProxy, HOST_UNAVAILABLE_CODE } from '../src/main/host-proxy';
import { startFakeHost, type FakeHost } from './fixtures/fake-host';

const APP = 'weave-app://app';

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  throw Error('等待超时：' + label);
}

async function connected(t: TestContext, credential = randomBytes(32).toString('hex')) {
  const host = await startFakeHost({ credential });
  t.after(() => host.close());
  const proxy = new HostProxy({ generation: 'generation-1', credential, timeoutMs: 2000 });
  proxy.attach(host.address);
  await proxy.verify();
  t.after(() => proxy.dispose());
  return { host, proxy, credential };
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(APP + path, init);
}

test('代理私有持有会话：页面只拿到 csrf，请求按真实目标与允许列表转发', async (t) => {
  const { host, proxy, credential } = await connected(t);
  const baseline = host.requests.length;

  const session = await proxy.handle(request('/api/v1/session'));
  assert.equal(session.status, 200);
  assert.equal(session.headers.get('set-cookie'), null);
  const sessionText = await session.text();
  assert.deepEqual(JSON.parse(sessionText), { csrf: host.csrf });
  assert.equal(sessionText.includes(host.cookie), false);
  assert.equal(sessionText.includes(credential), false);
  assert.equal(host.sessionOpens, 1, '重复读取 session 不应重新建立上游会话');
  assert.equal(host.requests.length, baseline, '缓存的 session 不应访问上游');

  const response = await proxy.handle(
    request('/api/v1/echo?value=1', {
      headers: {
        Cookie: 'weave_session=page-forged; other=1',
        Authorization: 'Bearer page-token',
        'Proxy-Authorization': 'Basic page',
        'X-Forwarded-For': '203.0.113.7',
        'X-Weave-Desktop-Token': 'page-supplied',
        'Sec-Fetch-Site': 'cross-site',
        'X-Weave-CSRF': host.csrf,
        'Idempotency-Key': 'idem-1',
        'Last-Event-ID': '42',
      },
    }),
  );
  assert.equal(response.status, 200);
  const headers = response.headers;
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('set-cookie'), null);
  assert.equal(headers.get('x-weave-desktop-token'), null);
  assert.equal(headers.get('x-powered-by'), null);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.method, 'GET');
  assert.equal(body.url, '/api/v1/echo?value=1');
  assert.equal(body.csrf, host.csrf);
  assert.equal(body.idempotency, 'idem-1');
  assert.equal(body.lastEventId, '42');
  const text = JSON.stringify(body);
  assert.equal(text.includes(credential), false);
  assert.equal(text.includes(host.cookie), false);
  assert.equal(text.includes('page-token'), false);

  const upstream = host.requests.at(-1)!;
  assert.equal(upstream.headers.cookie, `weave_session=${host.cookie}`);
  assert.equal(upstream.headers['x-weave-desktop-token'], credential);
  assert.equal(upstream.headers.origin, host.address);
  assert.equal(upstream.headers.host, new URL(host.address).host);
  assert.equal(upstream.headers['accept-encoding'], 'identity');
  assert.equal(upstream.headers.authorization, undefined);
  assert.equal(upstream.headers['proxy-authorization'], undefined);
  assert.equal(upstream.headers['x-forwarded-for'], undefined);
  assert.equal(upstream.headers['sec-fetch-site'], undefined);
  assert.equal(upstream.headers['x-weave-csrf'], host.csrf);
  assert.equal(upstream.headers['idempotency-key'], 'idem-1');
  assert.equal(upstream.headers['last-event-id'], '42');
});

test('代理按允许列表转发 JSON 请求体并强制 CSRF；非法类型与超限体不触达 Host', async (t) => {
  const { host, proxy } = await connected(t);
  const before = host.requests.length;

  const write = await proxy.handle(
    request('/api/v1/echo', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Weave-CSRF': host.csrf,
        'Idempotency-Key': 'idem-write',
        Cookie: 'weave_session=page-forged',
      },
      body: '{"hello":"world"}',
    }),
  );
  assert.equal(write.status, 200);
  const body = (await write.json()) as { method: string; body: string; contentType: string };
  assert.equal(body.method, 'POST');
  assert.equal(body.body, '{"hello":"world"}');
  assert.equal(body.contentType, 'application/json');
  assert.equal(host.requests.length, before + 1);

  const noCsrf = await proxy.handle(
    request('/api/v1/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
  );
  assert.equal(noCsrf.status, 403);
  assert.equal(((await noCsrf.json()) as { code: string }).code, 'SESSION_REQUIRED');

  const nonJson = await proxy.handle(
    request('/api/v1/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'plain',
    }),
  );
  assert.equal(nonJson.status, 415);
  assert.equal(((await nonJson.json()) as { code: string }).code, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(host.requests.length, before + 2, '非 JSON 请求体不应转发');

  const tooLarge = await proxy.handle(
    request('/api/v1/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Weave-CSRF': host.csrf },
      body: 'x'.repeat(4 * 1024 * 1024 + 1),
    }),
  );
  assert.equal(tooLarge.status, 413);
  assert.equal(((await tooLarge.json()) as { code: string }).code, 'PAYLOAD_TOO_LARGE');
  assert.equal(host.requests.length, before + 2);
});

test('代理拒绝非允许方法、异常路径与非法来源', async (t) => {
  const { host, proxy } = await connected(t);
  const before = host.requests.length;
  const patch = await proxy.handle(request('/api/v1/echo', { method: 'PATCH', body: '{}' }));
  assert.equal(patch.status, 405);
  assert.equal(((await patch.json()) as { code: string }).code, 'METHOD_NOT_ALLOWED');

  const wrongScheme = await proxy.handle(new Request('http://127.0.0.1/api/v1/session'));
  assert.equal(wrongScheme.status, 400);
  const wrongHost = await proxy.handle(new Request('weave-app://elsewhere/api/v1/session'));
  assert.equal(wrongHost.status, 400);
  for (const url of [
    'weave-app://app/api/v1/../secret',
    'weave-app://app/api/v1/%2e%2e/secret',
    'weave-app://app/api/v1/a%2fb',
    'weave-app://app/api/v1/a%00b',
  ]) {
    const raw = { url, method: 'GET', headers: new Headers() } as unknown as Request;
    const response = await proxy.handle(raw);
    assert.equal(response.status, 400, url);
    assert.equal(((await response.json()) as { code: string }).code, 'INVALID_PATH');
  }
  assert.equal(host.requests.length, before);
});

test('上游重定向不自动跟随，也不把外部 Location 交给页面', async (t) => {
  const { host, proxy } = await connected(t);
  const before = host.requests.length;
  const response = await proxy.handle(request('/api/v1/redirect'));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('location'), null);
  assert.equal(((await response.json()) as { code: string }).code, 'HOST_REDIRECT_BLOCKED');
  assert.equal(host.requests.length, before + 1, '不得继续跟随重定向');
});

test('下载保留状态码、类型、文件名、长度与流式内容', async (t) => {
  const { host, proxy } = await connected(t);
  const response = await proxy.handle(request('/api/v1/download'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="delivery.zip"');
  assert.equal(response.headers.get('content-length'), '19');
  assert.equal(response.headers.get('set-cookie'), null);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.equal(text, 'ZIP-CHUNK-1-CHUNK-2');
});

test('SSE 增量透传 after/Last-Event-ID，取消页面读取会中止上游连接', async (t) => {
  const { host, proxy } = await connected(t);
  const response = await proxy.handle(
    request('/api/v1/stream?after=7', {
      headers: { Accept: 'text/event-stream', 'Last-Event-ID': '7' },
    }),
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(response.headers.get('connection'), null);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const started = Date.now();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(decoder.decode(value, { stream: true }));
    const joined = chunks.join('');
    if (joined.includes('"n":2')) break;
  }
  assert.ok(Date.now() - started < 2000, 'SSE 事件应按块增量到达');
  const text = chunks.join('');
  assert.match(text, /event: ready/);
  assert.match(text, /"after":"7"/);
  assert.match(text, /"last":"7"/);
  assert.match(text, /id: 1\nevent: tick/);
  assert.ok(text.indexOf('id: 1\nevent: tick') < text.indexOf('id: 2\nevent: tick'));
  await reader.cancel();
  await waitUntil(() => host.streamClosed > 0, 3000, '取消后上游连接关闭');
});

test('Host 换代 dispose 会清空会话、中止在途事件流并拒绝旧代请求', async (t) => {
  const { host, proxy, credential } = await connected(t);
  const response = await proxy.handle(request('/api/v1/stream'));
  const reader = response.body!.getReader();
  await reader.read();
  proxy.dispose();
  await waitUntil(() => host.streamClosed > 0, 3000, '换代后上游事件流关闭');
  let failed = false;
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    failed = true;
  }
  await reader.cancel().catch(() => undefined);
  assert.equal(failed, true, '旧代在途事件流应失败而不是继续读取');

  const before = host.requests.length;
  const stale = await proxy.handle(request('/api/v1/echo'));
  assert.equal(stale.status, 503);
  assert.equal(((await stale.json()) as { code: string }).code, HOST_UNAVAILABLE_CODE);
  assert.equal(host.requests.length, before, '旧代代理不得继续访问 Host');

  const second = await startFakeHost({ credential });
  t.after(() => second.close());
  const next = new HostProxy({ generation: 'generation-2', credential, timeoutMs: 2000 });
  t.after(() => next.dispose());
  next.attach(second.address);
  await next.verify();
  const fresh = await next.handle(request('/api/v1/session'));
  assert.equal(fresh.status, 200);
  assert.notEqual(((await fresh.json()) as { csrf: string }).csrf, host.csrf);
  const oldCsrf = await next.handle(
    request('/api/v1/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Weave-CSRF': host.csrf },
      body: '{}',
    }),
  );
  assert.equal(oldCsrf.status, 403);
  assert.equal(((await oldCsrf.json()) as { code: string }).code, 'SESSION_REQUIRED');
  const reopened = await next.handle(request('/api/v1/session'));
  assert.equal(reopened.status, 200);
  assert.equal(second.sessionOpens, 2, '旧代 CSRF 被拒绝后应重新取得新代会话');
});

test('页面请求中止信号会取消上游事件流读取', async (t) => {
  const { host, proxy } = await connected(t);
  const controller = new AbortController();
  const response = await proxy.handle(
    new Request(APP + '/api/v1/stream', { signal: controller.signal }),
  );
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  await reader.read();
  controller.abort();
  await waitUntil(() => host.streamClosed > 0, 3000, '请求中止后上游连接关闭');
  await reader.cancel().catch(() => undefined);
});

test('Host 不可达或凭证错误返回 HOST_UNAVAILABLE，错误体不泄漏凭证与 Cookie', async (t) => {
  const credential = randomBytes(32).toString('hex');
  const detached = new HostProxy({ generation: 'g', credential, timeoutMs: 500 });
  const notReady = await detached.handle(request('/api/v1/session'));
  assert.equal(notReady.status, 503);
  assert.equal(((await notReady.json()) as { code: string }).code, HOST_UNAVAILABLE_CODE);
  assert.throws(() => detached.attach('http://example.invalid:80'), /HOST_ADDRESS_INVALID/);

  const host = await startFakeHost({ credential: randomBytes(32).toString('hex') });
  t.after(() => host.close());
  const wrong = new HostProxy({ generation: 'g', credential, timeoutMs: 500 });
  t.after(() => wrong.dispose());
  wrong.attach(host.address);
  await assert.rejects(() => wrong.verify());
  const wrongResponse = await wrong.handle(request('/api/v1/echo'));
  assert.equal(wrongResponse.status, 503);
  const wrongText = await wrongResponse.text();
  assert.equal(wrongText, JSON.stringify({ code: HOST_UNAVAILABLE_CODE }));
  assert.equal(wrongText.includes(credential), false);

  const live = await startFakeHost({ credential });
  const liveProxy = new HostProxy({ generation: 'g', credential, timeoutMs: 500 });
  t.after(() => liveProxy.dispose());
  liveProxy.attach(live.address);
  await liveProxy.verify();
  await live.close();
  const unavailable = await liveProxy.handle(request('/api/v1/echo'));
  assert.equal(unavailable.status, 503);
  assert.equal(((await unavailable.json()) as { code: string }).code, HOST_UNAVAILABLE_CODE);
});
