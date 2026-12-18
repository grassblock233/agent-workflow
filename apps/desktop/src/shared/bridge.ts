/**
 * 预加载桥接契约。类型由主进程、预加载脚本和渲染页面共用。
 * 页面只能看到这里声明的方法，不接触 ipcRenderer、Node 或通用 IPC 通道。
 */

export const BRIDGE_CHANNELS = {
  windowState: 'weave:window-state',
  windowAction: 'weave:window-action',
  showWelcome: 'weave:show-welcome',
  activateProject: 'weave:activate-project',
  chooseDirectory: 'weave:choose-directory',
  revealItem: 'weave:reveal-item',
  requestQuit: 'weave:request-quit',
  faultAction: 'weave:fault-action',
  windowStateChanged: 'weave:window-state-changed',
  command: 'weave:command',
} as const;

export const WINDOW_ACTIONS = ['minimize', 'toggleMaximize', 'requestClose'] as const;
export const DIRECTORY_PURPOSES = ['create-project', 'open-project', 'move-project'] as const;
export const REVEAL_KINDS = ['project', 'run', 'delivery', 'log'] as const;
export const FAULT_ACTIONS = ['retry', 'quit', 'showLogs'] as const;

export type WindowRole = 'welcome' | 'project';
export type WindowAction = (typeof WINDOW_ACTIONS)[number];
export type DirectoryPurpose = (typeof DIRECTORY_PURPOSES)[number];
export type RevealKind = (typeof REVEAL_KINDS)[number];
export type FaultAction = (typeof FAULT_ACTIONS)[number];

export type BridgeResult<T> = { ok: true; value: T } | { ok: false; code: string };

export type WindowState = {
  windowId: string;
  role: WindowRole;
  projectId?: string;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  fullScreen: boolean;
};

export type DirectoryChoice =
  | { status: 'selected'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; code: string };

export type RevealItem = {
  kind: RevealKind;
  projectId?: string;
  runId?: string;
  artifactId?: string;
};

/** 主进程主动发给页面的类型化命令。T05/T06/T07 在此基础上扩展。 */
export type BridgeCommand =
  | { type: 'navigate'; route: 'welcome' | 'project'; projectId?: string; workflowId?: string }
  | { type: 'focus-run'; projectId: string; runId: string }
  | { type: 'open-pending'; projectId: string; runId: string; interactionId?: string };

export type WeaveBridge = {
  windowState(): Promise<BridgeResult<WindowState>>;
  windowAction(action: WindowAction): Promise<BridgeResult<WindowState>>;
  showWelcome(): Promise<BridgeResult<{ windowId: string }>>;
  activateProject(
    projectId: string,
    workflowId?: string,
  ): Promise<BridgeResult<{ windowId: string; created: boolean }>>;
  chooseDirectory(purpose: DirectoryPurpose, hint?: string): Promise<DirectoryChoice>;
  revealItem(item: RevealItem): Promise<BridgeResult<{ revealed: boolean }>>;
  requestQuit(): Promise<BridgeResult<{ accepted: boolean }>>;
  onWindowState(listener: (state: WindowState) => void): () => void;
  onCommand(listener: (command: BridgeCommand) => void): () => void;
  /**
   * 仅故障页使用的内部动作，用于重试 Host、打开日志目录或退出。
   * 正常页面不依赖它，T05 接入真实业务页后可移除或保留为启动诊断入口。
   */
  faultAction(action: FaultAction): Promise<BridgeResult<{ accepted: boolean }>>;
};

export const BRIDGE_GLOBAL = 'weave';
