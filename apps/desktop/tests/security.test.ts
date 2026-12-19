import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import {
  createNavigationPolicy,
  isTrustedDownloadOrigin,
  isTrustedAppUrlString,
  isTrustedDownloadUrl,
} from '../src/main/security';

const PAGES = fileURLToPath(new URL('../pages', import.meta.url));

test('导航策略只放行随包页面与固定应用来源的根入口', () => {
  const policy = createNavigationPolicy(PAGES);
  assert.equal(policy.allow(pathToFileURL(join(PAGES, 'loading.html')).href), true);
  assert.equal(policy.allow(pathToFileURL(join(PAGES, 'fault.html')).href + '?code=X'), true);
  assert.equal(policy.allow(pathToFileURL(join(PAGES, '..', 'preload', 'preload.ts')).href), false);
  assert.equal(policy.allow('weave-app://app/'), true);
  assert.equal(policy.allow('weave-app://app/#/project/1'), true);
  assert.equal(policy.allow('weave-app://app/index.html'), true);
  assert.equal(policy.allow('weave-app://app/api/v1/session'), false);
  assert.equal(policy.allow('weave-app://app/assets/app.js'), false);
  assert.equal(policy.allow('weave-app://other/'), false);
  assert.equal(policy.allow('weave-app://app:3000/'), false);
  assert.equal(policy.allow('https://example.invalid/'), false);
  assert.equal(policy.allow('http://127.0.0.1:3000/'), false);
  assert.equal(policy.allow('file:///etc/passwd'), false);
  assert.equal(policy.allow('blob:weave-app://app/id'), false);
  assert.equal(policy.allow('not a url'), false);
  assert.equal(isTrustedAppUrlString('weave-app://app/'), true);
  assert.equal(isTrustedAppUrlString('weave-app://app/project'), false);
});

test('下载来源只允许固定应用协议与该来源创建的 Blob，外部 URL 和 data URL 被拒绝', () => {
  for (const url of [
    'weave-app://app/api/v1/runs/run-1/delivery/download',
    'blob:weave-app://app/2f1c7e15-8ee9-4b3a-a7f7-3a6c2f1e2a11',
  ]) {
    assert.equal(isTrustedDownloadUrl(url), true, url);
  }
  for (const url of [
    'https://example.invalid/file.zip',
    'http://127.0.0.1:3000/api/v1/runs/run-1/delivery/download',
    'file:///tmp/file.zip',
    'data:application/json,{}',
    'blob:http://127.0.0.1:3000/id',
    'blob:null/id',
    'weave-app://other/file.zip',
    'weave-app://user@app/file.zip',
    'javascript:alert(1)',
    'not a url',
  ]) {
    assert.equal(isTrustedDownloadUrl(url), false, url);
  }
});

test('下载发起方必须是固定应用来源页面，空来源、外部页面与异常来源被拒绝', () => {
  assert.equal(isTrustedDownloadOrigin('weave-app://app'), true);
  assert.equal(isTrustedDownloadOrigin('weave-app://app/'), true);
  for (const origin of [
    '',
    undefined,
    null,
    'null',
    'weave-app://app:0',
    'http://127.0.0.1:3000',
    'https://example.com',
    'file://',
    'blob:weave-app://app/id',
    'weave-app://other',
    'weave-app://user@app',
    'javascript:alert(1)',
  ]) {
    assert.equal(isTrustedDownloadOrigin(origin), false, String(origin));
  }
});
