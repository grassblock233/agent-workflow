import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
      () =>
        location.protocol === 'weave-app:' &&
        location.host === 'app' &&
        document.body.innerText.includes('新建工程'),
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

function readLogs(root: string): string {
  return ['desktop.log', 'host.log']
    .map((name) => join(root, 'state', 'weave', 'logs', name))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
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
      'appInfo',
      'cancelOpenProject',
      'chooseDirectory',
      'closeProjectWindow',
      'copyDiagnosticId',
      'editAction',
      'faultAction',
      'newProject',
      'onCommand',
      'onWindowState',
      'openExternal',
      'openProjectDialog',
      'requestQuit',
      'resetZoom',
      'respond',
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
    assert.deepEqual(missingProject, { ok: false, code: 'PROJECT_NOT_FOUND' });
    assert.equal(await page.evaluate(() => document.title), '织序 WEAVE · Agent 编排工作台');
    assert.equal(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle()),
      '织序 Weave',
    );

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

test('Electron 窗口：固定来源加载、真实 API 代理、CSRF、SSE、静态拒绝与 Blob 下载', async (t) => {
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
    await waitUntil(
      () => log().includes('"event":"host.ready"') && log().includes('"page":"index"'),
      10_000,
      'Host 与业务页面就绪',
    );
    assert.equal(page.url().startsWith('weave-app://app/'), true);
    await page.evaluate(() => localStorage.setItem('weave.t03.probe', 'persisted'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForAppPage(page, log);
    assert.equal(
      await page.evaluate(() => localStorage.getItem('weave.t03.probe')),
      'persisted',
      '固定来源应保持同一 localStorage 来源',
    );

    const api = await page.evaluate(async () => {
      const sessionResponse = await fetch('/api/v1/session');
      const session = (await sessionResponse.json()) as { csrf: string };
      const workflowsResponse = await fetch('/api/v1/workflows');
      const workflows = (await workflowsResponse.json()) as { id: string }[];
      const noCsrf = await fetch('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const noCsrfBody = (await noCsrf.json()) as { code: string };
      const withCsrf = await fetch('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Weave-CSRF': session.csrf },
        body: '{}',
      });
      const withCsrfBody = (await withCsrf.json()) as { code: string };
      return {
        sessionStatus: sessionResponse.status,
        csrf: session.csrf,
        sessionCookieHeader: sessionResponse.headers.get('set-cookie'),
        documentCookie: document.cookie,
        workflowsStatus: workflowsResponse.status,
        workflowIds: workflows.map((workflow) => workflow.id),
        noCsrfStatus: noCsrf.status,
        noCsrfCode: noCsrfBody.code,
        withCsrfStatus: withCsrf.status,
        withCsrfCode: withCsrfBody.code,
      };
    });
    assert.equal(api.sessionStatus, 200);
    assert.match(api.csrf, /^[0-9a-f]{64}$/);
    assert.equal(api.sessionCookieHeader, null);
    assert.equal(api.documentCookie, '');
    assert.equal(api.workflowsStatus, 200);
    assert.ok(api.workflowIds.includes('requirement-analysis'));
    assert.equal(api.noCsrfStatus, 403);
    assert.equal(api.noCsrfCode, 'SESSION_REQUIRED');
    assert.notEqual(api.withCsrfStatus, 403);
    assert.notEqual(api.withCsrfCode, 'SESSION_REQUIRED');

    const staticProbe = await page.evaluate(async () => {
      const missing = await fetch('/assets/missing-script.js');
      return {
        status: missing.status,
        contentType: missing.headers.get('content-type'),
        text: await missing.text(),
      };
    });
    assert.equal(staticProbe.status, 404);
    assert.match(staticProbe.contentType ?? '', /^text\/plain/);
    assert.equal(staticProbe.text.includes('织序'), false, '缺失脚本不能回退为 HTML');

    const projectDir = join(root, 'project');
    mkdirSync(projectDir);
    const project = await page.evaluate(async (path) => {
      const session = (await (await fetch('/api/v1/session')).json()) as { csrf: string };
      const created = await fetch('/api/v1/projects', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Weave-CSRF': session.csrf,
          'Idempotency-Key': 'electron-create-project',
        },
        body: JSON.stringify({ name: 'T03 代理工程', path, templateId: 'blank' }),
      });
      const info = (await created.json()) as { id?: string; code?: string };
      if (!created.ok || !info.id) return { status: created.status, code: info.code ?? '' };
      const events = await new Promise<{ ok: boolean; data?: string; reason?: string }>((resolve) => {
        const source = new EventSource(
          '/api/v1/projects/' + encodeURIComponent(info.id!) + '/capability-events',
        );
        const timer = setTimeout(() => {
          source.close();
          resolve({ ok: false, reason: 'timeout' });
        }, 8000);
        source.addEventListener('ready', (event) => {
          clearTimeout(timer);
          source.close();
          resolve({ ok: true, data: (event as MessageEvent).data });
        });
        source.onerror = () => {
          clearTimeout(timer);
          source.close();
          resolve({ ok: false, reason: 'error' });
        };
      });
      return { status: created.status, id: info.id, events };
    }, projectDir);
    assert.equal(project.status, 200);
    assert.ok(project.id);
    assert.equal(project.events?.ok, true, JSON.stringify(project.events));
    assert.match(project.events?.data ?? '', new RegExp(project.id));

    const downloads = join(root, 'downloads');
    mkdirSync(downloads);
    const savePath = join(downloads, 'page.json');
    await app.evaluate(({ session }, target) => {
      session.defaultSession.once('will-download', (_event, item) => {
        item.setSavePath(target);
      });
    }, savePath);
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['{"from":"blob"}'], { type: 'application/json' }));
      link.download = 'page.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
    await waitUntil(() => existsSync(savePath), 5000, 'Blob 下载完成');
    assert.equal(readFileSync(savePath, 'utf8'), '{"from":"blob"}');
    assert.equal(page.url().startsWith('weave-app://app/'), true, 'Blob 下载不应触发外部导航');
    await page.waitForFunction(
      () => document.querySelector('.desktop-download')?.textContent?.includes('已保存：page.json'),
      undefined,
      { timeout: 5000 },
    );

    // 取消下载：进度/结果归发起窗口，且不能报告为已保存。
    await app.evaluate(({ session }) => {
      session.defaultSession.once('will-download', (_event, item) => {
        item.cancel();
      });
    });
    await page.evaluate(() => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['{"from":"cancel"}'], { type: 'application/json' }));
      link.download = 'cancel.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.desktop-download')].some((element) =>
          element.textContent?.includes('已取消下载：cancel.json'),
        ),
      undefined,
      { timeout: 5000 },
    );
    const cancelReportedSaved = await page.evaluate(() =>
      [...document.querySelectorAll('.desktop-download')].some(
        (element) =>
          element.textContent?.includes('已保存：cancel.json') ||
          element.textContent?.includes('正在下载：cancel.json'),
      ),
    );
    assert.equal(cancelReportedSaved, false, '取消的下载不能报告为已保存');

    const combined = readLogs(root);
    assert.equal(combined.includes('weave_session='), false);
    assert.equal(combined.includes('x-weave-desktop-token'), false);
    assert.equal(/[0-9a-f]{64}/.test(combined), false, '日志不得包含凭证、Cookie 或 CSRF');
  } finally {
    if (app) await app.close().catch(() => undefined);
  }
});

