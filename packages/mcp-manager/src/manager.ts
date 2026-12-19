import {
  McpConnection,
  McpError,
  contentDigest,
  stableStringify,
  type McpCallOptions,
  type McpCallResult,
  type McpClientOptions,
  type McpConnectionIdentity,
  type McpDiagnostic,
  type McpErrorCode,
  type McpProbeResult,
  type McpToolCatalog,
  type McpTransportFactory,
} from '@weave/mcp-client';
import {
  extractCredentialRefs,
  resolveTransportTemplates,
  targetFingerprint,
  validateServerConfig,
  type McpServerConfig,
  type McpServerConfigInput,
  type McpValidationResult,
} from './config.ts';

export type McpManagerErrorCode =
  | 'MCP_INVALID_CONFIG'
  | 'MCP_VERSION_CONFLICT'
  | 'MCP_DISABLED'
  | 'MCP_SERVER_NOT_FOUND'
  | 'MCP_CREDENTIALS_MISSING'
  | 'MCP_CLEANUP_PENDING'
  | 'MCP_CATALOG_INCOMPLETE'
  | 'MCP_CATALOG_CHANGED'
  | 'MCP_UNAVAILABLE'
  | 'MCP_ABORTED'
  | 'MCP_IN_USE'
  | 'MCP_DISPOSED';

export class McpManagerError extends Error {
  readonly code: McpManagerErrorCode;
  readonly diagnostics: readonly McpDiagnostic[];
  readonly details?: unknown;

