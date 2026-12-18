import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const faultHtml = readFileSync(
  fileURLToPath(new URL('../pages/fault.html', import.meta.url)),
  'utf8',
);
const faultScript = readFileSync(
  fileURLToPath(new URL('../pages/fault.js', import.meta.url)),
  'utf8',
);

function withoutScript(html: string): string {
  return html.replace(/<script[^>]*src="fault\.js"[^>]*><\/script>/, '');
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('故障页从查询参数显示阶段、错误码、诊断编号与日志目录', async () => {
  const dom = new JSDOM(withoutScript(faultHtml), {
    url: 'file:///pages/fault.html?stage=recover&code=DATABASE_UNAVAILABLE&diagnosticId=ABCD1234&logDirectory=%2Ftmp%2Fweave%20logs',
    runScripts: 'outside-only',
  });
  const calls: string[] = [];
  (dom.window as unknown as { weave: unknown }).weave = {
    faultAction: async (action: string) => {
      calls.push(action);
      return { ok: true, value: { accepted: true } };
    },
  };
  dom.window.eval(faultScript);
  const document = dom.window.document;
  assert.equal(document.getElementById('stage')?.textContent, 'recover');
  assert.equal(document.getElementById('code')?.textContent, 'DATABASE_UNAVAILABLE');
  assert.equal(document.getElementById('diagnostic')?.textContent, 'ABCD1234');
  assert.equal(document.getElementById('log-directory')?.textContent, '/tmp/weave logs');

  const retry = document.getElementById('retry') as HTMLButtonElement;
  const logs = document.getElementById('showLogs') as HTMLButtonElement;
  const quit = document.getElementById('quit') as HTMLButtonElement;
  assert.equal(retry.disabled, false);
  retry.click();
  assert.equal(retry.disabled, true);
  await tick();
  assert.deepEqual(calls, ['retry']);
  assert.equal(retry.disabled, false);

  logs.click();
  await tick();
  quit.click();
  await tick();
  assert.deepEqual(calls, ['retry', 'showLogs', 'quit']);
  dom.window.close();
});

test('桥接缺失时故障页仍显示诊断信息并禁用动作', async () => {
  const dom = new JSDOM(withoutScript(faultHtml), {
    url: 'file:///pages/fault.html?stage=init&code=TEMPLATES_MISSING&diagnosticId=DEADBEEF',
    runScripts: 'outside-only',
  });
  dom.window.eval(faultScript);
  const document = dom.window.document;
  assert.equal(document.getElementById('code')?.textContent, 'TEMPLATES_MISSING');
  assert.equal((document.getElementById('retry') as HTMLButtonElement).disabled, true);
  assert.match(document.getElementById('status')?.textContent ?? '', /桥接不可用/);
  dom.window.close();
});

test('故障页声明 CSP，不包含内联脚本', () => {
  assert.match(faultHtml, /Content-Security-Policy/);
  assert.match(faultHtml, /script-src 'self'/);
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/.test(faultHtml), false);
});