test('Electron 窗口：Host 意外退出保留页面与草稿，重试后换代会话', async (t) => {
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
    await waitUntil(() => log().includes('"event":"host.ready"'), 10_000, 'Host 就绪');
    const firstCsrf = await page.evaluate(
      async () => ((await (await fetch('/api/v1/session')).json()) as { csrf: string }).csrf,
    );
    await page.evaluate(() => {
      (window as unknown as { __draft?: string }).__draft = 'keep-me';
    });
    await app.evaluate(({ dialog }) => {
      const target = dialog as unknown as {
        showMessageBox: (...args: unknown[]) => Promise<{ response: number }>;
      };
      target.showMessageBox = async () => {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        return { response: 0 };
      };
    });
    const spawned = /"event":"host\.spawn"[^\n]*"pid":(\d+)/.exec(log());
    assert.ok(spawned, '日志中应记录 Host PID');
    const pid = Number(spawned[1]);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    process.kill(pid, 'SIGKILL');
    await waitUntil(
      () => log().includes('"event":"host.fault.preserve_page"'),
      10_000,
      '保留页面的 Host 故障日志',
    );
    const offline = await page.evaluate(async () => {
      const response = await fetch('/api/v1/workflows');
      return { status: response.status, body: (await response.json()) as { code?: string } };
    });
    assert.equal(offline.status, 503);
    assert.equal(offline.body.code, 'HOST_UNAVAILABLE');
    await waitUntil(
      () => countEvent(log(), 'host.spawn') === 2 && countEvent(log(), 'host.ready') === 2,
      15_000,
      'Host 换代就绪',
    );
    assert.equal(
      await page.evaluate(() => (window as unknown as { __draft?: string }).__draft),
      'keep-me',
      'Host 换代不应重新加载页面或丢失内存草稿',
    );
    assert.equal(await page.evaluate(() => document.body.innerText.includes('新建工程')), true);
    const after = await page.evaluate(async (oldCsrf) => {
      const session = (await (await fetch('/api/v1/session')).json()) as { csrf: string };
      const stale = await fetch('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Weave-CSRF': oldCsrf },
        body: '{}',
      });
      const staleBody = (await stale.json()) as { code?: string };
      const freshSession = (await (await fetch('/api/v1/session')).json()) as { csrf: string };
      const fresh = await fetch('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Weave-CSRF': freshSession.csrf },
        body: '{}',
      });
      const freshBody = (await fresh.json()) as { code?: string };
      return {
        csrf: session.csrf,
        staleStatus: stale.status,
        staleCode: staleBody.code,
        freshStatus: fresh.status,
        freshCode: freshBody.code,
      };
    }, firstCsrf);
    assert.notEqual(after.csrf, firstCsrf, '换代后应取得新 Host 的 CSRF');
    assert.equal(after.staleStatus, 403);
    assert.equal(after.staleCode, 'SESSION_REQUIRED');
    assert.equal(after.freshStatus, 400);
    assert.equal(after.freshCode, 'INVALID_NAME');
  } finally {
    if (app) await app.close().catch(() => undefined);
  }
});
