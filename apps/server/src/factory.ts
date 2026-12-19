import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import express, { type Express } from 'express';
import {
  Service,
  type HostNoticeIntent,
  type Options as ServiceOptions,
} from '@weave/core';
import { createHttp, type HttpRequestGate } from '@weave/http';

export type AuthMode = 'web' | 'bridge';
export type WebCleanup = () => void | Promise<void>;
export type WebMount = (
  app: Express,
  http: HttpServer,
) => WebCleanup | void | Promise<WebCleanup | void>;
export type ServerWeb = { static: string } | { mount: WebMount };
export type ServerLimits = { active?: number; nodes?: number; models?: number };
export type ServerListen = { host: string; port: number };
export type ServerNoticeListener = (notice: HostNoticeIntent) => void;
/** 可空计数的退出摘要：`null` 表示无法确定，调用方不能当作零任务。 */
export type ServerQuitSummary = {
  activeRuns: number | null;
  pausedRuns: number | null;
  pendingApprovals: number | null;
  pendingInteractions: number | null;
  backgroundProcesses: number | null;
  projects: { projectId: string; name?: string }[] | null;
  runs: {
    projectId: string;
    runId: string;
    status: 'running' | 'waiting' | 'pausing' | 'paused' | 'cancelling';
    pendingApprovals: number;
    pendingInteractions: number;
    backgroundProcesses: number;
  }[] | null;
  revision: number;
};
export type ServerStopState = 'ready' | 'preparing' | 'stopping' | 'stopped';
export type PreparedStop = { token: string; summary: ServerQuitSummary };

export type ServerConfig = {
  templates: string;
  database: string;
  stateDir: string;
  worktrees?: string;
  defaults?: ServiceOptions['defaults'];
  log?: ServiceOptions['log'];
  limits?: ServerLimits;
  listen: ServerListen;
  web?: ServerWeb;
  auth?: AuthMode;
  /** `auth: 'bridge'` 时由主进程经私有 IPC 传入的 32 字节随机凭证（64 位十六进制）。 */
  credential?: string;
  /** 业务状态提交后的通知意图。在恢复检查前注册；历史恢复不产生通知。 */
  onNotice?: ServerNoticeListener;
};

export type ServerHandle = {
  address: string;
  close(): Promise<void>;
  /** 读取真实退出摘要；查询失败时返回计数为 null 的摘要，不能当作零任务。 */
  quitSummary(): ServerQuitSummary;
  /** 订阅 Host 业务通知意图；返回取消订阅函数。 */
  subscribeNotices(listener: ServerNoticeListener): () => void;
  /** 冻结或恢复新的外部写请求；返回当前是否处于冻结。 */
  freezeWrites(frozen?: boolean): boolean;
  writesFrozen(): boolean;
  /** 冻结写入、等待已接收的有限请求（有界），返回令牌与摘要；重复调用幂等。 */
  prepareStop(options?: { drainTimeoutMs?: number }): Promise<PreparedStop>;
  /** 撤销准备退出并恢复接收写请求；仅在准备阶段有效。 */
  resume(): void;
  /** 校验令牌后停止监听并关闭 Service 一次；重复调用幂等。 */
  stop(token: string, options?: { drainTimeoutMs?: number }): Promise<void>;
  stopState(): ServerStopState;
};

const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const CREDENTIAL_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_PREPARE_DRAIN_MS = 2_000;
const DEFAULT_STOP_DRAIN_MS = 5_000;

function unknownSummary(): ServerQuitSummary {
  return {
    activeRuns: null,
    pausedRuns: null,
    pendingApprovals: null,
    pendingInteractions: null,
    backgroundProcesses: null,
    projects: null,
    runs: null,
    revision: 0,
  };
}

function check(config: ServerConfig) {
  if (config.auth !== undefined && config.auth !== 'web' && config.auth !== 'bridge') {
    throw Error('INVALID_AUTH_MODE');
  }
  if (config.auth === 'bridge') {
    if (typeof config.credential !== 'string' || config.credential.length === 0)
      throw Error('AUTH_BRIDGE_CREDENTIAL_REQUIRED');
    if (!CREDENTIAL_PATTERN.test(config.credential))
      throw Error('AUTH_BRIDGE_CREDENTIAL_INVALID');
  }
  if (!config.listen || !loopback.has(config.listen.host)) throw Error('INVALID_LISTEN_HOST');
  if (
    !Number.isSafeInteger(config.listen.port) ||
    config.listen.port < 0 ||
    config.listen.port > 65535
  )
    throw Error('INVALID_LISTEN_PORT');
  if (config.web && !('static' in config.web) && !('mount' in config.web))
    throw Error('INVALID_WEB');
  if (config.web && 'static' in config.web && !config.web.static) throw Error('INVALID_WEB');
}

