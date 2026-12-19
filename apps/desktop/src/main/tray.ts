import { execFile } from 'node:child_process';

/** Linux 桌面托盘（StatusNotifier）探测与窗口隐藏控制。模块不导入 Electron，便于注入测试。 */

export const TRAY_WATCHER_SERVICE = 'org.kde.StatusNotifierWatcher';
export const TRAY_WATCHER_PATH = '/StatusNotifierWatcher';
export const TRAY_WATCHER_INTERFACE = 'org.kde.StatusNotifierWatcher';
const DBUS_SERVICE = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const DBUS_INTERFACE = 'org.freedesktop.DBus';
export const DEFAULT_TRAY_QUERY_TIMEOUT_MS = 1_500;

export type TrayQueryFailure = 'TOOL_MISSING' | 'NO_BUS' | 'TIMEOUT' | 'QUERY_FAILED';

export class TrayQueryError extends Error {
  constructor(readonly failure: TrayQueryFailure, message?: string) {
    super(message ?? failure);
    this.name = 'TrayQueryError';
  }
}

export type TrayAvailabilityReason =
  | 'unsupported-platform'
  | 'tool-missing'
  | 'no-bus'
  | 'timeout'
  | 'query-failed'
  | 'host-missing'
  | 'indicator-missing'
  | 'indicator-unregistered';

export type TrayAvailability =
  | { available: true; hostRegistered: true; indicatorRegistered: true }
  | { available: false; reason: TrayAvailabilityReason };

export type TrayBusQuery = (
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<unknown>;

export type TrayAvailabilityOptions = {
  platform?: NodeJS.Platform;
  pid?: number;
  timeoutMs?: number;
  /** 默认执行 `busctl --user --json=short`；测试可注入假会话总线。 */
  query?: TrayBusQuery;
};

/** busctl 子进程只继承会话总线与区域所需变量，不读取供应商密钥或应用配置。 */
export const BUSCTL_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY',
  'WAYLAND_DISPLAY',
] as const;

export function buildBusctlEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of BUSCTL_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

function runExecFile(
  command: string,
  args: readonly string[],
  options: { timeout: number; env: Record<string, string> },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        timeout: options.timeout,
        env: options.env,
        encoding: 'utf8',
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? '') });
      },
    );
  });
}

function failureOfError(error: unknown): TrayQueryFailure {
  if (error instanceof TrayQueryError) return error.failure;
  const record = error as
    | {
        code?: unknown;
        killed?: unknown;
        signal?: unknown;
        stderr?: unknown;
        message?: unknown;
      }
    | null;
  const code = typeof record?.code === 'string' ? record.code : '';
  if (code === 'ENOENT') return 'TOOL_MISSING';
  if (record?.killed === true || code === 'ETIMEDOUT' || record?.signal === 'SIGTERM')
    return 'TIMEOUT';
  const detail = [record?.stderr, record?.message]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  if (
    /Failed to connect to bus|No medium found|Connection refused|DBUS_SESSION_BUS_ADDRESS|No such file or directory/i.test(
      detail,
    )
  )
    return 'NO_BUS';
  return 'QUERY_FAILED';
}

function reasonOfQueryFailure(error: unknown): TrayAvailabilityReason {
  return {
    TOOL_MISSING: 'tool-missing',
    NO_BUS: 'no-bus',
    TIMEOUT: 'timeout',
    QUERY_FAILED: 'query-failed',
  }[failureOfError(error)] as TrayAvailabilityReason;
}

/** 默认的状态通知查询：执行 busctl 并解开 `{type, data}`，失败归为稳定原因。 */
export function createBusctlQuery(
  options: {
    executable?: string;
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  } = {},
): TrayBusQuery {
  const executable = options.executable ?? 'busctl';
  const env = buildBusctlEnv(options.env ?? process.env);
  return async (args, { timeoutMs }) => {
    let stdout: string;
    try {
      ({ stdout } = await runExecFile(
        executable,
        ['--user', '--json=short', ...args],
        { timeout: timeoutMs, env },
      ));
    } catch (error) {
      throw new TrayQueryError(failureOfError(error));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new TrayQueryError('QUERY_FAILED');
    }
    if (parsed && typeof parsed === 'object' && 'data' in parsed)
      return (parsed as { data?: unknown }).data;
    return undefined;
  };
}

