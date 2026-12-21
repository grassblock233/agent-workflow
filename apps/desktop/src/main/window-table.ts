import type { WindowRole, WindowState } from '../shared/bridge';
import type { WindowRoute } from './window-route';

export type WindowRecord = {
  windowId: string;
  role: WindowRole;
  projectId?: string;
  /** Host 核对后的真实目录身份（realpath），用于按实际目录去重。 */
  projectPath?: string;
  /** Host 返回的工程名，用于标题栏、托盘菜单与退出摘要。 */
  projectName?: string;
  /** 窗口内最近一次被主进程接受的路由。 */
  route: WindowRoute;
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
  projectPath?: string;
  projectName?: string;
  route?: WindowRoute;
  webContentsId?: number;
};

/**
 * 主进程的窗口表：至多一个欢迎页由调用方保证，工程窗口登记已核验的工程 ID、
 * 真实目录身份与最近路由；最近聚焦顺序用于重复启动和托盘找回。
 * 记录只保存路由与原生窗口状态，不保存业务编辑状态。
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
      ...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
      ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
      route: input.route ?? { screen: input.role === 'welcome' ? 'welcome' : 'project', projectId: input.projectId ?? '' },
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

  /** 按最近聚焦顺序返回记录（最近在前），用于托盘菜单与窗口找回。 */
  recent(): WindowRecord[] {
    const out: WindowRecord[] = [];
    for (const windowId of this.focusOrder) {
      const record = this.records.get(windowId);
      if (record) out.push(record);
    }
    return out;
  }

  projectWindows(): WindowRecord[] {
    return [...this.records.values()].filter((record) => record.role === 'project');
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

  /** 按真实目录身份查找工程窗口，覆盖同一实际路径的多个别名或工程 ID。 */
  findProjectByPath(realPath: string): WindowRecord | undefined {
    for (const record of this.records.values()) {
      if (record.role === 'project' && record.projectPath === realPath) return record;
    }
    return undefined;
  }

  update(
    windowId: string,
    patch: Partial<Pick<WindowRecord, 'projectId' | 'projectPath' | 'projectName' | 'route'>>,
  ): WindowRecord | undefined {
    const record = this.records.get(windowId);
    if (!record) return undefined;
    if (patch.projectId !== undefined) record.projectId = patch.projectId;
    if (patch.projectPath !== undefined) record.projectPath = patch.projectPath;
    if (patch.projectName !== undefined) record.projectName = patch.projectName;
    if (patch.route !== undefined) record.route = patch.route;
    return record;
  }

  setRoute(windowId: string, route: WindowRoute): WindowRecord | undefined {
    const record = this.records.get(windowId);
    if (record) record.route = route;
    return record;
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

  focused(): WindowRecord | undefined {
    for (const record of this.records.values()) if (record.focused) return record;
    return undefined;
  }

  /** 重复启动时恢复最近聚焦的窗口；没有窗口时返回 undefined，由主进程创建欢迎页。 */
  resolveActivation(): WindowRecord | undefined {
    for (const windowId of this.focusOrder) {
      const record = this.records.get(windowId);
      if (record) return record;
    }
    return undefined;
  }

  static stateOf(record: WindowRecord): Omit<WindowState, 'theme' | 'themeSource' | 'accent'> {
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
