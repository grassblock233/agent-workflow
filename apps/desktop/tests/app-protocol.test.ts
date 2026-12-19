import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_CONTENT_SECURITY_POLICY,
  createAppProtocolHandler,
  loadWebAssets,
  type WebAssets,
} from '../src/main/app-protocol';
import { HOST_UNAVAILABLE_CODE, type HostProxy } from '../src/main/host-proxy';
import { isSafeApiPath, isSafeStaticPath, rawPathname } from '../src/main/transport-path';

function assets(t: TestContext): WebAssets {
  const root = mkdtempSync(join(tmpdir(), 'weave desktop protocol '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  const index = '<!doctype html><div id="root">welcome</div>';
  const script = 'console.log("app");';
  writeFileSync(join(web, 'index.html'), index);
  writeFileSync(join(web, 'assets', 'app.js'), script);
  writeFileSync(join(web, 'assets', 'unlisted.js'), 'secret');
  writeFileSync(
    join(web, 'manifest.json'),
    JSON.stringify({
      files: [
        { path: 'web/index.html', size: Buffer.byteLength(index) },
        { path: 'web/assets/app.js', size: Buffer.byteLength(script) },
        { path: 'host/host.mjs', size: 3 },
        { path: 'templates/projects/blank.json', size: 2 },
      ],
    }),
  );
  return loadWebAssets({ manifest: join(web, 'manifest.json'), web });
}

function rawRequest(url: string, method = 'GET', headers: Record<string, string> = {}): Request {
  return { url, method, headers: new Headers(headers) } as unknown as Request;
}

test('静态资源只从清单读取：允许入口与脚本，拒绝缺失、未登记与越界路径', async (t) => {
  const loaded = assets(t);
  const handler = createAppProtocolHandler({ assets: loaded, proxy: () => undefined });

  const index = await handler(new Request('weave-app://app/'));
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(index.headers.get('content-security-policy'), APP_CONTENT_SECURITY_POLICY);
  assert.match(await index.text(), /welcome/);

  const script = await handler(new Request('weave-app://app/assets/app.js'));
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/);
  assert.equal(await script.text(), 'console.log("app");');

  const head = await handler(rawRequest('weave-app://app/assets/app.js', 'HEAD'));
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength('console.log("app");')));

  const missingScript = await handler(new Request('weave-app://app/assets/missing.js'));
  assert.equal(missingScript.status, 404);
  assert.match(missingScript.headers.get('content-type') ?? '', /^text\/plain/);
  const missingText = await missingScript.text();
  assert.equal(missingText.includes('<div'), false, '缺失脚本不能回退为 index.html');
  assert.equal(missingText.includes('welcome'), false);

  const unlisted = await handler(new Request('weave-app://app/assets/unlisted.js'));
  assert.equal(unlisted.status, 404, '磁盘上存在但未登记的资源也不能访问');

  for (const url of [
    'weave-app://app/assets/../index.html',
    'weave-app://app/assets/%2e%2e/index.html',
    'weave-app://app/assets/..%2findex.html',
    'weave-app://app/assets/%252e%252e/index.html',
    'weave-app://app/assets/..\\index.html',
    'weave-app://app//index.html',
    'weave-app://app/assets/missing.js%00',
  ]) {
    const response = await handler(rawRequest(url));
    assert.equal(response.status, 400, url);
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain/);
  }

  const post = await handler(rawRequest('weave-app://app/index.html', 'POST'));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');

  for (const url of [
    'weave-app://other/index.html',
    'weave-app://app:1234/index.html',
    'http://app/index.html',
    'file:///index.html',
  ]) {
    const response = await handler(rawRequest(url));
    assert.equal(response.status, 400, url);
  }
});

test('仅 /api/v1/ 下的合法路径交给当前 Host 代理；无代理返回 HOST_UNAVAILABLE', async (t) => {
  const loaded = assets(t);
  let seen: string | undefined;
  const proxy = {
    handle: async (request: Request) => {
      seen = request.url;
      return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
    },
  } as unknown as HostProxy;
  const handler = createAppProtocolHandler({ assets: loaded, proxy: () => proxy });
  const proxied = await handler(new Request('weave-app://app/api/v1/session'));
  assert.equal(proxied.status, 200);
  assert.equal(seen, 'weave-app://app/api/v1/session');

  for (const url of [
    'weave-app://app/api/v1',
    'weave-app://app/api/v2/session',
    'weave-app://app/api/other',
  ]) {
    const response = await handler(rawRequest(url));
    assert.ok(response.status === 404 || response.status === 400, url);
    assert.equal(response.headers.get('content-type')?.startsWith('text/html'), false, url);
  }

  const offline = createAppProtocolHandler({ assets: loaded, proxy: () => undefined });
  const unavailable = await offline(new Request('weave-app://app/api/v1/session'));
  assert.equal(unavailable.status, 503);
  assert.equal(((await unavailable.json()) as { code: string }).code, HOST_UNAVAILABLE_CODE);
});

test('路径规则拒绝点段、编码分隔符、控制字符与目录段', () => {
  assert.equal(rawPathname('weave-app://app/api/v1/a?x=1'), '/api/v1/a');
  assert.equal(rawPathname('weave-app://app/assets/f.js#hash'), '/assets/f.js');
  for (const path of [
    '/api/v1/session',
    '/api/v1/runs/run-1/events',
    '/api/v1/projects/a%20b/workflows',
    '/api/v1/projects/%E4%B8%AD%E6%96%87',
  ]) {
    assert.equal(isSafeApiPath(path), true, path);
  }
  for (const path of [
    '/api/v1',
    '/api/v1/',
    '/api/v1/../session',
    '/api/v1/%2e%2e/session',
    '/api/v1/a%2fb',
    '/api/v1/a%5cb',
    '/api/v1/a%00b',
    '/api/v1/%zz',
    '/api/v1//session',
    '/api/v1/a/./b',
    '/api/v2/session',
  ]) {
    assert.equal(isSafeApiPath(path), false, path);
  }
  for (const path of ['/', '/index.html', '/assets/app.js', '/assets/a@b.css']) {
    assert.equal(isSafeStaticPath(path), true, path);
  }
  for (const path of [
    '',
    '/assets/../index.html',
    '/assets/%2e%2e/index.html',
    '/assets//app.js',
    '/assets/app.js%00',
    '/assets\\app.js',
  ]) {
    assert.equal(isSafeStaticPath(path), false, path);
  }
});

test('清单缺少入口或包含越界登记时拒绝加载', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weave desktop manifest '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, 'web');
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, 'index.html'), 'ok');
  const manifest = join(web, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ files: [{ path: 'web/assets/app.js', size: 1 }] }));
  assert.throws(() => loadWebAssets({ manifest, web }), /WEB_INDEX_MISSING/);
  writeFileSync(
    manifest,
    JSON.stringify({
      files: [
        { path: 'web/index.html', size: 2 },
        { path: 'web/assets/../secret.txt', size: 1 },
      ],
    }),
  );
  assert.throws(() => loadWebAssets({ manifest, web }), /WEB_MANIFEST_INVALID/);
  writeFileSync(manifest, '{');
  assert.throws(() => loadWebAssets({ manifest, web }), /WEB_MANIFEST_INVALID/);
  assert.throws(
    () => loadWebAssets({ manifest, web: join(root, 'missing') }),
    /WEB_ROOT_MISSING/,
  );
});
