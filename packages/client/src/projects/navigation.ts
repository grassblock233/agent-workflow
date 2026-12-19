import type { DesktopBridge } from '../desktop/bridge';
import { parseHash, projectHash, type ProjectRoute } from './logic';

export type NavigationOutcome = { ok: true } | { ok: false; code: string };

export type NavigationEnvironment = {
  hash(): string;
  setHash(hash: string): void;
  replaceHash(hash: string): void;
  clearHash(push: boolean): void;
  onHashChange(listener: () => void): () => void;
  onPopState(listener: () => void): () => void;
};

function browserEnvironment(): NavigationEnvironment {
  return {
    hash: () => (typeof location === 'undefined' ? '' : location.hash),
    setHash: (hash) => {
      location.hash = hash.replace(/^#/, '');
    },
    replaceHash: (hash) => {
      history.replaceState(null, '', location.pathname + location.search + hash);
    },
    clearHash: (push) => {
      const url = location.pathname + location.search;
      if (push) history.pushState(null, '', url);
      else history.replaceState(null, '', url);
    },
    onHashChange: (listener) => {
      window.addEventListener('hashchange', listener);
      return () => window.removeEventListener('hashchange', listener);
    },
    onPopState: (listener) => {
      window.addEventListener('popstate', listener);
      return () => window.removeEventListener('popstate', listener);
    },
  };
}

export interface NavigationAdapter {
  readonly kind: 'browser' | 'desktop';
  /** 桌面窗口中固定角色；浏览器按当前路由推导。 */
  readonly role: 'welcome' | 'project';
  /** 桌面工程窗口登记并受约束的工程 ID。 */
  readonly projectId?: string;
  current(): ProjectRoute;
  subscribe(listener: (route: ProjectRoute) => void): () => void;
  /** 窗口内路由切换；桌面工程窗口不会导航到其他工程。 */
  navigate(hash: string): void;
  /** 离开工程：浏览器清除 hash，桌面请求主进程销毁工程窗口并显示欢迎页。 */
  welcome(): Promise<NavigationOutcome>;
  /** 欢迎页进入工程：浏览器切换 hash，桌面交给主进程核验后建窗。 */
  enter(projectId: string, workflowId?: string): Promise<NavigationOutcome>;
  dispose(): void;
}

function routeKey(route: ProjectRoute): string {
  return route.screen === 'welcome'
    ? 'welcome'
    : ['project', route.projectId, route.workflowId ?? '', route.view, route.runId ?? ''].join('|');
}

function sameRoute(left: ProjectRoute, right: ProjectRoute): boolean {
  return routeKey(left) === routeKey(right);
}

abstract class BaseAdapter implements NavigationAdapter {
  protected readonly listeners = new Set<(route: ProjectRoute) => void>();
  protected route: ProjectRoute;
  protected disposers: (() => void)[] = [];

  constructor(
    readonly kind: 'browser' | 'desktop',
    protected readonly env: NavigationEnvironment,
  ) {
    this.route = parseHash(env.hash());
  }

  get role(): 'welcome' | 'project' {
    return this.route.screen;
  }

  get projectId(): string | undefined {
    return this.route.screen === 'project' ? this.route.projectId : undefined;
  }

  current(): ProjectRoute {
    return this.route;
  }

  subscribe(listener: (route: ProjectRoute) => void): () => void {
    this.listeners.add(listener);
    if (this.disposers.length === 0) this.attach();
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected attach(): void {
    const sync = () => this.sync();
    this.disposers.push(this.env.onHashChange(sync), this.env.onPopState(sync));
  }

  protected emit(next: ProjectRoute, force = false): void {
    if (!force && sameRoute(this.route, next)) return;
    this.route = next;
    for (const listener of [...this.listeners]) listener(next);
  }

  protected abstract sync(): void;
  abstract navigate(hash: string): void;
  abstract welcome(): Promise<NavigationOutcome>;
  abstract enter(projectId: string, workflowId?: string): Promise<NavigationOutcome>;

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    this.listeners.clear();
  }
}

/** 浏览器沿用 hash 导航：进入工程写 hash，返回欢迎页清除 hash。 */
export class BrowserNavigationAdapter extends BaseAdapter {
  constructor(env: NavigationEnvironment = browserEnvironment()) {
    super('browser', env);
  }

  protected sync(): void {
    this.emit(parseHash(this.env.hash()));
  }

  navigate(hash: string): void {
    const target = parseHash('#' + hash);
    if (this.env.hash().replace(/^#/, '') === hash) {
      this.emit(target, true);
      return;
    }
    this.env.setHash('#' + hash);
    if (!sameRoute(this.route, target)) this.emit(target, true);
  }

  async welcome(): Promise<NavigationOutcome> {
    this.env.clearHash(true);
    this.emit({ screen: 'welcome' }, true);
    return { ok: true };
  }

  async enter(projectId: string, workflowId?: string): Promise<NavigationOutcome> {
    this.navigate(projectHash(projectId, workflowId));
    return { ok: true };
  }
}

/**
 * 桌面导航适配器：欢迎页的进入动作交给主进程；工程窗口只允许本工程的路由。
 * 页面尝试跨工程时改为请求主进程打开/聚焦目标工程窗口，并把当前窗口留在原工程，
 * 从而避免窗口表登记 A、页面却显示 B；欢迎页不通过 hash 进入工程。
 */
export class DesktopNavigationAdapter extends BaseAdapter {
  private readonly allowedProjectId?: string;
  private lastHash: string;
  private attached = false;

  constructor(
    private readonly bridge: DesktopBridge,
    env: NavigationEnvironment = browserEnvironment(),
  ) {
    const initial = parseHash(env.hash());
    // 工程窗口初始 hash 即登记工程；欢迎窗口不带 hash。
    const allowed = initial.screen === 'project' ? initial.projectId : undefined;
    super('desktop', env);
    this.allowedProjectId = allowed;
    this.lastHash = env.hash() || '';
    this.route = initial;
  }

  get projectId(): string | undefined {
    return this.allowedProjectId;
  }

  get role(): 'welcome' | 'project' {
    return this.allowedProjectId ? 'project' : 'welcome';
  }

  protected attach(): void {
    if (this.attached) return;
    this.attached = true;
    const sync = () => this.sync();
    this.disposers.push(this.env.onHashChange(sync), this.env.onPopState(sync));
  }

  private validForWindow(route: ProjectRoute): boolean {
    if (this.allowedProjectId) {
      return route.screen === 'project' && route.projectId === this.allowedProjectId;
    }
    return route.screen === 'welcome';
  }

  private restoreWindowRoute(): void {
    if (this.env.hash() !== this.lastHash) this.env.replaceHash(this.lastHash);
    this.emit(this.route, true);
  }

  protected sync(): void {
    const raw = parseHash(this.env.hash());
    if (this.validForWindow(raw)) {
      this.lastHash = this.env.hash();
      this.emit(raw);
      return;
    }
    // 跨工程导航转而请求打开目标工程窗口；欢迎页不通过 hash 进入工程。
    if (raw.screen === 'project' && raw.projectId !== this.allowedProjectId) {
      void this.bridge.activateProject(raw.projectId, raw.workflowId).catch(() => undefined);
    } else if (raw.screen === 'welcome' && this.allowedProjectId) {
      void this.bridge.showWelcome().catch(() => undefined);
    }
    this.restoreWindowRoute();
  }

  navigate(hash: string): void {
    const target = parseHash('#' + hash);
    if (target.screen === 'welcome') {
      // 工程窗口的“欢迎页”只聚焦欢迎窗口，不改变当前窗口的工程与草稿。
      void this.bridge.showWelcome().catch(() => undefined);
      return;
    }
    if (this.allowedProjectId && target.projectId !== this.allowedProjectId) {
      void this.bridge
        .activateProject(target.projectId, target.workflowId)
        .catch(() => undefined);
      return;
    }
    if (!this.allowedProjectId) {
      // 欢迎窗口不得通过内部 hash 切换进入工程。
      void this.bridge
        .activateProject(target.projectId, target.workflowId)
        .catch(() => undefined);
      return;
    }
    const nextHash = '#' + hash;
    if (this.env.hash() === nextHash) {
      this.lastHash = nextHash;
      this.emit(target, true);
      return;
    }
    this.lastHash = nextHash;
    this.env.setHash(nextHash);
    if (!sameRoute(this.route, target)) this.emit(target, true);
  }

  async welcome(): Promise<NavigationOutcome> {
    try {
      const result = await this.bridge.closeProjectWindow();
      if (result.ok) return { ok: true };
      return { ok: false, code: result.code };
    } catch {
      return { ok: false, code: 'WINDOW_CLOSE_FAILED' };
    }
  }

  async enter(projectId: string, workflowId?: string): Promise<NavigationOutcome> {
    try {
      const result = await this.bridge.activateProject(projectId, workflowId);
      if (result.ok) return { ok: true };
      return { ok: false, code: result.code };
    } catch {
      return { ok: false, code: 'ACTIVATION_FAILED' };
    }
  }
}

export function createNavigationAdapter(
  bridge?: DesktopBridge,
  env?: NavigationEnvironment,
): NavigationAdapter {
  if (bridge) return new DesktopNavigationAdapter(bridge, env);
  return new BrowserNavigationAdapter(env);
}

/** 测试与工具使用的默认浏览器环境，避免直接读取全局对象。 */
export function createBrowserEnvironment(overrides: Partial<NavigationEnvironment> = {}): NavigationEnvironment {
  const base = browserEnvironment();
  return { ...base, ...overrides };
}