  constructor(code: McpManagerErrorCode, message: string, options: { diagnostics?: readonly McpDiagnostic[]; details?: unknown; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'McpManagerError';
    this.code = code;
    this.diagnostics = options.diagnostics ?? [];
    this.details = options.details;
  }
}

export type McpManagerClock = {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type McpManagerOptions = {
  credentialResolver?: (ref: string) => string | undefined | null | Promise<string | undefined | null>;
  clock?: McpManagerClock;
  random?: () => number;
  createClient?: (options: McpClientOptions) => McpConnection;
  transportFactory?: McpTransportFactory;
  /** Uptime after which a connected slot resets its reconnect attempt counter; defaults to 60000ms. */
  stableResetMs?: number;
  /** Probe budget; defaults to 10000ms. */
  probeTimeoutMs?: number;
  onEvent?: (event: McpManagerEvent) => void;
};

export type McpConnectionPurpose = 'probe' | 'catalog' | 'business';

export type McpAcquireRequest = {
  connectionId: string;
  purpose: 'catalog' | 'business';
  workspaceId?: string;
  runId?: string;
  instanceId?: string;
  signal?: AbortSignal;
  /** Business connections that know the catalog revision reject a changed fresh catalog. */
  expectedCatalogRevision?: string;
};

export type McpLease = {
  readonly leaseId: string;
  readonly connectionId: string;
  readonly purpose: 'catalog' | 'business';
  readonly serverId: string;
  readonly workspaceId?: string;
  readonly runId?: string;
  readonly instanceId?: string;
  readonly configGeneration: number;
  readonly connectionGeneration: number;
  readonly catalog: McpToolCatalog;
  readonly released: boolean;
  callTool(rawName: string, args?: Record<string, unknown>, options?: McpCallOptions): Promise<McpCallResult>;
  release(): Promise<void>;
};

export type McpCatalogCache = {
  catalog: McpToolCatalog;
  revision: string;
  cachedAt: number;
  stale: boolean;
};

export type McpManagedState = 'disabled' | 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'waiting-credentials' | 'failed' | 'cleanup-pending';

export type McpManagedStatus = {
  connectionId: string;
  serverId: string;
  name: string;
  enabled: boolean;
  configVersion: number;
  state: McpManagedState;
  /** Latest connection/config generation created for this entry. */
  generation: number;
  configGeneration: number;
  attempt: number;
  maxAttempts: number;
  activeLeases: number;
  lastError?: { code: string; message: string; retryable?: boolean };
  lastVerifiedAt?: number;
  missingCredentials?: string[];
  catalog?: { revision: string; stale: boolean; cachedAt: number; toolCount: number };
  cleanupPending?: { message: string };
};

export type McpManagerEvent =
  | { type: 'status'; connectionId: string; generation: number; status: McpManagedStatus }
  | { type: 'catalog'; connectionId: string; generation: number; catalog: McpCatalogCache };

export type McpApplyResult = {
  config: McpServerConfig;
  status: McpManagedStatus;
  fingerprint: string;
};

export type McpDisposeResult = {
  cleanupPending: string[];
};

type SlotState = 'connecting' | 'connected' | 'reconnecting' | 'waiting-credentials' | 'failed' | 'cleanup-pending';

type SlotDims = { workspaceId?: string; runId?: string; instanceId?: string };

type CleanupEntry = {
  slot?: Slot;
  client: McpConnection;
  message: string;
  error?: McpError;
};

type BackgroundState = {
  running: boolean;
  attempt: number;
  timer?: unknown;
  controller?: AbortController;
  promise?: Promise<void>;
  waitingCredentials?: string[];
  lastError?: McpManagerError;
  gaveUp: boolean;
};

type RecordState = {
  config: McpServerConfig;
  fingerprint: string;
  targetGeneration: number;
  connectionGeneration: number;
  slots: Map<string, Slot>;
  catalogCache?: McpCatalogCache;
  cleanupPending: CleanupEntry[];
  background: BackgroundState;
};

type Slot = {
  id: string;
  key: string;
  record: RecordState;
  purpose: 'catalog' | 'business';
  dims: SlotDims;
  serverId: string;
  refs: number;
  leases: Set<LeaseImpl>;
  closed: boolean;
  connection?: McpConnection;
  connectionGeneration: number;
  state: SlotState;
  attempt: number;
  lastError?: McpManagerError;
  missingCredentials?: string[];
  stableTimer?: unknown;
  reconnectTimer?: unknown;
  connectingController?: AbortController;
  catalog?: McpToolCatalog;
  expectedCatalogRevision?: string;
  exclusiveKey?: string;
  exclusiveRelease?: () => void;
  credentialDigest?: string;
  ready?: Promise<{ ok: true } | { ok: false; error: McpManagerError }>;
  background?: boolean;
};

type LeaseImpl = McpLease & { slot: Slot; releasedFlag: boolean };

type ResolvedCredentials = {
  values: Map<string, string>;
  missing: string[];
  digest?: string;
};

const defaultClock: McpManagerClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function toManagerError(error: unknown): McpManagerError {
  if (error instanceof McpManagerError) return error;
  if (error instanceof McpError) {
    const code = (() => {
      if (error.code === 'MCP_CREDENTIALS_UNAVAILABLE') return 'MCP_CREDENTIALS_MISSING';
      if (error.code === 'MCP_CLEANUP_PENDING') return 'MCP_CLEANUP_PENDING';
      if (error.code === 'MCP_ABORTED') return 'MCP_ABORTED';
      if (error.code === 'MCP_CATALOG_INCOMPLETE' as string) return 'MCP_CATALOG_INCOMPLETE';
      if (error.code === 'MCP_CATALOG_CHANGED' as string) return 'MCP_CATALOG_CHANGED';
      return 'MCP_UNAVAILABLE';
    })() as McpManagerErrorCode;
    return new McpManagerError(code, error.message, { details: error.details, cause: error });
  }
  return new McpManagerError('MCP_UNAVAILABLE', errorMessage(error), { cause: error });
}

function credentialsFromTransport(transport: McpServerConfig['transport']): Map<string, string> {
  const values = new Map<string, string>();
  const entries = transport.type === 'stdio' ? Object.entries(transport.env ?? {}) : Object.entries(transport.headers ?? {});
  for (const [key, value] of entries) values.set(key, value);
  return values;
}

export class McpManager {
  private readonly options: McpManagerOptions;
  private readonly clock: McpManagerClock;
  private readonly random: () => number;
  private readonly records = new Map<string, RecordState>();
  private readonly listeners = new Set<(event: McpManagerEvent) => void>();
  private readonly exclusive = new Map<string, { holder?: string; waiters: ExclusiveWaiter[] }>();
  private readonly stableResetMs: number;
  private readonly probeTimeoutMs: number;
  private counter = 0;
  private operationCounter = 0;
  private disposed = false;
  private readonly activeProbes = new Set<{ controller: AbortController; connection?: McpConnection }>();

  constructor(options: McpManagerOptions = {}) {
    this.options = options;
    this.clock = options.clock ?? defaultClock;
    this.random = options.random ?? Math.random;
    this.stableResetMs = options.stableResetMs ?? 60_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
    if (!Number.isFinite(this.stableResetMs) || this.stableResetMs <= 0) throw new McpManagerError('MCP_INVALID_CONFIG', 'stableResetMs must be a positive finite number');
    if (!Number.isFinite(this.probeTimeoutMs) || this.probeTimeoutMs <= 0) throw new McpManagerError('MCP_INVALID_CONFIG', 'probeTimeoutMs must be a positive finite number');
  }

  /** Return a defensive copy of one stored configuration without opening connections. */
  config(connectionId: string): McpServerConfig | undefined {
    const record = this.records.get(connectionId);
    return record === undefined ? undefined : structuredClone(record.config);
  }

  /** Return defensive copies of all stored configurations in insertion order. */
  configs(): McpServerConfig[] {
    return [...this.records.values()].map((record) => structuredClone(record.config));
  }

  /**
   * Restore persisted configurations without resolving credentials or opening connections.
   * Invalid entries are skipped and reported in the returned diagnostics.
   */
  hydrate(inputs: readonly unknown[]): McpDiagnostic[] {
    const diagnostics: McpDiagnostic[] = [];
    for (const input of inputs) {
      const validation = validateServerConfig(input);
      if (!validation.ok || validation.config === undefined) {
        diagnostics.push(...validation.diagnostics);
        continue;
      }
      if (this.records.has(validation.config.connectionId)) {
        diagnostics.push({
          code: 'MCP_INVALID_CONFIG',
          message: `duplicate persisted MCP configuration "${validation.config.connectionId}"`,
          field: 'connectionId',
        });
        continue;
      }
      const record = this.createRecord(validation.config);
      this.records.set(validation.config.connectionId, record);
    }
    return diagnostics;
  }

  /** Validate one versioned config without resolving credentials or opening connections. */
  validate(input: unknown): McpValidationResult {
    return validateServerConfig(input);
  }

  subscribe(listener: (event: McpManagerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: McpManagerEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // Event listeners must not break the manager state machine.
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore individual listener failure.
      }
    }
  }

  private emitStatus(record: RecordState): void {
    const status = this.buildStatus(record);
    this.emit({ type: 'status', connectionId: record.config.connectionId, generation: status.generation, status });
  }

  private emitCatalog(record: RecordState): void {
    if (record.catalogCache === undefined) return;
    this.emit({
      type: 'catalog',
      connectionId: record.config.connectionId,
      generation: record.connectionGeneration,
      catalog: record.catalogCache,
    });
  }

  private createRecord(config: McpServerConfig): RecordState {
    return {
      config,
      fingerprint: targetFingerprint(config),
      targetGeneration: 1,
      connectionGeneration: 0,
      slots: new Map(),
      cleanupPending: [],
      background: { running: false, attempt: 0, gaveUp: false },
    };
  }

  private errorStatus(record: RecordState, error: McpManagerError): { code: string; message: string; retryable?: boolean } {
    return { code: error.code, message: error.message, ...(error.code === 'MCP_UNAVAILABLE' || error.code === 'MCP_CREDENTIALS_MISSING' ? { retryable: true } : {}) };
  }

  /** Update versioned config. Only matching entries rebuild; name-only updates keep live connections. */
  async apply(
    input: McpServerConfigInput | unknown,
    options: { expectedVersion?: number; connect?: boolean } = {},
  ): Promise<McpApplyResult> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    const validation = validateServerConfig(input);
    if (!validation.ok || validation.config === undefined) {
      throw new McpManagerError('MCP_INVALID_CONFIG', validation.diagnostics.map(item => item.message).join('; ') || 'invalid MCP server config', { diagnostics: validation.diagnostics });
    }
    let config = validation.config;
    const rawVersionProvided = isRecord(input) && input.version !== undefined;
    const existing = this.records.get(config.connectionId);
    if (existing === undefined) {
      if (rawVersionProvided && config.version < 1) throw new McpManagerError('MCP_INVALID_CONFIG', 'version must be a positive safe integer', { diagnostics: validation.diagnostics });
      if (!rawVersionProvided) config = { ...config, version: 1 };
      if (options.expectedVersion !== undefined && options.expectedVersion !== 0 && options.expectedVersion !== config.version) {
        throw new McpManagerError('MCP_VERSION_CONFLICT', `expected version ${options.expectedVersion} does not match current version 0`, { details: { currentVersion: 0 } });
      }
      const record = this.createRecord(config);
      this.records.set(config.connectionId, record);
      this.emitStatus(record);
      if (config.enabled && options.connect !== false) await this.startEnabledRecord(record);
      return { config, status: this.buildStatus(record), fingerprint: record.fingerprint };
    }
    const current = existing.config;
    if (options.expectedVersion !== undefined && options.expectedVersion !== current.version) {
      throw new McpManagerError('MCP_VERSION_CONFLICT', `expected version ${options.expectedVersion} does not match current version ${current.version}`, { details: { currentVersion: current.version } });
    }
    if (rawVersionProvided) {
      if (config.version <= current.version) {
        throw new McpManagerError('MCP_VERSION_CONFLICT', `config version ${config.version} must be greater than current version ${current.version}`, { details: { currentVersion: current.version } });
      }
    } else {
      config = { ...config, version: current.version + 1 };
    }
    if (config.enabled && existing.cleanupPending.length > 0) {
      await this.confirmCleanup(existing);
      if (existing.cleanupPending.length > 0) {
        throw new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed; restart is blocked');
      }
      this.emitStatus(existing);
    }
    const oldFingerprint = existing.fingerprint;
    const newFingerprint = targetFingerprint(config);
    const targetChanged = oldFingerprint !== newFingerprint;
    const wasEnabled = current.enabled;
    const willEnable = config.enabled;
    existing.config = config;
    existing.fingerprint = newFingerprint;
    if (targetChanged) existing.catalogCache = undefined;
    if (targetChanged || wasEnabled !== willEnable) existing.targetGeneration += 1;
    if (targetChanged || !willEnable) {
      await this.stopRecordConnections(existing, { disable: !willEnable });
    }
    if (!willEnable) {
      this.resetBackground(existing);
      this.emitStatus(existing);
      return { config, status: this.buildStatus(existing), fingerprint: existing.fingerprint };
    }
    if (!wasEnabled || targetChanged) {
      if (options.connect === false) {
        this.emitStatus(existing);
        return { config, status: this.buildStatus(existing), fingerprint: existing.fingerprint };
      }
      if (existing.cleanupPending.length > 0) {
        this.emitStatus(existing);
        return { config, status: this.buildStatus(existing), fingerprint: existing.fingerprint };
      }
      this.resetBackground(existing);
      await this.runBackgroundAttempt(existing);
    }
    this.emitStatus(existing);
    return { config, status: this.buildStatus(existing), fingerprint: existing.fingerprint };
  }

  private async startEnabledRecord(record: RecordState): Promise<void> {
    this.resetBackground(record);
    await this.runBackgroundAttempt(record);
  }

  private resetBackground(record: RecordState): void {
    const background = record.background;
    if (background.timer !== undefined) {
      this.clock.clearTimeout(background.timer);
      background.timer = undefined;
    }
    background.controller?.abort(new Error('background attempt reset'));
    background.controller = undefined;
    background.promise = undefined;
    background.running = false;
    background.attempt = 0;
    background.waitingCredentials = undefined;
    background.lastError = undefined;
    background.gaveUp = false;
  }

