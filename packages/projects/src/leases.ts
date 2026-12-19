import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import { tryManifestAt } from './project-files';

export type LeaseReason = 'editor' | 'run' | 'write' | 'recovery' | 'move' | (string & {});

export type LeaseAcquireOptions = {
  /**
   * 期望的工程标识。传入字符串时核对清单 ID；`null` 表示不读取或绑定清单（新建、另存为、
   * 移动目标等目录可能尚未包含目标工程）。省略时按目录中已有清单绑定。
   */
  projectId?: string | null;
  reason?: LeaseReason;
  /** 引用有效期（毫秒）。只有编辑会话引用需要续约与过期回收。 */
  ttlMs?: number;
  /** 同一持有者的同一原因已有有效引用时复用它并续约，刷新与深链接不会重复占用。 */
  dedupe?: boolean;
  /** 省略时遇到不存在的清单不报错；为真时要求目录已有可读清单。 */
  requireManifest?: boolean;
};

export type LeaseRegistryOptions = {
  now?: () => number;
  /** util-linux flock 可执行文件；入口可选，缺失时拒绝写入。 */
  flock?: string;
  platform?: NodeJS.Platform;
  editorTtlMs?: number;
  /** 自动清扫过期引用的间隔；`false` 关闭定时器（测试或委托外部清扫）。 */
  sweepIntervalMs?: number | false;
  readManifest?: (path: string) => { id: string } | undefined;
};

export type LeaseInfo = {
  handle: string;
  projectId?: string;
  path: string;
  owner: string;
  reason: LeaseReason;
  expiresAt?: number;
  references: number;
  writes: number;
};

export class ProjectLeaseError extends Error {
  constructor(
    readonly code: string,
    detail: string,
    readonly status: number,
  ) {
    super(detail ? `${code} ${detail}` : code);
    this.name = 'ProjectLeaseError';
  }
}

const DEFAULT_EDITOR_TTL_MS = 120_000;

type Ref = {
  handle: string;
  lockKey: string;
  owner: string;
  reason: LeaseReason;
  expiresAt?: number;
};

type Lock = {
  key: string;
  dev: bigint;
  ino: bigint;
  /** Linux 上为根目录打开的文件描述符；非 Linux 仅做进程内去重时 -1。 */
  fd: number;
  realPath: string;
  projectId?: string;
  refs: Map<string, Ref>;
  writes: number;
  closing: boolean;
};

const pathChanged = (detail = '工程目录已被移动、替换或无法确认') =>
  new ProjectLeaseError('PROJECT_PATH_CHANGED', detail, 409);
const identityMismatch = (detail = '目录清单与工程身份不一致') =>
  new ProjectLeaseError('PROJECT_IDENTITY_MISMATCH', detail, 409);
const busy = () => new ProjectLeaseError('PROJECT_BUSY', '工程已被其他进程或会话占用', 409);
const unavailable = (detail = '无法确认跨进程互斥能力') =>
  new ProjectLeaseError('PROJECT_LOCK_UNAVAILABLE', detail, 503);
const permission = (detail = '没有打开或锁定工程目录的权限') =>
  new ProjectLeaseError('PROJECT_LOCK_PERMISSION', detail, 403);
const invalidLease = (code = 'PROJECT_LEASE_INVALID', detail = '工程会话句柄无效或已释放') =>
  new ProjectLeaseError(code, detail, 409);

function handleToken() {
  return randomBytes(24).toString('base64url');
}

/**
 * Cross-process project mutex shared by the Web service and future desktop Host.
 *
 * Linux uses a non-blocking exclusive `flock` on a file descriptor opened for the project root
 * directory. The util-linux `flock` helper receives that descriptor as fd 3, acquires the lock on
 * the shared open file description and exits; the parent keeps the descriptor open, so the lock
 * stays held until the last reference drains and the descriptor closes, and the kernel releases
 * it automatically if the holder crashes. Marker files and PID comparisons are never used.
 * Ordinary child processes do not inherit the descriptor, so they cannot extend the lock lifetime.
 *
 * The registry deduplicates within a process by the directory's real device and inode numbers;
 * `realpath` is used for display and path revalidation. Non-Linux platforms keep the existing
 * in-process behavior only, which is sufficient for the Web fallback; cross-end hard acceptance
 * targets Linux.
 */
