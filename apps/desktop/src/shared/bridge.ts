/**
 * 预加载桥接契约。类型由主进程、预加载脚本和渲染页面共用。
 * 页面只能看到这里声明的方法，不接触 ipcRenderer、Node 或通用 IPC 通道。
 */

export const BRIDGE_CHANNELS = {
  setTheme: 'weave:set-theme',
  windowState: 'weave:window-state',
  initialWindowState: 'weave:initial-window-state',
  windowAction: 'weave:window-action',
  showWelcome: 'weave:show-welcome',
  activateProject: 'weave:activate-project',
  chooseDirectory: 'weave:choose-directory',
  revealItem: 'weave:reveal-item',
  requestQuit: 'weave:request-quit',
  faultAction: 'weave:fault-action',
  windowStateChanged: 'weave:window-state-changed',
  command: 'weave:command',
  respond: 'weave:respond',
  closeProjectWindow: 'weave:close-project-window',
  newProject: 'weave:new-project',
  openProjectDialog: 'weave:open-project-dialog',
  cancelOpenProject: 'weave:cancel-open-project',
  appInfo: 'weave:app-info',
  copyDiagnosticId: 'weave:copy-diagnostic-id',
  openExternal: 'weave:open-external',
  editAction: 'weave:edit-action',
  resetZoom: 'weave:reset-zoom',
} as const;

export const WINDOW_ACTIONS = ['minimize', 'toggleMaximize', 'requestClose'] as const;
export const DIRECTORY_PURPOSES = ['create-project', 'open-project', 'move-project'] as const;
export const REVEAL_KINDS = ['project', 'run', 'log'] as const;
export const FAULT_ACTIONS = ['retry', 'quit', 'showLogs'] as const;
export const EDIT_ACTIONS = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'] as const;

/** 标题栏菜单与原生按键加速共用的应用级动作名。 */
export const MENU_ACTIONS = [
  'new-project',
  'open-project',
  'recent',
  'save',
  'close-project',
  'quit',
  'undo',
  'redo',
  'cut',
  'copy',
  'paste',
  'select-all',
  'show-welcome',
  'toggle-sidebar',
  'toggle-bottom',
  'reset-zoom',
  'about',
  'open-logs',
  'copy-diagnostic',
  'close-tab',
] as const;

export const RENDERER_REQUEST_METHODS = ['dirty-tabs', 'save-dirty', 'discard-dirty'] as const;

export type WindowRole = 'welcome' | 'project';
export type WindowAction = (typeof WINDOW_ACTIONS)[number];
export type DirectoryPurpose = (typeof DIRECTORY_PURPOSES)[number];
export type RevealKind = (typeof REVEAL_KINDS)[number];
export type FaultAction = (typeof FAULT_ACTIONS)[number];
export type EditAction = (typeof EDIT_ACTIONS)[number];
export type MenuAction = (typeof MENU_ACTIONS)[number];

export type BridgeResult<T> = { ok: true; value: T } | { ok: false; code: string };

export type WindowState = {
  windowId: string;
  role: WindowRole;
  projectId?: string;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  fullScreen: boolean;
  /** 主进程当前生效的配色；系统配色变化时随窗口状态一起推送。 */
  theme: 'light' | 'dark';
  themeSource: 'system' | 'light' | 'dark';
  accent: 'gray' | 'green' | 'blue' | 'purple';
};

/** 加载前脚本读取的首屏外观；与窗口状态同源，只包含配色字段。 */
export type InitialAppearance = Pick<WindowState, 'theme' | 'themeSource' | 'accent'>;

export type DirectoryChoice =
  | { status: 'selected'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; code: string };

export type RevealItem = {
  kind: RevealKind;
  projectId?: string;
  runId?: string;
};

export type AppInfo = {
  name: string;
  version: string;
  platform: string;
  arch: string;
  electronVersion: string;
  logDirectory: string;
  diagnosticId: string;
};

export type DownloadState = 'started' | 'progress' | 'completed' | 'cancelled' | 'failed';

/** 下载进度与结果只发送给发起下载的窗口。 */
export type DownloadEvent = {
  id: string;
  filename: string;
  state: DownloadState;
  receivedBytes: number;
  totalBytes: number;
  savePath?: string;
  reason?: string;
};

/** 页面在关闭/退出前查询、保存或放弃的未保存标签。 */
export type RendererDirtyTab = { projectId: string; workflowId: string; name: string };