/** AppIndicator 以 `@` 分隔唯一总线名与对象路径，KDE 等实现使用 `/`。 */
export function indicatorServiceOf(item: string): string | undefined {
  if (typeof item !== 'string') return undefined;
  const service = item.split(/[@/]/u)[0];
  return service ? service : undefined;
}

/**
 * 只有同时满足以下条件才判定托盘可用：
 * 1. 用户会话总线提供 StatusNotifierWatcher，并登记了托盘宿主；
 * 2. 已登记指示器中有一项属于当前进程 PID。
 * 查询超时、无总线、busctl 缺失、空回复或归属不符都返回不可用，由关闭流程退化为最小化。
 */
export async function detectTrayAvailability(
  options: TrayAvailabilityOptions = {},
): Promise<TrayAvailability> {
  if ((options.platform ?? process.platform) !== 'linux')
    return { available: false, reason: 'unsupported-platform' };
  const pid = options.pid ?? process.pid;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TRAY_QUERY_TIMEOUT_MS;
  const query = options.query ?? createBusctlQuery();
  const inspect = async (): Promise<TrayAvailability> => {
    try {
      const property = (name: string) =>
        query(
          [
            'get-property',
            TRAY_WATCHER_SERVICE,
            TRAY_WATCHER_PATH,
            TRAY_WATCHER_INTERFACE,
            name,
          ],
          { timeoutMs },
        );
      const [host, items] = await Promise.all([
        property('IsStatusNotifierHostRegistered'),
        property('RegisteredStatusNotifierItems'),
      ]);
      if (host !== true) return { available: false, reason: 'host-missing' };
      if (!Array.isArray(items)) return { available: false, reason: 'indicator-missing' };
      const candidates = items
        .map((item) => (typeof item === 'string' ? indicatorServiceOf(item) : undefined))
        .filter((service): service is string => !!service);
      if (!candidates.length) return { available: false, reason: 'indicator-unregistered' };
      let failed = false;
      const matches = await Promise.all(
        candidates.map(async (service) => {
          try {
            const answer = await query(
              [
                'call',
                DBUS_SERVICE,
                DBUS_PATH,
                DBUS_INTERFACE,
                'GetConnectionUnixProcessID',
                's',
                service,
              ],
              { timeoutMs },
            );
            const remote = Array.isArray(answer) ? answer[0] : answer;
            return remote === pid;
          } catch {
            failed = true;
            return false;
          }
        }),
      );
      if (matches.some(Boolean))
        return { available: true, hostRegistered: true, indicatorRegistered: true };
      return { available: false, reason: failed ? 'query-failed' : 'indicator-unregistered' };
    } catch (error) {
      return { available: false, reason: reasonOfQueryFailure(error) };
    }
  };
  // 总时限：即使注入的查询不遵守单次超时或一直不返回，检测也必须给出结论。
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<TrayAvailability>((resolve) => {
    timer = setTimeout(() => resolve({ available: false, reason: 'timeout' }), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([inspect(), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type TrayWindowInfo = {
  windowId: string;
  role: 'welcome' | 'project' | string;
  projectId?: string;
  projectName?: string;
  title?: string;
};

/** 窗口访问器由主进程提供；窗口顺序为最近聚焦在前。 */
export type TrayWindowAccessor = {
  list(): TrayWindowInfo[];
  hide(windowId: string): void;
  minimize(windowId: string): void;
  focus(windowId: string): boolean;
  showWelcome(): void;
};

export type TrayMenuItem = {
  label?: string;
  type?: 'normal' | 'separator' | 'submenu';
  enabled?: boolean;
  click?: () => void;
  submenu?: TrayMenuItem[];
};

/** Electron Tray / Menu 的最小可注入表面。 */
export type TrayPort = {
  setToolTip(text: string): void;
  setMenu(items: TrayMenuItem[]): void;
  onClick(listener: () => void): void;
  onDoubleClick(listener: () => void): void;
  destroy(): void;
};

export type TrayCloseAction = 'hide' | 'minimize' | 'allow';

export type TrayControllerUnavailableReason = TrayAvailabilityReason | 'tray-create-failed';

export type TrayTimer = {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export type TrayControllerOptions = {
  /** 创建托盘对象；抛错或返回 null 视为不可用。Electron 适配见 tray-electron.ts。 */
  createTray: () => TrayPort | null;
  windows: TrayWindowAccessor;
  /** 托盘“退出”动作；应进入统一退出协调，而不是直接结束进程。 */
  requestQuit: () => void;
  detect?: () => Promise<TrayAvailability>;
  appName?: string;
  /** 启动时等待指示器登记的总时限；0 表示只检测一次。 */
  verifyTimeoutMs?: number;
  verifyIntervalMs?: number;
  /** 隐藏期间复查托盘是否仍存在的间隔；0 表示只由 checkTrayHealth 手动触发。 */
  monitorIntervalMs?: number;
  timer?: TrayTimer;
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
};

export type TrayController = {
  /** 创建托盘并验证宿主与本进程指示器；不可用时返回 false，关闭流程应最小化。 */
  start(): Promise<boolean>;
  isAvailable(): boolean;
  unavailableReason(): TrayControllerUnavailableReason | undefined;
  /**
   * 处理窗口关闭请求：有托盘时隐藏窗口，无托盘或未验证时最小化。
   * 返回 hide/minimize 时调用方必须阻止默认关闭，返回 allow 时按正常关闭处理。
   */
  handleWindowClose(windowId: string): TrayCloseAction;
  handleWindowHidden(windowId: string): void;
  handleWindowShown(windowId: string): void;
  handleWindowDestroyed(windowId: string): void;
  /** 托盘宿主消失或指示器失联：标记不可用、销毁托盘，并恢复一个最近隐藏窗口到任务栏。 */
  handleTrayLost(reason?: TrayControllerUnavailableReason): string | undefined;
  checkTrayHealth(): Promise<boolean>;
  restoreMostRecent(): string | undefined;
  focusProjectWindow(projectId: string): boolean;
  /** 更新待处理数量；系统拒绝通知时托盘仍显示数量。 */
  setPendingCount(count: number): void;
  refresh(): void;
  destroy(): void;
};

const DEFAULT_TIMER: TrayTimer = {
  setInterval(fn, ms) {
    const handle = setInterval(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TRAY_MENU = {
  open: '打开织序',
  projects: '按工程选择窗口',
  noProjects: '暂无打开的工程',
  welcome: '显示欢迎页',
  quit: '退出织序',
} as const;

export function createTrayController(options: TrayControllerOptions): TrayController {
  const appName = options.appName ?? '织序 Weave';
  const verifyTimeoutMs = Math.max(0, options.verifyTimeoutMs ?? 1_500);
  const verifyIntervalMs = Math.max(1, options.verifyIntervalMs ?? 100);
  const monitorIntervalMs = Math.max(0, options.monitorIntervalMs ?? 2_000);
  const timer = options.timer ?? DEFAULT_TIMER;
  const detect =
    options.detect ??
    (() => detectTrayAvailability({ platform: process.platform, pid: process.pid }));
  let tray: TrayPort | undefined;
  let available = false;
  let destroyed = false;
  let started = false;
  let startPromise: Promise<boolean> | undefined;
  let reason: TrayControllerUnavailableReason | undefined;
  let pendingCount = 0;
  let monitor: unknown;
  const hidden = new Set<string>();

  const log = (
    event: string,
    fields: Record<string, string | number | boolean> = {},
  ): void => {
    try {
      options.log?.(event, fields);
    } catch {
      // 托盘日志失败不能影响窗口恢复。
    }
  };

  const windows = (): TrayWindowInfo[] => {
    try {
      return options.windows.list();
    } catch {
      return [];
    }
  };

  const tooltip = (): string =>
    pendingCount > 0 ? `${appName} · ${pendingCount} 项待处理` : appName;

  const showWelcome = (): void => {
    try {
      options.windows.showWelcome();
    } catch {
      // 欢迎页创建失败时保持现有窗口状态。
    }
    for (const window of windows())
      if (window.role === 'welcome') hidden.delete(window.windowId);
    if (!hidden.size) stopMonitor();
  };

  const restoreMostRecent = (): string | undefined => {
    if (destroyed) return undefined;
    for (const window of windows()) {
      try {
        if (!options.windows.focus(window.windowId)) continue;
      } catch {
        continue;
      }
      hidden.delete(window.windowId);
      if (!hidden.size) stopMonitor();
      log('tray.restore', { windowId: window.windowId, role: window.role });
      return window.windowId;
    }
    showWelcome();
    return undefined;
  };

  const focusProjectWindow = (projectId: string): boolean => {
    if (destroyed) return false;
    const window = windows().find(
      (entry) => entry.role === 'project' && entry.projectId === projectId,
    );
    if (!window) return false;
    try {
      if (!options.windows.focus(window.windowId)) return false;
    } catch {
      return false;
    }
    hidden.delete(window.windowId);
    if (!hidden.size) stopMonitor();
    log('tray.project.focus', { windowId: window.windowId, role: window.role });
    return true;
  };

  const menu = (): TrayMenuItem[] => {
    const projects = windows()
      .filter((window) => window.role === 'project' && window.projectId)
      .map((window) => ({
        label:
          window.projectName || window.title || window.projectId || TRAY_MENU.noProjects,
        click: () => {
          if (window.projectId) focusProjectWindow(window.projectId);
        },
      }));
    const items: TrayMenuItem[] = [
      { label: TRAY_MENU.open, click: () => restoreMostRecent() },
      { type: 'separator' },
      {
        label: TRAY_MENU.projects,
        submenu: projects.length
          ? projects
          : [{ label: TRAY_MENU.noProjects, enabled: false }],
      },
      { label: TRAY_MENU.welcome, click: () => showWelcome() },
    ];
    if (pendingCount > 0)
      items.push({ label: `待处理 ${pendingCount} 项`, enabled: false });
    items.push({ type: 'separator' });
    items.push({
      label: TRAY_MENU.quit,
      click: () => {
        try {
          options.requestQuit();
        } catch {
          // 退出入口失败不影响托盘仍在；统一退出流程会再次被触发。
        }
      },
    });
    return items;
  };

  function refresh(): void {
    if (!tray || !available || destroyed) return;
    try {
      tray.setToolTip(tooltip());
      tray.setMenu(menu());
    } catch {
      // 托盘对象已被宿主回收时由下一次健康检查处理。
    }
  }

  function stopMonitor(): void {
    if (monitor === undefined) return;
    const handle = monitor;
    monitor = undefined;
    try {
      timer.clearInterval(handle);
    } catch {
      // 定时器已清理。
    }
  }

  function startMonitor(): void {
    if (destroyed || !available || monitor !== undefined || monitorIntervalMs <= 0 || !hidden.size)
      return;
    monitor = timer.setInterval(() => {
      void checkTrayHealth();
    }, monitorIntervalMs);
  }

  function restoredHiddenWindow(): string | undefined {
    const recent = windows().map((window) => window.windowId);
    const ordered = [...recent.filter((id) => hidden.has(id))];
    for (const id of hidden) if (!ordered.includes(id)) ordered.push(id);
    for (const windowId of ordered) {
      hidden.delete(windowId);
      try {
        if (options.windows.focus(windowId)) {
          log('tray.fallback.restore', { windowId });
          if (!hidden.size) stopMonitor();
          return windowId;
        }
      } catch {
        // 尝试下一个隐藏窗口。
      }
    }
    return undefined;
  }

  function handleTrayLost(
    lostReason: TrayControllerUnavailableReason = 'query-failed',
  ): string | undefined {
    if (destroyed) return undefined;
    const wasAvailable = available;
    available = false;
    reason = lostReason;
    stopMonitor();
    const previous = tray;
    tray = undefined;
    if (previous) {
      try {
        previous.destroy();
      } catch {
        // 托盘宿主已消失时销毁可能失败。
      }
    }
    log('tray.lost', {
      reason: lostReason,
      wasAvailable,
      hidden: hidden.size,
    });
    return restoredHiddenWindow();
  }

  async function checkTrayHealth(): Promise<boolean> {
    if (destroyed) return false;
    if (!available) {
      stopMonitor();
      return false;
    }
    let result: TrayAvailability;
    try {
      result = await detect();
    } catch {
      result = { available: false, reason: 'query-failed' };
    }
    if (destroyed) return false;
    if (result.available) return true;
    handleTrayLost(result.reason);
    return false;
  }

  async function start(): Promise<boolean> {
    if (startPromise) return startPromise;
    if (destroyed) return false;
    startPromise = (async () => {
      if (started) return available;
      started = true;
      try {
        tray = options.createTray() ?? undefined;
      } catch {
        tray = undefined;
      }
      if (!tray) {
        available = false;
        reason = 'tray-create-failed';
        log('tray.unavailable', { reason });
        return false;
      }
      try {
        tray.onClick(() => {
          restoreMostRecent();
        });
        tray.onDoubleClick(() => {
          restoreMostRecent();
        });
      } catch {
        // 监听器注册失败时仍继续验证；没有点击回调只会少一个找回入口。
      }
      const deadline = Date.now() + verifyTimeoutMs;
      let last: TrayAvailability = { available: false, reason: 'query-failed' };
      for (;;) {
        try {
          last = await detect();
        } catch {
          last = { available: false, reason: 'query-failed' };
        }
        if (last.available) break;
        if (Date.now() >= deadline) break;
        await delay(verifyIntervalMs);
      }
      if (!last.available || destroyed) {
        available = false;
        const failure: TrayControllerUnavailableReason = destroyed
          ? 'tray-create-failed'
          : last.available
            ? 'query-failed'
            : last.reason;
        reason = failure;
        const previous = tray;
        tray = undefined;
        if (previous) {
          try {
            previous.destroy();
          } catch {
            // 清理未登记的托盘对象。
          }
        }
        log('tray.unavailable', { reason: failure });
        return false;
      }
      available = true;
      reason = undefined;
      refresh();
      log('tray.available', {});
      return true;
    })();
    return startPromise;
  }

  function handleWindowClose(windowId: string): TrayCloseAction {
    if (destroyed) return 'allow';
    if (!windows().some((window) => window.windowId === windowId)) return 'allow';
    if (!available) {
      try {
        options.windows.minimize(windowId);
        log('window.minimize', { windowId });
        return 'minimize';
      } catch {
        return 'allow';
      }
    }
    try {
      options.windows.hide(windowId);
    } catch {
      try {
        options.windows.minimize(windowId);
        log('window.minimize', { windowId });
        return 'minimize';
      } catch {
        return 'allow';
      }
    }
    hidden.add(windowId);
    startMonitor();
    log('window.hide', { windowId });
    return 'hide';
  }

  function handleWindowHidden(windowId: string): void {
    if (destroyed) return;
    hidden.add(windowId);
    startMonitor();
  }

  function handleWindowShown(windowId: string): void {
    if (hidden.delete(windowId) && !hidden.size) stopMonitor();
    refresh();
  }

  function handleWindowDestroyed(windowId: string): void {
    hidden.delete(windowId);
    if (!hidden.size) stopMonitor();
    refresh();
  }

  function setPendingCount(count: number): void {
    if (typeof count !== 'number' || !Number.isFinite(count)) return;
    pendingCount = Math.max(0, Math.trunc(count));
    refresh();
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    available = false;
    stopMonitor();
    hidden.clear();
    const previous = tray;
    tray = undefined;
    if (previous) {
      try {
        previous.destroy();
      } catch {
        // 进程退出时托盘对象可能已不存在。
      }
    }
    log('tray.destroyed', {});
  }

  return {
    start,
    isAvailable: () => available && !destroyed,
    unavailableReason: () => reason,
    handleWindowClose,
    handleWindowHidden,
    handleWindowShown,
    handleWindowDestroyed,
    handleTrayLost,
    checkTrayHealth,
    restoreMostRecent,
    focusProjectWindow,
    setPendingCount,
    refresh,
    destroy,
  };
}
