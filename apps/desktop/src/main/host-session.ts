import { randomUUID } from 'node:crypto';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  HostLifecycle,
  PROTOCOL_VERSION,
  canHostTransition,
  parseHostToMain,
  type FatalMessage,
  type HostLifecycleState,
  type HostLimits,
  type HostPaths,
  type HostStage,
  type InitMessage,
  type NoticeMessage,
  type PreparedMessage,
  type QuitSummaryMessage,
  type ReadyMessage,
  type ResumedMessage,
  type StoppedMessage,
} from '../shared/control';
import { createDiagnosticId, type LogFields } from '../shared/log';
import type { HostExitInfo, HostProcessHandle } from './host-process';

export type HostFault = {
  stage: HostStage;
  code: string;
  diagnosticId: string;
  message?: string;
};

export type HostLog = (
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR',
  event: string,
  fields?: LogFields,
) => void;

export type HostSessionEvents = {
  onFault?: (fault: HostFault) => void;
  onExit?: (info: { code: number | null; signal: string | null; expected: boolean }) => void;
  onNotice?: (notice: NoticeMessage) => void;
  log?: HostLog;
};

export type HostSessionOptions = {
  generation: string;
  spawn: () => HostProcessHandle;
  paths: HostPaths;
  credential: string;
  limits?: HostLimits;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  stopTimeoutMs?: number;
  killGraceMs?: number;
  verifyReady?: (ready: ReadyMessage) => Promise<void>;
  diagnosticId?: () => string;
  events?: HostSessionEvents;
};

type PendingKind = 'prepareStop' | 'resume' | 'stop' | 'inspectQuit';

