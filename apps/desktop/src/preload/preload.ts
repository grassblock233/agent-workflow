import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  BRIDGE_CHANNELS,
  BRIDGE_GLOBAL,
  type AppInfo,
  type BridgeCommand,
  type BridgeResult,
  type DirectoryChoice,
  type DirectoryPurpose,
  type EditAction,
  type FaultAction,
  type InitialAppearance,
  type RendererRequestResult,
  type RevealItem,
  type WeaveBridge,
  type WindowAction,
  type WindowState,
} from '../shared/bridge';

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  if (typeof listener !== 'function') return () => undefined;
  const wrapped = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const api: WeaveBridge = {
  initialAppearance:
    (ipcRenderer.sendSync(BRIDGE_CHANNELS.initialWindowState) as InitialAppearance | null) ?? undefined,
  setTheme: (theme) => ipcRenderer.invoke(BRIDGE_CHANNELS.setTheme, theme) as Promise<BridgeResult<void>>,
  windowState: () => ipcRenderer.invoke(BRIDGE_CHANNELS.windowState) as Promise<BridgeResult<WindowState>>,
  windowAction: (action: WindowAction) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.windowAction, action) as Promise<BridgeResult<WindowState>>,
  showWelcome: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.showWelcome) as Promise<BridgeResult<{ windowId: string }>>,
  activateProject: (projectId: string, workflowId?: string) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.activateProject, projectId, workflowId) as Promise<
      BridgeResult<{ windowId: string; created: boolean; focused: boolean }>
    >,
  chooseDirectory: (purpose: DirectoryPurpose, hint?: string) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.chooseDirectory, purpose, hint) as Promise<DirectoryChoice>,
  revealItem: (item: RevealItem) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.revealItem, item) as Promise<BridgeResult<{ revealed: boolean }>>,
  requestQuit: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.requestQuit) as Promise<BridgeResult<{ accepted: boolean }>>,
  onWindowState: (listener: (state: WindowState) => void) =>
    subscribe<WindowState>(BRIDGE_CHANNELS.windowStateChanged, listener),
  onCommand: (listener: (command: BridgeCommand) => void) =>
    subscribe<BridgeCommand>(BRIDGE_CHANNELS.command, listener),
  respond: (requestId: string, result: BridgeResult<RendererRequestResult>) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.respond, requestId, result) as Promise<
      BridgeResult<{ accepted: boolean }>
    >,
  closeProjectWindow: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.closeProjectWindow) as Promise<
      BridgeResult<{ closed: boolean; windowId?: string }>
    >,
  newProject: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.newProject) as Promise<
      BridgeResult<{ accepted: boolean; windowId?: string }>
    >,
  openProjectDialog: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.openProjectDialog) as Promise<
      BridgeResult<{ accepted: boolean; windowId?: string }>
    >,
  cancelOpenProject: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.cancelOpenProject) as Promise<
      BridgeResult<{ accepted: boolean }>
    >,
  appInfo: () => ipcRenderer.invoke(BRIDGE_CHANNELS.appInfo) as Promise<BridgeResult<AppInfo>>,
  copyDiagnosticId: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.copyDiagnosticId) as Promise<
      BridgeResult<{ copied: boolean; diagnosticId: string }>
    >,
  openExternal: (url: string) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.openExternal, url) as Promise<
      BridgeResult<{ opened: boolean }>
    >,
  editAction: (action: EditAction) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.editAction, action) as Promise<
      BridgeResult<{ applied: boolean }>
    >,
  resetZoom: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.resetZoom) as Promise<BridgeResult<{ reset: boolean }>>,
  faultAction: (action: FaultAction) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.faultAction, action) as Promise<
      BridgeResult<{ accepted: boolean }>
    >,
};

contextBridge.exposeInMainWorld(BRIDGE_GLOBAL, api);
