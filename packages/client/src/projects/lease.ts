import type { RequestError } from '../api/index';
import { errorCode } from './logic';

const SESSION_KEY = 'weave.client-session';

function randomId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return 'session-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
}

/** 每个浏览器标签页的会话标识；同一标签页刷新和深链接复用同一持有者。 */
export function clientSessionId(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined = defaultStorage(),
): string {
  try {
    const saved = storage?.getItem(SESSION_KEY);
    if (saved) return saved;
    const next = randomId();
    storage?.setItem(SESSION_KEY, next);
    return next;
  } catch {
    return randomId();
  }
}

export type LeaseTransport = {
  acquire(
    projectId: string,
    owner: string,
  ): Promise<{ leaseId: string; expiresAt?: number }>;
  renew(projectId: string, leaseId: string): Promise<{ leaseId: string; expiresAt?: number }>;
  release?(projectId: string, leaseId: string): Promise<unknown>;
};

export type LeaseState = 'idle' | 'active' | 'lost' | 'unsupported';

export type LeaseKeeperOptions = {
  projectId: string;
  owner: string;
  transport: LeaseTransport;
  /** 页面续约间隔；服务端超过 120 秒未续约回收该编辑引用。 */
  renewIntervalMs?: number;
  timers?: {
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(timer: unknown): void;
  };
  onState?: (state: LeaseState, error?: unknown) => void;
  /** 重新取得锁或浏览器休眠恢复后需要重新核对工程版本。 */
  onNeedsReload?: () => void;
};

function isUnsupported(error: unknown): boolean {
  return errorCode(error) === 'ENDPOINT_NOT_FOUND';
}

function isTransient(error: unknown): boolean {
  const status = (error as RequestError | undefined)?.status;
  return status === undefined;
}

/**
 * 页面编辑会话的持有与续约逻辑（不依赖 React）。打开时取得工程锁，约每 20 秒续约；
 * 服务端回收引用或发生休眠后重新取得锁并通知核对版本，失败时进入不可写状态以便界面保留草稿
 * 并禁止保存。旧服务不支持租约接口时降级为无锁客户端。
 */
export class ProjectLeaseKeeper {
  readonly projectId: string;
  readonly owner: string;
  readonly renewIntervalMs: number;
  leaseId?: string;
  state: LeaseState = 'idle';
  error?: unknown;
  private readonly transport: LeaseTransport;
  private readonly timers: NonNullable<LeaseKeeperOptions['timers']>;
  private readonly onState?: LeaseKeeperOptions['onState'];
  private readonly onNeedsReload?: LeaseKeeperOptions['onNeedsReload'];
  private timer: unknown;
  private reloadSignals = 0;

  constructor(options: LeaseKeeperOptions) {
    this.projectId = options.projectId;
    this.owner = options.owner;
    this.transport = options.transport;
    this.renewIntervalMs = options.renewIntervalMs ?? 20_000;
    this.timers = options.timers ?? {
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
    };
    this.onState = options.onState;
    this.onNeedsReload = options.onNeedsReload;
  }

  get writable(): boolean {
    return this.state === 'active' || this.state === 'unsupported';
  }

  get blocked(): boolean {
    return this.state === 'lost';
  }

  private setState(state: LeaseState, error?: unknown) {
    this.state = state;
    this.error = error;
    this.onState?.(state, error);
  }

  async start(): Promise<boolean> {
    this.stopTimer();
    if (this.state === 'active' && this.leaseId) {
      this.schedule();
      return true;
    }
    try {
      const lease = await this.transport.acquire(this.projectId, this.owner);
      this.leaseId = lease.leaseId;
      this.setState('active');
      this.schedule();
      return true;
    } catch (error) {
      if (isUnsupported(error)) {
        this.leaseId = undefined;
        this.setState('unsupported');
        return true;
      }
      this.leaseId = undefined;
      this.setState('lost', error);
      return false;
    }
  }

  async renewOnce(): Promise<boolean> {
    if (this.state === 'unsupported') return true;
    if (!this.leaseId) return this.start();
    try {
      const renewed = await this.transport.renew(this.projectId, this.leaseId);
      this.leaseId = renewed.leaseId;
      if (this.state !== 'active') this.setState('active');
      return true;
    } catch (error) {
      if (isTransient(error)) return true;
      return this.reacquire(error);
    }
  }

  private async reacquire(previous: unknown): Promise<boolean> {
    try {
      const lease = await this.transport.acquire(this.projectId, this.owner);
      this.leaseId = lease.leaseId;
      this.setState('active');
      this.schedule();
      this.notifyReload();
      return true;
    } catch (error) {
      this.leaseId = undefined;
      this.setState('lost', error ?? previous);
      return false;
    }
  }

  /** 浏览器休眠恢复或页面重新可见：先重新取得锁，再通知界面核对版本。 */
  async resume(): Promise<boolean> {
    if (this.state === 'unsupported') return true;
    const before = this.reloadSignals;
    const ok = await this.renewOnce();
    if (ok && this.reloadSignals === before) this.notifyReload();
    return ok;
  }

  private notifyReload() {
    this.reloadSignals++;
    this.onNeedsReload?.();
  }

  /**
   * 显式关闭页面：携带句柄释放编辑引用并停止续约。
   * 释放请求失败时保留句柄与续约计时器，调用方可向用户说明未确认并重试关闭；
   * 服务端引用过期仍会兜底回收。
   */
  async close(): Promise<{ released: boolean; code?: string }> {
    const leaseId = this.leaseId;
    if (!leaseId) {
      this.stopTimer();
      if (this.state !== 'unsupported') this.setState('idle');
      return { released: true };
    }
    if (this.transport.release) {
      try {
        await this.transport.release(this.projectId, leaseId);
      } catch (error) {
        return { released: false, code: errorCode(error) ?? 'PROJECT_CLOSE_FAILED' };
      }
    }
    this.stopTimer();
    this.leaseId = undefined;
    if (this.state !== 'unsupported') this.setState('idle');
    return { released: true };
  }

  /** 停止页面计时器（卸载或隐藏窗口时不释放锁）。 */
  stop(): void {
    this.stopTimer();
  }

  private schedule() {
    if (this.timer !== undefined || this.renewIntervalMs <= 0) return;
    this.timer = this.timers.setInterval(() => {
      void this.renewOnce();
    }, this.renewIntervalMs);
  }

  private stopTimer() {
    if (this.timer === undefined) return;
    this.timers.clearInterval(this.timer);
    this.timer = undefined;
  }
}
