import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  BRIDGE_CHANNELS,
  BRIDGE_GLOBAL,
  type BridgeCommand,
  type BridgeResult,
  type DirectoryChoice,
  type DirectoryPurpose,
  type FaultAction,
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
  windowState: () => ipcRenderer.invoke(BRIDGE_CHANNELS.windowState) as Promise<BridgeResult<WindowState>>,
  windowAction: (action: WindowAction) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.windowAction, action) as Promise<BridgeResult<WindowState>>,
  showWelcome: () =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.showWelcome) as Promise<BridgeResult<{ windowId: string }>>,
  activateProject: (projectId: string, workflowId?: string) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.activateProject, projectId, workflowId) as Promise<
      BridgeResult<{ windowId: string; created: boolean }>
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
  faultAction: (action: FaultAction) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.faultAction, action) as Promise<
      BridgeResult<{ accepted: boolean }>
    >,
};

contextBridge.exposeInMainWorld(BRIDGE_GLOBAL, api);
