/**
 * 浏览器工作台对桌面桥接的结构化视图。Web 端不依赖 Electron；这些类型只在
 * `window.weave` 存在时使用，字段与 apps/desktop/src/shared/bridge.ts 保持同形。
 */

export const DESKTOP_MENU_ACTIONS = [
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

export type DesktopMenuAction = (typeof DESKTOP_MENU_ACTIONS)[number];

export type DesktopWindowRole = 'welcome' | 'project';
export type DesktopWindowAction = 'minimize' | 'toggleMaximize' | 'requestClose';
export type DesktopDirectoryPurpose = 'create-project' | 'open-project' | 'move-project';
export type DesktopRevealKind = 'project' | 'run' | 'delivery' | 'log';
export type DesktopEditAction = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';

export type DesktopResult<T> = { ok: true; value: T } | { ok: false; code: string };

export type DesktopWindowState = {
  windowId: string;
  role: DesktopWindowRole;
  projectId?: string;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  fullScreen: boolean;
  theme: 'light' | 'dark';
  themeSource: 'system' | 'light' | 'dark';
};

export type DesktopDirectoryChoice =
  | { status: 'selected'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; code: string };

export type DesktopRevealItem = {
  kind: DesktopRevealKind;
  projectId?: string;
  runId?: string;
  artifactId?: string;
};

export type DesktopDirtyTab = { projectId: string; workflowId: string; name: string };

export type DesktopSaveFailure = {
  saved: false;
  failedWorkflowId?: string;
  failedName?: string;
  code: string;
  message?: string;
};

export type DesktopRendererRequest =
  | { id: string; method: 'dirty-tabs' }
  | { id: string; method: 'save-dirty'; workflowIds?: string[] }
  | { id: string; method: 'discard-dirty'; workflowIds?: string[] };

export type DesktopRequestResult =
  | { tabs: DesktopDirtyTab[] }
  | { saved: true }
  | DesktopSaveFailure
  | { discarded: true };

export type DesktopDownloadState = 'started' | 'progress' | 'completed' | 'cancelled' | 'failed';

export type DesktopDownload = {
  id: string;
  filename: string;
  state: DesktopDownloadState;
  receivedBytes: number;
  totalBytes: number;
  savePath?: string;
  reason?: string;
};

export type DesktopCommand =
  | { type: 'navigate'; route: 'welcome' | 'project'; projectId?: string; workflowId?: string }
  | { type: 'focus-run'; projectId: string; runId: string }
  | { type: 'open-pending'; projectId: string; runId: string; interactionId?: string }
  | { type: 'menu'; action: DesktopMenuAction }
  | { type: 'request'; request: DesktopRendererRequest }
  | { type: 'download'; download: DesktopDownload };

export type DesktopAppInfo = {
  name: string;
  version: string;
  platform: string;
  arch: string;
  electronVersion: string;
  logDirectory: string;
  diagnosticId: string;
};

export type DesktopBridge = {
  setTheme(theme: DesktopWindowState['themeSource']): Promise<DesktopResult<void>>;
  windowState(): Promise<DesktopResult<DesktopWindowState>>;
  windowAction(action: DesktopWindowAction): Promise<DesktopResult<DesktopWindowState>>;
  showWelcome(): Promise<DesktopResult<{ windowId: string }>>;
  activateProject(
    projectId: string,
    workflowId?: string,
  ): Promise<DesktopResult<{ windowId: string; created: boolean; focused: boolean; reason?: string }>>;
  chooseDirectory(purpose: DesktopDirectoryPurpose, hint?: string): Promise<DesktopDirectoryChoice>;
  revealItem(item: DesktopRevealItem): Promise<DesktopResult<{ revealed: boolean }>>;
  requestQuit(): Promise<DesktopResult<{ accepted: boolean }>>;
  onWindowState(listener: (state: DesktopWindowState) => void): () => void;
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  respond(
    requestId: string,
    result: DesktopResult<DesktopRequestResult>,
  ): Promise<DesktopResult<{ accepted: boolean }>>;
  closeProjectWindow(): Promise<DesktopResult<{ closed: boolean; windowId?: string }>>;
  newProject(): Promise<DesktopResult<{ accepted: boolean; windowId?: string }>>;
  openProjectDialog(): Promise<DesktopResult<{ accepted: boolean; windowId?: string }>>;
  cancelOpenProject(): Promise<DesktopResult<{ accepted: boolean }>>;
  appInfo(): Promise<DesktopResult<DesktopAppInfo>>;
  copyDiagnosticId(): Promise<DesktopResult<{ copied: boolean; diagnosticId: string }>>;
  openExternal(url: string): Promise<DesktopResult<{ opened: boolean }>>;
  editAction(action: DesktopEditAction): Promise<DesktopResult<{ applied: boolean }>>;
  resetZoom(): Promise<DesktopResult<{ reset: boolean }>>;
};

/** 仅在 Electron 预加载注入 `window.weave` 时返回桌面桥接。 */
export function desktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const candidate = (window as unknown as { weave?: Partial<DesktopBridge> }).weave;
  if (!candidate || typeof candidate !== 'object') return undefined;
  if (typeof candidate.activateProject !== 'function' || typeof candidate.onCommand !== 'function')
    return undefined;
  return candidate as DesktopBridge;
}

