import type { WindowRole, WindowState } from '../shared/bridge';

export type WindowRecord = {
  windowId: string;
  role: WindowRole;
  projectId?: string;
  webContentsId?: number;
  createdAt: number;
  focusedAt: number;
  focused: boolean;
  minimized: boolean;
  maximized: boolean;
  fullScreen: boolean;
};

export type WindowInput = {
  role: WindowRole;
  projectId?: string;
  webContentsId?: number;
};

/**
 * 主进程的窗口表骨架：至多一个欢迎页由调用方保证，工程窗口按已核验的工程 ID 查找；
 * 最近聚焦顺序用于重复启动和托盘找回。记录只保存路由与原生窗口状态，不保存业务编辑状态。
 */
export class WindowTable {
  private readonly records = new Map<string, WindowRecord>();
  private readonly focusOrder: string[] = [];
  private nextId = 1;

  constructor(private readonly now: () => number = Date.now) {}

  add(input: WindowInput): WindowRecord {
    const windowId = `window-${this.nextId++}`;
    const time = this.now();
    const record: WindowRecord = {
      windowId,
      role: input.role,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.webContentsId !== undefined ? { webContentsId: input.webContentsId } : {}),
      createdAt: time,
      focusedAt: time,
      focused: false,
      minimized: false,
      maximized: false,
      fullScreen: false,
    };
    this.records.set(windowId, record);
    this.focusOrder.unshift(windowId);
    return record;
  }

  attachWebContents(windowId: string, webContentsId: number): WindowRecord | undefined {
    const record = this.records.get(windowId);
    if (record) record.webContentsId = webContentsId;
    return record;
  }

  remove(windowId: string): WindowRecord | undefined {
    const record = this.records.get(windowId);
    if (!record) return undefined;
    this.records.delete(windowId);
    const index = this.focusOrder.indexOf(windowId);
    if (index >= 0) this.focusOrder.splice(index, 1);
    return record;
  }

  get(windowId: string): WindowRecord | undefined {
    return this.records.get(windowId);
  }

  byWebContents(webContentsId: number): WindowRecord | undefined {
    for (const record of this.records.values()) {
      if (record.webContentsId === webContentsId) return record;
    }
    return undefined;
  }

  list(): WindowRecord[] {
    return [...this.records.values()];
  }

  welcome(): WindowRecord | undefined {
    for (const record of this.records.values()) if (record.role === 'welcome') return record;
    return undefined;
  }

  findProject(projectId: string): WindowRecord | undefined {
    for (const record of this.records.values()) {
      if (record.role === 'project' && record.projectId === projectId) return record;
    }
    return undefined;
  }

  focus(windowId: string): WindowRecord | undefined {
    const record = this.records.get(windowId);
    if (!record) return undefined;
    for (const other of this.records.values()) other.focused = false;
    record.focused = true;
    record.focusedAt = this.now();
    const index = this.focusOrder.indexOf(windowId);
    if (index >= 0) this.focusOrder.splice(index, 1);
    this.focusOrder.unshift(windowId);
    return record;
  }

  blur(windowId: string): void {
    const record = this.records.get(windowId);
    if (record) record.focused = false;
  }

  setState(
    windowId: string,
    patch: Partial<Pick<WindowRecord, 'minimized' | 'maximized' | 'fullScreen'>>,
  ): WindowRecord | undefined {
    const record = this.records.get(windowId);
    if (!record) return undefined;
    if (patch.minimized !== undefined) record.minimized = patch.minimized;
    if (patch.maximized !== undefined) record.maximized = patch.maximized;
    if (patch.fullScreen !== undefined) record.fullScreen = patch.fullScreen;
    return record;
  }

  /** 重复启动时恢复最近聚焦的窗口；没有窗口时返回 undefined，由主进程创建欢迎页。 */
  resolveActivation(): WindowRecord | undefined {
    for (const windowId of this.focusOrder) {
      const record = this.records.get(windowId);
      if (record) return record;
    }
    return undefined;
  }

  static stateOf(record: WindowRecord): WindowState {
    return {
      windowId: record.windowId,
      role: record.role,
      ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
      focused: record.focused,
      minimized: record.minimized,
      maximized: record.maximized,
      fullScreen: record.fullScreen,
    };
  }
}
