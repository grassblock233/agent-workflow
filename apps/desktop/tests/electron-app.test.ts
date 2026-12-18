import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';

const require = createRequire(import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const APP_DIR = join(REPO_ROOT, 'apps', 'desktop', '.desktop-build');
const MANIFEST = join(APP_DIR, 'resources', 'manifest.json');

const ENVIRONMENT_SKIP =
  /missing x server|cannot open display|display.*(?:not|unavailable)|wayland|ozone|libgbm|libnss|error while loading shared libraries|cannot open shared object|failed to connect to the bus/i;

function skipReason(): string | null {
  if (process.env.WEAVE_DESKTOP_SKIP_ELECTRON === '1') return 'WEAVE_DESKTOP_SKIP_ELECTRON=1';
  if (process.platform !== 'linux') return '仅 Linux 桌面环境运行窗口冒烟';
  if (!existsSync(MANIFEST)) return '未找到桌面构建产物，可先运行 npm run desktop:build';
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return '没有可用的显示会话';
  return null;
}

function temp(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'weave desktop electron '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function readLog(root: string): string {
  const file = join(root, 'state', 'weave', 'logs', 'desktop.log');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

function countEvent(log: string, event: string): number {
  return (log.match(new RegExp(`"event":"${event}"`, 'g')) ?? []).length;
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(50);
  }
  throw Error('等待超时：' + label);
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

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolvePromise, reject) => {
    if (child.exitCode !== null) {
      resolvePromise(child.exitCode);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(Error('等待 Electron 子进程退出超时'));
    }, timeoutMs);
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(code);
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function launch(
  t: TestContext,
  root: string,
  electronPath: string,
): Promise<ElectronApplication | null> {
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(root, 'cache'),
  };
  try {
    return await electron.launch({
      executablePath: electronPath,
      args: [APP_DIR],
      env,
      timeout: 30_000,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (ENVIRONMENT_SKIP.test(message)) {
      t.skip('当前环境无法启动 Electron 窗口：' + message.slice(0, 200));
      return null;
    }
    throw new Error('Electron 启动失败：' + message);
  }
}

async function waitForAppPage(page: Page, log: () => string): Promise<void> {
  try {
    await page.waitForFunction(
      () => document.body.innerText.includes('桌面骨架'),
      undefined,
      { timeout: 20_000 },
    );
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    throw new Error(
      `窗口未进入应用页：${text.slice(0, 300)}\n日志：${log().slice(-2000)}\n${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

test('Electron 窗口：桥接受限、单实例激活与退出收尾', async (t) => {
  const reason = skipReason();
  if (reason) {
    t.skip(reason);
    return;
  }
  const root = temp(t);
  const electronPath = require('electron') as string;
  const log = () => readLog(root);
  let app: ElectronApplication | null = null;
  try {
    app = await launch(t, root, electronPath);
    if (!app) return;
    const page = await app.firstWindow({ timeout: 20_000 });
    await waitForAppPage(page, log);

    const surface = await page.evaluate(() => {
      const bridge = (window as unknown as { weave?: Record<string, unknown> }).weave;
      return {
        type: typeof bridge,
        keys: bridge ? Object.keys(bridge).sort() : [],
        requireType: typeof (window as unknown as { require?: unknown }).require,
        processType: typeof (window as unknown as { process?: unknown }).process,
      };
    });
    assert.equal(surface.type, 'object');
    assert.deepEqual(surface.keys, [
      'activateProject',
      'chooseDirectory',
      'faultAction',
      'onCommand',
      'onWindowState',
      'requestQuit',
      'revealItem',
      'showWelcome',
      'windowAction',
      'windowState',
    ]);
    assert.equal(surface.requireType, 'undefined');
    assert.equal(surface.processType, 'undefined');
    assert.equal(
      await page.evaluate(() => typeof (window as unknown as { ipcRenderer?: unknown }).ipcRenderer),
      'undefined',
    );

    const windowState = await page.evaluate(() =>
      (window as unknown as { weave: { windowState(): Promise<unknown> } }).weave.windowState(),
    );
    assert.equal((windowState as { ok: boolean }).ok, true);
    const invalid = await page.evaluate(() =>
      (
        window as unknown as { weave: { windowAction(action: string): Promise<unknown> } }
      ).weave.windowAction('explode'),
    );
    assert.deepEqual(invalid, { ok: false, code: 'INVALID_ARGUMENT' });
    const missingProject = await page.evaluate(() =>
      (
        window as unknown as {
          weave: { activateProject(projectId: string, workflowId: string): Promise<unknown> };
        }
      ).weave.activateProject('missing-project', 'missing-workflow'),
    );
    assert.deepEqual(missingProject, { ok: false, code: 'PROJECT_NOT_REGISTERED' });
    assert.equal(await page.evaluate(() => document.title), '织序 Weave');

    await waitUntil(
      () =>
        log().includes('"event":"host.ready"') &&
        log().includes('"event":"window.page.loaded"') &&
        countEvent(log(), 'host.ready') === 1,
      10_000,
      'Host 就绪日志',
    );
    assert.equal(countEvent(log(), 'host.spawn'), 1);

    const second = spawn(electronPath, ['--no-sandbox', APP_DIR], {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: join(root, 'data'),
        XDG_STATE_HOME: join(root, 'state'),
        XDG_CACHE_HOME: join(root, 'cache'),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let secondStderr = '';
    second.stderr?.setEncoding('utf8');
    second.stderr?.on('data', (chunk: string) => {
      if (secondStderr.length < 4000) secondStderr += chunk;
    });
    const code = await waitForExit(second, 15_000);
    assert.equal(code, 0, '第二实例应正常退出：' + secondStderr.slice(-1000));
    await waitUntil(
      () =>
        log().includes('"event":"app.second-instance"') &&
        log().includes('"event":"app.activate"'),
      10_000,
      '第二实例激活日志',
    );
    assert.equal(countEvent(log(), 'host.spawn'), 1);
    assert.equal(countEvent(log(), 'host.ready'), 1);

    const closeEvent = app.waitForEvent('close');
    await page
      .evaluate(() => {
        void (
          window as unknown as { weave: { requestQuit(): Promise<unknown> } }
        ).weave.requestQuit();
      })
      .catch(() => undefined);
    await withTimeout(closeEvent, 15_000, '请求退出后 Electron 未关闭');
    app = null;
    await waitUntil(
      () =>
        log().includes('"event":"host.prepareStop"') &&
        log().includes('"event":"host.stopped"') &&
        /"event":"host\.exit"[^\n]*"expected":true/.test(log()),
      10_000,
      '退出收尾日志',
    );
  } finally {
    if (app) await app.close().catch(() => undefined);
  }
});
