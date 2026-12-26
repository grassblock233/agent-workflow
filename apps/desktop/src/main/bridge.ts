import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { app, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent, type IpcMainEvent } from 'electron';
import {
  BRIDGE_CHANNELS,
  type AppInfo,
  type BridgeResult,
  type DirectoryChoice,
  type FaultAction,
  type RevealItem,
  type WindowAction,
  type WindowState,
} from '../shared/bridge';
import type { LogFunction } from '../shared/log';
import {
  validateDirectoryHint,
  validateDirectoryPurpose,
  validateEditAction,
  validateExternalUrl,
  validateFaultAction,
  validateProjectId,
  validateRequestId,
  validateRevealItem,
  validateWindowAction,
  validateWorkflowId,
} from './bridge-validation';
import { isAccent, isTheme, type DesktopConfig } from './config';
import type { DraftCoordinator } from './draft-coordinator';
import { resolveReveal, type RevealHost } from './reveal';
import type { NavigationPolicy } from './security';
import type { WindowRecord } from './window-table';
import type { WindowManager } from './windows';

export type BridgeActions = {
  setTheme: (change: Partial<DesktopConfig>) => void;
  requestQuit: () => void;
  faultAction: (action: FaultAction) => Promise<void> | void;
  /** 当前启动/最近故障的诊断编号，供“复制诊断编号”使用。 */
  diagnosticId: () => string;
  /** Host 只读核对入口；Host 不可用时返回 undefined。 */
  getHostReveal: () => RevealHost | undefined;
};

export type RegisterBridgeOptions = {
  windows: WindowManager;
  policy: NavigationPolicy;
  logDirectory: string;
  actions: BridgeActions;
  drafts: DraftCoordinator;
  log: LogFunction;
};

/**
 * 注册页面可调用的限量桥接方法。每个调用都核对来源：调用窗口必须登记在窗口表、
 * 来自顶层框架且 URL 属于受信任本地页面；参数逐项校验，失败返回稳定错误码。
 */
