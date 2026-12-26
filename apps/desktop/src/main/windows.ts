import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  nativeTheme,
  screen,
  type WebContents,
} from 'electron';
import {
  BRIDGE_CHANNELS,
  type ActivateProjectResult,
  type BridgeCommand,
  type BridgeResult,
  type MenuAction,
  type WindowRole,
  type WindowState,
} from '../shared/bridge';
import type { LogFunction } from '../shared/log';
import type { FaultPageInfo } from './fault';
import type { ResourcePaths } from './resources';
import {
  DEFAULT_WINDOW_GEOMETRY,
  resolveWindowBounds,
  WindowGeometryStore,
  type WindowRect,
  type SavedWindowGeometry,
} from './window-geometry';
import {
  routeFromAppUrl,
  windowRouteUrl,
  type WindowRoute,
} from './window-route';
import { WindowTable, type WindowRecord } from './window-table';

export type ProjectVerifyResult =
  | { ok: true; project: { id: string; name: string; path: string } }
  | { ok: false; code: string };

export type WindowInfo = {
  windowId: string;
  role: WindowRole;
  projectId?: string;
  projectName?: string;
  title: string;
};

/**
 * T07 托盘与关闭行为的注入点：
 * - handleWindowClose 返回 hide/minimize 时阻止销毁并按结果隐藏或最小化，allow 继续关闭；
 * - 窗口隐藏、显示、销毁时通知托盘同步菜单与指示器。
 */
export type WindowLifecycleHandler = {
  handleWindowClose?: (windowId: string) => 'hide' | 'minimize' | 'allow';
  handleWindowHidden?: (windowId: string) => void;
  handleWindowShown?: (windowId: string) => void;
  handleWindowDestroyed?: (windowInfo: WindowInfo) => void;
};

export type WindowManagerOptions = {
  accent: () => WindowState['accent'];
  table: WindowTable;
  preloadPath: string;
  resources: ResourcePaths;
  /** 业务工作台固定的随包来源；加载页与故障页继续走本地文件，不依赖该协议。 */
  appUrl?: string;
  logDirectory: string;
  log: LogFunction;
  geometry?: WindowGeometryStore;
  /** 由 Host 核对工程存在、路径与身份；不提供时 activateProject 返回 HOST_UNAVAILABLE。 */
  verifyProject?: (projectId: string) => Promise<ProjectVerifyResult>;
  /** 退出准备期间拒绝创建新窗口；返回 false 时对应操作失败。 */
  beforeOpenWindow?: (info: { role: WindowRole; projectId?: string }) => boolean;
  onWindowDestroyed?: (windowId: string) => void;
  /** Ctrl+Q 汇入统一退出入口。 */
  onQuitShortcut?: () => void;
  /** Ctrl+O 调出欢迎页原生目录选择，原工程不跳转。 */
  onOpenProjectShortcut?: (originWindowId: string) => void;
  /** 渲染进程崩溃上报入口；T07 恢复协调器据此局部提示或重载窗口。 */
  onRendererGone?: (windowId: string, details: { reason: string; exitCode: number }) => void;
};

type Page = 'loading' | 'index' | 'fault';

type OpenedWindow = {
  window: BrowserWindow;
  record: WindowRecord;
  firstFrame: Promise<boolean>;
};

function manifestIdAt(path: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(path, '.weave', 'project.json'), 'utf8')) as {
      id?: unknown;
    };
    return typeof raw?.id === 'string' ? raw.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 多窗口管理：欢迎页至多一个，工程窗口按 Host 核验的工程 ID 与真实目录身份登记。
 * 负责首帧显示、窗口几何恢复、路由约束、显式关闭工程与通知/托盘所需的窗口查询。
 */