function listen(http: HttpServer, options: ServerListen) {
  return new Promise<void>((resolvePromise, reject) => {
    const cleanup = () => {
      http.off('error', onError);
      http.off('listening', onListening);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onListening = () => {
      cleanup();
      resolvePromise();
    };
    http.once('error', onError);
    http.once('listening', onListening);
    http.listen(options.port, options.host);
  });
}

export type ServerRequestGate = {
  gate: HttpRequestGate;
  /** 只等待调用时已经进入应用的有限请求；之后到达的读请求不拖延退出准备。 */
  waitForAcceptedFinite(timeoutMs: number): Promise<void>;
};

/**
 * 把 HTTP 门、有限请求令牌与排空等待封装在一起。事件流等长连接由 HTTP 层排除，
 * 停止阶段由 Service.close 结束；这里只跟踪已被应用接收的有限请求。
 */
export function createServerRequestGate(acceptsWrites: () => boolean): ServerRequestGate {
  const activeFinite = new Set<number>();
  let requestSequence = 0;
  const drainWaiters = new Set<() => void>();
  const wakeDrain = () => {
    for (const wake of [...drainWaiters]) wake();
  };
  const gate: HttpRequestGate = {
    acceptsWrites,
    started(longLived) {
      if (longLived) return undefined;
      const token = ++requestSequence;
      activeFinite.add(token);
      return token;
    },
    finished(longLived, token) {
      if (longLived || token === undefined) return;
      if (activeFinite.delete(token)) wakeDrain();
    },
  };
  const waitForAcceptedFinite = (timeoutMs: number): Promise<void> => {
    const targets = new Set(activeFinite);
    if (!targets.size || timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolvePromise) => {
      let timer: NodeJS.Timeout | undefined;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        drainWaiters.delete(check);
        resolvePromise();
      };
      const check = () => {
        for (const token of targets) if (activeFinite.has(token)) return;
        done();
      };
      drainWaiters.add(check);
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      check();
    });
  };
  return { gate, waitForAcceptedFinite };
}

