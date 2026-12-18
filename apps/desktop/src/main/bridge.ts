import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import {
  BRIDGE_CHANNELS,
  type BridgeResult,
  type DirectoryChoice,
  type FaultAction,
  type RevealItem,
  type WindowAction,
} from '../shared/bridge';
import type { LogFunction } from '../shared/log';
import {
  validateDirectoryHint,
  validateDirectoryPurpose,
  validateFaultAction,
  validateProjectId,
  validateRevealItem,
  validateWindowAction,
  validateWorkflowId,
} from './bridge-validation';
import type { NavigationPolicy } from './security';
import { WindowTable, type WindowRecord } from './window-table';
import type { WindowManager } from './windows';

export type BridgeActions = {
  requestQuit: () => void;
  faultAction: (action: FaultAction) => Promise<void> | void;
};

export type RegisterBridgeOptions = {
  windows: WindowManager;
  policy: NavigationPolicy;
  logDirectory: string;
  actions: BridgeActions;
  log: LogFunction;
};

/**
 * 注册页面可调用的限量桥接方法。每个调用都核对来源：调用窗口必须登记在窗口表、
 * 来自顶层框架且 URL 属于受信任本地页面；参数逐项校验，失败返回稳定错误码。
 */
export function registerBridgeHandlers(options: RegisterBridgeOptions): void {
  const { windows, policy, actions, logDirectory, log } = options;
  const table = windows.table;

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

  ipcMain.handle(
    BRIDGE_CHANNELS.windowState,
    (event): BridgeResult<ReturnType<typeof WindowTable.stateOf>> => {
      const record = trusted(event);
      if (!record) {
        reject('windowState', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      return { ok: true, value: WindowTable.stateOf(record) };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.windowAction,
    (event, rawAction: unknown): BridgeResult<ReturnType<typeof WindowTable.stateOf>> => {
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
      return { ok: true, value: WindowTable.stateOf(updated) };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.showWelcome,
    (event): BridgeResult<{ windowId: string }> => {
      if (!trusted(event)) {
        reject('showWelcome', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      return { ok: true, value: windows.showWelcome() };
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.activateProject,
    (
      event,
      rawProjectId: unknown,
      rawWorkflowId: unknown,
    ): BridgeResult<{ windowId: string; created: boolean }> => {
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
      const existing = table.findProject(projectId);
      if (existing && workflowId !== undefined) {
        windows.sendCommand(existing.windowId, {
          type: 'navigate',
          route: 'project',
          projectId,
          workflowId,
        });
      }
      if (existing && windows.focusWindow(existing.windowId)) {
        return { ok: true, value: { windowId: existing.windowId, created: false } };
      }
      // T05 在 Host 成功打开工程后创建工程窗口；本阶段只允许聚焦已登记窗口。
      return { ok: false, code: 'PROJECT_NOT_REGISTERED' };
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
      const window = windows.browserWindow(record.windowId);
      if (!window) return { status: 'failed', code: 'WINDOW_NOT_FOUND' };
      const hint = validateDirectoryHint(rawHint);
      const defaultPath =
        hint && isAbsolute(hint) && existsSync(hint) ? hint : undefined;
      const title =
        purpose === 'create-project'
          ? '选择新工程目录'
          : purpose === 'move-project'
            ? '选择移动目标目录'
            : '选择工程目录';
      try {
        const result = await dialog.showOpenDialog(window, {
          title,
          properties: ['openDirectory'],
          ...(defaultPath ? { defaultPath } : {}),
        });
        if (result.canceled || result.filePaths.length === 0) return { status: 'cancelled' };
        return { status: 'selected', path: result.filePaths[0] };
      } catch {
        return { status: 'failed', code: 'DIALOG_FAILED' };
      }
    },
  );

  ipcMain.handle(
    BRIDGE_CHANNELS.revealItem,
    async (event, rawItem: unknown): Promise<BridgeResult<{ revealed: boolean }>> => {
      if (!trusted(event)) {
        reject('revealItem', 'UNTRUSTED_SENDER');
        return { ok: false, code: 'UNTRUSTED_SENDER' };
      }
      const item: RevealItem | null = validateRevealItem(rawItem);
      if (!item) {
        reject('revealItem', 'INVALID_ARGUMENT');
        return { ok: false, code: 'INVALID_ARGUMENT' };
      }
      if (item.kind === 'log') {
        try {
          const error = await shell.openPath(logDirectory);
          return error ? { ok: false, code: 'REVEAL_FAILED' } : { ok: true, value: { revealed: true } };
        } catch {
          return { ok: false, code: 'REVEAL_FAILED' };
        }
      }
      // 工程、运行与交付项须由 Host 解析并核对真实位置，T06 接入后再定位。
      return { ok: false, code: 'NOT_IMPLEMENTED' };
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