export class WindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly pages = new Map<string, Page>();
  private readonly geometryTimers = new Map<string, NodeJS.Timeout>();
  private activationQueue: Promise<unknown>;
  private hostReady = false;
  private lifecycle: WindowLifecycleHandler | undefined;
  private beforeOpenWindow: WindowManagerOptions['beforeOpenWindow'];
  private pendingOpenOrigin: string | undefined;

  constructor(private readonly options: WindowManagerOptions) {
    this.beforeOpenWindow = options.beforeOpenWindow;
    this.activationQueue = Promise.resolve();
  }

  get table(): WindowTable {
    return this.options.table;
  }

  isHostReady(): boolean {
    return this.hostReady;
  }

  /** 是否已有业务工作台页面；Host 换代重试时据此保留页面与内存草稿。 */
  isAppLoaded(): boolean {
    for (const page of this.pages.values()) if (page === 'index') return true;
    return false;
  }

  setBeforeOpenWindow(gate: WindowManagerOptions['beforeOpenWindow']): void {
    this.beforeOpenWindow = gate;
  }

  setWindowLifecycleHandler(handler: WindowLifecycleHandler | undefined): void {
    this.lifecycle = handler;
  }

  private allowed(role: WindowRole, projectId?: string): boolean {
    if (!this.beforeOpenWindow) return true;
    try {
      return this.beforeOpenWindow({ role, ...(projectId !== undefined ? { projectId } : {}) }) !== false;
    } catch {
      return false;
    }
  }

  private workAreas(): WindowRect[] {
    try {
      const primary = screen.getPrimaryDisplay().workArea;
      const displays = screen.getAllDisplays().map((display) => display.workArea);
      const rest = displays.filter(
        (area) =>
          area.x !== primary.x ||
          area.y !== primary.y ||
          area.width !== primary.width ||
          area.height !== primary.height,
      );
      return [primary, ...rest];
    } catch {
      return [{ x: 0, y: 0, width: DEFAULT_WINDOW_GEOMETRY.width, height: DEFAULT_WINDOW_GEOMETRY.height }];
    }
  }

  private savedGeometry(role: WindowRole, projectId?: string): SavedWindowGeometry | undefined {
    return this.options.geometry?.get(role, projectId);
  }

  private open(
    role: WindowRole,
    options: {
      projectId?: string;
      projectPath?: string;
      projectName?: string;
      route?: WindowRoute;
    } = {},
  ): OpenedWindow {
    const { table, preloadPath, resources } = this.options;
    const saved = this.savedGeometry(role, options.projectId);
    const bounds = resolveWindowBounds(saved, this.workAreas());
    const title = options.projectName ? `${options.projectName} · 织序 Weave` : '织序 Weave';
    const window = new BrowserWindow({
      ...bounds,
      minWidth: Math.min(DEFAULT_WINDOW_GEOMETRY.minWidth, bounds.width),
      minHeight: Math.min(DEFAULT_WINDOW_GEOMETRY.minHeight, bounds.height),
      show: false,
      frame: false,
      paintWhenInitiallyHidden: true,
      title,
      /* 与 app.css / pages.css 的 --background 令牌一致，首帧绘制前不出现异色底。 */
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#ffffff',
      ...(existsSync(resources.icon) ? { icon: resources.icon } : {}),
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
        devTools: !app.isPackaged,
      },
    });
    try {
      window.setMenuBarVisibility(false);
    } catch {
      // 无边框窗口本就不显示菜单栏；隐藏失败不影响自定义标题栏与加速键。
    }
    const record = table.add({
      role,
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
      ...(options.projectPath !== undefined ? { projectPath: options.projectPath } : {}),
      ...(options.projectName !== undefined ? { projectName: options.projectName } : {}),
      ...(options.route !== undefined ? { route: options.route } : {}),
      webContentsId: window.webContents.id,
    });
    this.windows.set(record.windowId, window);
    let resolveFrame: (value: boolean) => void = () => undefined;
    const firstFrame = new Promise<boolean>((resolve) => {
      resolveFrame = resolve;
    });
    let settled = false;
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolveFrame(ok);
    };
    const timeout = setTimeout(() => {
      if (settled || window.isDestroyed()) return;
      this.options.log('ERROR', 'window.first_frame.timeout', { windowId: record.windowId });
      settle(false);
    }, 20_000);
    timeout.unref?.();
    window.webContents.on(
      'did-fail-load',
      (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame) => {
        if (isMainFrame) settle(false);
      },
    );
    const present = () => {
      clearTimeout(timeout);
      if (window.isDestroyed()) {
        settle(false);
        return;
      }
      if (saved?.maximized && !window.isMaximized()) window.maximize();
      if (!window.isVisible()) window.show();
      this.options.log('INFO', 'window.shown', { windowId: record.windowId });
      settle(true);
    };
    window.once('ready-to-show', present);
    // 某些无窗口管理器的桌面会话中隐藏窗口可能不触发 ready-to-show；
    // 页面真正加载完成（非 about:blank）时也视为首帧可以显示。
    window.webContents.on('did-finish-load', () => {
      if (settled || window.isDestroyed()) return;
      if (!window.webContents.getURL() || window.webContents.getURL() === 'about:blank') return;
      present();
    });
    this.attach(record, window);
    this.options.log('INFO', 'window.created', {
      windowId: record.windowId,
      role,
      webContentsId: window.webContents.id,
    });
    return { window, record, firstFrame };
  }

  private attach(record: WindowRecord, window: BrowserWindow): void {
    const windowId = record.windowId;
    window.on('focus', () => {
      this.table.focus(windowId);
      this.options.log('INFO', 'window.focus', { windowId });
      this.syncState(windowId);
    });
    window.on('blur', () => {
      this.table.blur(windowId);
      this.syncState(windowId);
    });
    window.on('maximize', () => this.syncState(windowId));
    window.on('unmaximize', () => this.syncState(windowId));
    window.on('minimize', () => this.syncState(windowId));
    window.on('restore', () => this.syncState(windowId));
    window.on('enter-full-screen', () => this.syncState(windowId));
    window.on('leave-full-screen', () => this.syncState(windowId));
    window.on('show', () => {
      try {
        this.lifecycle?.handleWindowShown?.(windowId);
      } catch {
        // 托盘钩子异常不影响窗口显示。
      }
    });
    window.on('hide', () => {
      try {
        this.lifecycle?.handleWindowHidden?.(windowId);
      } catch {
        // 托盘钩子异常不影响窗口隐藏。
      }
    });
    window.on('close', (event) => {
      const action = this.lifecycle?.handleWindowClose?.(windowId) ?? 'allow';
      if (action === 'allow') {
        this.saveGeometry(record, window);
        return;
      }
      event.preventDefault();
      if (action === 'hide') {
        if (!window.isDestroyed()) window.hide();
      } else if (action === 'minimize' && !window.isDestroyed()) {
        window.minimize();
      }
    });
    window.on('resize', () => this.scheduleGeometry(record, window));
    window.on('move', () => this.scheduleGeometry(record, window));
    window.on('maximize', () => this.scheduleGeometry(record, window));
    window.on('unmaximize', () => this.scheduleGeometry(record, window));
    window.on('page-title-updated', (event) => event.preventDefault());
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.isComposing) return;
      if (input.alt || input.shift || !(input.control || input.meta)) return;
      const key = input.key.toLowerCase();
      if (key === 'q') {
        event.preventDefault();
        try {
          this.options.onQuitShortcut?.();
        } catch {
          // 退出入口异常不影响页面继续操作。
        }
        return;
      }
      if (key === 'o') {
        event.preventDefault();
        try {
          this.options.onOpenProjectShortcut?.(windowId);
        } catch {
          // 打开流程异常由界面提示处理。
        }
        return;
      }
      if (key === 's') {
        event.preventDefault();
        this.sendCommand(windowId, { type: 'menu', action: 'save' });
        return;
      }
      if (key === 'w') {
        event.preventDefault();
        this.sendCommand(windowId, { type: 'menu', action: 'close-tab' });
      }
    });
    window.webContents.on(
      'did-fail-load',
      (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        this.options.log('ERROR', 'window.page.failed', {
          windowId,
          code: String(errorCode),
        });
      },
    );
    window.webContents.on('did-finish-load', () => this.observeRoute(record, window));
    window.webContents.on('render-process-gone', (_event, details) => {
      this.options.log('ERROR', 'window.renderer.gone', {
        windowId,
        reason: details.reason,
        exitCode: details.exitCode,
      });
      try {
        this.options.onRendererGone?.(windowId, {
          reason: details.reason,
          exitCode: details.exitCode,
        });
      } catch {
        // 恢复协调器异常不影响主进程记录。
      }
    });
    window.webContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame) this.observeRoute(record, window);
    });
    window.on('closed', () => {
      this.clearGeometryTimer(windowId);
      const closedRecord = this.table.get(windowId);
      const info = closedRecord ? this.infoOf(closedRecord) : undefined;
      this.windows.delete(windowId);
      this.pages.delete(windowId);
      this.table.remove(windowId);
      if (this.pendingOpenOrigin === windowId) this.pendingOpenOrigin = undefined;
      try {
        this.options.onWindowDestroyed?.(windowId);
      } catch {
        // 清理钩子异常不影响其余窗口。
      }
      if (info) {
        try {
          this.lifecycle?.handleWindowDestroyed?.(info);
        } catch {
          // 托盘钩子异常不影响窗口销毁。
        }
      }
      this.options.log('INFO', 'window.closed', { windowId });
    });
  }

  private observeRoute(record: WindowRecord, window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    const current = routeFromAppUrl(window.webContents.getURL());
    if (this.routeAllowed(record, current)) {
      if (record.role === 'project') this.table.setRoute(record.windowId, current);
      return;
    }
    // 页面尝试进入其他工程或欢迎页不应留在当前窗口；先让适配器恢复登记路由，
    // 仍不一致时回退到窗口登记的地址，避免窗口表与页面不一致。
    this.options.log('WARN', 'window.route.rejected', {
      windowId: record.windowId,
      expectedProjectId: record.role === 'project' ? (record.projectId ?? '') : undefined,
    });
    const target = windowRouteUrl(record.route);
    try {
      window.webContents.send(BRIDGE_CHANNELS.command, {
        type: 'navigate',
        route: record.route.screen,
        ...(record.route.screen === 'project'
          ? {
              projectId: record.route.projectId,
              ...(record.route.workflowId ? { workflowId: record.route.workflowId } : {}),
            }
          : {}),
      } satisfies BridgeCommand);
    } catch {
      // 页面不可达时下面的回退仍会校正地址。
    }
    const fallback = setTimeout(() => {
      if (window.isDestroyed()) return;
      const now = routeFromAppUrl(window.webContents.getURL());
      if (this.routeAllowed(record, now)) return;
      this.options.log('WARN', 'window.route.restore', {
        windowId: record.windowId,
      });
      void window.loadURL(target).catch(() => undefined);
    }, 150);
    fallback.unref?.();
  }

  private routeAllowed(record: WindowRecord, route: WindowRoute): boolean {
    if (record.role === 'welcome') return route.screen === 'welcome';
    return route.screen === 'project' && route.projectId === record.projectId;
  }

  /** 当前窗口状态，附带主进程生效的配色；欢迎页与工程窗口使用同一来源。 */
  stateOf(record: WindowRecord): WindowState {
    return {
      ...WindowTable.stateOf(record),
      themeSource: nativeTheme.themeSource,
      accent: this.options.accent(),
      theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    };
  }

  /** 系统配色变化后把新的主题状态推给所有页面，保证标题栏、加载页与工作台一致。 */
  broadcastWindowStates(): void {
    for (const windowId of [...this.windows.keys()]) this.syncState(windowId);
  }

  private syncState(windowId: string): void {
    const window = this.windows.get(windowId);
    const record = this.table.get(windowId);
    if (!window || !record || window.isDestroyed()) return;
    this.table.setState(windowId, {
      minimized: window.isMinimized(),
      maximized: window.isMaximized(),
      fullScreen: window.isFullScreen(),
    });
    if (!window.webContents.isDestroyed()) {
      window.webContents.send(BRIDGE_CHANNELS.windowStateChanged, this.stateOf(record));
    }
  }

  private scheduleGeometry(record: WindowRecord, window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    this.clearGeometryTimer(record.windowId);
    const timer = setTimeout(() => {
      this.geometryTimers.delete(record.windowId);
      this.saveGeometry(record, window);
    }, 250);
    timer.unref?.();
    this.geometryTimers.set(record.windowId, timer);
  }

  private clearGeometryTimer(windowId: string): void {
    const timer = this.geometryTimers.get(windowId);
    if (timer) clearTimeout(timer);
    this.geometryTimers.delete(windowId);
  }

  private saveGeometry(record: WindowRecord, window: BrowserWindow): void {
    const store = this.options.geometry;
    if (!store || window.isDestroyed()) return;
    try {
      if (window.isMinimized()) return;
      const bounds = window.getNormalBounds();
      store.set(record.role, record.projectId, {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
        maximized: window.isMaximized(),
      });
    } catch {
      // 几何保存失败不阻塞关闭或移动窗口。
    }
  }

  private load(windowId: string, page: Page, query?: Record<string, string>, route?: WindowRoute): void {
    const window = this.windows.get(windowId);
    if (!window || window.isDestroyed()) return;
    const { resources, appUrl, log } = this.options;
    const record = this.table.get(windowId);
    const file =
      page === 'loading'
        ? resources.loadingPage
        : page === 'fault'
          ? resources.faultPage
          : resources.indexPage;
    this.pages.set(windowId, page);
    if (page === 'index' && record) {
      const target = route ?? (record.role === 'welcome' ? { screen: 'welcome' } : record.route);
      this.table.setRoute(windowId, target);
    }
    const loading =
      page === 'index' && appUrl
        ? window.loadURL(route ? windowRouteUrl(route) : appUrl)
        : window.loadFile(file, query ? { query } : undefined);
    void loading
      .then(() => {
        log('INFO', 'window.page.loaded', { windowId, page });
      })
      .catch((error: unknown) => {
        const failure = error as { code?: unknown; errno?: unknown } | null;
        const code = failure?.code;
        if (code === 'ERR_ABORTED' || failure?.errno === -3) return;
        log('ERROR', 'window.page.load_failed', {
          windowId,
          page,
          code: typeof code === 'string' ? code : 'LOAD_FAILED',
        });
        if (page !== 'fault') this.showFaultUnsafe();
      });
  }

  private showFaultUnsafe(): void {
    this.hostReady = false;
    const windowId = this.ensureWelcome();
    if (!windowId) return;
    this.load(windowId, 'fault', {
      stage: 'window',
      code: 'PAGE_LOAD_FAILED',
      diagnosticId: 'PAGELOAD',
      logDirectory: this.options.logDirectory,
    });
  }

  browserWindow(windowId: string): BrowserWindow | undefined {
    const window = this.windows.get(windowId);
    if (!window || window.isDestroyed()) return undefined;
    return window;
  }

  windowIdForWindow(windowId: string): BrowserWindow | undefined {
    return this.browserWindow(windowId);
  }

  focusWindow(windowId: string): boolean {
    const window = this.browserWindow(windowId);
    if (!window) return false;
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
    this.table.focus(windowId);
    this.options.log('INFO', 'window.focus.request', { windowId });
    return true;
  }

  createWelcome(page: 'loading' | 'index' = 'loading', options: { bypassGate?: boolean } = {}): string | undefined {
    const existing = this.table.welcome();
    if (existing && this.browserWindow(existing.windowId)) {
      if (this.focusWindow(existing.windowId)) return existing.windowId;
      this.table.remove(existing.windowId);
      this.windows.delete(existing.windowId);
    }
    if (!options.bypassGate && !this.allowed('welcome')) return undefined;
    const { record } = this.open('welcome', { route: { screen: 'welcome' } });
    this.load(record.windowId, page, undefined, { screen: 'welcome' });
    return record.windowId;
  }

  /** 重复启动时恢复最近聚焦窗口；没有可用窗口时创建欢迎页。 */
  activate(): string | undefined {
    for (;;) {
      const record = this.table.resolveActivation();
      if (!record) return this.createWelcome(this.hostReady ? 'index' : 'loading');
      if (this.focusWindow(record.windowId)) return record.windowId;
      this.table.remove(record.windowId);
      this.windows.delete(record.windowId);
    }
  }

  focusMostRecent(): string | undefined {
    const record = this.table.resolveActivation();
    if (!record) return undefined;
    return this.focusWindow(record.windowId) ? record.windowId : undefined;
  }

  ensureWelcome(): string | undefined {
    const existing = this.table.welcome();
    if (existing && this.browserWindow(existing.windowId)) return existing.windowId;
    return this.createWelcome(this.hostReady ? 'index' : 'loading');
  }

  showWelcome(): { windowId?: string; blocked?: boolean } {
    const existing = this.table.welcome();
    if (existing && this.browserWindow(existing.windowId)) {
      this.focusWindow(existing.windowId);
      return { windowId: existing.windowId };
    }
    const windowId = this.createWelcome(this.hostReady ? 'index' : 'loading');
    return windowId ? { windowId } : { blocked: true };
  }

  showLoading(): void {
    this.hostReady = false;
    const windowId = this.ensureWelcome();
    if (!windowId) return;
    if (this.pages.get(windowId) === 'loading') return;
    this.load(windowId, 'loading');
  }

  showApp(): void {
    this.hostReady = true;
    const windowId = this.ensureWelcome();
    if (!windowId) return;
    if (this.pages.get(windowId) === 'index') return;
    this.load(windowId, 'index', undefined, { screen: 'welcome' });
  }

  showFault(info: FaultPageInfo): void {
    this.hostReady = false;
    const windowId = this.ensureWelcome();
    if (!windowId) return;
    this.load(windowId, 'fault', {
      stage: info.stage,
      code: info.code,
      diagnosticId: info.diagnosticId,
      logDirectory: info.logDirectory,
    });
  }

  sendCommand(windowId: string, command: BridgeCommand): boolean {
    const window = this.browserWindow(windowId);
    if (!window || window.webContents.isDestroyed()) return false;
    window.webContents.send(BRIDGE_CHANNELS.command, command);
    return true;
  }

  /** 把下载进度/结果发给发起下载的渲染页面；找不到登记窗口时忽略。 */
  sendToWebContents(contents: WebContents, command: BridgeCommand): boolean {
    const record = this.table.byWebContents(contents.id);
    if (!record) return false;
    return this.sendCommand(record.windowId, command);
  }

  /** 把菜单或加速键动作发送给当前聚焦窗口。 */
  sendMenuToFocused(action: MenuAction): boolean {
    const window = BrowserWindow.getFocusedWindow();
    const record =
      (window ? this.table.byWebContents(window.webContents.id) : undefined) ??
      this.table.focused() ??
      this.table.resolveActivation();
    if (!record) return false;
    return this.sendCommand(record.windowId, { type: 'menu', action });
  }

  /** 原生菜单事件带上触发窗口时优先发给该窗口；没有时退回当前聚焦或最近窗口。 */
  sendMenuToWindow(window: BrowserWindow | undefined, action: MenuAction): boolean {
    if (window && !window.isDestroyed()) {
      const record = this.table.byWebContents(window.webContents.id);
      if (record) return this.sendCommand(record.windowId, { type: 'menu', action });
    }
    return this.sendMenuToFocused(action);
  }

  recordForWindow(window: BrowserWindow | undefined): WindowRecord | undefined {
    if (window && !window.isDestroyed()) {
      const record = this.table.byWebContents(window.webContents.id);
      if (record) return record;
    }
    return this.focusedRecord() ?? this.table.resolveActivation();
  }

  focusedRecord(): WindowRecord | undefined {
    const window = BrowserWindow.getFocusedWindow();
    if (!window) return undefined;
    return this.table.byWebContents(window.webContents.id);
  }

  /** 当前聚焦窗口正在查看的运行（含待办），供 T07 判断是否抑制系统通知。 */
  focusedRun(): { projectId: string; runId: string } | undefined {
    const record = this.focusedRecord();
    if (!record || record.role !== 'project' || record.route.screen !== 'project') return undefined;
    if (!record.route.runId) return undefined;
    return { projectId: record.projectId ?? record.route.projectId, runId: record.route.runId };
  }

  focusedProjectId(): string | undefined {
    return this.focusedRecord()?.projectId;
  }

  infoOf(record: WindowRecord): WindowInfo {
    return {
      windowId: record.windowId,
      role: record.role,
      ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
      ...(record.projectName !== undefined ? { projectName: record.projectName } : {}),
      title: record.projectName ? `${record.projectName} · 织序 Weave` : '织序 Weave',
    };
  }

  allWindows(): WindowInfo[] {
    return this.table.list().map((record) => this.infoOf(record));
  }

  /** 按最近聚焦顺序返回所有窗口，最近在前。 */
  recentWindows(): WindowInfo[] {
    return this.table.recent().map((record) => this.infoOf(record));
  }

  projectWindows(): WindowInfo[] {
    return this.table.projectWindows().map((record) => this.infoOf(record));
  }

  /** 显式关闭工程窗口：先显示欢迎页，再销毁目标窗口，避免短暂无窗口。 */
  closeProjectWindow(windowId: string): { closed: boolean; windowId?: string } {
    const record = this.table.get(windowId);
    const target = this.browserWindow(windowId);
    if (!record || record.role !== 'project' || !target) return { closed: false };
    const welcomeId = this.ensureWelcome();
    if (welcomeId) this.focusWindow(welcomeId);
    this.destroyWindow(windowId);
    if (welcomeId) this.focusWindow(welcomeId);
    return { closed: true, ...(welcomeId ? { windowId: welcomeId } : {}) };
  }

  /** 直接销毁窗口（不触发托盘隐藏/最小化钩子）；用于显式关闭工程与退出清理。 */
  destroyWindow(windowId: string): boolean {
    const window = this.browserWindow(windowId);
    if (!window) return false;
    const record = this.table.get(windowId);
    // 显式关闭走 destroy 时不触发 close 事件，先保存窗口几何。
    if (record) this.saveGeometry(record, window);
    try {
      window.destroy();
    } catch {
      return false;
    }
    return true;
  }

  hideWindow(windowId: string): boolean {
    const window = this.browserWindow(windowId);
    if (!window) return false;
    if (!window.isVisible()) return true;
    window.hide();
    return true;
  }

  minimizeWindow(windowId: string): boolean {
    const window = this.browserWindow(windowId);
    if (!window) return false;
    window.minimize();
    return true;
  }

  showWindow(windowId: string): boolean {
    return this.focusWindow(windowId);
  }

  /** 退出前允许所有窗口关闭，避免托盘隐藏钩子阻止最终销毁。 */
  disableCloseInterception(): void {
    this.lifecycle = undefined;
  }

  setWindowThemeBackground(): void {
    /* 与 app.css / pages.css 的 --background 令牌一致。 */
    const color = nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#ffffff';
    for (const window of this.windows.values()) {
      if (window.isDestroyed()) continue;
      try {
        window.setBackgroundColor(color);
      } catch {
        // 主题背景更新失败不影响窗口内容。
      }
    }
  }

  /** 新建/打开工程流程的焦点起点；取消后据此把焦点还给原窗口。 */
  setPendingOpenOrigin(windowId: string | undefined): void {
    this.pendingOpenOrigin = windowId;
  }

  pendingOpenOriginId(): string | undefined {
    return this.pendingOpenOrigin;
  }

  cancelOpenProject(): void {
    const origin = this.pendingOpenOrigin;
    this.pendingOpenOrigin = undefined;
    if (!origin) return;
    this.focusWindow(origin);
  }

  newProject(): { accepted: boolean; windowId?: string; blocked?: boolean } {
    const welcome = this.showWelcome();
    if (!welcome.windowId) return { accepted: false, blocked: true };
    this.sendCommand(welcome.windowId, { type: 'menu', action: 'new-project' });
    return { accepted: true, windowId: welcome.windowId };
  }

  openProjectDialog(originWindowId: string): { accepted: boolean; windowId?: string; blocked?: boolean } {
    const origin = this.table.get(originWindowId);
    if (origin?.role === 'project') this.pendingOpenOrigin = originWindowId;
    const welcome = this.showWelcome();
    if (!welcome.windowId) {
      this.pendingOpenOrigin = undefined;
      return { accepted: false, blocked: true };
    }
    this.sendCommand(welcome.windowId, { type: 'menu', action: 'open-project' });
    return { accepted: true, windowId: welcome.windowId };
  }

  /** 聚焦指定工程窗口并打开运行/待办；窗口不存在时先按 Host 核验打开。 */
  async showRun(projectId: string, runId: string, interactionId?: string): Promise<boolean> {
    const command: BridgeCommand = interactionId
      ? { type: 'open-pending', projectId, runId, interactionId }
      : { type: 'focus-run', projectId, runId };
    const existing = this.table.findProject(projectId);
    if (existing && this.browserWindow(existing.windowId)) {
      this.focusWindow(existing.windowId);
      return this.sendCommand(existing.windowId, command);
    }
    const result = await this.activateProject(projectId);
    if (!result.ok) return false;
    if (!this.focusWindow(result.value.windowId)) return false;
    return this.sendCommand(result.value.windowId, command);
  }

  /**
   * 打开或聚焦工程窗口。先经 Host 核验工程 ID、名称与真实目录，再按 ID 与实际路径去重：
   * - 同 ID 同路径：聚焦已有窗口，可按需切换工作流；
   * - 同 ID 不同路径：旧目录仍持有同一清单时视为复制件冲突并保留原窗口；
   * - 同一实际路径的另一个 ID：聚焦已有窗口并报告 DIRECTORY_ALREADY_OPEN；
   * - 并发请求按序执行，后到请求看到已建窗口后合并为聚焦。
   */
  activateProject(projectId: string, workflowId?: string): Promise<BridgeResult<ActivateProjectResult>> {
    const run = this.activationQueue.then(() => this.doActivateProject(projectId, workflowId));
    this.activationQueue = run.catch(() => undefined);
    return run;
  }

  private async doActivateProject(
    projectId: string,
    workflowId?: string,
  ): Promise<BridgeResult<ActivateProjectResult>> {
    if (!this.options.verifyProject) return { ok: false, code: 'HOST_UNAVAILABLE' };
    let verified: ProjectVerifyResult;
    try {
      verified = await this.options.verifyProject(projectId);
    } catch {
      return { ok: false, code: 'HOST_UNAVAILABLE' };
    }
    if (!verified.ok) return { ok: false, code: verified.code };
    const project = verified.project;
    if (project.id !== projectId || !project.path) return { ok: false, code: 'PROJECT_VERIFY_FAILED' };

    const navigate = (windowId: string) => {
      if (!workflowId) return;
      this.sendCommand(windowId, {
        type: 'navigate',
        route: 'project',
        projectId,
        workflowId,
      });
    };

    const existing = this.table.findProject(projectId);
    if (existing && this.browserWindow(existing.windowId)) {
      if (existing.projectPath === project.path) {
        this.table.update(existing.windowId, { projectName: project.name });
        this.focusWindow(existing.windowId);
        navigate(existing.windowId);
        return {
          ok: true,
          value: { windowId: existing.windowId, created: false, focused: true, reason: 'already-open' },
        };
      }
      const oldManifest = existing.projectPath ? manifestIdAt(existing.projectPath) : undefined;
      if (oldManifest === projectId) {
        this.focusWindow(existing.windowId);
        return { ok: false, code: 'PROJECT_ALREADY_OPEN' };
      }
      // 旧目录已不再持有该工程：视为目录迁移，更新窗口登记后聚焦。
      this.table.update(existing.windowId, {
        projectPath: project.path,
        projectName: project.name,
      });
      this.focusWindow(existing.windowId);
      navigate(existing.windowId);
      return {
        ok: true,
        value: { windowId: existing.windowId, created: false, focused: true, reason: 'moved' },
      };
    }

    const sameDirectory = this.table.findProjectByPath(project.path);
    if (sameDirectory && this.browserWindow(sameDirectory.windowId)) {
      this.focusWindow(sameDirectory.windowId);
      this.options.log('WARN', 'window.project.directory_conflict', {
        projectId,
        existingProjectId: sameDirectory.projectId ?? '',
      });
      return { ok: false, code: 'DIRECTORY_ALREADY_OPEN' };
    }

    if (!this.allowed('project', projectId)) return { ok: false, code: 'QUIT_IN_PROGRESS' };

    const route: WindowRoute = {
      screen: 'project',
      projectId,
      ...(workflowId ? { workflowId, view: 'workflow' } : { view: 'workflow' }),
    };
    const opened = this.open('project', {
      projectId,
      projectPath: project.path,
      projectName: project.name,
      route,
    });
    this.load(opened.record.windowId, 'index', undefined, route);
    const loaded = await opened.firstFrame;
    if (!loaded || opened.window.isDestroyed()) {
      this.destroyWindow(opened.record.windowId);
      return { ok: false, code: 'WINDOW_LOAD_FAILED' };
    }
    const welcome = this.table.welcome();
    const welcomeWindow = welcome ? this.browserWindow(welcome.windowId) : undefined;
    this.focusWindow(opened.record.windowId);
    // 工程窗口首帧渲染成功后再隐藏欢迎页；隐藏保留其页面与表单状态。
    if (welcomeWindow && welcomeWindow.isVisible()) welcomeWindow.hide();
    this.pendingOpenOrigin = undefined;
    this.options.log('INFO', 'window.project.activated', {
      windowId: opened.record.windowId,
      projectId,
      created: true,
    });
    return {
      ok: true,
      value: { windowId: opened.record.windowId, created: true, focused: true },
    };
  }
}
