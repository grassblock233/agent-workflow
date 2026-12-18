import { existsSync } from 'node:fs';
import { app, BrowserWindow, nativeTheme } from 'electron';
import { BRIDGE_CHANNELS, type BridgeCommand, type WindowRole } from '../shared/bridge';
import type { LogFunction } from '../shared/log';
import type { FaultPageInfo } from './fault';
import type { ResourcePaths } from './resources';
import { WindowTable, type WindowRecord } from './window-table';

export type WindowManagerOptions = {
  table: WindowTable;
  preloadPath: string;
  resources: ResourcePaths;
  /** 业务工作台固定的随包来源；加载页与故障页继续走本地文件，不依赖该协议。 */
  appUrl?: string;
  logDirectory: string;
  log: LogFunction;
};

type Page = 'loading' | 'index' | 'fault';

export class WindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly pages = new Map<string, Page>();
  private hostReady = false;

  constructor(private readonly options: WindowManagerOptions) {}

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

  private open(role: WindowRole, projectId?: string): { window: BrowserWindow; record: WindowRecord } {
    const { table, preloadPath, resources } = this.options;
    const window = new BrowserWindow({
      width: 1280,
      height: 840,
      minWidth: 900,
      minHeight: 600,
      show: false,
      title: '织序 Weave',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#111214' : '#f5f6f8',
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
    const record = table.add({
      role,
      ...(projectId !== undefined ? { projectId } : {}),
      webContentsId: window.webContents.id,
    });
    this.windows.set(record.windowId, window);
    this.attach(record, window);
    this.options.log('INFO', 'window.created', {
      windowId: record.windowId,
      role,
      webContentsId: window.webContents.id,
    });
    window.once('ready-to-show', () => {
      if (window.isDestroyed()) return;
      window.show();
      this.options.log('INFO', 'window.shown', { windowId: record.windowId });
    });
    return { window, record };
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
    window.on('page-title-updated', (event) => event.preventDefault());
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
    window.on('closed', () => {
      this.windows.delete(windowId);
      this.pages.delete(windowId);
      this.table.remove(windowId);
      this.options.log('INFO', 'window.closed', { windowId });
    });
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
      window.webContents.send(
        BRIDGE_CHANNELS.windowStateChanged,
        WindowTable.stateOf(record),
      );
    }
  }

  private load(windowId: string, page: Page, query?: Record<string, string>): void {
    const window = this.windows.get(windowId);
    if (!window || window.isDestroyed()) return;
    const { resources, appUrl, log } = this.options;
    const file =
      page === 'loading'
        ? resources.loadingPage
        : page === 'fault'
          ? resources.faultPage
          : resources.indexPage;
    this.pages.set(windowId, page);
    const loading =
      page === 'index' && appUrl
        ? window.loadURL(appUrl)
        : window.loadFile(file, query ? { query } : undefined);
    void loading
      .then(() => {
        log('INFO', 'window.page.loaded', { windowId, page });
      })
      .catch((error: unknown) => {
        const record = error as { code?: unknown; errno?: unknown } | null;
        const code = record?.code;
        if (code === 'ERR_ABORTED' || record?.errno === -3) return;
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
    return true;
  }

  createWelcome(page: 'loading' | 'index' = 'loading'): string {
    const existing = this.table.welcome();
    if (existing) {
      if (this.focusWindow(existing.windowId)) return existing.windowId;
      this.table.remove(existing.windowId);
      this.windows.delete(existing.windowId);
    }
    const { record } = this.open('welcome');
    this.load(record.windowId, page);
    return record.windowId;
  }

  /** 重复启动时恢复最近聚焦窗口；没有可用窗口时创建欢迎页。 */
  activate(): string {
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

  ensureWelcome(): string {
    const existing = this.table.welcome();
    if (existing && this.browserWindow(existing.windowId)) return existing.windowId;
    return this.createWelcome(this.hostReady ? 'index' : 'loading');
  }

  showWelcome(): { windowId: string } {
    const existing = this.table.welcome();
    if (existing && this.browserWindow(existing.windowId)) {
      this.focusWindow(existing.windowId);
      return { windowId: existing.windowId };
    }
    return { windowId: this.createWelcome(this.hostReady ? 'index' : 'loading') };
  }

  showLoading(): void {
    this.hostReady = false;
    const windowId = this.ensureWelcome();
    if (this.pages.get(windowId) === 'loading') return;
    this.load(windowId, 'loading');
  }

  showApp(): void {
    this.hostReady = true;
    const windowId = this.ensureWelcome();
    if (this.pages.get(windowId) === 'index') return;
    this.load(windowId, 'index');
  }

  showFault(info: FaultPageInfo): void {
    this.hostReady = false;
    const windowId = this.ensureWelcome();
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
}
