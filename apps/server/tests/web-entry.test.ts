import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

async function freePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error('INVALID_LISTEN_ADDRESS');
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return address.port;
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

test('Web 入口读取环境变量、挂载 Vite 与 API 并在 SIGTERM 后关闭', { timeout: 60000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'weave web entry '));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const port = await freePort();
  const url = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      PORT: String(port),
      WEAVE_DB: ':memory:',
      WEAVE_STATE_DIR: join(tmp, 'state'),
      DEEPSEEK_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  try {
    let ready = false;
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      try {
        const response = await fetch(url + '/api/v1/session');
        if (response.status === 200) {
          ready = true;
          break;
        }
      } catch {}
      await sleep(100);
    }
    assert.equal(ready, true, 'Web 入口未就绪\nstdout:\n' + stdout + '\nstderr:\n' + stderr);
    assert.match(stdout, new RegExp('Weave http://127\\.0\\.0\\.1:' + port));
    const page = await fetch(url + '/@vite/client');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /createHotContext/);
    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0, 'stderr:\n' + stderr);
    await assertClosed(url);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
});
