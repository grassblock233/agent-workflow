import { randomUUID } from 'node:crypto';
import type {
  BridgeCommand,
  BridgeResult,
  DirtyTab,
  RendererDirtyTab,
  RendererRequest,
  RendererRequestResult,
  SaveDirtyFailure,
} from '../shared/bridge';
import type { LogFunction } from '../shared/log';

export type DraftWindowInfo = {
  windowId: string;
  role: 'welcome' | 'project';
  projectId?: string;
  projectName?: string;
};

export type DraftCoordinatorOptions = {
  /** 按当前窗口表返回所有仍存活的窗口。 */
  windows: () => readonly DraftWindowInfo[];
  /** 向指定窗口发送命令；窗口不存在或已销毁时返回 false。 */
  send: (windowId: string, command: BridgeCommand) => boolean;
  log?: LogFunction;
  /** 单次草稿查询的默认超时；迁移退出复核时不得把超时当成空结果。 */
  queryTimeoutMs?: number;
  saveTimeoutMs?: number;
  discardTimeoutMs?: number;
};

export type DirtyQueryResult =
  | { ok: true; tabs: DirtyTab[] }
  | { ok: false; code: 'UNCONFIRMED' | 'FAILED' };

export type SaveDirtyResult =
  | { ok: true }
  | {
      ok: false;
      failedWorkflowId?: string;
      failedName?: string;
      code: string;
      message?: string;
    };

type Pending = {
  windowId: string;
  method: RendererRequest['method'];
  resolve: (result: BridgeResult<RendererRequestResult>) => void;
  timer: NodeJS.Timeout;
};