export async function startServer(config: ServerConfig): Promise<ServerHandle> {
  check(config);
  const service = new Service({
    templates: config.templates,
    filename: config.database,
    stateDir: config.stateDir,
    worktrees: config.worktrees,
    defaults: config.defaults,
    log: config.log,
    active: config.limits?.active,
    nodes: config.limits?.nodes,
    models: config.limits?.models,
  });
  if (config.onNotice) service.subscribeNotices(config.onNotice);

  const requests = createServerRequestGate(() => service.externalWritesAccepted());
  const { gate, waitForAcceptedFinite } = requests;
  const readQuitSummary = (): ServerQuitSummary => {
    try {
      return service.quitSummary();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = /^[A-Z][A-Z0-9_]{2,63}/.exec(message)?.[0] ?? 'QUIT_SUMMARY_FAILED';
      try {
        config.log?.('quit.summary_failed', { code });
      } catch {
        // 摘要失败已由返回值表示为未知，日志失败不再影响退出流程。
      }
      return unknownSummary();
    }
  };

  const app = createHttp(service, {
    auth: config.auth ?? 'web',
    ...(config.auth === 'bridge' ? { credential: config.credential } : {}),
    gate,
  });
  const http = createHttpServer(app);
  let cleanup: WebCleanup | undefined;
  let closing: Promise<void> | undefined;
  let serverClosed: Promise<void> | undefined;
  let stopState: ServerStopState = 'ready';
  let preparedToken: string | undefined;
  let stoppingToken: string | undefined;
  let prepareInFlight: Promise<PreparedStop> | undefined;
  let stopInFlight: Promise<void> | undefined;
  const closeServer = (): Promise<void> => {
    if (serverClosed) return serverClosed;
    serverClosed = new Promise<void>((resolvePromise, reject) => {
      if (!http.listening) {
        resolvePromise();
        return;
      }
      http.close((error) => (error ? reject(error) : resolvePromise()));
    });
    http.closeIdleConnections();
    return serverClosed;
  };
  /** 最终关闭：只调用一次 Service.close 与页面清理，重复调用共享同一结果。 */
  const finalize = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      const closed = closeServer();
      let failure: unknown;
      try {
        await cleanup?.();
      } catch (error) {
        failure = error;
      }
      try {
        await service.close();
      } catch (error) {
        failure ??= error;
      } finally {
        http.closeAllConnections();
      }
      try {
        await closed;
      } catch (error) {
        failure ??= error;
      }
      if (failure) throw failure;
    })();
    return closing;
  };
  const close = (): Promise<void> => {
    if (stopState === 'ready' || stopState === 'preparing') {
      service.freezeExternalWrites(true);
      stopState = 'stopping';
      stoppingToken = preparedToken;
      preparedToken = undefined;
      prepareInFlight = undefined;
    }
    return finalize().then(() => {
      stopState = 'stopped';
    });
  };
  const quitSummary = (): ServerQuitSummary => readQuitSummary();
  const subscribeNotices = (listener: ServerNoticeListener): (() => void) =>
    service.subscribeNotices(listener);
  const freezeWrites = (frozen = true): boolean => {
    if (stopState === 'stopping' || stopState === 'stopped') {
      service.freezeExternalWrites(true);
      return true;
    }
    service.freezeExternalWrites(frozen);
    return !service.externalWritesAccepted();
  };
  const writesFrozen = (): boolean => !service.externalWritesAccepted();
  const prepareStop = (options: { drainTimeoutMs?: number } = {}): Promise<PreparedStop> => {
    if (prepareInFlight) return prepareInFlight;
    if (stopState === 'preparing' && preparedToken) {
      return Promise.resolve({ token: preparedToken, summary: readQuitSummary() });
    }
    if (stopState !== 'ready') return Promise.reject(Error('INVALID_STOP_STATE'));
    stopState = 'preparing';
    preparedToken = randomBytes(32).toString('hex');
    service.freezeExternalWrites(true);
    const token = preparedToken;
    const task = (async () => {
      await waitForAcceptedFinite(options.drainTimeoutMs ?? DEFAULT_PREPARE_DRAIN_MS);
      if (stopState !== 'preparing') throw Error('INVALID_STOP_STATE');
      return { token, summary: readQuitSummary() };
    })();
    prepareInFlight = task;
    const clear = () => {
      if (prepareInFlight === task) prepareInFlight = undefined;
    };
    task.then(clear, clear);
    return task;
  };
  const resume = (): void => {
    if (stopState === 'ready') return;
    if (stopState !== 'preparing') throw Error('INVALID_STOP_STATE');
    stopState = 'ready';
    preparedToken = undefined;
    prepareInFlight = undefined;
    service.freezeExternalWrites(false);
  };
  const stop = (
    token: string,
    options: { drainTimeoutMs?: number } = {},
  ): Promise<void> => {
    if (stopState === 'stopped') {
      if (token !== stoppingToken && token !== preparedToken)
        return Promise.reject(Error('INVALID_STOP_TOKEN'));
      return finalize().then(() => undefined);
    }
    if (stopState === 'stopping') {
      if (token !== stoppingToken) return Promise.reject(Error('INVALID_STOP_TOKEN'));
      return stopInFlight ?? finalize().then(() => undefined);
    }
    if (stopState !== 'preparing' || !preparedToken)
      return Promise.reject(Error('HOST_NOT_PREPARED'));
    if (token !== preparedToken) return Promise.reject(Error('INVALID_STOP_TOKEN'));
    stopState = 'stopping';
    stoppingToken = token;
    preparedToken = undefined;
    prepareInFlight = undefined;
    service.freezeExternalWrites(true);
    void closeServer().catch(() => undefined);
    const task = (async () => {
      await waitForAcceptedFinite(options.drainTimeoutMs ?? DEFAULT_STOP_DRAIN_MS);
      await finalize();
      stopState = 'stopped';
    })();
    stopInFlight = task;
    task.catch(() => undefined);
    return task;
  };
  try {
    if (config.web) {
      if ('static' in config.web) {
        const directory = resolve(config.web.static);
        app.use(express.static(directory));
        app.get('/{*path}', (_, res) => res.sendFile(resolve(directory, 'index.html')));
      } else {
        const mounted = await config.web.mount(app, http);
        if (typeof mounted === 'function') cleanup = mounted;
      }
    }
    service.recover();
    await listen(http, config.listen);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  const address = http.address();
  if (!address || typeof address === 'string') {
    await close();
    throw Error('INVALID_LISTEN_ADDRESS');
  }
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return {
    address: `http://${host}:${address.port}`,
    close,
    quitSummary,
    subscribeNotices,
    freezeWrites,
    writesFrozen,
    prepareStop,
    resume,
    stop,
    stopState: () => stopState,
  };
}