type Pending = {
  kind: PendingKind;
  resolve: (message: unknown) => void;
  reject: (fault: HostFault) => void;
  timer: NodeJS.Timeout;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 管理单个 generation 的 Host 子进程与控制握手。
 * 状态机、消息校验和超时与 Electron 无关，可在普通 Node 测试中驱动真实子进程。
 */
export class HostSession {
  readonly generation: string;
  readonly paths: HostPaths;
  private readonly credential: string;
  private readonly limits?: HostLimits;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly verifyReady?: (ready: ReadyMessage) => Promise<void>;
  private readonly diagnosticId: () => string;
  private readonly events: HostSessionEvents;
  private readonly spawnFactory: () => HostProcessHandle;
  private readonly lifecycle = new HostLifecycle('starting');
  private readonly pending = new Map<string, Pending>();
  private readonly exitWaiters: ((info: HostExitInfo) => void)[] = [];

  private child?: HostProcessHandle;
  private processId?: number;
  private exitInfo?: HostExitInfo;
  private helloReceived = false;
  private initRequestId?: string;
  private startStage: HostStage = 'spawn';
  private startupSettled = false;
  private resolveStart?: (ready: ReadyMessage) => void;
  private rejectStart?: (fault: HostFault) => void;
  private startupTimer?: NodeJS.Timeout;
  private prepared?: PreparedMessage;
  private killing = false;
  private faultReported = false;
  private stopAcknowledged = false;
  private ready?: ReadyMessage;
  private prepareInFlight?: Promise<PreparedMessage>;

  constructor(options: HostSessionOptions) {
    this.generation = options.generation;
    this.paths = options.paths;
    this.credential = options.credential;
    this.limits = options.limits;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? 1000;
    this.verifyReady = options.verifyReady;
    this.diagnosticId = options.diagnosticId ?? createDiagnosticId;
    this.events = options.events ?? {};
    this.spawnFactory = options.spawn;
  }

  get state(): HostLifecycleState {
    return this.lifecycle.state;
  }

  get pid(): number | undefined {
    return this.processId;
  }

  get readyInfo(): ReadyMessage | undefined {
    return this.ready;
  }

  start(): Promise<ReadyMessage> {
    if (this.child) {
      return Promise.reject(this.makeFault('HOST_ALREADY_STARTED', 'spawn'));
    }
    return new Promise<ReadyMessage>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
      this.startupTimer = setTimeout(() => {
        void this.failStartup('HOST_START_TIMEOUT', this.startStage);
      }, this.startupTimeoutMs);
      try {
        this.child = this.spawnFactory();
      } catch {
        void this.failStartup('HOST_SPAWN_FAILED', 'spawn');
        return;
      }
      this.processId = this.child.pid;
      this.startStage = 'hello';
      this.log('INFO', 'host.spawn', {
        generation: this.generation,
        pid: this.processId ?? 0,
      });
      this.attachChild(this.child);
    });
  }

  async prepareStop(): Promise<PreparedMessage> {
    if (this.prepareInFlight) return this.prepareInFlight;
    if (this.lifecycle.state !== 'ready') {
      throw this.makeFault('HOST_NOT_READY', 'stop');
    }
    const run = (async () => {
      const message = await this.request<PreparedMessage>(
        'prepareStop',
        ['ready'],
        (requestId) => ({
          type: 'prepareStop',
          protocol: PROTOCOL_VERSION,
          generation: this.generation,
          requestId,
        }),
        this.requestTimeoutMs,
        'stop',
      );
      if (this.lifecycle.state !== 'ready') throw this.makeFault('HOST_FAULTED', 'stop');
      this.lifecycle.transition('preparing');
      this.prepared = message;
      this.log('INFO', 'host.prepareStop', {
        generation: this.generation,
        requestId: message.requestId,
        known: message.summary.activeRuns !== null,
      });
      return message;
    })();
    this.prepareInFlight = run;
    try {
      return await run;
    } finally {
      this.prepareInFlight = undefined;
    }
  }

  async resume(): Promise<void> {
    if (this.lifecycle.state !== 'preparing') {
      throw this.makeFault('HOST_NOT_PREPARED', 'stop');
    }
    await this.request<ResumedMessage>(
      'resume',
      ['preparing'],
      (requestId) => ({
        type: 'resume',
        protocol: PROTOCOL_VERSION,
        generation: this.generation,
        requestId,
      }),
      this.requestTimeoutMs,
      'stop',
    );
    if (this.lifecycle.state !== 'preparing') throw this.makeFault('HOST_FAULTED', 'stop');
    this.lifecycle.transition('ready');
    this.prepared = undefined;
    this.log('INFO', 'host.resumed', { generation: this.generation });
  }

  async inspectQuit(): Promise<QuitSummaryMessage> {
    return this.request<QuitSummaryMessage>(
      'inspectQuit',
      ['ready', 'preparing'],
      (requestId) => ({
        type: 'inspectQuit',
        protocol: PROTOCOL_VERSION,
        generation: this.generation,
        requestId,
      }),
      this.requestTimeoutMs,
      'stop',
    );
  }

  async stop(token: string): Promise<void> {
    if (this.lifecycle.state !== 'preparing' || !this.prepared) {
      throw this.makeFault('HOST_NOT_PREPARED', 'stop');
    }
    if (token !== this.prepared.token) {
      throw this.makeFault('INVALID_STOP_TOKEN', 'stop');
    }
    const response = this.request<StoppedMessage>(
      'stop',
      ['preparing'],
      (requestId) => ({
        type: 'stop',
        protocol: PROTOCOL_VERSION,
        generation: this.generation,
        requestId,
        token,
      }),
      this.stopTimeoutMs,
      'stop',
    );
    if (this.lifecycle.state === 'preparing') this.lifecycle.transition('stopping');
    const stopped = await response;
    this.prepared = undefined;
    this.prepareInFlight = undefined;
    this.log('INFO', 'host.stopped', {
      generation: this.generation,
      requestId: stopped.requestId,
      code: stopped.code ?? '',
    });
    const exited = await this.waitForExit(2000);
    if (!exited) {
      this.log('WARN', 'host.exit.timeout', { generation: this.generation });
      await this.terminateChild();
    }
  }

  /** 用于退出、重试或异常收尾；等待子进程真正退出后才返回。 */
  async terminate(): Promise<void> {
    if (this.lifecycle.state === 'starting' && !this.startupSettled) {
      const fault = this.makeFault('HOST_TERMINATED', this.startStage);
      this.startupSettled = true;
      this.clearStartupTimer();
      if (canHostTransition(this.lifecycle.state, 'fault')) this.lifecycle.transition('fault');
      this.rejectAllPending(fault);
      const reject = this.rejectStart;
      this.resolveStart = undefined;
      this.rejectStart = undefined;
      reject?.(fault);
    } else if (
      this.lifecycle.state === 'ready' ||
      this.lifecycle.state === 'preparing' ||
      this.lifecycle.state === 'stopping'
    ) {
      const fault = this.makeFault('HOST_TERMINATED', this.lifecycle.state === 'ready' ? 'runtime' : 'stop');
      if (canHostTransition(this.lifecycle.state, 'fault')) this.lifecycle.transition('fault');
      this.rejectAllPending(fault);
    }
    this.killing = true;
    await this.terminateChild();
  }

  private attachChild(child: HostProcessHandle): void {
    child.onMessage((message) => this.handleMessage(message));
    child.onStderr((line) => this.log('WARN', 'host.stderr', { line }));
    child.onExit((info) => this.handleChildExit(info));
  }

  private handleMessage(raw: unknown): void {
    if (this.lifecycle.state === 'stopped') return;
    const parsed = parseHostToMain(raw, {
      generation: this.generation,
      ...(this.processId !== undefined ? { pid: this.processId } : {}),
    });
    if (!parsed.ok) {
      this.log('WARN', 'host.message.invalid', {
        code: parsed.code,
        state: this.lifecycle.state,
      });
      if (this.lifecycle.state === 'starting') {
        void this.failStartup('HOST_PROTOCOL_ERROR', this.startStage, { message: parsed.code });
      } else if (this.lifecycle.state === 'stopping') {
        this.failRuntime('HOST_PROTOCOL_ERROR', 'stop');
      } else {
        this.failRuntime('HOST_PROTOCOL_ERROR', 'runtime');
      }
      return;
    }
    const message = parsed.value;
    switch (message.type) {
      case 'hello':
        this.onHello(message);
        break;
      case 'ready':
        void this.onReady(message);
        break;
      case 'fatal':
        this.onFatal(message);
        break;
      case 'notice':
        this.log('INFO', 'host.notice', {
          projectId: message.projectId,
          runId: message.runId,
          kind: message.kind,
        });
        this.events.onNotice?.(message);
        break;
      case 'prepared':
        this.onResponse('prepareStop', message.requestId, message);
        break;
      case 'resumed':
        this.onResponse('resume', message.requestId, message);
        break;
      case 'stopped':
        this.onResponse('stop', message.requestId, message);
        break;
      case 'quitSummary':
        this.onResponse('inspectQuit', message.requestId, message);
        break;
    }
  }

  private onHello(message: { protocol: number; generation: string; pid: number }): void {
    if (this.lifecycle.state !== 'starting' || this.helloReceived) {
      this.protocolFault('UNEXPECTED_HELLO');
      return;
    }
    this.helloReceived = true;
    this.startStage = 'init';
    this.log('INFO', 'host.hello', {
      generation: this.generation,
      pid: message.pid,
    });
    this.initRequestId = randomUUID();
    const init: InitMessage = {
      type: 'init',
      protocol: PROTOCOL_VERSION,
      generation: this.generation,
      requestId: this.initRequestId,
      paths: this.paths,
      credential: this.credential,
      ...(this.limits ? { limits: this.limits } : {}),
    };
    this.log('INFO', 'host.init.sent', {
      generation: this.generation,
      requestId: this.initRequestId,
    });
    if (!this.child?.send(init)) {
      void this.failStartup('HOST_CHANNEL_FAILED', 'init');
    }
  }

  private async onReady(message: ReadyMessage): Promise<void> {
    if (this.lifecycle.state !== 'starting') {
      this.protocolFault('UNEXPECTED_READY');
      return;
    }
    if (!this.initRequestId || message.requestId !== this.initRequestId) {
      void this.failStartup('REQUEST_ID_MISMATCH', 'init');
      return;
    }
    if (this.verifyReady) {
      try {
        await Promise.race([
          this.verifyReady(message),
          delay(this.requestTimeoutMs).then(() => {
            throw Error('HOST_VERIFY_TIMEOUT');
          }),
        ]);
      } catch (error) {
        if (this.lifecycle.state !== 'starting') return;
        const code =
          error instanceof Error && error.message === 'HOST_VERIFY_TIMEOUT'
            ? 'HOST_VERIFY_TIMEOUT'
            : 'HOST_VERIFY_FAILED';
        await this.failStartup(code, 'init');
        return;
      }
    }
    if (this.lifecycle.state !== 'starting') return;
    this.clearStartupTimer();
    this.lifecycle.transition('ready');
    this.ready = message;
    this.startupSettled = true;
    this.log('INFO', 'host.ready', {
      generation: this.generation,
      pid: message.pid,
      port: message.port,
      pendingProjects: message.recovery.pendingProjects,
    });
    const resolve = this.resolveStart;
    this.resolveStart = undefined;
    this.rejectStart = undefined;
    resolve?.(message);
  }

  private onFatal(message: FatalMessage): void {
    const options = { diagnosticId: message.diagnosticId, ...(message.message ? { message: message.message } : {}) };
    if (this.lifecycle.state === 'starting') {
      void this.failStartup(message.code, message.stage, options);
      return;
    }
    this.failRuntime(message.code, message.stage, options);
  }

  private onResponse(kind: PendingKind, requestId: string, message: unknown): void {
    const pending = this.pending.get(requestId);
    if (!pending || pending.kind !== kind) {
      this.log('WARN', 'host.response.unexpected', { kind, requestId });
      this.protocolFault('REQUEST_ID_MISMATCH');
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    if (kind === 'stop') {
      this.stopAcknowledged = true;
      if (this.lifecycle.state === 'stopping') this.lifecycle.transition('stopped');
    }
    pending.resolve(message);
  }

  private protocolFault(code: string): void {
    if (this.lifecycle.state === 'starting') {
      void this.failStartup(code, this.startStage);
    } else if (this.lifecycle.state === 'stopping') {
      this.failRuntime(code, 'stop');
    } else {
      this.failRuntime(code, 'runtime');
    }
  }

  private handleChildExit(info: HostExitInfo): void {
    this.exitInfo = info;
    for (const waiter of this.exitWaiters.splice(0)) waiter(info);
    const expected =
      this.killing ||
      this.stopAcknowledged ||
      this.lifecycle.state === 'fault' ||
      this.lifecycle.state === 'stopped';
    this.log(expected ? 'INFO' : 'WARN', 'host.exit', {
      generation: this.generation,
      code: info.code ?? -1,
      signal: info.signal ?? '',
      expected,
    });
    if (!expected) {
      if (this.lifecycle.state === 'starting') {
        void this.failStartup('HOST_EXITED', this.startStage);
      } else if (this.lifecycle.state === 'stopping') {
        this.failRuntime('HOST_EXITED', 'stop');
      } else if (this.lifecycle.state === 'ready' || this.lifecycle.state === 'preparing') {
        this.failRuntime('HOST_EXITED', 'runtime');
      }
    }
    this.events.onExit?.({
      code: info.code,
      signal: info.signal,
      expected,
    });
  }

  private request<T>(
    kind: PendingKind,
    expectedState: HostLifecycleState | readonly HostLifecycleState[],
    build: (requestId: string) => Record<string, unknown>,
    timeoutMs: number,
    stage: HostStage,
  ): Promise<T> {
    const allowed = Array.isArray(expectedState) ? expectedState : [expectedState];
    if (!allowed.includes(this.lifecycle.state)) {
      return Promise.reject(this.makeFault('HOST_INVALID_STATE', stage));
    }
    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.failRuntime('HOST_REQUEST_TIMEOUT', stage);
        const still = this.pending.get(requestId);
        if (still) {
          this.pending.delete(requestId);
          still.reject(this.makeFault('HOST_REQUEST_TIMEOUT', stage));
        }
      }, timeoutMs);
      this.pending.set(requestId, {
        kind,
        resolve: (message) => resolve(message as T),
        reject,
        timer,
      });
      if (!this.child?.send(build(requestId))) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(this.makeFault('HOST_CHANNEL_FAILED', stage));
      }
    });
  }

  private async failStartup(
    code: string,
    stage: HostStage,
    options: { diagnosticId?: string; message?: string } = {},
  ): Promise<void> {
    if (this.startupSettled) return;
    this.startupSettled = true;
    this.clearStartupTimer();
    const fault = this.makeFault(code, stage, options.diagnosticId, options.message);
    if (canHostTransition(this.lifecycle.state, 'fault')) this.lifecycle.transition('fault');
    this.rejectAllPending(fault);
    const reject = this.rejectStart;
    this.resolveStart = undefined;
    this.rejectStart = undefined;
    this.log('ERROR', 'host.startup.failed', {
      generation: this.generation,
      code: fault.code,
      stage: fault.stage,
      diagnosticId: fault.diagnosticId,
    });
    this.killing = true;
    await this.terminateChild();
    reject?.(fault);
  }

  private failRuntime(
    code: string,
    stage: HostStage,
    options: { diagnosticId?: string; message?: string } = {},
  ): void {
    if (this.lifecycle.state === 'fault' || this.lifecycle.state === 'stopped') return;
    if (this.lifecycle.state === 'starting') {
      void this.failStartup(code, stage, options);
      return;
    }
    const fault = this.makeFault(code, stage, options.diagnosticId, options.message);
    if (canHostTransition(this.lifecycle.state, 'fault')) this.lifecycle.transition('fault');
    this.clearStartupTimer();
    this.rejectAllPending(fault);
    if (!this.faultReported) {
      this.faultReported = true;
      this.log('ERROR', 'host.fault', {
        generation: this.generation,
        code: fault.code,
        stage: fault.stage,
        diagnosticId: fault.diagnosticId,
      });
      this.events.onFault?.(fault);
    }
    void this.terminateChild();
  }

  private rejectAllPending(fault: HostFault): void {
    for (const [requestId, pending] of this.pending) {
      this.pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.reject(fault);
    }
  }

  private async terminateChild(): Promise<void> {
    const child = this.child;
    if (!child || this.exitInfo) return;
    this.killing = true;
    const term = this.waitForExit(this.killGraceMs);
    child.kill('SIGTERM');
    if (await term) return;
    const kill = this.waitForExit(Math.max(this.killGraceMs, 1000));
    child.kill('SIGKILL');
    await kill;
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exitInfo) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, timeoutMs);
      this.exitWaiters.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private clearStartupTimer(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
  }

  private makeFault(
    code: string,
    stage: HostStage,
    diagnosticId?: string,
    message?: string,
  ): HostFault {
    return {
      stage,
      code,
      diagnosticId: diagnosticId ?? this.diagnosticId(),
      ...(message ? { message } : {}),
    };
  }

  private log(level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR', event: string, fields?: LogFields): void {
    try {
      this.events.log?.(level, event, fields);
    } catch {
      // 日志失败不影响握手与退出。
    }
  }
}