  private async cancelBackground(record: RecordState): Promise<void> {
    const background = record.background;
    if (background.timer !== undefined) {
      this.clock.clearTimeout(background.timer);
      background.timer = undefined;
    }
    const controller = background.controller;
    const promise = background.promise;
    if (controller !== undefined) controller.abort(new Error('background attempt cancelled'));
    if (promise !== undefined) await promise.catch(() => undefined);
    background.running = false;
    background.promise = undefined;
    background.controller = undefined;
  }

  private async stopRecordConnections(record: RecordState, options: { disable: boolean }): Promise<void> {
    await this.cancelBackground(record);
    record.background.waitingCredentials = undefined;
    record.background.lastError = undefined;
    record.background.gaveUp = false;
    for (const slot of [...record.slots.values()]) {
      await this.closeSlot(slot, { removeFromRecord: true });
    }
    if (options.disable) {
      // A disabled record keeps its catalog diagnostics but no live generation.
      record.catalogCache = record.catalogCache === undefined ? undefined : { ...record.catalogCache, stale: true };
    }
  }

  private async runBackgroundAttempt(record: RecordState): Promise<void> {
    const background = record.background;
    if (this.disposed || !record.config.enabled || background.running || record.cleanupPending.length > 0) return;
    if (background.timer !== undefined) {
      this.clock.clearTimeout(background.timer);
      background.timer = undefined;
    }
    background.running = true;
    const controller = new AbortController();
    background.controller = controller;
    background.promise = (async () => {
      try {
        const lease = await this.acquireInternal(record, { connectionId: record.config.connectionId, purpose: 'catalog', signal: controller.signal }, { background: true });
        await lease.release();
        if (background.controller !== controller) return;
        background.attempt = 0;
        background.waitingCredentials = undefined;
        background.lastError = undefined;
        background.gaveUp = false;
      } catch (error) {
        if (background.controller !== controller || this.disposed || controller.signal.aborted) return;
        const failure = toManagerError(error);
        if (failure.code === 'MCP_CLEANUP_PENDING') {
          // Cleanup pending blocks further starts until confirmed.
          background.lastError = failure;
          background.gaveUp = true;
          return;
        }
        if (failure.code === 'MCP_CREDENTIALS_MISSING') {
          const missing = isRecord(failure.details) && Array.isArray((failure.details as { missing?: unknown }).missing)
            ? (failure.details as { missing: string[] }).missing
            : extractCredentialRefs(record.config);
          background.waitingCredentials = [...missing];
          background.lastError = undefined;
          // Missing credentials do not consume reconnect attempts.
          return;
        }
        background.lastError = failure;
        background.attempt += 1;
        const policy = record.config.reconnect;
        if (policy.enabled && background.attempt <= policy.maxAttempts) {
          const delay = this.backoffDelay(record, background.attempt);
          background.timer = this.clock.setTimeout(() => {
            background.timer = undefined;
            void this.runBackgroundAttempt(record);
          }, delay);
        } else {
          background.gaveUp = true;
        }
      } finally {
        if (background.controller === controller) {
          background.running = false;
          background.controller = undefined;
          background.promise = undefined;
          if (!this.disposed) this.emitStatus(record);
        }
      }
    })();
    await background.promise;
  }

