import { execFileSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const root = mkdtempSync(join(tmpdir(), 'weave desktop windows '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function envFor(root: string): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') base[key] = value;
  }
  return {
    ...base,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(root, 'cache'),
  };
}

function readLog(root: string): string {
  const file = join(root, 'state', 'weave', 'logs', 'desktop.log');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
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

async function launch(
  t: TestContext,
  root: string,
  electronPath: string,
): Promise<ElectronApplication | null> {
  try {
    return await electron.launch({
      executablePath: electronPath,
      args: [APP_DIR],
      env: envFor(root),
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

type WindowInfo = {
  url: string;
  visible: boolean;
  focused: boolean;
  maximized: boolean;
  title: string;
};

async function windowInfos(app: ElectronApplication): Promise<WindowInfo[]> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => ({
      url: window.webContents.getURL(),
      visible: window.isVisible(),
      focused: window.isFocused(),
      maximized: window.isMaximized(),
      title: window.getTitle(),
    })),
  );
}

async function waitForProjectWindow(app: ElectronApplication, projectId?: string): Promise<Page> {
  await waitUntil(
    async () => {
      for (const page of app.windows()) {
        const url = page.url();
        if (!url.includes('#project/')) continue;
        if (projectId && !url.includes(encodeURIComponent(projectId))) continue;
        return true;
      }
      return false;
    },
    20_000,
    '工程窗口出现',
  );
  for (const page of app.windows()) {
    const url = page.url();
    if (!url.includes('#project/')) continue;
    if (projectId && !url.includes(encodeURIComponent(projectId))) continue;
    return page;
  }
  throw Error('工程窗口缺失');
}

async function stubOpenDialog(app: ElectronApplication, result: { canceled: boolean; filePaths: string[] }): Promise<void> {
  await app.evaluate(({ dialog }, value) => {
    const target = dialog as unknown as {
      showOpenDialog: (...args: unknown[]) => Promise<typeof value>;
    };
    target.showOpenDialog = async () => value;
  }, result);
}

async function projectIdOf(page: Page): Promise<string> {
  return page.evaluate(() => {
    const match = /#project\/([^/]+)/.exec(location.hash);
    return match ? decodeURIComponent(match[1]) : '';
  });
}

async function createProjectViaApi(page: Page, directory: string, name: string): Promise<void> {
  await page.evaluate(
    async ({ directory, name }) => {
      const session = (await (await fetch('/api/v1/session')).json()) as { csrf: string };
      const response = await fetch('/api/v1/projects', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Weave-CSRF': session.csrf,
          'Idempotency-Key': 'electron-windows-create-b',
        },
        body: JSON.stringify({ name, path: directory, templateId: 'blank' }),
      });
      if (!response.ok) throw new Error('API 创建工程失败：' + response.status + ' ' + (await response.text()));
    },
    { directory, name },
  );
}

async function createProject(
  app: ElectronApplication,
  page: Page,
  directory: string,
  name: string,
): Promise<void> {
  await stubOpenDialog(app, { canceled: false, filePaths: [directory] });
  await page.locator('.welcome-primary').click();
  await page.locator('#proj-create-name').fill(name);
  await page.locator('dialog.proj-create-dialog button:has-text("选择目录")').click();
  await page.waitForFunction(
    (target) => document.querySelector('dialog.proj-create-dialog .proj-path code')?.textContent === target,
    directory,
    { timeout: 10_000 },
  );
  await page.locator('dialog.proj-create-dialog button[type="submit"]').click();
}

test('Electron 多窗口：欢迎页原生建工程、标题栏菜单与快捷键、草稿关闭与重新打开', async (t) => {
  const reason = skipReason();
  if (reason) {
    t.skip(reason);
    return;
  }
  const root = temp(t);
  const electronPath = require('electron') as string;
  const log = () => readLog(root);
  const projectDir = join(root, 'window-a');
  mkdirSync(projectDir);
  let app: ElectronApplication | null = null;
  try {
    app = await launch(t, root, electronPath);
    if (!app) return;
    const welcome = await app.firstWindow({ timeout: 20_000 });
    await waitForAppPage(welcome, log);
    await waitUntil(() => log().includes('"event":"host.ready"'), 10_000, 'Host 就绪');

    // 欢迎页显示标题栏，但文件菜单只保留应用级命令，不出现工程专用项。
    assert.equal(await welcome.locator('.desktop-titlebar').count(), 1);
    assert.equal(await welcome.locator('.desktop-titlebar__control').count(), 3);
    await welcome.locator('.desktop-titlebar__menu-button', { hasText: '文件' }).click();
    const welcomeMenu = await welcome.locator('.desktop-titlebar__menu').innerText();
    assert.match(welcomeMenu, /新建工程/);
    assert.match(welcomeMenu, /打开工程/);
    assert.match(welcomeMenu, /退出织序/);
    assert.doesNotMatch(welcomeMenu, /关闭工程/);
    assert.doesNotMatch(welcomeMenu, /保存/);
    await welcome.keyboard.press('Escape');
    assert.equal(
      await welcome.evaluate(() => document.activeElement?.textContent?.trim()),
      '文件',
      'Esc 关闭菜单后应把焦点归还菜单按钮',
    );

    // 新建工程：原生目录选择返回路径后由 Host 创建，主进程核验后建工程窗口并隐藏欢迎页。
    await createProject(app, welcome, projectDir, '窗口工程 A');
    const projectA = await waitForProjectWindow(app);
    await projectA.waitForFunction(
      () => document.querySelector('.desktop-titlebar__project')?.textContent?.includes('窗口工程 A'),
      undefined,
      { timeout: 15_000 },
    );
    await waitUntil(async () => {
      const infos = await windowInfos(app!);
      return infos.length === 2 && infos.every((info) => info.url.startsWith('weave-app://app/'));
    }, 15_000, '欢迎页与工程窗口');
    const afterCreate = await windowInfos(app);
    const welcomeInfo = afterCreate.find((info) => !info.url.includes('#project/'));
    const projectInfo = afterCreate.find((info) => info.url.includes('#project/'));
    assert.ok(welcomeInfo, '应保留欢迎窗口');
    assert.equal(welcomeInfo.visible, false, '工程窗口首帧成功后应隐藏欢迎页');
    assert.ok(projectInfo, '应创建工程窗口');
    assert.equal(projectInfo.visible, true);
    assert.match(projectInfo.title, /窗口工程 A · 织序 Weave/);
    const projectAId = await projectIdOf(projectA);
    assert.ok(projectAId);
    assert.ok(
      projectInfo.url.startsWith('weave-app://app/#project/' + encodeURIComponent(projectAId)),
      projectInfo.url,
    );
    assert.equal(await projectA.evaluate(() => document.querySelectorAll('.studio-topbar h1').length), 0);
    const nameCount = await projectA.evaluate(() => (document.body.innerText.match(/窗口工程 A/g) ?? []).length);
    assert.equal(nameCount, 1, '标题栏之外不应重复展示工程名称');
    assert.equal(await projectA.locator('.desktop-titlebar .desktop-titlebar__project').count(), 1);
    assert.equal(await projectA.locator('.desktop-titlebar__control').count(), 3);

    // 同工程重复激活：聚焦已有窗口，不创建第二个工程窗口。
    await projectA.locator('.studio-shell').waitFor({ timeout: 15_000 });
    const duplicate = await projectA.evaluate(
      async (id) =>
        (
          window as unknown as {
            weave: { activateProject(projectId: string): Promise<unknown> };
          }
        ).weave.activateProject(id),
      projectAId,
    );
    assert.equal((duplicate as { ok: boolean }).ok, true);
    assert.equal((duplicate as { value: { created: boolean } }).value.created, false);
    assert.equal((await windowInfos(app)).filter((info) => info.url.includes('#project/')).length, 1);

    // 原生 Ctrl+S 加速键经主进程发送到聚焦页面，复用编辑器保存动作。
    await projectA.keyboard.press('Control+s');
    await projectA.waitForFunction(
      () => document.querySelector('.canvas-success-toast')?.textContent?.includes('画布已保存'),
      undefined,
      { timeout: 10_000 },
    );

    // 菜单键盘操作：打开后焦点进入首项，Esc 关闭并归还焦点。
    await projectA.locator('.desktop-titlebar__menu-button', { hasText: '文件' }).click();
    await projectA.waitForFunction(
      () => document.activeElement?.getAttribute('role') === 'menuitem',
      undefined,
      { timeout: 15000 },
    );
    await projectA.keyboard.press('Escape');
    assert.equal(
      await projectA.evaluate(() => document.activeElement?.textContent?.trim()),
      '文件',
    );

    // 窗口按钮读取实际状态；最大化与还原生效。
    await projectA.locator('.desktop-titlebar__control[aria-label="最大化"]').click();
    await waitUntil(async () => (await windowInfos(app!)).find((info) => info.url.includes('#project/'))?.maximized === true, 15000, '最大化');
    await projectA.waitForFunction(
      () => document.querySelector('.desktop-titlebar__control[aria-label="还原"]') !== null,
      undefined,
      { timeout: 15000 },
    );
    await projectA.locator('.desktop-titlebar__control[aria-label="还原"]').click();
    await waitUntil(async () => (await windowInfos(app!)).find((info) => info.url.includes('#project/'))?.maximized === false, 15000, '还原');

    // 系统配色变化同步标题栏与工作台。
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'dark';
    });
    await projectA.waitForFunction(
      () => document.documentElement.dataset.theme === 'dark',
      undefined,
      { timeout: 15000 },
    );
    const darkBackground = await projectA.evaluate(
      () => getComputedStyle(document.querySelector('.desktop-titlebar')!).backgroundColor,
    );
    assert.equal(darkBackground, 'rgb(21, 24, 25)');
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'light';
    });
    await projectA.waitForFunction(
      () => document.documentElement.dataset.theme === 'light',
      undefined,
      { timeout: 15000 },
    );
    const lightBackground = await projectA.evaluate(
      () => getComputedStyle(document.querySelector('.desktop-titlebar')!).backgroundColor,
    );
    assert.equal(lightBackground, 'rgb(251, 252, 252)');

    const invalidTheme = await projectA.evaluate(() =>
      (window as unknown as { weave: { setTheme(value: string): Promise<unknown> } }).weave.setTheme('invalid'),
    );
    assert.deepEqual(invalidTheme, { ok: false, code: 'INVALID_ARGUMENT' });
    await projectA.getByRole('button', { name: '工程菜单' }).click();
    await projectA.getByRole('button', { name: '设置', exact: true }).click();
    const appearance = projectA.getByRole('dialog', { name: '设置', exact: true });
    await appearance.getByRole('radio', { name: '深色' }).click();
    await welcome.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await projectA.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    const configFile = join(root, 'config', 'weave', 'desktop.json');
    assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).theme, 'dark');
    await appearance.getByRole('radio', { name: '跟随系统' }).click();
    await waitUntil(() => JSON.parse(readFileSync(configFile, 'utf8')).theme === 'system', 5000, '恢复系统主题');
    await appearance.getByRole('button', { name: '关闭设置' }).click();
    await appearance.waitFor({ state: 'detached' });

    // 空白区双击切换最大化；窄窗口把菜单收纳为单个入口并保留系统按钮。
    await projectA.locator('.desktop-titlebar__drag').dblclick();
    await waitUntil(
      async () =>
        (await windowInfos(app!)).find((info) => info.url.includes('#project/'))?.maximized === true,
      15000,
      '双击标题栏空白区最大化',
    );
    await projectA.locator('.desktop-titlebar__drag').dblclick();
    await waitUntil(
      async () =>
        (await windowInfos(app!)).find((info) => info.url.includes('#project/'))?.maximized === false,
      15000,
      '再次双击还原',
    );
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().includes('#project/'),
      );
      window?.setBounds({ x: 40, y: 40, width: 900, height: 700 });
    });
    await projectA.waitForFunction(() => window.matchMedia('(max-width: 960px)').matches, undefined, {
      timeout: 15000,
    });
    await projectA.waitForFunction(
      () =>
        document.querySelectorAll('.desktop-titlebar__menu-button').length === 1 &&
        document.querySelector('.desktop-titlebar__menu-button')?.textContent?.includes('菜单'),
      undefined,
      { timeout: 15000 },
    );
    assert.equal(await projectA.locator('.desktop-titlebar__control').count(), 3);
    await projectA.locator('.desktop-titlebar__menu-button', { hasText: '菜单' }).click();
    const overflowText = await projectA.locator('.desktop-titlebar__menu--overflow').innerText();
    assert.match(overflowText, /新建工程/);
    assert.match(overflowText, /保存/);
    assert.match(overflowText, /关于织序/);
    await projectA.keyboard.press('Escape');
    assert.equal(
      await projectA.evaluate(() => document.activeElement?.textContent?.trim()),
      '菜单',
    );
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().includes('#project/'),
      );
      window?.setBounds({ x: 40, y: 40, width: 1280, height: 840 });
    });
    await projectA.waitForFunction(() => !window.matchMedia('(max-width: 960px)').matches, undefined, {
      timeout: 15000,
    });

    // 修改草稿后关闭工程：确认弹窗保留草稿，取消后窗口仍在；保存并继续后销毁窗口并显示欢迎页。
    await projectA.locator('.studio-menu-wrap > button').click();
    await projectA.locator('.studio-menu-item', { hasText: '重命名当前工作流' }).click();
    await projectA.locator('#proj-new-workflow-name').fill('窗口流程');
    await projectA.locator('button:has-text("确认重命名")').click();
    await projectA.locator('.studio-dirty-dot').first().waitFor({ timeout: 15000 });
    await projectA.locator('.desktop-titlebar__menu-button', { hasText: '文件' }).click();
    await projectA.locator('.desktop-titlebar__menu-item', { hasText: '关闭工程' }).click();
    const unsaved = projectA.locator('dialog[aria-labelledby="proj-unsaved-title"]');
    await unsaved.waitFor({ timeout: 15000 });
    assert.match(await unsaved.innerText(), /保存未保存的更改/);
    await unsaved.locator('button:has-text("取消")').click();
    await waitUntil(async () => (await windowInfos(app!)).some((info) => info.url.includes('#project/')), 3000, '取消关闭后窗口保留');
    await projectA.locator('.desktop-titlebar__menu-button', { hasText: '文件' }).click();
    await projectA.locator('.desktop-titlebar__menu-item', { hasText: '关闭工程' }).click();
    await projectA.locator('dialog[aria-labelledby="proj-unsaved-title"] button:has-text("保存并继续")').click();
    await waitUntil(async () => {
      const infos = await windowInfos(app!);
      return infos.length === 1 && infos[0]?.url === 'weave-app://app/' && infos[0].visible;
    }, 15_000, '关闭工程后显示欢迎页');

    // 再次从欢迎页打开工程：走 Host 打开校验与主进程激活；保存的名称保留。
    await stubOpenDialog(app, { canceled: false, filePaths: [projectDir] });
    await welcome.locator('.welcome-secondary').click();
    const reopened = await waitForProjectWindow(app, projectAId);
    await reopened.locator('.studio-shell').waitFor({ timeout: 15_000 });
    await waitUntil(async () => (await windowInfos(app!)).filter((info) => info.url.includes('#project/')).length === 1, 10_000, '重新打开工程窗口');
    await reopened.waitForFunction(
      () => document.body.innerText.includes('窗口流程'),
      undefined,
      { timeout: 10_000 },
    );

    // 最大化/普通尺寸按工程 ID 保存到窗口几何文件。
    await waitUntil(() => {
      const file = join(root, 'config', 'weave', 'window-state.json');
      if (!existsSync(file)) return false;
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { projects?: Record<string, unknown> };
        return !!raw.projects?.[projectAId];
      } catch {
        return false;
      }
    }, 15000, '窗口几何保存');

  } finally {
    // 清理时绕过统一退出确认，避免测试环境无人应答原生对话框；正式退出路径仍由 requestQuit 覆盖。
    if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => undefined);
  }
});