export type SaveDirtyFailure = {
  saved: false;
  failedWorkflowId?: string;
  failedName?: string;
  code: string;
  message?: string;
};

/** 主进程按窗口发起的受限请求；页面用 `respond` 回复同一 requestId。 */
export type RendererRequest =
  | { id: string; method: 'dirty-tabs' }
  | { id: string; method: 'save-dirty'; workflowIds?: string[] }
  | { id: string; method: 'discard-dirty'; workflowIds?: string[] };

export type RendererRequestResult =
  | { tabs: RendererDirtyTab[] }
  | { saved: true }
  | SaveDirtyFailure
  | { discarded: true };

/** 主进程聚合后的脏标签，供统一退出流程跨窗口使用。 */
export type DirtyTab = RendererDirtyTab & { windowId: string; projectName?: string };

/** 主进程主动发给页面的类型化命令。 */
export type BridgeCommand =
  | { type: 'navigate'; route: 'welcome' | 'project'; projectId?: string; workflowId?: string }
  | { type: 'focus-run'; projectId: string; runId: string }
  | { type: 'open-pending'; projectId: string; runId: string; interactionId?: string }
  | { type: 'menu'; action: MenuAction }
  | { type: 'request'; request: RendererRequest }
  | { type: 'download'; download: DownloadEvent };

export type ActivateProjectResult = {
  windowId: string;
  created: boolean;
  focused: boolean;
  reason?: 'already-open' | 'moved';
};

export type WeaveBridge = {
  /** 预加载阶段同步取得，供外置启动脚本在首帧前应用主题。 */
  initialAppearance?: InitialAppearance;
  setTheme(value: WindowState['themeSource'] | WindowState['accent']): Promise<BridgeResult<void>>;
  windowState(): Promise<BridgeResult<WindowState>>;
  windowAction(action: WindowAction): Promise<BridgeResult<WindowState>>;
  showWelcome(): Promise<BridgeResult<{ windowId: string }>>;
  activateProject(
    projectId: string,
    workflowId?: string,
  ): Promise<BridgeResult<ActivateProjectResult>>;
  chooseDirectory(purpose: DirectoryPurpose, hint?: string): Promise<DirectoryChoice>;
  revealItem(item: RevealItem): Promise<BridgeResult<{ revealed: boolean }>>;
  requestQuit(): Promise<BridgeResult<{ accepted: boolean }>>;
  onWindowState(listener: (state: WindowState) => void): () => void;
  onCommand(listener: (command: BridgeCommand) => void): () => void;
  /** 回复主进程发来的受限请求（草稿查询、保存、放弃）。 */
  respond(requestId: string, result: BridgeResult<RendererRequestResult>): Promise<BridgeResult<{ accepted: boolean }>>;
  /** 工程窗口完成草稿处理并释放编辑引用后，请求主进程销毁窗口并显示欢迎页。 */
  closeProjectWindow(): Promise<BridgeResult<{ closed: boolean; windowId?: string }>>;
  /** 调出欢迎页并开始新建工程（原生目录选择在欢迎页完成）。 */
  newProject(): Promise<BridgeResult<{ accepted: boolean; windowId?: string }>>;
  /** 调出欢迎页并开始打开工程；取消后焦点回到发起窗口。 */
  openProjectDialog(): Promise<BridgeResult<{ accepted: boolean; windowId?: string }>>;
  /** 打开工程流程取消或失败后，把焦点还给发起窗口。 */
  cancelOpenProject(): Promise<BridgeResult<{ accepted: boolean }>>;
  appInfo(): Promise<BridgeResult<AppInfo>>;
  copyDiagnosticId(): Promise<BridgeResult<{ copied: boolean; diagnosticId: string }>>;
  openExternal(url: string): Promise<BridgeResult<{ opened: boolean }>>;
  editAction(action: EditAction): Promise<BridgeResult<{ applied: boolean }>>;
  resetZoom(): Promise<BridgeResult<{ reset: boolean }>>;
  /**
   * 仅故障页使用的内部动作，用于重试 Host、打开日志目录或退出。
   * 正常页面不依赖它，作为启动诊断入口保留。
   */
  faultAction(action: FaultAction): Promise<BridgeResult<{ accepted: boolean }>>;
};

export const BRIDGE_GLOBAL = 'weave';