export class ProjectLeaseRegistry {
  readonly editorTtlMs: number;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly flock: string;
  private readonly readManifest: (path: string) => { id: string } | undefined;
  private readonly timer?: NodeJS.Timeout;
  private readonly handles = new Map<string, Ref>();
  private readonly locks = new Map<string, Lock>();

  constructor(options: LeaseRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.flock = options.flock ?? 'flock';
    this.editorTtlMs = options.editorTtlMs ?? DEFAULT_EDITOR_TTL_MS;
    this.readManifest = options.readManifest ?? ((path) => tryManifestAt(path));
    const interval = options.sweepIntervalMs ?? 5_000;
    if (interval !== false && interval > 0) {
      this.timer = setInterval(() => this.sweep(), interval);
      this.timer.unref?.();
    }
  }

  private get osLocking() {
    return this.platform === 'linux';
  }

  /**
   * 取得工程根目录锁并登记一个引用，返回不可猜测的会话句柄。
   * 同进程内已持锁的目录复用同一文件描述符与引用计数。
   */
  acquire(path: string, owner: string, options: LeaseAcquireOptions = {}): string {
    if (typeof path !== 'string' || !path.trim()) throw Error('INVALID_DIRECTORY');
    if (typeof owner !== 'string' || !owner.trim())
      throw new ProjectLeaseError('INVALID_LEASE_OWNER', '缺少会话持有者', 400);
    let real: string;
    let stat: BigIntStats;
    try {
      real = realpathSync(path);
      stat = statSync(real, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') throw permission();
      throw Error('INVALID_DIRECTORY');
    }
    if (!stat.isDirectory()) throw Error('INVALID_DIRECTORY');
    const key = `${stat.dev}:${stat.ino}`;
    const reason = options.reason ?? 'open';
    this.sweep();
    const before = this.locks.get(key);
    let lock = before;
    let created = false;
    try {
      if (!lock) {
        lock = {
          key,
          dev: stat.dev,
          ino: stat.ino,
          fd: this.openLock(real),
          realPath: real,
          refs: new Map(),
          writes: 0,
          closing: false,
        };
        created = true;
        this.locks.set(key, lock);
      } else {
        this.verifyPath(lock);
      }
      lock.closing = false;
      const manifest = this.readManifest(lock.realPath);
      if (typeof options.projectId === 'string') {
        if (!manifest) throw pathChanged('工程清单不存在或无法读取');
        if (manifest.id !== options.projectId) throw identityMismatch();
        if (lock.projectId && lock.projectId !== options.projectId) throw identityMismatch();
        lock.projectId = options.projectId;
      } else if (options.projectId !== null) {
        if (manifest) {
          if (lock.projectId && lock.projectId !== manifest.id) throw identityMismatch();
          if (!lock.projectId && !this.otherLockWithProject(manifest.id, key))
            lock.projectId = manifest.id;
        } else if (options.requireManifest) {
          throw Error('PROJECT_FORMAT_UNKNOWN');
        }
      }
      if (options.dedupe) {
        for (const ref of lock.refs.values()) {
          if (ref.owner !== owner || ref.reason !== reason) continue;
          if (ref.expiresAt !== undefined && ref.expiresAt <= this.now()) continue;
          if (options.ttlMs !== undefined) ref.expiresAt = this.now() + options.ttlMs;
          return ref.handle;
        }
      }
      const handle = handleToken();
      const ref: Ref = {
        handle,
        lockKey: key,
        owner,
        reason,
        ...(options.ttlMs !== undefined ? { expiresAt: this.now() + options.ttlMs } : {}),
      };
      lock.refs.set(handle, ref);
      this.handles.set(handle, ref);
      return handle;
    } catch (error) {
      if (created && lock) this.discardLock(lock);
      throw error;
    }
  }

  /** 为同一把锁增加一个独立引用，返回新的句柄；编辑会话、运行、恢复等分别持有。 */
  retain(
    handle: string,
    reason: LeaseReason,
    options: { owner?: string; ttlMs?: number } = {},
  ): string {
    this.sweep();
    const source = this.handles.get(handle);
    if (!source) throw invalidLease();
    const lock = this.locks.get(source.lockKey);
    if (!lock) throw invalidLease();
    this.verifyPath(lock);
    const next = handleToken();
    const ref: Ref = {
      handle: next,
      lockKey: lock.key,
      owner: options.owner ?? source.owner,
      reason,
      ...(options.ttlMs !== undefined ? { expiresAt: this.now() + options.ttlMs } : {}),
    };
    lock.refs.set(next, ref);
    this.handles.set(next, ref);
    return next;
  }

  /** 续约一个编辑会话引用，返回新的到期时间。 */
  renew(handle: string, ttlMs = this.editorTtlMs): number {
    const ref = this.handles.get(handle);
    if (!ref) throw invalidLease('PROJECT_LEASE_INVALID', '工程会话句柄无效或已释放');
    const lock = this.locks.get(ref.lockKey);
    if (!lock) throw invalidLease('PROJECT_LEASE_INVALID', '工程会话句柄无效或已释放');
    const now = this.now();
    if (ref.expiresAt !== undefined && ref.expiresAt <= now) {
      this.sweep();
      throw invalidLease('PROJECT_LEASE_EXPIRED', '工程会话已过期，请重新取得锁');
    }
    ref.expiresAt = now + ttlMs;
    return ref.expiresAt;
  }

  /** 释放一个引用；重复释放无副作用。最后一个引用结束且写入排空后关闭描述符。 */
  release(handle: string): void {
    const ref = this.handles.get(handle);
    if (!ref) return;
    this.handles.delete(handle);
    const lock = this.locks.get(ref.lockKey);
    if (!lock) return;
    lock.refs.delete(handle);
    if (lock.refs.size === 0) this.closeIfIdle(lock);
  }

  /** 在写入前核对当前登记持有者、真实路径、锁描述符与工程清单身份。 */
  assertWritable(projectId: string): void {
    this.requireLock(projectId);
  }

  /** 在持锁期间执行同步写入，最后一个引用结束后等待该写入排空再关闭描述符。 */
  withWrite<T>(projectId: string, fn: () => T): T {
    const lock = this.requireLock(projectId);
    lock.writes++;
    try {
      return fn();
    } finally {
      lock.writes--;
      if (lock.refs.size === 0) this.closeIfIdle(lock);
    }
  }

  /** 核对某个句柄仍有效且路径、锁描述符未被替换；返回其锁信息。 */
  verify(handle: string): LeaseInfo {
    this.sweep();
    const ref = this.handles.get(handle);
    if (!ref) throw invalidLease();
    const lock = this.locks.get(ref.lockKey);
    if (!lock) throw invalidLease();
    this.verifyPath(lock);
    return this.lockInfo(lock, ref);
  }

  /** 把一个已有锁绑定到工程标识（新建、另存为写入新清单后调用）。 */
  bind(handle: string, projectId: string | null): void {
    const ref = this.handles.get(handle);
    if (!ref) throw invalidLease();
    const lock = this.locks.get(ref.lockKey);
    if (!lock) throw invalidLease();
    if (projectId === null) {
      delete lock.projectId;
      return;
    }
    if (lock.projectId && lock.projectId !== projectId) {
      const other = this.otherLockWithProject(projectId, lock.key);
      if (other) throw busy();
    }
    lock.projectId = projectId;
  }

  /**
   * 目录迁移成功后，把工程在原目录上的全部引用转移到目标根目录锁，并关闭源锁描述符。
   * 迁移失败时调用方不调用本方法，源锁保持原样。
   */
  transferProject(projectId: string, targetHandle: string): void {
    this.sweep();
    const targetRef = this.handles.get(targetHandle);
    if (!targetRef) throw invalidLease();
    const target = this.locks.get(targetRef.lockKey);
    if (!target) throw invalidLease();
    this.verifyPath(target);
    if (target.projectId && target.projectId !== projectId) throw identityMismatch();
    for (const source of [...this.locks.values()]) {
      if (source.key === target.key || source.projectId !== projectId) continue;
      for (const [handle, ref] of source.refs) {
        ref.lockKey = target.key;
        target.refs.set(handle, ref);
      }
      source.refs.clear();
      this.closeLock(source);
    }
    target.projectId = projectId;
  }

  /** 返回某工程当前登记的有效引用数；用于判断该进程是否已持有编辑或运行引用。 */
  referenceCount(projectId: string): number {
    this.sweep();
    let count = 0;
    for (const lock of this.locks.values())
      if (lock.projectId === projectId) count += lock.refs.size;
    return count;
  }

  /** 返回一个句柄对应的锁与引用信息，供接口和诊断使用。 */
  info(handle: string): LeaseInfo {
    this.sweep();
    const ref = this.handles.get(handle);
    if (!ref) throw invalidLease();
    const lock = this.locks.get(ref.lockKey);
    if (!lock) throw invalidLease();
    return this.lockInfo(lock, ref);
  }

  private lockInfo(lock: Lock, ref?: Ref): LeaseInfo {
    const target = ref ?? lock.refs.values().next().value;
    return {
      handle: ref?.handle ?? '',
      ...(lock.projectId ? { projectId: lock.projectId } : {}),
      path: lock.realPath,
      owner: ref?.owner ?? target?.owner ?? '',
      reason: ref?.reason ?? target?.reason ?? 'open',
      ...(ref?.expiresAt !== undefined ? { expiresAt: ref.expiresAt } : {}),
      references: lock.refs.size,
      writes: lock.writes,
    };
  }

  /** 返回某工程当前有效锁列表（按真实路径）。 */
  locksFor(projectId: string): LeaseInfo[] {
    this.sweep();
    const out: LeaseInfo[] = [];
    for (const lock of this.locks.values())
      if (lock.projectId === projectId) out.push(this.lockInfo(lock));
    return out;
  }

  /** 查找同一持有者、原因与目录的有效引用句柄，用于刷新或重复登记时复用。 */
  find(owner: string, reason: LeaseReason, path?: string): string | undefined {
    this.sweep();
    let real: string | undefined;
    if (path) {
      try {
        real = realpathSync(path);
      } catch {
        return undefined;
      }
    }
    for (const ref of this.handles.values()) {
      if (ref.owner !== owner || ref.reason !== reason) continue;
      const lock = this.locks.get(ref.lockKey);
      if (!lock) continue;
      if (real && lock.realPath !== real) continue;
      return ref.handle;
    }
    return undefined;
  }

  /** 当前句柄列表，便于诊断（不暴露给远程接口的完整列表）。 */
  describe(handle: string): LeaseInfo | undefined {
    try {
      return this.info(handle);
    } catch {
      return undefined;
    }
  }

  /** 回收过期引用；仅编辑会话等带 TTL 的引用会过期。 */
  sweep(): void {
    const now = this.now();
    for (const [handle, ref] of [...this.handles]) {
      if (ref.expiresAt === undefined || ref.expiresAt > now) continue;
      this.handles.delete(handle);
      const lock = this.locks.get(ref.lockKey);
      if (!lock) continue;
      lock.refs.delete(handle);
      if (lock.refs.size === 0) this.closeIfIdle(lock);
    }
  }

  /** 释放全部引用并关闭所有描述符。 */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.handles.clear();
    for (const lock of [...this.locks.values()]) {
      lock.refs.clear();
      this.closeLock(lock);
    }
  }