export function registerBridgeHandlers(options: RegisterBridgeOptions): void {
  const { windows, policy, actions, drafts, logDirectory, log } = options;
  const table = windows.table;
  const pendingDirectories = new Map<string, Promise<DirectoryChoice>>();

  const trusted = (event: IpcMainInvokeEvent): WindowRecord | null => {
    try {
      const frame = event.senderFrame;
      if (!frame || frame !== event.sender.mainFrame) return null;
      if (!policy.allow(frame.url)) return null;
      return table.byWebContents(event.sender.id) ?? null;
    } catch {
      return null;
    }
  };

  const reject = (channel: string, code: string) => {
    log('WARN', 'bridge.rejected', { channel, code });
  };

  ipcMain.handle(BRIDGE_CHANNELS.setTheme, (event, theme: unknown): BridgeResult<void> => {
    if (!trusted(event)) return { ok: false, code: 'UNTRUSTED_SENDER' };
    if (!isTheme(theme) && !isAccent(theme)) return { ok: false, code: 'INVALID_ARGUMENT' };
    try {
      actions.setTheme(isTheme(theme) ? { theme } : { accent: theme });
      return { ok: true, value: undefined };
    } catch {
      log('WARN', 'theme.save.failed', {});
      return { ok: false, code: 'THEME_SAVE_FAILED' };
    }
  });

  // 预加载在页面脚本前同步取得首屏外观，事件来源与调用桥接同样核对登记窗口。
  ipcMain.on(
    BRIDGE_CHANNELS.initialWindowState,
    (event: IpcMainEvent) => {
      let record: WindowRecord | null = null;
      try {
        const frame = event.senderFrame;
        if (frame && frame === event.sender.mainFrame && policy.allow(frame.url)) {
          record = table.byWebContents(event.sender.id) ?? null;
        }
      } catch {
        record = null;
      }
      if (!record) {
        reject('initialWindowState', 'UNTRUSTED_SENDER');
        event.returnValue = null;
        return;
      }
      const state = windows.stateOf(record);
      event.returnValue = {
        theme: state.theme,
        themeSource: state.themeSource,
        accent: state.accent,
      };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.windowState,
    (event): BridgeResult<WindowState> => {
      const record = trusted(event);
      if (!record) {
        reject('windowState', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      return { ok: true, value: windows.stateOf(record) };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.windowAction,
    (event, rawAction: unknown): BridgeResult<WindowState> => {
      const record = trusted(event);
      if (!record) {
        reject('windowAction', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const action = validateWindowAction(rawAction);
      if (!action) {
        reject('windowAction', 'INVALID_ARGUMENT');
        return { ok: false, code: 'INVALID_ARGUMENT' };
      }
      const window = windows.browserWindow(record.windowId);
      if (!window) return { ok: false, code: 'WINDOW_NOT_FOUND' };
      switch (action) {
        case 'minimize':
          window.minimize();
          break;
        case 'toggleMaximize':
          if (window.isMaximized()) window.unmaximize();
          else window.maximize();
          break;
        case 'requestClose':
          window.close();
          break;
      }
      const updated = table.get(record.windowId) ?? record;
      windows.table.setState(record.windowId, {
        minimized: window.isMinimized(),
        maximized: window.isMaximized(),
        fullScreen: window.isFullScreen(),
      });
      return { ok: true, value: windows.stateOf(updated) };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.showWelcome,
    (event): BridgeResult<{ windowId: string }> => {
      if (!trusted(event)) {
        reject('showWelcome', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const result = windows.showWelcome();
      if (!result.windowId) return { ok: false, code: 'QUIT_IN_PROGRESS' };
      return { ok: true, value: { windowId: result.windowId } };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.activateProject,
    async (
      event,
      rawProjectId: unknown,
      rawWorkflowId: unknown,
    ): Promise<BridgeResult<{ windowId: string; created: boolean; focused: boolean }>> => {
      if (!trusted(event)) {
        reject('activateProject', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const projectId = validateProjectId(rawProjectId);
      const workflowId = validateWorkflowId(rawWorkflowId);
      if (!projectId || workflowId === null) {
        reject('activateProject', 'INVALID_ARGUMENT');
        return { ok: false, code: 'INVALID_ARGUMENT' };
      }
      // 工程窗口必须由 Host 核对存在、路径与身份后再创建；页面传入的工程 ID 不可信。
      return windows.activateProject(projectId, workflowId);
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.chooseDirectory,
    async (event, rawPurpose: unknown, rawHint: unknown): Promise<DirectoryChoice> => {
      const record = trusted(event);
      if (!record) {
        reject('chooseDirectory', 'UNTRUSTED_SENDER');
        return { status: 'failed', code: 'UNTRUSTED_SENDER' };
      }
      const purpose = validateDirectoryPurpose(rawPurpose);
      if (!purpose) {
        reject('chooseDirectory', 'INVALID_ARGUMENT');
        return { status: 'failed', code: 'INVALID_ARGUMENT' };
      }
      const pending = pendingDirectories.get(record.windowId);
      if (pending) return pending;
      const window = windows.browserWindow(record.windowId);
      if (!window) return { status: 'failed', code: 'WINDOW_NOT_FOUND' };
      const hint = validateDirectoryHint(rawHint);
      const defaultPath = hint && isAbsolute(hint) && existsSync(hint) ? hint : undefined;
      const title =
        purpose === 'create-project'
          ? '选择新工程目录'
          : purpose === 'move-project'
            ? '选择移动目标目录'
            : '选择工程目录';
      const task = (async (): Promise<DirectoryChoice> => {
        try {
          const result = await dialog.showOpenDialog(window, {
            title,
            properties: ['openDirectory', 'createDirectory'],
            ...(defaultPath ? { defaultPath } : {}),
          });
          if (result.canceled || result.filePaths.length === 0) return { status: 'cancelled' };
          return { status: 'selected', path: result.filePaths[0] };
        } catch {
          return { status: 'failed', code: 'DIALOG_FAILED' };
        }
      })();
      pendingDirectories.set(record.windowId, task);
      void task.finally(() => {
        if (pendingDirectories.get(record.windowId) === task)
          pendingDirectories.delete(record.windowId);
      });
      return task;
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.revealItem,
    async (event, rawItem: unknown): Promise<BridgeResult<{ revealed: boolean }>> => {
      const record = trusted(event);
      if (!record) {
        reject('revealItem', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const item: RevealItem | null = validateRevealItem(rawItem);
      if (!item) {
        reject('revealItem', 'INVALID_ARGUMENT');
        return { ok: false, code: 'INVALID_ARGUMENT' };
      }
      const callerProjectId = record.role === 'project' ? record.projectId : undefined;
      const plan = await resolveReveal({
        item,
        ...(callerProjectId !== undefined ? { callerProjectId } : {}),
        logDirectory,
        host: actions.getHostReveal(),
      });
      if (!plan.ok) {
        log('WARN', 'reveal.rejected', { kind: item.kind, code: plan.code });
        return { ok: false, code: plan.code };
      }
      try {
        if (plan.kind === 'directory') {
          const failure = await shell.openPath(plan.path);
          if (failure) {
            log('WARN', 'reveal.failed', { kind: item.kind, code: 'OPEN_PATH_FAILED' });
            return { ok: false, code: 'REVEAL_FAILED' };
          }
          return { ok: true, value: { revealed: true } };
        }
        shell.showItemInFolder(plan.path);
        return { ok: true, value: { revealed: true } };
      } catch {
        log('WARN', 'reveal.failed', { kind: item.kind, code: 'OPEN_PATH_FAILED' });
        return { ok: false, code: 'REVEAL_FAILED' };
      }
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.requestQuit,
    (event): BridgeResult<{ accepted: boolean }> => {
      if (!trusted(event)) {
        reject('requestQuit', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      actions.requestQuit();
      return { ok: true, value: { accepted: true } };
    },
  );

  ipcMain.handle(BRIDGE_CHANNELS.respond, (event, rawId: unknown, rawResult: unknown) => {
    const record = trusted(event);
    if (!record) {
      reject('respond', 'UNTRUSTED_SENDER');
      return { ok: false, code: 'UNTRUSTED_SENDER' };
    }
    const requestId = validateRequestId(rawId);
    if (!requestId) {
      reject('respond', 'INVALID_ARGUMENT');
      return { ok: false, code: 'INVALID_ARGUMENT' };
    }
    const accepted = drafts.resolve(record.windowId, requestId, rawResult);
    return { ok: true, value: { accepted } };
  });

  ipcMain.handle(
    BRIDGE_CHANNELS.closeProjectWindow,
    (event): BridgeResult<{ closed: boolean; windowId?: string }> => {
      const record = trusted(event);
      if (!record) {
        reject('closeProjectWindow', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      if (record.role !== 'project') return { ok: false, code: 'INVALID_WINDOW' };
      const result = windows.closeProjectWindow(record.windowId);
      return result.closed
        ? { ok: true, value: result }
        : { ok: false, code: 'WINDOW_NOT_FOUND' };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.newProject,
    (event): BridgeResult<{ accepted: boolean; windowId?: string }> => {
      if (!trusted(event)) {
        reject('newProject', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const result = windows.newProject();
      if (result.blocked) return { ok: false, code: 'QUIT_IN_PROGRESS' };
      return {
        ok: true,
        value: { accepted: result.accepted, ...(result.windowId ? { windowId: result.windowId } : {}) },
      };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.openProjectDialog,
    (event): BridgeResult<{ accepted: boolean; windowId?: string }> => {
      const record = trusted(event);
      if (!record) {
        reject('openProjectDialog', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const result = windows.openProjectDialog(record.windowId);
      if (result.blocked) return { ok: false, code: 'QUIT_IN_PROGRESS' };
      return {
        ok: true,
        value: { accepted: result.accepted, ...(result.windowId ? { windowId: result.windowId } : {}) },
      };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.cancelOpenProject,
    (event): BridgeResult<{ accepted: boolean }> => {
      if (!trusted(event)) {
        reject('cancelOpenProject', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      windows.cancelOpenProject();
      return { ok: true, value: { accepted: true } };
    },
  );

  ipcMain.handle(BRIDGE_CHANNELS.appInfo, (event): BridgeResult<AppInfo> => {
    if (!trusted(event)) {
      reject('appInfo', 'UNTRUSTED_SENDER');
      return { ok: false, code: 'UNTRUSTED_SENDER' };
    }
    return {
      ok: true,
      value: {
        name: '织序 Weave',
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        electronVersion: process.versions.electron ?? '',
        logDirectory,
        diagnosticId: actions.diagnosticId(),
      },
    };
  });

  ipcMain.handle(
    BRIDGE_CHANNELS.copyDiagnosticId,
    (event): BridgeResult<{ copied: boolean; diagnosticId: string }> => {
      if (!trusted(event)) {
        reject('copyDiagnosticId', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const diagnosticId = actions.diagnosticId();
      try {
        clipboard.writeText(diagnosticId);
      } catch {
        return { ok: false, code: 'COPY_FAILED' };
      }
      return { ok: true, value: { copied: true, diagnosticId } };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.openExternal,
    async (event, rawUrl: unknown): Promise<BridgeResult<{ opened: boolean }>> => {
      if (!trusted(event)) {
        reject('openExternal', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const url = validateExternalUrl(rawUrl);
      if (!url) {
        reject('openExternal', 'INVALID_URL');
        return { ok: false, code: 'INVALID_URL' };
      }
      try {
        await shell.openExternal(url);
        return { ok: true, value: { opened: true } };
      } catch {
        log('WARN', 'external.open.failed', {});
        return { ok: false, code: 'OPEN_EXTERNAL_FAILED' };
      }
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.editAction,
    (event, rawAction: unknown): BridgeResult<{ applied: boolean }> => {
      const record = trusted(event);
      if (!record) {
        reject('editAction', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const action = validateEditAction(rawAction);
      if (!action) {
        reject('editAction', 'INVALID_ARGUMENT');
        return { ok: false, code: 'INVALID_ARGUMENT' };
      }
      const window = windows.browserWindow(record.windowId);
      if (!window || window.webContents.isDestroyed()) return { ok: false, code: 'WINDOW_NOT_FOUND' };
      switch (action) {
        case 'undo':
          window.webContents.undo();
          break;
        case 'redo':
          window.webContents.redo();
          break;
        case 'cut':
          window.webContents.cut();
          break;
        case 'copy':
          window.webContents.copy();
          break;
        case 'paste':
          window.webContents.paste();
          break;
        case 'selectAll':
          window.webContents.selectAll();
          break;
      }
      return { ok: true, value: { applied: true } };
    },
  );

  ipcMain.handle(BRIDGE_CHANNELS.resetZoom, (event): BridgeResult<{ reset: boolean }> => {
    const record = trusted(event);
    if (!record) {
      reject('resetZoom', 'UNTRUSTED_SENDER');
      return { ok: false, code: 'UNTRUSTED_SENDER' };
    }
    const window = windows.browserWindow(record.windowId);
    if (!window || window.webContents.isDestroyed()) return { ok: false, code: 'WINDOW_NOT_FOUND' };
    try {
      window.webContents.setZoomFactor(1);
      return { ok: true, value: { reset: true } };
    } catch {
      return { ok: false, code: 'ZOOM_RESET_FAILED' };
    }
  });

  ipcMain.handle(
    BRIDGE_CHANNELS.faultAction,
    async (event, rawAction: unknown): Promise<BridgeResult<{ accepted: boolean }>> => {
      if (!trusted(event)) {
        reject('faultAction', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const action: FaultAction | null = validateFaultAction(rawAction);
      if (!action) {
        reject('faultAction', 'INVALID_ARGUMENT');
        return { ok: false, code: 'INVALID_ARGUMENT' };
      }
      try {
        await actions.faultAction(action);
        return { ok: true, value: { accepted: true } };
      } catch {
        return { ok: false, code: 'INTERNAL_ERROR' };
      }
    },
  );
}