export function isDesktop(): boolean {
  return desktopBridge() !== undefined;
}

const revealErrorText: Record<string, string> = {
  INVALID_ARGUMENT: '定位参数不完整，未打开文件管理器。',
  REVEAL_FORBIDDEN: '只能定位当前工程内的文件。',
  REVEAL_NOT_LOCAL: '该交付项还没有本机文件，请先下载后再定位。',
  REVEAL_NOT_FOUND: '没有找到已生成或已确认的本机文件。',
  REVEAL_FAILED: '无法在文件管理器中显示，请稍后重试。',
  HOST_UNAVAILABLE: '桌面服务暂时不可用，请稍后重试。',
  UNTRUSTED_SENDER: '当前页面无权打开本机位置。',
};

export function revealError(code: string | undefined): string {
  return (code && revealErrorText[code]) || '无法在文件管理器中显示，请稍后重试。';
}

export type DesktopRevealOutcome = { ok: true } | { ok: false; code: string; message: string };

export async function revealDesktopItem(item: DesktopRevealItem): Promise<DesktopRevealOutcome> {
  const bridge = desktopBridge();
  if (!bridge) return { ok: false, code: 'UNAVAILABLE', message: '当前不是桌面版，无法打开本机文件管理器。' };
  try {
    const result = await bridge.revealItem(item);
    if (result.ok) return { ok: true };
    return { ok: false, code: result.code, message: revealError(result.code) };
  } catch {
    return { ok: false, code: 'REVEAL_FAILED', message: revealError('REVEAL_FAILED') };
  }
}

export async function revealDesktopProject(projectId: string): Promise<DesktopRevealOutcome> {
  return revealDesktopItem({ kind: 'project', projectId });
}

export async function revealDesktopArtifact(
  projectId: string,
  artifactId: string,
): Promise<DesktopRevealOutcome> {
  return revealDesktopItem({ kind: 'delivery', projectId, artifactId });
}

export async function revealDesktopRun(projectId: string, runId: string): Promise<DesktopRevealOutcome> {
  return revealDesktopItem({ kind: 'run', projectId, runId });
}

export type DesktopDirectoryPick =
  | { status: 'selected'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; code: string }
  | { status: 'unavailable' };

/**
 * 桌面原生目录选择。取消原样返回，不触发任何 API；桥接缺失或调用异常时返回
 * unavailable/failed，由调用方回退页面内目录选择并明确提示当前选择方式。
 */
export async function pickDesktopDirectory(
  purpose: DesktopDirectoryPurpose,
  hint?: string,
  bridge: DesktopBridge | undefined = desktopBridge(),
): Promise<DesktopDirectoryPick> {
  if (!bridge || typeof bridge.chooseDirectory !== 'function') return { status: 'unavailable' };
  try {
    const result = await bridge.chooseDirectory(purpose, hint);
    if (result.status === 'selected' || result.status === 'cancelled') return result;
    return { status: 'failed', code: result.code || 'DIALOG_FAILED' };
  } catch {
    return { status: 'failed', code: 'DIALOG_FAILED' };
  }
}