  hasProject(projectId: string): boolean {
    this.sweep();
    for (const lock of this.locks.values())
      if (lock.projectId === projectId && lock.refs.size > 0) return true;
    return false;
  }

  private requireLock(projectId: string): Lock {
    this.sweep();
    let lock: Lock | undefined;
    for (const candidate of this.locks.values()) {
      if (candidate.projectId === projectId && candidate.refs.size > 0) {
        lock = candidate;
        break;
      }
    }
    if (!lock)
      throw invalidLease('PROJECT_LEASE_MISSING', '没有当前进程持有该工程的写入引用');
    this.verifyPath(lock);
    const manifest = this.readManifest(lock.realPath);
    if (!manifest) throw identityMismatch('工程清单不存在或无法读取');
    if (manifest.id !== projectId) throw identityMismatch();
    return lock;
  }

  private verifyPath(lock: Lock): void {
    if (lock.fd >= 0) {
      try {
        const current = fstatSync(lock.fd, { bigint: true });
        if (current.dev !== lock.dev || current.ino !== lock.ino)
          throw pathChanged('锁描述符不再指向原工程目录');
      } catch (error) {
        if (error instanceof ProjectLeaseError) throw error;
        throw pathChanged('锁描述符不可用');
      }
    }
    let real: string;
    let stat: BigIntStats;
    try {
      real = realpathSync(lock.realPath);
      stat = statSync(real, { bigint: true });
    } catch {
      throw pathChanged('工程真实路径已失效');
    }
    if (!stat.isDirectory()) throw pathChanged('工程路径不再是目录');
    if (real !== lock.realPath || stat.dev !== lock.dev || stat.ino !== lock.ino)
      throw pathChanged('工程目录已被替换');
  }