type RequestInput =
  | { method: 'dirty-tabs' }
  | { method: 'save-dirty'; workflowIds?: string[] }
  | { method: 'discard-dirty'; workflowIds?: string[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function validTab(value: unknown, projectId: string | undefined): value is RendererDirtyTab {
  if (!isObject(value)) return false;
  if (typeof value.workflowId !== 'string' || !value.workflowId) return false;
  if (typeof value.name !== 'string') return false;
  if (typeof value.projectId !== 'string' || !value.projectId) return false;
  return projectId === undefined || value.projectId === projectId;
}

function validateResult(
  method: RendererRequest['method'],
  result: unknown,
  projectId: string | undefined,
): BridgeResult<RendererRequestResult> | null {
  if (!isObject(result) || typeof result.ok !== 'boolean') return null;
  if (!result.ok) return { ok: false, code: typeof result.code === 'string' ? result.code : 'REQUEST_FAILED' };
  const value = result.value;
  if (!isObject(value)) return null;
  if (method === 'dirty-tabs') {
    if (!Array.isArray(value.tabs) || !value.tabs.every((tab) => validTab(tab, projectId))) return null;
    return { ok: true, value: { tabs: value.tabs as RendererDirtyTab[] } };
  }
  if (method === 'save-dirty') {
    if (value.saved === true) return { ok: true, value: { saved: true } };
    if (value.saved === false && typeof value.code === 'string') {
      const failure: SaveDirtyFailure = {
        saved: false,
        code: value.code,
        ...(typeof value.failedWorkflowId === 'string' ? { failedWorkflowId: value.failedWorkflowId } : {}),
        ...(typeof value.failedName === 'string' ? { failedName: value.failedName } : {}),
        ...(typeof value.message === 'string' ? { message: value.message } : {}),
      };
      return { ok: true, value: failure };
    }
    return null;
  }
  if (value.discarded === true) return { ok: true, value: { discarded: true } };
  return null;
}

/**
 * 主进程与工程窗口之间的草稿协议。主进程按窗口发受限请求，页面回复同一 requestId；
 * 隐藏窗口同样响应。超时、失联或格式异常一律返回 UNCONFIRMED，不能当作没有草稿。
 * T07 的统一退出流程通过 queryDirtyTabs / saveDirtyTabs / discardDirtyTabs 复用本类。
 */
export class DraftCoordinator {
  private readonly pending = new Map<string, Pending>();
  private readonly queryTimeoutMs: number;
  private readonly saveTimeoutMs: number;
  private readonly discardTimeoutMs: number;

  constructor(private readonly options: DraftCoordinatorOptions) {
    this.queryTimeoutMs = options.queryTimeoutMs ?? 2500;
    this.saveTimeoutMs = options.saveTimeoutMs ?? 30_000;
    this.discardTimeoutMs = options.discardTimeoutMs ?? 5000;
  }

  private request(
    windowId: string,
    projectId: string | undefined,
    request: RequestInput,
    timeoutMs: number,
  ): Promise<BridgeResult<RendererRequestResult>> {
    const id = randomUUID();
    const full: RendererRequest =
      request.method === 'dirty-tabs'
        ? { id, method: 'dirty-tabs' }
        : { id, method: request.method, ...(request.workflowIds ? { workflowIds: request.workflowIds } : {}) };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.options.log?.('WARN', 'drafts.request.timeout', { windowId, method: request.method });
        resolve({ ok: false, code: 'UNCONFIRMED' });
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        windowId,
        method: request.method,
        timer,
        resolve: (raw) => {
          const checked = validateResult(request.method, raw, projectId);
          if (!checked) {
            this.options.log?.('WARN', 'drafts.response.invalid', { windowId, method: request.method });
            resolve({ ok: false, code: 'FAILED' });
            return;
          }
          resolve(checked);
        },
      });
      let sent = false;
      try {
        sent = this.options.send(windowId, { type: 'request', request: full });
      } catch {
        sent = false;
      }
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, code: 'FAILED' });
      }
    });
  }

  /** 页面回复指定请求；只有发起该请求的窗口可以完成它。 */
  resolve(windowId: string, requestId: unknown, result: unknown): boolean {
    if (typeof requestId !== 'string' || !requestId) return false;
    const pending = this.pending.get(requestId);
    if (!pending || pending.windowId !== windowId) return false;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(result as BridgeResult<RendererRequestResult>);
    return true;
  }

  private projectWindows(): DraftWindowInfo[] {
    return this.options.windows().filter((window) => window.role === 'project');
  }

  async queryDirtyTabs(timeoutMs = this.queryTimeoutMs): Promise<DirtyQueryResult> {
    const windows = this.projectWindows();
    if (windows.length === 0) return { ok: true, tabs: [] };
    const responses = await Promise.all(
      windows.map(async (window) => ({
        window,
        response: await this.request(window.windowId, window.projectId, { method: 'dirty-tabs' }, timeoutMs),
      })),
    );
    const tabs: DirtyTab[] = [];
    for (const { window, response } of responses) {
      if (!response.ok) return { ok: false, code: response.code === 'UNCONFIRMED' ? 'UNCONFIRMED' : 'FAILED' };
      if (!('tabs' in response.value)) return { ok: false, code: 'FAILED' };
      for (const tab of response.value.tabs) {
        tabs.push({
          windowId: window.windowId,
          projectId: window.projectId ?? tab.projectId,
          ...(window.projectName ? { projectName: window.projectName } : {}),
          workflowId: tab.workflowId,
          name: tab.name,
        });
      }
    }
    return { ok: true, tabs };
  }

  async saveDirtyTabs(tabs: readonly DirtyTab[], timeoutMs = this.saveTimeoutMs): Promise<SaveDirtyResult> {
    if (tabs.length === 0) return { ok: true };
    const windows = new Map(this.options.windows().map((window) => [window.windowId, window]));
    const groups = new Map<string, DirtyTab[]>();
    for (const tab of tabs) {
      const list = groups.get(tab.windowId) ?? [];
      list.push(tab);
      groups.set(tab.windowId, list);
    }
    for (const [windowId, group] of groups) {
      const window = windows.get(windowId);
      const first = group[0]!;
      if (!window) {
        return {
          ok: false,
          failedWorkflowId: first.workflowId,
          failedName: first.name,
          code: 'WINDOW_GONE',
        };
      }
      const response = await this.request(
        windowId,
        window.projectId,
        { method: 'save-dirty', workflowIds: group.map((tab) => tab.workflowId) },
        timeoutMs,
      );
      if (!response.ok) {
        return {
          ok: false,
          failedWorkflowId: first.workflowId,
          failedName: first.name,
          code: response.code === 'UNCONFIRMED' ? 'UNCONFIRMED' : 'FAILED',
        };
      }
      const value = response.value;
      if ('saved' in value && value.saved === true) continue;
      if ('saved' in value && value.saved === false) {
        return {
          ok: false,
          ...(value.failedWorkflowId ? { failedWorkflowId: value.failedWorkflowId } : {}),
          ...(value.failedName ? { failedName: value.failedName } : {}),
          code: value.code,
          ...(value.message ? { message: value.message } : {}),
        };
      }
      return {
        ok: false,
        failedWorkflowId: first.workflowId,
        failedName: first.name,
        code: 'FAILED',
      };
    }
    return { ok: true };
  }

  async discardDirtyTabs(tabs: readonly DirtyTab[], timeoutMs = this.discardTimeoutMs): Promise<void> {
    const groups = new Map<string, DirtyTab[]>();
    for (const tab of tabs) {
      const list = groups.get(tab.windowId) ?? [];
      list.push(tab);
      groups.set(tab.windowId, list);
    }
    await Promise.all(
      [...groups].map(async ([windowId, group]) => {
        const response = await this.request(
          windowId,
          undefined,
          { method: 'discard-dirty', workflowIds: group.map((tab) => tab.workflowId) },
          timeoutMs,
        );
        if (!response.ok) {
          this.options.log?.('WARN', 'drafts.discard.failed', { windowId, code: response.code });
        }
      }),
    );
  }

  /** 主进程停止或窗口销毁时清空在途请求，避免残留定时器与悬挂 Promise。 */
  disposeWindow(windowId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.windowId !== windowId) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: 'WINDOW_GONE' });
    }
  }

  dispose(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: 'UNCONFIRMED' });
    }
    this.pending.clear();
  }
}