  private backoffDelay(record: RecordState, attempt: number): number {
    const policy = record.config.reconnect;
    const base = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** Math.max(0, attempt - 1));
    const jitter = 0.9 + 0.2 * this.random();
    return Math.max(1, Math.min(policy.maxDelayMs, Math.round(base * jitter)));
  }

  private slotKey(record: RecordState, purpose: 'catalog' | 'business', dims: SlotDims): string {
    return JSON.stringify({
      connectionId: record.config.connectionId,
      configGeneration: record.targetGeneration,
      purpose,
      workspaceId: dims.workspaceId ?? null,
      runId: dims.runId ?? null,
      instanceId: dims.instanceId ?? null,
    });
  }

  private async confirmCleanup(record: RecordState): Promise<boolean> {
    if (record.cleanupPending.length === 0) return false;
    const remaining: CleanupEntry[] = [];
    for (const entry of record.cleanupPending) {
      let result;
      try {
        result = await entry.client.close();
      } catch (error) {
        result = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
      }
      if (result.closed) {
        entry.slot?.exclusiveRelease?.();
        if (entry.slot !== undefined) entry.slot.exclusiveRelease = undefined;
      } else {
        remaining.push({ ...entry, error: result.error ?? entry.error });
      }
    }
    record.cleanupPending = remaining;
    return remaining.length > 0;
  }

  private markCleanupPending(record: RecordState, slot: Slot | undefined, client: McpConnection, message: string, error?: McpError): void {
    if (!record.cleanupPending.some(entry => entry.client === client)) {
      record.cleanupPending.push({ ...(slot === undefined ? {} : { slot }), client, message, ...(error === undefined ? {} : { error }) });
    }
  }

  private async closeSlot(slot: Slot, options: { removeFromRecord?: boolean } = {}): Promise<void> {
    if (slot.closed && slot.connection === undefined) return;
    slot.closed = true;
    const record = slot.record;
    if (slot.stableTimer !== undefined) {
      this.clock.clearTimeout(slot.stableTimer);
      slot.stableTimer = undefined;
    }
    if (slot.reconnectTimer !== undefined) {
      this.clock.clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = undefined;
    }
    slot.connectingController?.abort(new Error('slot closed'));
    slot.connectingController = undefined;
    if (options.removeFromRecord !== false && record.slots.get(slot.key) === slot) record.slots.delete(slot.key);
    const client = slot.connection;
    slot.connection = undefined;
    if (client !== undefined) {
      let result;
      try {
        result = await client.close();
      } catch (error) {
        result = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
      }
      if (!result.closed) {
        this.markCleanupPending(record, slot, client, result.error?.message ?? 'MCP connection cleanup did not finish', result.error);
        slot.state = 'cleanup-pending';
        this.emitStatus(record);
        return;
      }
    }
    if (record.cleanupPending.some(entry => entry.slot === slot)) {
      // Cleanup of an earlier client is still unconfirmed; keep holding exclusive resources.
      return;
    }
    slot.exclusiveRelease?.();
    slot.exclusiveRelease = undefined;
    if (slot.state !== 'failed' && slot.state !== 'waiting-credentials') slot.state = 'failed';
  }

  private releaseExclusive(key: string, holder: string): void {
    const current = this.exclusive.get(key);
    if (current === undefined || current.holder !== holder) return;
    current.holder = undefined;
    while (current.waiters.length > 0) {
      const waiter = current.waiters.shift()!;
      waiter.cleanup();
      if (signalAborted(waiter.signal)) {
        waiter.reject(new McpManagerError('MCP_ABORTED', 'exclusive resource wait was aborted'));
        continue;
      }
      current.holder = waiter.holder;
      waiter.resolve(() => this.releaseExclusive(key, waiter.holder));
      break;
    }
    if (current.holder === undefined && current.waiters.length === 0) this.exclusive.delete(key);
  }

  private async acquireExclusive(key: string, holder: string, signal?: AbortSignal): Promise<() => void> {
    if (signalAborted(signal)) throw new McpManagerError('MCP_ABORTED', 'exclusive resource wait was aborted');
    let state = this.exclusive.get(key);
    if (state === undefined) {
      state = { waiters: [] };
      this.exclusive.set(key, state);
    }
    let released = false;
    const makeRelease = (): (() => void) => () => {
      if (released) return;
      released = true;
      this.releaseExclusive(key, holder);
    };
    if (state.holder === undefined) {
      state.holder = holder;
      return makeRelease();
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: ExclusiveWaiter = {
        holder,
        ...(signal === undefined ? {} : { signal }),
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
        },
      };
      const onAbort = (): void => {
        const current = this.exclusive.get(key);
        if (current !== undefined) {
          const index = current.waiters.indexOf(waiter);
          if (index >= 0) current.waiters.splice(index, 1);
          if (current.holder === undefined && current.waiters.length === 0) this.exclusive.delete(key);
        }
        waiter.cleanup();
        reject(new McpManagerError('MCP_ABORTED', 'exclusive resource wait was aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      state!.waiters.push(waiter);
    });
  }

  private async resolveCredentials(config: McpServerConfig): Promise<ResolvedCredentials> {
    const refs = extractCredentialRefs(config);
    const values = new Map<string, string>();
    const missing: string[] = [];
    if (refs.length === 0) return { values, missing };
    if (this.options.credentialResolver === undefined) return { values, missing: [...refs] };
    for (const ref of refs) {
      let value: string | undefined | null;
      try {
        value = await this.options.credentialResolver(ref);
      } catch {
        missing.push(ref);
        continue;
      }
      if (typeof value === 'string' && value !== '') values.set(ref, value);
      else missing.push(ref);
    }
    if (missing.length > 0) return { values, missing };
    const digest = contentDigest(stableStringify([...values.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
    return { values, missing, digest };
  }

  private async startSlotConnection(
    slot: Slot,
    options: { signal?: AbortSignal; expectedCatalogRevision?: string; credentials?: ResolvedCredentials } = {},
  ): Promise<{ ok: true } | { ok: false; error: McpManagerError }> {
    const record = slot.record;
    const config = record.config;
    if (slot.closed || record.slots.get(slot.key) !== slot || this.disposed) {
      return { ok: false, error: new McpManagerError('MCP_ABORTED', 'MCP connection attempt was cancelled') };
    }
    if (record.cleanupPending.length > 0) {
      return { ok: false, error: new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed') };
    }
    if (!config.enabled) return { ok: false, error: new McpManagerError('MCP_DISABLED', `MCP server "${config.connectionId}" is disabled`) };
    if (slot.stableTimer !== undefined) {
      this.clock.clearTimeout(slot.stableTimer);
      slot.stableTimer = undefined;
    }
    if (slot.reconnectTimer !== undefined) {
      this.clock.clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = undefined;
    }
    // Retire an old client before establishing a new generation.
    if (slot.connection !== undefined) {
      const old = slot.connection;
      slot.connection = undefined;
      let closed;
      try {
        closed = await old.close();
      } catch (error) {
        closed = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
      }
      if (!closed.closed) {
        this.markCleanupPending(record, slot, old, closed.error?.message ?? 'previous MCP connection cleanup did not finish', closed.error);
        slot.state = 'cleanup-pending';
        this.emitStatus(record);
        return { ok: false, error: new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed') };
      }
    }
    slot.state = 'connecting';
    slot.missingCredentials = undefined;
    slot.lastError = undefined;
    this.emitStatus(record);
    if (signalAborted(options.signal)) {
      return { ok: false, error: new McpManagerError('MCP_ABORTED', 'MCP connection attempt was aborted') };
    }
    const credentials = options.credentials ?? await this.resolveCredentials(config);
    if (slot.closed || record.slots.get(slot.key) !== slot || this.disposed) {
      return { ok: false, error: new McpManagerError('MCP_ABORTED', 'MCP connection attempt was cancelled') };
    }
    if (credentials.missing.length > 0) {
      slot.state = 'waiting-credentials';
      slot.missingCredentials = [...credentials.missing];
      slot.lastError = undefined;
      // Missing credentials do not consume reconnect attempts.
      this.emitStatus(record);
      return {
        ok: false,
        error: new McpManagerError('MCP_CREDENTIALS_MISSING', `MCP server "${config.connectionId}" is waiting for credentials: ${credentials.missing.join(', ')}`, { details: { missing: [...credentials.missing] } }),
      };
    }
    if (credentials.digest !== undefined) slot.credentialDigest = credentials.digest;
    const resolvedTransport = resolveTransportTemplates(config.transport, credentials.values);
    const generation = ++record.connectionGeneration;
    slot.connectionGeneration = generation;
    const identity: McpConnectionIdentity = {
      serverId: slot.serverId,
      connectionId: config.connectionId,
      ...(slot.dims.workspaceId === undefined ? {} : { workspaceId: slot.dims.workspaceId }),
      ...(slot.dims.runId === undefined ? {} : { runId: slot.dims.runId }),
      ...(slot.dims.instanceId === undefined ? {} : { instanceId: slot.dims.instanceId }),
      configGeneration: record.targetGeneration,
    };
    const controller = new AbortController();
    slot.connectingController = controller;
    const onCallerAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal !== undefined) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const clientOptions: McpClientOptions = {
      identity,
      transport: resolvedTransport,
      startupTimeoutMs: config.startupTimeoutMs,
      toolCallTimeoutMs: config.toolCallTimeoutMs,
      closeTimeoutMs: config.closeTimeoutMs,
      ...(this.options.transportFactory === undefined ? {} : { createTransport: this.options.transportFactory }),
      ...(credentials.values.size === 0 ? {} : { secrets: [...credentials.values.values()] }),
      onStateChange: (state) => {
        if (state === 'disconnected') this.onSlotDisconnected(slot, generation);
      },
    };
    let connection: McpConnection;
    try {
      connection = this.options.createClient !== undefined ? this.options.createClient(clientOptions) : new McpConnection(clientOptions);
    } catch (error) {
      options.signal?.removeEventListener('abort', onCallerAbort);
      slot.connectingController = undefined;
      return this.scheduleSlotFailure(slot, toManagerError(error));
    }
    slot.connection = connection;
    try {
      await connection.connect(controller.signal);
    } catch (error) {
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onCallerAbort);
      slot.connectingController = undefined;
      if (slot.closed || record.slots.get(slot.key) !== slot || this.disposed) {
        await this.closeSlot(slot, { removeFromRecord: true });
        return { ok: false, error: new McpManagerError('MCP_ABORTED', 'MCP connection attempt was cancelled') };
      }
      if (controller.signal.aborted && signalAborted(options.signal)) {
        await this.closeSlot(slot, { removeFromRecord: true });
        return { ok: false, error: new McpManagerError('MCP_ABORTED', 'MCP connection attempt was aborted') };
      }
      // Close the failed client and preserve cleanup pending if it cannot confirm.
      slot.connection = undefined;
      let closeResult;
      try {
        closeResult = await connection.close();
      } catch (closeError) {
        closeResult = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(closeError)) };
      }
      if (!closeResult.closed) {
        this.markCleanupPending(record, slot, connection, closeResult.error?.message ?? 'failed MCP connection cleanup did not finish', closeResult.error);
        slot.state = 'cleanup-pending';
        slot.lastError = toManagerError(error);
        this.emitStatus(record);
        return { ok: false, error: new McpManagerError('MCP_CLEANUP_PENDING', 'failed MCP connection cleanup is not confirmed') };
      }
      return this.scheduleSlotFailure(slot, toManagerError(error));
    }
    if (options.signal !== undefined) options.signal.removeEventListener('abort', onCallerAbort);
    slot.connectingController = undefined;
    if (slot.closed || record.slots.get(slot.key) !== slot || record.config !== config || !config.enabled || this.disposed) {
      slot.connection = undefined;
      await connection.close();
      return { ok: false, error: new McpManagerError('MCP_ABORTED', 'MCP connection attempt was cancelled') };
    }
    let catalog: McpToolCatalog;
    try {
      catalog = await connection.listTools({ signal: options.signal });
    } catch (error) {
      slot.connection = undefined;
      let closeResult;
      try {
        closeResult = await connection.close();
      } catch (closeError) {
        closeResult = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(closeError)) };
      }
      if (!closeResult.closed) {
        this.markCleanupPending(record, slot, connection, closeResult.error?.message ?? 'failed MCP connection cleanup did not finish', closeResult.error);
        slot.state = 'cleanup-pending';
        this.emitStatus(record);
        return { ok: false, error: new McpManagerError('MCP_CLEANUP_PENDING', 'failed MCP connection cleanup is not confirmed') };
      }
      return this.scheduleSlotFailure(slot, toManagerError(error));
    }
    if (!catalog.complete) {
      if (record.catalogCache !== undefined) record.catalogCache = { ...record.catalogCache, stale: true };
      slot.connection = undefined;
      await connection.close();
      this.emitStatus(record);
      const error = new McpManagerError('MCP_CATALOG_INCOMPLETE', `MCP catalog for "${config.connectionId}" is incomplete; the previous catalog is kept and marked stale`, { diagnostics: catalog.diagnostics });
      return this.scheduleSlotFailure(slot, error);
    }
    const expected = options.expectedCatalogRevision ?? slot.expectedCatalogRevision;
    if (expected !== undefined && catalog.revision !== expected) {
      this.storeCatalog(record, catalog);
      slot.connection = undefined;
      await connection.close();
      const error = new McpManagerError('MCP_CATALOG_CHANGED', `MCP catalog for "${config.connectionId}" changed before the business connection was established`, { details: { expected, current: catalog.revision } });
      slot.state = 'failed';
      slot.lastError = error;
      this.emitStatus(record);
      return { ok: false, error };
    }
    this.storeCatalog(record, catalog);
    slot.catalog = catalog;
    slot.state = 'connected';
    slot.lastError = undefined;
    slot.missingCredentials = undefined;
    this.scheduleStableReset(slot, generation);
    this.emitStatus(record);
    return { ok: true };
  }

  private storeCatalog(record: RecordState, catalog: McpToolCatalog): void {
    const cache: McpCatalogCache = { catalog, revision: catalog.revision, cachedAt: this.clock.now(), stale: false };
    record.catalogCache = cache;
    this.emitCatalog(record);
  }

  private scheduleStableReset(slot: Slot, generation: number): void {
    if (slot.stableTimer !== undefined) this.clock.clearTimeout(slot.stableTimer);
    slot.stableTimer = this.clock.setTimeout(() => {
      slot.stableTimer = undefined;
      if (slot.closed || slot.connectionGeneration !== generation) return;
      slot.attempt = 0;
      this.emitStatus(slot.record);
    }, this.stableResetMs);
  }

  private onSlotDisconnected(slot: Slot, generation: number): void {
    if (slot.closed || slot.connectionGeneration !== generation || this.disposed) return;
    if (!slot.record.config.enabled) return;
    if (slot.reconnectTimer !== undefined) return;
    const error = new McpManagerError('MCP_UNAVAILABLE', `MCP server "${slot.record.config.connectionId}" disconnected`, { details: { code: 'MCP_CONNECTION_LOST' } });
    this.scheduleSlotFailure(slot, error);
  }

  private scheduleSlotFailure(slot: Slot, error: McpManagerError): { ok: false; error: McpManagerError } {
    const record = slot.record;
    if (slot.closed || this.disposed) return { ok: false, error: new McpManagerError('MCP_ABORTED', 'MCP connection attempt was cancelled') };
    slot.lastError = error;
    slot.attempt += 1;
    const policy = record.config.reconnect;
    if (!policy.enabled || slot.attempt > policy.maxAttempts) {
      slot.state = 'failed';
      this.emitStatus(record);
      return { ok: false, error };
    }
    slot.state = 'reconnecting';
    this.emitStatus(record);
    const delay = this.backoffDelay(record, slot.attempt);
    if (slot.reconnectTimer !== undefined) this.clock.clearTimeout(slot.reconnectTimer);
    slot.reconnectTimer = this.clock.setTimeout(() => {
      slot.reconnectTimer = undefined;
      void this.reconnectSlot(slot);
    }, delay);
    return { ok: false, error };
  }

  private async reconnectSlot(slot: Slot): Promise<void> {
    if (slot.closed || this.disposed || !slot.record.config.enabled || this.recordCurrent(slot.record) === false) return;
    if (slot.record.cleanupPending.length > 0) {
      const pending = await this.confirmCleanup(slot.record);
      if (pending) return;
    }
    if (slot.connection !== undefined) {
      const old = slot.connection;
      slot.connection = undefined;
      let result;
      try {
        result = await old.close();
      } catch (error) {
        result = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
      }
      if (!result.closed) {
        this.markCleanupPending(slot.record, slot, old, result.error?.message ?? 'MCP connection cleanup did not finish', result.error);
        slot.state = 'cleanup-pending';
        this.emitStatus(slot.record);
        return;
      }
    }
    const outcome = await this.startSlotConnection(slot, { expectedCatalogRevision: slot.expectedCatalogRevision });
    if (outcome.ok) this.emitStatus(slot.record);
  }

  private recordCurrent(record: RecordState): boolean {
    return this.records.get(record.config.connectionId) === record;
  }

  private slotDims(request: McpAcquireRequest): SlotDims {
    return {
      ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
      ...(request.runId === undefined ? {} : { runId: request.runId }),
      ...(request.instanceId === undefined ? {} : { instanceId: request.instanceId }),
    };
  }

  private async acquireInternal(record: RecordState, request: McpAcquireRequest, internal: { background?: boolean } = {}): Promise<LeaseImpl> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    if (signalAborted(request.signal)) throw new McpManagerError('MCP_ABORTED', 'MCP connection request was aborted');
    if (record.cleanupPending.length > 0) {
      const pending = await this.confirmCleanup(record);
      if (pending) throw new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed; new connections are blocked');
      this.emitStatus(record);
    }
    if (!this.records.has(record.config.connectionId)) throw new McpManagerError('MCP_SERVER_NOT_FOUND', `MCP server "${record.config.connectionId}" is not configured`);
    if (!record.config.enabled) throw new McpManagerError('MCP_DISABLED', `MCP server "${record.config.connectionId}" is disabled`);
    if (request.purpose !== 'catalog' && request.purpose !== 'business') throw new McpManagerError('MCP_INVALID_CONFIG', 'acquire purpose must be "catalog" or "business"');
    const dims = this.slotDims(request);
    const key = this.slotKey(record, request.purpose, dims);
    let slot = record.slots.get(key);
    if (slot !== undefined && !slot.closed) {
      if (slot.state === 'connected' && slot.catalog !== undefined) {
        if (request.expectedCatalogRevision !== undefined && slot.catalog.revision !== request.expectedCatalogRevision) {
          throw new McpManagerError('MCP_CATALOG_CHANGED', 'MCP catalog revision changed; refresh the catalog before using this tool', { details: { expected: request.expectedCatalogRevision, current: slot.catalog.revision } });
        }
        return this.createLease(slot, request, internal);
      }
      if (slot.state === 'waiting-credentials') {
        throw new McpManagerError('MCP_CREDENTIALS_MISSING', `MCP server "${record.config.connectionId}" is waiting for credentials: ${(slot.missingCredentials ?? []).join(', ')}`, { details: { missing: slot.missingCredentials ?? [] } });
      }
      if (slot.ready !== undefined) {
        const outcome = await slot.ready;
        if (signalAborted(request.signal)) throw new McpManagerError('MCP_ABORTED', 'MCP connection request was aborted');
        if (outcome.ok && !slot.closed && slot.state === 'connected') {
          if (request.expectedCatalogRevision !== undefined && slot.catalog !== undefined && slot.catalog.revision !== request.expectedCatalogRevision) {
            throw new McpManagerError('MCP_CATALOG_CHANGED', 'MCP catalog revision changed; refresh the catalog before using this tool', { details: { expected: request.expectedCatalogRevision, current: slot.catalog.revision } });
          }
          return this.createLease(slot, request, internal);
        }
        throw outcome.ok ? new McpManagerError('MCP_UNAVAILABLE', 'MCP connection attempt did not complete') : outcome.error;
      }
      throw new McpManagerError('MCP_UNAVAILABLE', `MCP server "${record.config.connectionId}" is ${slot.state}${slot.lastError === undefined ? '' : `: ${slot.lastError.message}`}`, { details: slot.lastError === undefined ? undefined : { code: slot.lastError.code } });
    }
    if (slot !== undefined && slot.closed) record.slots.delete(key);
    slot = {
      id: `slot-${record.config.connectionId}-${++this.counter}`,
      key,
      record,
      purpose: request.purpose,
      dims,
      serverId: record.config.serverId,
      refs: 0,
      leases: new Set(),
      closed: false,
      connectionGeneration: 0,
      state: 'connecting',
      attempt: 0,
      ...(request.expectedCatalogRevision === undefined ? {} : { expectedCatalogRevision: request.expectedCatalogRevision }),
      ...(internal.background === true ? { background: true } : {}),
    };
    record.slots.set(key, slot);
    slot.ready = this.initializeSlot(slot, request.signal);
    const outcome = await slot.ready;
    if (!outcome.ok) throw outcome.error;
    if (slot.closed || record.slots.get(key) !== slot) throw new McpManagerError('MCP_ABORTED', 'MCP connection slot was closed before acquire completed');
    if (signalAborted(request.signal)) throw new McpManagerError('MCP_ABORTED', 'MCP connection request was aborted');
    return this.createLease(slot, request, internal);
  }

  private async initializeSlot(slot: Slot, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; error: McpManagerError }> {
    const record = slot.record;
    try {
      if (record.config.exclusiveResourceKey !== undefined) {
        const key = record.config.exclusiveResourceKey;
        const release = await this.acquireExclusive(key, slot.id, signal);
        slot.exclusiveKey = key;
        slot.exclusiveRelease = release;
      }
      if (slot.closed || record.slots.get(slot.key) !== slot || !record.config.enabled || this.disposed) {
        throw new McpManagerError('MCP_ABORTED', 'MCP connection attempt was cancelled');
      }
      if (record.cleanupPending.length > 0) {
        const pending = await this.confirmCleanup(record);
        if (pending) throw new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed');
      }
      const outcome = await this.startSlotConnection(slot, { signal, expectedCatalogRevision: slot.expectedCatalogRevision });
      if (!outcome.ok) throw outcome.error;
      return outcome;
    } catch (error) {
      const failure = toManagerError(error);
      if (record.slots.get(slot.key) === slot) record.slots.delete(slot.key);
      await this.closeSlot(slot, { removeFromRecord: false });
      return { ok: false, error: failure };
    }
  }

  private createLease(slot: Slot, request: McpAcquireRequest, internal: { background?: boolean }): LeaseImpl {
    const record = slot.record;
    slot.refs += 1;
    if (internal.background === true) slot.background = true;
    const self = this;
    const lease = {
      leaseId: `lease-${record.config.connectionId}-${++this.counter}`,
      connectionId: record.config.connectionId,
      purpose: request.purpose,
      serverId: slot.serverId,
      ...(slot.dims.workspaceId === undefined ? {} : { workspaceId: slot.dims.workspaceId }),
      ...(slot.dims.runId === undefined ? {} : { runId: slot.dims.runId }),
      ...(slot.dims.instanceId === undefined ? {} : { instanceId: slot.dims.instanceId }),
      configGeneration: record.targetGeneration,
      get connectionGeneration() {
        return slot.connectionGeneration;
      },
      get catalog() {
        return slot.catalog!;
      },
      get released() {
        return lease.releasedFlag;
      },
      releasedFlag: false,
      slot,
      callTool(rawName: string, args: Record<string, unknown> = {}, options: McpCallOptions = {}) {
        return self.callOnSlot(slot, lease, rawName, args, options);
      },
      async release() {
        if (lease.releasedFlag) return;
        lease.releasedFlag = true;
        slot.refs = Math.max(0, slot.refs - 1);
        slot.leases.delete(lease);
        if (slot.refs === 0 && !slot.closed) await self.closeSlot(slot, { removeFromRecord: true });
      },
    } as unknown as LeaseImpl;
    slot.leases.add(lease);
    return lease;
  }

  private nextOperationId(connectionId: string): string {
    return `mcp-${connectionId}-${++this.operationCounter}`;
  }

  private async callOnSlot(slot: Slot, lease: LeaseImpl, rawName: string, args: Record<string, unknown>, options: McpCallOptions): Promise<McpCallResult> {
    const operationId = options.operationId ?? this.nextOperationId(slot.record.config.connectionId);
    const startedAt = this.clock.now();
    const base = { operationId, rawName, durationMs: 0 };
    if (lease.releasedFlag || slot.closed) {
      return { ok: false, outcome: 'not_sent', sent: false, ...base, durationMs: this.clock.now() - startedAt, error: new McpError('MCP_NOT_CONNECTED', 'MCP lease was released; the tool call was not sent') };
    }
    const record = slot.record;
    if (this.records.get(record.config.connectionId) !== record || !record.config.enabled || record.targetGeneration !== lease.configGeneration) {
      return { ok: false, outcome: 'not_sent', sent: false, ...base, durationMs: this.clock.now() - startedAt, error: new McpError('MCP_NOT_CONNECTED', 'MCP config generation changed; the tool call was not sent') };
    }
    const connection = slot.connection;
    if (connection === undefined || connection.state !== 'connected') {
      return { ok: false, outcome: 'not_sent', sent: false, ...base, durationMs: this.clock.now() - startedAt, error: new McpError('MCP_NOT_CONNECTED', 'MCP connection is not currently connected; the tool call was not sent', { retryable: true }) };
    }
    return connection.callTool(rawName, args, { ...options, operationId });
  }

  /** Acquire a shared catalog connection or an isolated business connection. */
  async acquire(request: McpAcquireRequest): Promise<McpLease> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    const record = this.records.get(request.connectionId);
    if (record === undefined) throw new McpManagerError('MCP_SERVER_NOT_FOUND', `MCP server "${request.connectionId}" is not configured`);
    return this.acquireInternal(record, request);
  }

  async release(lease: McpLease): Promise<void> {
    await lease.release();
  }

  private buildStatus(record: RecordState): McpManagedStatus {
    const activeSlots = [...record.slots.values()].filter(slot => !slot.closed);
    let state: McpManagedState;
    let attempt = 0;
    let lastError: McpManagerError | undefined;
    let missing = new Set<string>();
    if (record.cleanupPending.length > 0) {
      state = 'cleanup-pending';
      lastError = new McpManagerError('MCP_CLEANUP_PENDING', record.cleanupPending[0]?.message ?? 'MCP connection cleanup is not confirmed');
    } else if (!record.config.enabled) {
      state = 'disabled';
    } else if (activeSlots.length > 0) {
      attempt = Math.max(...activeSlots.map(slot => slot.attempt));
      for (const slot of activeSlots) {
        if (slot.lastError !== undefined && lastError === undefined) lastError = slot.lastError;
        for (const ref of slot.missingCredentials ?? []) missing.add(ref);
      }
      if (activeSlots.some(slot => slot.state === 'waiting-credentials')) state = 'waiting-credentials';
      else if (activeSlots.some(slot => slot.state === 'connecting')) state = 'connecting';
      else if (activeSlots.some(slot => slot.state === 'reconnecting')) state = 'reconnecting';
      else if (activeSlots.some(slot => slot.state === 'failed')) state = 'failed';
      else state = 'connected';
    } else {
      const background = record.background;
      attempt = background.attempt;
      lastError = background.lastError;
      for (const ref of background.waitingCredentials ?? []) missing.add(ref);
      if (background.running) state = 'connecting';
      else if (background.waitingCredentials !== undefined && background.waitingCredentials.length > 0) state = 'waiting-credentials';
      else if (background.timer !== undefined) state = 'reconnecting';
      else if (background.gaveUp) state = 'failed';
      else state = 'idle';
    }
    const maxAttempts = record.config.reconnect.maxAttempts;
    const cache = record.catalogCache;
    return {
      connectionId: record.config.connectionId,
      serverId: record.config.serverId,
      name: record.config.name,
      enabled: record.config.enabled,
      configVersion: record.config.version,
      state,
      generation: record.connectionGeneration,
      configGeneration: record.targetGeneration,
      attempt,
      maxAttempts,
      activeLeases: activeSlots.reduce((total, slot) => total + slot.leases.size, 0),
      ...(lastError === undefined ? {} : { lastError: this.errorStatus(record, lastError) }),
      ...(cache === undefined ? {} : { lastVerifiedAt: cache.cachedAt }),
      ...(missing.size === 0 ? {} : { missingCredentials: [...missing] }),
      ...(cache === undefined ? {} : { catalog: { revision: cache.revision, stale: cache.stale, cachedAt: cache.cachedAt, toolCount: cache.catalog.tools.length } }),
      ...(record.cleanupPending.length === 0 ? {} : { cleanupPending: { message: record.cleanupPending[0]?.message ?? 'MCP connection cleanup is not confirmed' } }),
    };
  }

  status(connectionId: string): McpManagedStatus | undefined;
  status(): McpManagedStatus[];
  status(connectionId?: string): McpManagedStatus | McpManagedStatus[] | undefined {
    if (connectionId !== undefined) {
      const record = this.records.get(connectionId);
      return record === undefined ? undefined : this.buildStatus(record);
    }
    return [...this.records.values()].map(record => this.buildStatus(record));
  }

  catalog(connectionId: string): McpCatalogCache | undefined {
    return this.records.get(connectionId)?.catalogCache;
  }

  /** Manual restart: clears the reconnect budget, closes current clients and reconnects. */
  async restart(connectionId: string): Promise<McpManagedStatus> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    const record = this.records.get(connectionId);
    if (record === undefined) throw new McpManagerError('MCP_SERVER_NOT_FOUND', `MCP server "${connectionId}" is not configured`);
    if (record.cleanupPending.length > 0) {
      const pending = await this.confirmCleanup(record);
      if (pending) throw new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed; restart is blocked');
      this.emitStatus(record);
    }
    if (!record.config.enabled) throw new McpManagerError('MCP_DISABLED', `MCP server "${connectionId}" is disabled`);
    await this.cancelBackground(record);
    record.background.attempt = 0;
    record.background.waitingCredentials = undefined;
    record.background.lastError = undefined;
    record.background.gaveUp = false;
    const slots = [...record.slots.values()];
    if (slots.length === 0) {
      await this.runBackgroundAttempt(record);
      return this.buildStatus(record);
    }
    for (const slot of slots) {
      if (slot.closed) continue;
      if (slot.reconnectTimer !== undefined) {
        this.clock.clearTimeout(slot.reconnectTimer);
        slot.reconnectTimer = undefined;
      }
      if (slot.stableTimer !== undefined) {
        this.clock.clearTimeout(slot.stableTimer);
        slot.stableTimer = undefined;
      }
      slot.connectingController?.abort(new Error('manual restart'));
      slot.connectingController = undefined;
      slot.attempt = 0;
      slot.lastError = undefined;
      if (slot.connection !== undefined) {
        const old = slot.connection;
        slot.connection = undefined;
        let result;
        try {
          result = await old.close();
        } catch (error) {
          result = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
        }
        if (!result.closed) {
          this.markCleanupPending(record, slot, old, result.error?.message ?? 'MCP connection cleanup did not finish', result.error);
          slot.state = 'cleanup-pending';
          this.emitStatus(record);
          throw new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed; restart is blocked');
        }
      }
      const outcome = await this.startSlotConnection(slot, { expectedCatalogRevision: slot.expectedCatalogRevision });
      if (!outcome.ok && outcome.error.code === 'MCP_CLEANUP_PENDING') {
        throw outcome.error;
      }
    }
    this.emitStatus(record);
    return this.buildStatus(record);
  }

  /** Re-resolve credential references for matching configs and rebuild only changed connections. */
  async credentialsChanged(ref?: string): Promise<string[]> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    const affected: string[] = [];
    for (const record of this.records.values()) {
      const refs = extractCredentialRefs(record.config);
      if (refs.length === 0) continue;
      if (ref !== undefined && !refs.includes(ref)) continue;
      affected.push(record.config.connectionId);
      const resolved = await this.resolveCredentials(record.config);
      for (const slot of [...record.slots.values()]) {
        if (slot.closed) continue;
        if (resolved.missing.length > 0) {
          // Stop using the old connection; keep the slot and leases so credentials can be re-supplied.
          slot.connectingController?.abort(new Error('credentials unavailable'));
          slot.connectingController = undefined;
          if (slot.stableTimer !== undefined) {
            this.clock.clearTimeout(slot.stableTimer);
            slot.stableTimer = undefined;
          }
          if (slot.connection !== undefined) {
            const old = slot.connection;
            slot.connection = undefined;
            let closeResult;
            try {
              closeResult = await old.close();
            } catch (error) {
              closeResult = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
            }
            if (!closeResult.closed) {
              this.markCleanupPending(record, slot, old, closeResult.error?.message ?? 'MCP connection cleanup did not finish', closeResult.error);
              slot.state = 'cleanup-pending';
              continue;
            }
          }
          slot.state = 'waiting-credentials';
          slot.missingCredentials = [...resolved.missing];
          slot.lastError = undefined;
          this.emitStatus(record);
          continue;
        }
        const digest = resolved.digest;
        const unchanged = slot.state === 'connected' && slot.connection !== undefined && digest !== undefined && slot.credentialDigest === digest;
        if (unchanged) continue;
        if (slot.state === 'connecting' && slot.connection === undefined && digest !== undefined && slot.credentialDigest === digest) continue;
        // Credentials changed or were supplied again: rebuild the connection generation.
        slot.attempt = 0;
        slot.lastError = undefined;
        slot.missingCredentials = undefined;
        if (slot.stableTimer !== undefined) {
          this.clock.clearTimeout(slot.stableTimer);
          slot.stableTimer = undefined;
        }
        if (slot.reconnectTimer !== undefined) {
          this.clock.clearTimeout(slot.reconnectTimer);
          slot.reconnectTimer = undefined;
        }
        if (slot.connection !== undefined) {
          const old = slot.connection;
          slot.connection = undefined;
          let closeResult;
          try {
            closeResult = await old.close();
          } catch (error) {
            closeResult = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
          }
          if (!closeResult.closed) {
            this.markCleanupPending(record, slot, old, closeResult.error?.message ?? 'MCP connection cleanup did not finish', closeResult.error);
            slot.state = 'cleanup-pending';
            this.emitStatus(record);
            continue;
          }
        }
        slot.state = 'connecting';
        this.emitStatus(record);
        await this.startSlotConnection(slot, { expectedCatalogRevision: slot.expectedCatalogRevision, credentials: resolved });
      }
      if (record.config.enabled && record.slots.size === 0) {
        record.background.attempt = 0;
        record.background.lastError = undefined;
        record.background.gaveUp = false;
        record.background.waitingCredentials = undefined;
        if (record.cleanupPending.length === 0) await this.runBackgroundAttempt(record);
        else this.emitStatus(record);
      } else if (record.background.waitingCredentials !== undefined && resolved.missing.length === 0) {
        record.background.waitingCredentials = undefined;
      }
    }
    return affected;
  }

  /** Explicit one-shot catalog refresh; does not leave a catalog connection open. */
  async refresh(connectionId: string): Promise<McpToolCatalog> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    const record = this.records.get(connectionId);
    if (record === undefined) throw new McpManagerError('MCP_SERVER_NOT_FOUND', `MCP server "${connectionId}" is not configured`);
    const lease = await this.acquireInternal(record, { connectionId, purpose: 'catalog' });
    try {
      return lease.catalog;
    } finally {
      await lease.release();
    }
  }

  /**
   * Probe a draft or configured server without publishing its catalog. Probe
   * and cleanup results are reported separately; a cleanup timeout blocks
   * restart of that configured entry until confirmed.
   */
  async probe(input: string | McpServerConfigInput | unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<McpProbeResult> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    const startedAt = this.clock.now();
    let config: McpServerConfig;
    let record: RecordState | undefined;
    let configGeneration = 0;
    if (typeof input === 'string') {
      record = this.records.get(input);
      if (record === undefined) throw new McpManagerError('MCP_SERVER_NOT_FOUND', `MCP server "${input}" is not configured`);
      if (record.cleanupPending.length > 0) {
        const pending = await this.confirmCleanup(record);
        if (pending) throw new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed; probe is blocked');
        this.emitStatus(record);
      }
      config = record.config;
      configGeneration = record.targetGeneration;
    } else {
      const validation = validateServerConfig(input);
      if (!validation.ok || validation.config === undefined) {
        throw new McpManagerError('MCP_INVALID_CONFIG', validation.diagnostics.map(item => item.message).join('; ') || 'invalid MCP server config', { diagnostics: validation.diagnostics });
      }
      config = validation.config;
      const existing = this.records.get(config.connectionId);
      if (existing !== undefined && existing.cleanupPending.length > 0) {
        const pending = await this.confirmCleanup(existing);
        if (pending) throw new McpManagerError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed; probe is blocked');
        this.emitStatus(existing);
      }
    }
    const timeoutMs = options.timeoutMs ?? this.probeTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new McpManagerError('MCP_INVALID_CONFIG', 'probe timeoutMs must be a positive finite number');
    const baseResult = (partial: Partial<McpProbeResult> & Pick<McpProbeResult, 'ok' | 'connected' | 'listed'>): McpProbeResult => ({
      ok: partial.ok,
      connected: partial.connected,
      listed: partial.listed,
      tools: partial.tools ?? [],
      truncated: partial.truncated ?? false,
      diagnostics: partial.diagnostics ?? [],
      close: partial.close ?? { closed: true, cleanupPending: false, durationMs: 0 },
      closed: partial.close?.closed ?? true,
      cleanupPending: partial.close?.cleanupPending ?? false,
      durationMs: this.clock.now() - startedAt,
      ...(partial.stage === undefined ? {} : { stage: partial.stage }),
      ...(partial.serverInfo === undefined ? {} : { serverInfo: partial.serverInfo }),
      ...(partial.error === undefined ? {} : { error: partial.error }),
    });
    const resolved = await this.resolveCredentials(config);
    if (resolved.missing.length > 0) {
      return baseResult({
        ok: false,
        stage: 'connect',
        connected: false,
        listed: false,
        error: { code: 'MCP_CREDENTIALS_UNAVAILABLE', message: `MCP probe is waiting for credentials: ${resolved.missing.join(', ')}`, retryable: true },
        diagnostics: resolved.missing.map(ref => ({ code: 'MCP_CREDENTIALS_UNAVAILABLE', message: `credential "${ref}" is not configured`, field: `credential.${ref}` })),
      });
    }
    if (signalAborted(options.signal)) {
      return baseResult({ ok: false, stage: 'connect', connected: false, listed: false, error: { code: 'MCP_ABORTED', message: 'MCP probe aborted', retryable: true } });
    }
    const probeState: { controller: AbortController; connection?: McpConnection } = { controller: new AbortController() };
    this.activeProbes.add(probeState);
    const onProbeAbort = (): void => probeState.controller.abort(options.signal?.reason);
    if (options.signal !== undefined) options.signal.addEventListener('abort', onProbeAbort, { once: true });
    const probeSignal = probeState.controller.signal;
    const transport = resolveTransportTemplates(config.transport, resolved.values);
    const clientOptions: McpClientOptions = {
      identity: { serverId: config.serverId, connectionId: config.connectionId, configGeneration },
      transport,
      startupTimeoutMs: timeoutMs,
      toolCallTimeoutMs: timeoutMs,
      closeTimeoutMs: config.closeTimeoutMs,
      listTimeoutMs: timeoutMs,
      ...(resolved.values.size === 0 ? {} : { secrets: [...resolved.values.values()] }),
      ...(this.options.transportFactory === undefined ? {} : { createTransport: this.options.transportFactory }),
    };
    let connection: McpConnection;
    try {
      connection = this.options.createClient !== undefined ? this.options.createClient(clientOptions) : new McpConnection(clientOptions);
    } catch (error) {
      this.activeProbes.delete(probeState);
      options.signal?.removeEventListener('abort', onProbeAbort);
      const failure = toManagerError(error);
      return baseResult({ ok: false, stage: 'connect', connected: false, listed: false, error: { code: 'MCP_CONNECT_FAILED', message: failure.message, retryable: true } });
    }
    probeState.connection = connection;
    let connected = false;
    let listed = false;
    let stage: 'connect' | 'list' = 'connect';
    let tools: string[] = [];
    let truncated = false;
    let diagnostics: McpDiagnostic[] = [];
    let failure: McpError | undefined;
    try {
      await connection.connect(probeSignal);
      connected = true;
      stage = 'list';
      const catalog = await connection.listTools({ signal: probeSignal, maxPages: 16, maxTools: 512, timeoutMs });
      diagnostics = [...catalog.diagnostics];
      if (catalog.pages > 0) {
        listed = true;
        tools = catalog.tools.map(tool => tool.rawName);
        truncated = catalog.truncated;
      }
      if (!catalog.complete && catalog.pages === 0) {
        failure = new McpError('MCP_REQUEST_FAILED', catalog.diagnostics[0]?.message ?? 'MCP tools/list failed', { retryable: true });
      }
    } catch (error) {
      if (error instanceof McpError) failure = error;
      else failure = new McpError(stage === 'connect' ? 'MCP_CONNECT_FAILED' : 'MCP_REQUEST_FAILED', errorMessage(error), { retryable: true });
    }
    let close;
    try {
      close = await connection.close();
    } catch (error) {
      close = { closed: false, cleanupPending: true, durationMs: 0, error: new McpError('MCP_CLEANUP_PENDING', errorMessage(error)) };
    }
    if (!close.closed && record !== undefined) {
      this.markCleanupPending(record, undefined, connection, close.error?.message ?? 'probe cleanup did not finish', close.error);
      this.emitStatus(record);
    }
    this.activeProbes.delete(probeState);
    options.signal?.removeEventListener('abort', onProbeAbort);
    const ok = connected && listed && failure === undefined;
    return baseResult({
      ok,
      ...(failure === undefined ? {} : { stage }),
      connected,
      listed,
      ...(connection.serverInfo === undefined ? {} : { serverInfo: connection.serverInfo }),
      tools,
      truncated,
      diagnostics,
      ...(failure === undefined ? {} : { error: { code: failure.code, message: failure.message, ...(failure.retryable === undefined ? {} : { retryable: failure.retryable }) } }),
      close,
    });
  }

  /** Remove a configured server. Active leases block removal with MCP_IN_USE. */
  async remove(connectionId: string, options: { expectedVersion?: number } = {}): Promise<void> {
    if (this.disposed) throw new McpManagerError('MCP_DISPOSED', 'MCP manager is disposed');
    const record = this.records.get(connectionId);
    if (record === undefined) throw new McpManagerError('MCP_SERVER_NOT_FOUND', `MCP server "${connectionId}" is not configured`);
    if (options.expectedVersion !== undefined && options.expectedVersion !== record.config.version) {
      throw new McpManagerError('MCP_VERSION_CONFLICT', `expected version ${options.expectedVersion} does not match current version ${record.config.version}`, { details: { currentVersion: record.config.version } });
    }
    const activeLeases = [...record.slots.values()].reduce((total, slot) => total + slot.leases.size, 0);
    if (activeLeases > 0) throw new McpManagerError('MCP_IN_USE', `MCP server "${connectionId}" still has ${activeLeases} active lease(s)`);
    record.config = { ...record.config, enabled: false };
    await this.stopRecordConnections(record, { disable: true });
    if (record.cleanupPending.length > 0) {
      // Keep the entry visible as cleanup-pending; removal finishes after confirmation.
      this.emitStatus(record);
      return;
    }
    this.records.delete(connectionId);
  }

  async dispose(): Promise<McpDisposeResult> {
    if (this.disposed) {
      const pending = [...this.records.values()].filter(record => record.cleanupPending.length > 0).map(record => record.config.connectionId);
      return { cleanupPending: pending };
    }
    this.disposed = true;
    for (const probeState of this.activeProbes) {
      probeState.controller.abort(new Error('MCP manager disposed'));
      try {
        await probeState.connection?.close();
      } catch {
        // The probe reports its own cleanup outcome.
      }
    }
    this.activeProbes.clear();
    const cleanupPending: string[] = [];
    for (const record of this.records.values()) {
      await this.cancelBackground(record);
      record.background.waitingCredentials = undefined;
      record.background.lastError = undefined;
      record.background.gaveUp = false;
      for (const slot of [...record.slots.values()]) {
        await this.closeSlot(slot, { removeFromRecord: true });
      }
      if (record.cleanupPending.length > 0) cleanupPending.push(record.config.connectionId);
    }
    this.listeners.clear();
    return { cleanupPending };
  }
}

type ExclusiveWaiter = {
  holder: string;
  signal?: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