  private otherLockWithProject(projectId: string, key: string): Lock | undefined {
    for (const lock of this.locks.values())
      if (lock.key !== key && lock.projectId === projectId && lock.refs.size > 0) return lock;
    return undefined;
  }

  private openLock(real: string): number {
    if (!this.osLocking) return -1;
    let fd: number;
    try {
      const flags =
        constants.O_RDONLY | (typeof constants.O_DIRECTORY === 'number' ? constants.O_DIRECTORY : 0);
      fd = openSync(real, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
        throw permission();
      if (code === 'ENOENT' || code === 'ENOTDIR') throw pathChanged('工程目录已失效');
      throw unavailable('无法打开工程目录用于锁定');
    }
    let result;
    try {
      result = spawnSync(this.flock, ['-n', '3'], {
        stdio: ['ignore', 'ignore', 'pipe', fd],
        encoding: 'utf8',
        timeout: 5_000,
      });
    } catch (error) {
      closeSync(fd);
      throw unavailable('无法启动锁工具 ' + String((error as Error).message ?? error));
    }
    if (result.error) {
      closeSync(fd);
      const code = (result.error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM')
        throw unavailable('未找到可用的 util-linux flock 锁工具');
      throw unavailable('锁工具执行失败');
    }
    if (result.status === 0) return fd;
    closeSync(fd);
    if (result.status === 1) throw busy();
    const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
    if (result.status === 127 || /not found/i.test(stderr))
      throw unavailable('未找到可用的 util-linux flock 锁工具');
    if (/permission|denied/i.test(stderr)) throw permission();
    throw unavailable(stderr ? '锁工具报告：' + stderr.slice(0, 120) : '锁工具返回异常状态');
  }

  private closeIfIdle(lock: Lock) {
    if (lock.refs.size > 0 || lock.writes > 0) return;
    this.closeLock(lock);
  }

  private closeLock(lock: Lock) {
    if (this.locks.get(lock.key) === lock) this.locks.delete(lock.key);
    lock.closing = true;
    if (lock.fd >= 0) {
      try {
        closeSync(lock.fd);
      } catch {
        // The kernel releases the lock when the process exits even if close reports an error.
      }
      lock.fd = -1;
    }
  }

  private discardLock(lock: Lock) {
    this.closeLock(lock);
  }
}