test('Electron 多窗口：Ctrl+O、别名去重、跨工程路由限制与帮助/定位', async (t) => {
  const reason = skipReason();
  if (reason) {
    t.skip(reason);
    return;
  }
  const root = temp(t);
  const electronPath = require('electron') as string;
  const log = () => readLog(root);
  const dirA = join(root, 'alias-a');
  const dirB = join(root, 'project-b');
  mkdirSync(dirA);
  mkdirSync(dirB);
  const alias = join(root, 'alias-link');
  symlinkSync(dirA, alias, 'dir');
  let app: ElectronApplication | null = null;
  try {
    app = await launch(t, root, electronPath);
    if (!app) return;
    const welcome = await app.firstWindow({ timeout: 20_000 });
    await waitForAppPage(welcome, log);
    await waitUntil(() => log().includes('"event":"host.ready"'), 10_000, 'Host 就绪');
    await createProjectViaApi(welcome, dirB, '项目乙');
    await createProject(app, welcome, dirA, '项目甲');
    const pageA = await waitForProjectWindow(app);
    await pageA.locator('.studio-shell').waitFor({ timeout: 15_000 });
    const idA = await projectIdOf(pageA);
    const realA = realpathSync(dirA);

    // 同一窗口并发的原生目录请求合并为一次系统对话框。
    await app.evaluate(
      ({ dialog }, directory) => {
        const globalState = globalThis as unknown as { __dialogCalls?: number };
        globalState.__dialogCalls = 0;
        const target = dialog as unknown as {
          showOpenDialog: (...args: unknown[]) => Promise<{ canceled: boolean; filePaths: string[] }>;
        };
        target.showOpenDialog = async () => {
          globalState.__dialogCalls = (globalState.__dialogCalls ?? 0) + 1;
          await new Promise((resolve) => setTimeout(resolve, 200));
          return { canceled: false, filePaths: [directory] };
        };
      },
      dirB,
    );
    const coalesced = await pageA.evaluate(async () => {
      const weave = (window as unknown as {
        weave: {
          chooseDirectory(
            purpose: string,
            hint?: string,
          ): Promise<{ status: string; path?: string }>;
        };
      }).weave;
      const [first, second] = await Promise.all([
        weave.chooseDirectory('open-project'),
        weave.chooseDirectory('open-project'),
      ]);
      return { first, second };
    });
    assert.deepEqual(coalesced.first, { status: 'selected', path: dirB });
    assert.deepEqual(coalesced.second, { status: 'selected', path: dirB });
    assert.equal(
      await app.evaluate(() => (globalThis as unknown as { __dialogCalls?: number }).__dialogCalls),
      1,
      '同一窗口连续触发只应打开一次原生目录对话框',
    );

    // 从工程窗口 Ctrl+O：调出欢迎页原生目录选择，原窗口不跳转；取消后焦点回到发起窗口。
    await stubOpenDialog(app, { canceled: true, filePaths: [] });
    const beforeOpen = log().length;
    await pageA.keyboard.press('Control+o');
    await waitUntil(async () => {
      const infos = await windowInfos(app!);
      const welcomeInfo = infos.find((info) => info.url === 'weave-app://app/');
      return !!welcomeInfo?.visible;
    }, 10_000, 'Ctrl+O 调出欢迎页');
    // 等欢迎页真正处理取消命令（目录对话框已返回 canceled）
    await sleep(400);
    const cancelLog = log().slice(beforeOpen);
    assert.match(
      cancelLog,
      /"event":"window.focus.request"[^\n]*"windowId":"window-2"/,
      '取消打开后应请求把焦点还给发起窗口',
    );

    // Ctrl+O 选择 B：Host 打开 B 并创建第二个工程窗口。
    await stubOpenDialog(app, { canceled: false, filePaths: [dirB] });
    await pageA.bringToFront();
    await pageA.keyboard.press('Control+o');
    const isProjectB = (page: Page) => page.url().includes('#project/') && page.url() !== pageA.url();
    await waitUntil(async () => {
      const infos = await windowInfos(app!);
      return infos.filter((info) => info.url.includes('#project/')).length === 2 &&
        app!.windows().some(isProjectB);
    }, 15_000, '两个工程窗口');
    const pageB = app.windows().find(isProjectB);
    assert.ok(pageB, '应出现第二个工程窗口');
    await pageB.locator('.studio-shell').waitFor({ timeout: 15_000 });
    const idB = await projectIdOf(pageB);
    assert.notEqual(idB, idA);

    // 通过别名再次打开 A：按真实路径去重，只聚焦 A，不创建第三个工程窗口。
    await stubOpenDialog(app, { canceled: false, filePaths: [alias] });
    await pageB.bringToFront();
    const beforeAlias = log().length;
    await pageB.keyboard.press('Control+o');
    await waitUntil(async () => {
      const recent = log().slice(beforeAlias);
      return /"event":"window.focus.request"[^\n]*"windowId":"window-2"/.test(recent);
    }, 15_000, '别名打开后聚焦已有 A 窗口');
    assert.equal((await windowInfos(app)).filter((info) => info.url.includes('#project/')).length, 2);
    assert.equal(log().includes('window.project.directory_conflict'), false);

    // 工程窗口尝试导航到其他工程：适配器调用 activateProject 并保持当前窗口仍为 B。
    await pageB.bringToFront();
    const beforeCross = log().length;
    await pageB.evaluate((id) => {
      location.hash = '#project/' + encodeURIComponent(id) + '/workflow/not-here';
    }, idA);
    await waitUntil(async () => {
      const recent = log().slice(beforeCross);
      return /"event":"window.focus.request"[^\n]*"windowId":"window-2"/.test(recent);
    }, 10_000, '跨工程导航应聚焦 A');
    await waitUntil(async () => {
      const hash = await pageB.evaluate(() => location.hash).catch(() => '');
      return hash.includes(encodeURIComponent(idB));
    }, 15000, 'B 窗口恢复自身路由');
    const bUrl = await pageB.evaluate(() => location.hash);
    assert.match(bUrl, new RegExp('#project/' + encodeURIComponent(idB).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal((await windowInfos(app)).filter((info) => info.url.includes('#project/')).length, 2);

    // 帮助：关于弹窗展示版本与架构，复制诊断编号，打开日志目录经 Host 无关的本地目录。
    await app.evaluate(({ shell }) => {
      const target = shell as unknown as {
        openPath: (path: string) => Promise<string>;
        showItemInFolder: (path: string) => void;
        openExternal: (url: string) => Promise<void>;
      };
      const globalState = globalThis as unknown as { __revealed?: string[]; __external?: string[] };
      globalState.__revealed = [];
      globalState.__external = [];
      target.openPath = async (path: string) => {
        globalState.__revealed!.push('open:' + path);
        return '';
      };
      target.showItemInFolder = (path: string) => {
        globalState.__revealed!.push('show:' + path);
      };
      target.openExternal = async (url: string) => {
        globalState.__external!.push(url);
      };
    });
    const appInfo = await pageA.evaluate(async (projectId) => {
      const weave = (window as unknown as {
        weave: {
          appInfo(): Promise<{ ok: boolean; value?: Record<string, unknown> }>;
          copyDiagnosticId(): Promise<{ ok: boolean; value?: { diagnosticId: string } }>;
          revealItem(item: Record<string, unknown>): Promise<{ ok: boolean; code?: string }>;
          openExternal(url: string): Promise<{ ok: boolean; code?: string }>;
          editAction(action: string): Promise<{ ok: boolean; code?: string }>;
          resetZoom(): Promise<{ ok: boolean; code?: string }>;
        };
      }).weave;
      return {
        info: await weave.appInfo(),
        copied: await weave.copyDiagnosticId(),
        project: await weave.revealItem({ kind: 'project', projectId }),
        forbidden: await weave.revealItem({ kind: 'project', projectId: 'other-project' }),
        invalidReveal: await weave.revealItem({ kind: 'project' }),
        invalidExternal: await weave.openExternal('javascript:alert(1)'),
        credentialsExternal: await weave.openExternal('https://user:pass@example.com/'),
        validExternal: await weave.openExternal('https://example.com/docs'),
        log: await weave.revealItem({ kind: 'log' }),
        edit: await weave.editAction('selectAll'),
        invalidEdit: await weave.editAction('explode'),
        zoom: await weave.resetZoom(),
      };
    }, idA);
    assert.equal(appInfo.info.ok, true);
    assert.equal(appInfo.info.value?.name, '织序 Weave');
    assert.equal(appInfo.info.value?.platform, 'linux');
    assert.equal(appInfo.info.value?.arch, process.arch);
    assert.ok(String(appInfo.info.value?.version).length > 0);
    assert.equal(appInfo.copied.ok, true);
    assert.equal(appInfo.copied.value?.diagnosticId, appInfo.info.value?.diagnosticId);
    assert.deepEqual(appInfo.forbidden, { ok: false, code: 'REVEAL_FORBIDDEN' });
    assert.deepEqual(appInfo.invalidReveal, { ok: false, code: 'INVALID_ARGUMENT' });
    assert.deepEqual(appInfo.invalidExternal, { ok: false, code: 'INVALID_URL' });
    assert.deepEqual(appInfo.credentialsExternal, { ok: false, code: 'INVALID_URL' });
    assert.equal(appInfo.validExternal.ok, true);
    assert.equal(appInfo.log.ok, true);
    assert.equal(appInfo.edit.ok, true);
    assert.deepEqual(appInfo.invalidEdit, { ok: false, code: 'INVALID_ARGUMENT' });
    assert.equal((appInfo.zoom as { ok: boolean }).ok, true);
    const clipboardText = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.equal(clipboardText, appInfo.info.value?.diagnosticId);
    await waitUntil(async () => {
      const state = await app!.evaluate(() => (globalThis as unknown as { __revealed?: string[] }).__revealed ?? []);
      return state.some((entry) => entry.startsWith('open:')) && state.length >= 2;
    }, 15000, '定位调用被转发到系统文件管理器');
    const sideEffects = await app.evaluate(() => ({
      revealed: (globalThis as unknown as { __revealed?: string[] }).__revealed ?? [],
      external: (globalThis as unknown as { __external?: string[] }).__external ?? [],
    }));
    assert.ok(sideEffects.revealed.includes('open:' + join(root, 'state', 'weave', 'logs')));
    assert.ok(sideEffects.revealed.includes('open:' + realA));
    assert.deepEqual(sideEffects.external, ['https://example.com/docs']);

    // 关于弹窗展示应用版本与架构。
    await pageA.bringToFront();
    await pageA.locator('.desktop-titlebar__menu-button', { hasText: '帮助' }).click();
    await pageA.locator('.desktop-titlebar__menu-item', { hasText: '关于织序' }).click();
    const about = pageA.locator('dialog.desktop-about');
    await about.waitFor({ timeout: 15000 });
    await pageA.waitForFunction(
      (arch) => document.querySelector('dialog.desktop-about')?.textContent?.includes(arch),
      process.arch,
      { timeout: 15000 },
    );
    const aboutText = await about.innerText();
    assert.match(aboutText, /版本/);
    assert.match(aboutText, new RegExp(process.arch));
    assert.match(aboutText, /诊断编号/);
    await pageA.keyboard.press('Escape');
    await about.waitFor({ state: 'detached', timeout: 15000 });

    // 工程窗口直接请求定位未知文件或越界路径不会触发系统打开。
    const rejected = await pageA.evaluate(async (projectId) => {
      const weave = (window as unknown as {
        weave: { revealItem(item: Record<string, unknown>): Promise<{ ok: boolean; code?: string }> };
      }).weave;
      return {
        missingArtifact: await weave.revealItem({ kind: 'delivery', projectId, artifactId: 'missing-artifact' }),
        missingRun: await weave.revealItem({ kind: 'run', projectId, runId: 'missing-run' }),
      };
    }, idA);
    assert.equal(rejected.missingArtifact.ok, false);
    assert.equal(rejected.missingArtifact.code,'INVALID_ARGUMENT');
    assert.equal(rejected.missingRun.ok, false);
    assert.equal(rejected.missingRun.code, 'REVEAL_NOT_FOUND');

    // 真实运行镜像文件可被定位。
    const runId = 'run-reveal-check';
    mkdirSync(join(dirA, '.weave', 'runs'), { recursive: true });
    writeFileSync(join(dirA, '.weave', 'runs', runId + '.json'), '{"id":"run-reveal-check"}\n');
    const runReveal = await pageA.evaluate(
      async ({ projectId, runId }) =>
        (
          window as unknown as {
            weave: { revealItem(item: Record<string, unknown>): Promise<{ ok: boolean; code?: string }> };
          }
        ).weave.revealItem({ kind: 'run', projectId, runId }),
      { projectId: idA, runId },
    );
    assert.deepEqual(runReveal, { ok: true, value: { revealed: true } });
    const revealAfterRun = await app.evaluate(() => (globalThis as unknown as { __revealed?: string[] }).__revealed ?? []);
    assert.ok(
      revealAfterRun.some((entry) => entry.startsWith('show:') && entry.endsWith('run-reveal-check.json')),
    );

    // 清理：关闭两个工程窗口。
    await pageA.locator('.desktop-titlebar__menu-button', { hasText: '文件' }).click();
    await pageA.locator('.desktop-titlebar__menu-item', { hasText: '关闭工程' }).click();
    await waitUntil(async () => (await windowInfos(app!)).filter((info) => info.url.includes('#project/')).length === 1, 10_000, '关闭 A');
    await pageB.bringToFront();
    await pageB.locator('.desktop-titlebar__menu-button', { hasText: '文件' }).click();
    await pageB.locator('.desktop-titlebar__menu-item', { hasText: '关闭工程' }).click();
    await waitUntil(async () => {
      const infos = await windowInfos(app!);
      return infos.length === 1 && infos[0]?.url === 'weave-app://app/' && infos[0].visible;
    }, 10_000, '关闭 B 后回到欢迎页');
  } finally {
    // 清理时绕过统一退出确认，避免测试环境无人应答原生对话框；正式退出路径仍由 requestQuit 覆盖。
    if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => undefined);
  }
});

test('H04 Electron 工程初始化、人工确认、只读全览与返回', async (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const root = temp(t);
  const dir = join(root, '审批工程');
  mkdirSync(dir);
  const app = await launch(t, root, require('electron') as string);
  if (!app) return;
  let page: Page | undefined;
  try {
    const welcome = await app.firstWindow({ timeout: 20000 });
    await waitForAppPage(welcome, () => readLog(root));
    await createProject(app, welcome, dir, '审批工程');
    const p = (page = await waitForProjectWindow(app));
    p.setDefaultTimeout(10000);
    const button = (name: string) => p.getByRole('button', { name, exact: true });
    await button('Git 待处理').click();
    await button('初始化 Git 仓库').click();
    await button('确认初始化 Git 仓库').click();
    await button('创建首次空提交').waitFor();
    assert.ok(await p.locator('.studio-run-btn').isDisabled());
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('config', 'user.name', 'Weave Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgSign', 'false');
    await button('创建首次空提交').click();
    await button('确认创建首次空提交').click();
    await p.getByRole('region', { name: '工程 Git 待处理' }).waitFor({ state: 'detached' });
    assert.equal(git('ls-tree', '--name-only', 'HEAD'), '');
    await p.locator('.studio-card-tabs').getByRole('tab', { name: '节点' }).click();
    await p.getByRole('searchbox', { name: '搜索节点' }).fill('人工确认');
    await p.locator('.studio-node-item').filter({ hasText: '人工确认' }).click();
    const start = p.locator('.react-flow__node[data-id="start"]');
    await start.click();
    p.once('dialog', (d) => d.accept());
    await p.keyboard.press('Delete');
    await start.waitFor({ state: 'detached' });
    await button('适应全图').click();
    await p
      .locator('.react-flow__handle[data-handleid="answer"]')
      .dragTo(p.locator('.react-flow__handle[data-handleid="task"]'));
    await p.locator('.react-flow__edge').waitFor();
    await button('保存并运行').click();
    await p.locator('.studio-canvas-run').waitFor();
    await p.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: '待处理' }).click();
    const row = p.locator('.studio-bottom-body .studio-run-row').filter({ hasText: '请确认' });
    await row.waitFor();
    await button('工作流全览').click();
    const overview = p.locator('dialog.workflow-overview');
    await overview.getByText('人工确认', { exact: true }).first().waitFor();
    await overview.getByText('返回', { exact: true }).click();
    await row.click();
    const pending = p.locator('dialog.pending-interaction');
    await pending.getByText('确认', { exact: true }).click();
    await pending.getByRole('button', { name: '提交回答' }).click();
    await p.locator('.studio-canvas-run').waitFor({ state: 'detached' });
    await p.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: '输出与交付' }).click();
    await p
      .locator('.studio-bottom-body')
      .getByText(/运行 [0-9a-f]{8} · 已完成/)
      .waitFor();
    assert.equal(git('rev-list', '--count', 'HEAD'), '1');
  } catch (error) {
    if (page) t.diagnostic((await page.locator('body').innerText()).slice(0, 1000));
    throw error;
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => undefined);
  }
});
