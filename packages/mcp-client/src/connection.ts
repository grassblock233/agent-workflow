import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ErrorCode, ListToolsResultSchema, McpError as SdkMcpError } from '@modelcontextprotocol/sdk/types.js';
import { McpError, errorMessage, type McpDiagnostic, type McpErrorCode } from './errors.ts';
import { createRedactor } from './redact.ts';
import { convertCallToolResult, type McpToolResultConverted } from './results.ts';
import { contentDigest, isPlainObject } from './stable.ts';
import {
  convertToolDescriptor,
  publicToolName,
  toolCatalogRevision,
  type McpToolDescriptor,
} from './tools.ts';
import {
  createSdkTransport,
  StderrCollector,
  transportSecrets,
  validateMcpClientConfig,
  type McpClientConfigInput,
  type McpTransportConfig,
  type McpTransportFactory,
  type ResolvedMcpClientConfig,
} from './transport.ts';

export type McpConnectionState = 'idle' | 'connecting' | 'connected' | 'failed' | 'disconnected' | 'cleanup-pending' | 'closed';

export type McpConnectionIdentity = {
  /** Local logical alias used for the `mcp__<serverId>__<tool>` namespace. */
  serverId: string;
  workspaceId?: string;
  runId?: string;
  instanceId?: string;
  connectionId?: string;
  configGeneration?: number;
};

export type McpConnectionStats = {
  initialize: number;
  toolsList: number;
  toolCalls: number;
  connects: number;
  closes: number;
};

export type McpClientOptions = McpClientConfigInput & {
  identity: McpConnectionIdentity;
  createTransport?: McpTransportFactory;
  onStateChange?: (state: McpConnectionState, error?: McpError) => void;
  onStderr?: (chunk: string) => void;
  /** Extra values to redact in results, errors and diagnostics. */
  secrets?: readonly string[];
  maxTextChars?: number;
  maxPages?: number;
  maxTools?: number;
  maxSchemaBytes?: number;
  clientInfo?: { name: string; version: string };
  now?: () => number;
};

export type McpListOptions = {
  signal?: AbortSignal;
  maxPages?: number;
  maxTools?: number;
  maxSchemaBytes?: number;
  timeoutMs?: number;
  /** Override the serverId used to derive public names; identity stays unchanged. */
  serverId?: string;
};

export type McpRejectedTool = { rawName?: string; code: string; message: string };

export type McpToolCatalog = {
  tools: readonly McpToolDescriptor[];
  complete: boolean;
  truncated: boolean;
  pages: number;
  revision: string;
  diagnostics: readonly McpDiagnostic[];
  rejected: readonly McpRejectedTool[];
};

export type McpCallOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  operationId?: string;
  maxTextChars?: number;
};

export type McpCallOutcome = 'completed' | 'business_error' | 'unknown' | 'not_sent';

export type McpCallResult = {
  ok: boolean;
  outcome: McpCallOutcome;
  /** True once a `tools/call` request was actually written to the transport. */
  sent: boolean;
  operationId: string;
  rawName: string;
  durationMs: number;
  result?: McpToolResultConverted;
  error?: McpError;
};

export type McpCloseResult = {
  closed: boolean;
  cleanupPending: boolean;
  durationMs: number;
  error?: McpError;
};

type CombinedSignal = { signal: AbortSignal; cleanup(): void; timedOut: () => boolean; callerAborted: () => boolean };

function combineSignal(caller: AbortSignal | undefined, lifetime: AbortSignal, timeoutMs: number): CombinedSignal {
  const controller = new AbortController();
  let timedOut = false;
  const callerSignal = caller ?? new AbortController().signal;
  const onCallerAbort = (): void => controller.abort(callerSignal.reason);
  const onLifetimeAbort = (): void => controller.abort(lifetime.reason);
  if (callerSignal.aborted) controller.abort(callerSignal.reason);
  if (lifetime.aborted) controller.abort(lifetime.reason);
  callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  lifetime.addEventListener('abort', onLifetimeAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('MCP request timed out'));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    callerAborted: () => callerSignal.aborted,
    cleanup() {
      clearTimeout(timer);
      callerSignal.removeEventListener('abort', onCallerAbort);
      lifetime.removeEventListener('abort', onLifetimeAbort);
    },
  };
}

function redactDiagnostic(diagnostic: McpDiagnostic, redact: (text: string) => string): McpDiagnostic {
  return {
    ...diagnostic,
    message: redact(diagnostic.message),
    ...(diagnostic.path === undefined ? {} : { path: redact(diagnostic.path) }),
  };
}

function sdkErrorCode(error: unknown): number | undefined {
  if (error instanceof SdkMcpError) return error.code;
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number') return code;
  }
  return undefined;
}

function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError';
}

export class McpConnection {
  readonly identity: McpConnectionIdentity;
  readonly config: ResolvedMcpClientConfig;
  private readonly options: McpClientOptions;
  private readonly counters: McpConnectionStats = { initialize: 0, toolsList: 0, toolCalls: 0, connects: 0, closes: 0 };
  private readonly redact: (text: string) => string;
  private readonly stderrCollector = new StderrCollector();
  private readonly now: () => number;
  private readonly lifetime = new AbortController();
  private client?: Client;
  private transport?: ReturnType<McpTransportFactory>;
  private currentState: McpConnectionState = 'idle';
  private lastErrorValue?: McpError;
  private connectPromise?: Promise<void>;
  private closingPromise?: Promise<void>;
  private closeOutcome?: { ok: true } | { ok: false; error: unknown };
  private closedResult?: McpCloseResult;
  private closing = false;
  private serverInfoValue?: { name: string; version: string };
  private capabilitiesValue?: Record<string, unknown>;

  constructor(options: McpClientOptions) {
    const validation = validateMcpClientConfig(options);
    if (!validation.ok || validation.config === undefined) {
      throw new McpError('MCP_INVALID_CONFIG', validation.diagnostics.map(item => item.message).join('; '), { details: validation.diagnostics });
    }
    if (!isPlainObject(options.identity) || typeof options.identity.serverId !== 'string') {
      throw new McpError('MCP_INVALID_CONFIG', 'identity.serverId is required');
    }
    try {
      publicToolName(options.identity.serverId, 'probe');
    } catch (error) {
      throw new McpError('MCP_INVALID_CONFIG', `invalid identity.serverId: ${errorMessage(error)}`);
    }
    this.options = options;
    this.identity = { ...options.identity };
    this.config = validation.config;
    this.redact = createRedactor(transportSecrets(this.config.transport, options.secrets ?? []));
    this.now = options.now ?? Date.now;
  }

  get state(): McpConnectionState {
    return this.currentState;
  }

  get lastError(): McpError | undefined {
    return this.lastErrorValue;
  }

  get serverInfo(): { name: string; version: string } | undefined {
    return this.serverInfoValue;
  }

  get capabilities(): Record<string, unknown> | undefined {
    return this.capabilitiesValue;
  }

  stats(): McpConnectionStats {
    return { ...this.counters };
  }

  /** Bounded stderr text captured from a stdio child, already redacted. */
  stderr(): { text: string; bytes: number; truncated: boolean; droppedBytes: number } {
    return this.stderrCollector.read();
  }

  private setState(state: McpConnectionState, error?: McpError): void {
    this.currentState = state;
    if (error !== undefined) this.lastErrorValue = error;
    try {
      this.options.onStateChange?.(state, error);
    } catch {
      // State observers must not break connection handling.
    }
  }

  private handleStderr(chunk: string): void {
    const redacted = this.redact(chunk);
    this.stderrCollector.append(redacted);
    try {
      this.options.onStderr?.(redacted);
    } catch {
      // Ignore observer failure.
    }
  }

  /** Establish one connection generation. Concurrent callers share the same attempt. */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this.currentState === 'connected') return;
    if (this.currentState === 'connecting' && this.connectPromise !== undefined) return this.connectPromise;
    if (this.currentState === 'closed') throw new McpError('MCP_NOT_CONNECTED', 'MCP connection is closed');
    if (this.currentState === 'cleanup-pending') throw new McpError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed');
    if (this.closing) throw new McpError('MCP_NOT_CONNECTED', 'MCP connection is closing');
    if (signal?.aborted === true) throw new McpError('MCP_ABORTED', 'MCP connection aborted');
    this.connectPromise = this.doConnect(signal).finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  private async doConnect(signal?: AbortSignal): Promise<void> {
    this.lastErrorValue = undefined;
    this.closedResult = undefined;
    this.closeOutcome = undefined;
    this.closingPromise = undefined;
    this.closing = false;
    this.counters.connects += 1;
    this.setState('connecting');
    const combined = combineSignal(signal, this.lifetime.signal, this.config.startupTimeoutMs);
    let transport: ReturnType<McpTransportFactory> | undefined;
    try {
      if (this.options.createTransport !== undefined) {
        transport = this.options.createTransport(this.config.transport, {
          onStderr: (chunk) => this.handleStderr(chunk),
          redact: this.redact,
        });
      } else {
        transport = createSdkTransport(this.config.transport, {
          onStderr: (chunk) => this.handleStderr(chunk),
          redact: this.redact,
        });
      }
      this.transport = transport;
      const client = new Client(this.options.clientInfo ?? { name: 'weave-mcp-client', version: '1.0.0' }, { capabilities: {} });
      this.client = client;
      client.onclose = () => {
        if (this.closing || this.currentState === 'closed' || this.currentState === 'cleanup-pending') return;
        if (this.currentState === 'connected') {
          const error = new McpError('MCP_CONNECTION_LOST', 'MCP server connection closed unexpectedly', { retryable: true });
          this.setState('disconnected', error);
        }
      };
      client.onerror = (error) => {
        this.lastErrorValue = new McpError('MCP_PROTOCOL_ERROR', this.redact(errorMessage(error)), { retryable: true, cause: error });
      };
      this.counters.initialize += 1;
      await client.connect(transport, { signal: combined.signal });
      if (combined.signal.aborted) throw combined.signal.reason ?? new Error('MCP connect aborted');
      const version = client.getServerVersion();
      this.serverInfoValue = version === undefined ? undefined : { name: version.name, version: version.version };
      this.capabilitiesValue = client.getServerCapabilities() as Record<string, unknown> | undefined;
      this.setState('connected');
    } catch (error) {
      let failure: McpError;
      if (combined.timedOut()) {
        failure = new McpError('MCP_TIMEOUT', `MCP connection timed out after ${this.config.startupTimeoutMs}ms`, { retryable: true, cause: error });
      } else if (combined.callerAborted() || this.lifetime.signal.aborted) {
        failure = new McpError('MCP_ABORTED', 'MCP connection aborted', { retryable: true, cause: error });
      } else {
        failure = new McpError('MCP_CONNECT_FAILED', this.redact(errorMessage(error)), { retryable: true, cause: error });
      }
      combined.cleanup();
      if (this.closing) {
        this.lastErrorValue = failure;
        throw failure;
      }
      const closeResult = await this.closeInternal(false);
      if (closeResult.cleanupPending) {
        this.setState('cleanup-pending', failure);
      } else {
        this.setState('failed', failure);
      }
      throw failure;
    }
    combined.cleanup();
  }

  /** Fetch a bounded, validated tool catalog with explicit pagination limits. */
  async listTools(options: McpListOptions = {}): Promise<McpToolCatalog> {
    if (this.client === undefined || this.currentState !== 'connected') {
      throw new McpError('MCP_NOT_CONNECTED', 'MCP connection is not established');
    }
    const maxPages = options.maxPages ?? this.options.maxPages ?? 16;
    const maxTools = options.maxTools ?? this.options.maxTools ?? 512;
    const maxSchemaBytes = options.maxSchemaBytes ?? this.options.maxSchemaBytes ?? 64 * 1024;
    if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new McpError('MCP_INVALID_ARGUMENTS', 'maxPages must be a positive safe integer');
    if (!Number.isSafeInteger(maxTools) || maxTools < 1) throw new McpError('MCP_INVALID_ARGUMENTS', 'maxTools must be a positive safe integer');
    const timeoutMs = options.timeoutMs ?? this.config.listTimeoutMs;
    const combined = combineSignal(options.signal, this.lifetime.signal, timeoutMs);
    const diagnostics: McpDiagnostic[] = [];
    const rejected: McpRejectedTool[] = [];
    const rawTools: unknown[] = [];
    let complete = true;
    let truncated = false;
    let pages = 0;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    try {
      for (let page = 0; page < maxPages; page += 1) {
        this.counters.toolsList += 1;
        let response;
        try {
          response = await this.client.listTools(cursor === undefined ? undefined : { cursor }, { signal: combined.signal });
        } catch (error) {
          if (combined.callerAborted()) throw new McpError('MCP_ABORTED', 'MCP tools/list aborted', { retryable: true, cause: error });
          if (combined.timedOut()) {
            diagnostics.push({ code: 'MCP_TIMEOUT', message: `MCP tools/list timed out after ${timeoutMs}ms`, retryable: true });
            complete = false;
            break;
          }
          const failure = this.classifyRequestFailure(error);
          diagnostics.push({ code: failure.code, message: failure.message, retryable: failure.retryable ?? true });
          complete = false;
          break;
        }
        pages += 1;
        for (const tool of response.tools ?? []) {
          if (rawTools.length >= maxTools) {
            truncated = true;
            complete = false;
            diagnostics.push({ code: 'MCP_TOOL_LIMIT', message: `MCP tool catalog exceeds the ${maxTools}-item limit`, retryable: false });
            break;
          }
          rawTools.push(tool);
        }
        if (truncated) break;
        const next = response.nextCursor;
        if (next === undefined || next === '') break;
        if (rawTools.length >= maxTools) {
          truncated = true;
          complete = false;
          diagnostics.push({ code: 'MCP_TOOL_LIMIT', message: `MCP tool catalog exceeds the ${maxTools}-item limit`, retryable: false });
          break;
        }
        if (seenCursors.has(next)) {
          complete = false;
          diagnostics.push({ code: 'MCP_PAGINATION_CURSOR_REPEATED', message: 'MCP tools/list repeated a pagination cursor; the catalog is incomplete', retryable: false });
          break;
        }
        seenCursors.add(next);
        cursor = next;
        if (page === maxPages - 1) {
          truncated = true;
          complete = false;
          diagnostics.push({ code: 'MCP_PAGE_LIMIT', message: `MCP tools/list exceeded ${maxPages} pages; the catalog is incomplete`, retryable: false });
        }
      }
    } finally {
      combined.cleanup();
    }

    const serverId = options.serverId ?? this.identity.serverId;
    const nameCounts = new Map<string, number>();
    for (const tool of rawTools) {
      if (isPlainObject(tool) && typeof tool.name === 'string' && tool.name !== '') {
        nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
      }
    }
    const rejectedNames = new Set<string>();
    for (const [name, count] of nameCounts) {
      if (count <= 1) continue;
      rejectedNames.add(name);
      diagnostics.push({ code: 'MCP_TOOL_DUPLICATE', message: `MCP server listed tool "${name}" ${count} times; conflicting entries are rejected`, rawName: name });
      rejected.push({ rawName: name, code: 'MCP_TOOL_DUPLICATE', message: `duplicate tool name "${name}"` });
    }

    const valid: McpToolDescriptor[] = [];
    for (const raw of rawTools) {
      const rawName = isPlainObject(raw) && typeof raw.name === 'string' ? raw.name : undefined;
      if (rawName !== undefined && rejectedNames.has(rawName)) continue;
      const converted = convertToolDescriptor(serverId, raw, { maxSchemaBytes });
      if (!converted.ok) {
        for (const diagnostic of converted.diagnostics) diagnostics.push(redactDiagnostic(diagnostic, this.redact));
        rejected.push({
          ...(rawName === undefined ? {} : { rawName }),
          code: converted.diagnostics[0]?.code ?? 'MCP_TOOL_INVALID',
          message: this.redact(converted.diagnostics.map(item => item.message).join('; ')),
        });
        continue;
      }
      valid.push(converted.tool);
    }

    const byPublicName = new Map<string, McpToolDescriptor[]>();
    for (const tool of valid) {
      const group = byPublicName.get(tool.publicName);
      if (group === undefined) byPublicName.set(tool.publicName, [tool]);
      else group.push(tool);
    }
    const conflicting = new Set<string>();
    for (const [publicName, group] of byPublicName) {
      if (group.length <= 1) continue;
      conflicting.add(publicName);
      const references = group.map(item => ({ rawName: item.rawName, publicName: item.publicName }));
      diagnostics.push({
        code: 'MCP_TOOL_NAME_CONFLICT',
        message: `normalized MCP tool name "${publicName}" collides for: ${group.map(item => item.rawName).join(', ')}; conflicting tools are rejected`,
        publicName,
        references,
      });
      rejected.push({ code: 'MCP_TOOL_NAME_CONFLICT', message: `normalized name "${publicName}" collides for ${group.map(item => item.rawName).join(', ')}` });
    }
    const tools = valid.filter(tool => !conflicting.has(tool.publicName)).sort((a, b) => (a.publicName < b.publicName ? -1 : a.publicName > b.publicName ? 1 : 0));
    return {
      tools,
      complete,
      truncated,
      pages,
      revision: toolCatalogRevision(tools),
      diagnostics,
      rejected,
    };
  }

  private classifyRequestFailure(error: unknown): McpError {
    if (isAbortError(error)) return new McpError('MCP_ABORTED', 'MCP request aborted', { retryable: true, cause: error });
    const code = sdkErrorCode(error);
    if (code === ErrorCode.ConnectionClosed) return new McpError('MCP_CONNECTION_LOST', this.redact(errorMessage(error)), { retryable: true, cause: error });
    if (code === ErrorCode.RequestTimeout) return new McpError('MCP_TIMEOUT', this.redact(errorMessage(error)), { retryable: true, cause: error });
    if (code !== undefined) return new McpError('MCP_REQUEST_FAILED', this.redact(errorMessage(error)), { retryable: false, details: { rpcCode: code }, cause: error });
    return new McpError('MCP_PROTOCOL_ERROR', this.redact(errorMessage(error)), { retryable: true, cause: error });
  }

  /** Invoke one remote tool by its raw (protocol) name. Business errors are returned, never retried. */
  async callTool(rawName: string, args: Record<string, unknown> = {}, options: McpCallOptions = {}): Promise<McpCallResult> {
    const startedAt = this.now();
    const operationId = options.operationId ?? `op-${randomUUID()}`;
    const base = { operationId, rawName, durationMs: 0 };
    if (typeof rawName !== 'string' || rawName === '') {
      return {
        ok: false,
        outcome: 'not_sent',
        sent: false,
        ...base,
        durationMs: this.now() - startedAt,
        error: new McpError('MCP_INVALID_ARGUMENTS', 'tool name must be a non-empty string'),
      };
    }
    if (!isPlainObject(args)) {
      return {
        ok: false,
        outcome: 'not_sent',
        sent: false,
        ...base,
        durationMs: this.now() - startedAt,
        error: new McpError('MCP_INVALID_ARGUMENTS', 'tool arguments must be a JSON object'),
      };
    }
    if (this.currentState === 'cleanup-pending') {
      return {
        ok: false,
        outcome: 'not_sent',
        sent: false,
        ...base,
        durationMs: this.now() - startedAt,
        error: new McpError('MCP_CLEANUP_PENDING', 'previous MCP connection cleanup is not confirmed'),
      };
    }
    if (this.client === undefined || this.currentState !== 'connected') {
      return {
        ok: false,
        outcome: 'not_sent',
        sent: false,
        ...base,
        durationMs: this.now() - startedAt,
        error: new McpError('MCP_NOT_CONNECTED', 'MCP connection is not established; the tool call was not sent', { retryable: true }),
      };
    }
    if (options.signal?.aborted === true) {
      return {
        ok: false,
        outcome: 'not_sent',
        sent: false,
        ...base,
        durationMs: this.now() - startedAt,
        error: new McpError('MCP_ABORTED', 'MCP tool call was aborted before sending', { retryable: false }),
      };
    }
    const timeoutMs = options.timeoutMs ?? this.config.toolCallTimeoutMs;
    const combined = combineSignal(options.signal, this.lifetime.signal, timeoutMs);
    let sent = false;
    try {
      if (combined.signal.aborted) {
        return {
          ok: false,
          outcome: 'not_sent',
          sent: false,
          ...base,
          durationMs: this.now() - startedAt,
          error: new McpError('MCP_ABORTED', 'MCP tool call was aborted before sending', { retryable: false }),
        };
      }
      this.counters.toolCalls += 1;
      sent = true;
      const raw = await this.client!.callTool({ name: rawName, arguments: args }, undefined, { signal: combined.signal });
      if (this.options.maxTextChars !== undefined && options.maxTextChars === undefined) {
        // Documented maxTextChars applies through conversion defaults below.
      }
      const converted = convertCallToolResult(raw, {
        ...(options.maxTextChars === undefined && this.options.maxTextChars === undefined ? {} : { maxChars: options.maxTextChars ?? this.options.maxTextChars }),
        redact: this.redact,
      });
      const durationMs = this.now() - startedAt;
      if (isPlainObject(raw) && raw.isError === true) {
        const summary = Array.from(converted.modelContent).slice(0, 500).join('');
        return {
          ok: false,
          outcome: 'business_error',
          sent: true,
          ...base,
          durationMs,
          result: converted,
          error: new McpError('MCP_TOOL_ERROR', summary === '' ? 'MCP tool returned an error result' : summary, { details: { isError: true } }),
        };
      }
      return { ok: true, outcome: 'completed', sent: true, ...base, durationMs, result: converted };
    } catch (error) {
      const durationMs = this.now() - startedAt;
      const outcome: McpCallOutcome = sent ? 'unknown' : 'not_sent';
      let failure: McpError;
      if (combined.timedOut()) {
        failure = new McpError('MCP_TIMEOUT', `MCP tool call timed out after ${timeoutMs}ms; the request may have reached the server and its outcome is unknown`, { retryable: false, cause: error });
      } else if (combined.callerAborted()) {
        failure = new McpError('MCP_ABORTED', 'MCP tool call was aborted after sending; the request outcome is unknown', { retryable: false, cause: error });
      } else {
        const code = sdkErrorCode(error);
        if (code === ErrorCode.ConnectionClosed) {
          failure = new McpError('MCP_CONNECTION_LOST', this.redact(errorMessage(error)), { retryable: false, cause: error });
        } else if (code === ErrorCode.RequestTimeout) {
          failure = new McpError('MCP_TIMEOUT', this.redact(errorMessage(error)), { retryable: false, cause: error });
        } else if (code !== undefined) {
          const known = new McpError('MCP_REQUEST_FAILED', this.redact(errorMessage(error)), { retryable: false, details: { rpcCode: code }, cause: error });
          return {
            ok: false,
            outcome: sent ? 'business_error' : 'not_sent',
            sent,
            ...base,
            durationMs,
            error: known,
          };
        } else if (isAbortError(error)) {
          failure = new McpError('MCP_ABORTED', 'MCP tool call was aborted; the request outcome is unknown', { retryable: false, cause: error });
        } else {
          failure = new McpError('MCP_CONNECTION_LOST', this.redact(errorMessage(error)), { retryable: false, cause: error });
        }
      }
      return { ok: false, outcome, sent, ...base, durationMs, error: failure };
    } finally {
      combined.cleanup();
    }
  }

  private async closeInternal(setClosedState: boolean): Promise<McpCloseResult> {
    const startedAt = this.now();
    if (this.closedResult?.closed === true) {
      if (setClosedState) this.setState('closed');
      return this.closedResult;
    }
    if (this.client === undefined) {
      const result: McpCloseResult = { closed: true, cleanupPending: false, durationMs: this.now() - startedAt };
      this.closedResult = result;
      if (setClosedState) this.setState('closed');
      return result;
    }
    if (this.closingPromise === undefined) {
      this.closingPromise = Promise.resolve()
        .then(() => this.client!.close())
        .then(
          () => {
            this.closeOutcome = { ok: true };
          },
          (error: unknown) => {
            this.closeOutcome = { ok: false, error };
          },
        );
    }
    const timeoutMs = this.config.closeTimeoutMs;
    const closingPromise = this.closingPromise;
    const outcome = await Promise.race([
      closingPromise.then(() => 'settled' as const),
      new Promise<'timeout'>((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), timeoutMs);
        void closingPromise.then(() => clearTimeout(timer));
      }),
    ]);
    if (outcome === 'timeout') {
      const result: McpCloseResult = {
        closed: false,
        cleanupPending: true,
        durationMs: this.now() - startedAt,
        error: new McpError('MCP_CLEANUP_PENDING', `MCP connection close did not settle within ${timeoutMs}ms`),
      };
      this.setState('cleanup-pending', result.error);
      return result;
    }
    if (this.closeOutcome?.ok === true) {
      const result: McpCloseResult = { closed: true, cleanupPending: false, durationMs: this.now() - startedAt };
      this.closedResult = result;
      this.counters.closes += 1;
      if (setClosedState) this.setState('closed');
      else this.currentState = 'failed';
      return result;
    }
    const failure = new McpError(
      'MCP_CLEANUP_PENDING',
      `MCP connection close failed: ${this.redact(errorMessage(this.closeOutcome?.ok === false ? this.closeOutcome.error : 'unknown error'))}`,
      { cause: this.closeOutcome?.ok === false ? this.closeOutcome.error : undefined },
    );
    // A rejected close is retryable: clear the attempt so a later close call can confirm cleanup.
    this.closingPromise = undefined;
    this.closeOutcome = undefined;
    const result: McpCloseResult = { closed: false, cleanupPending: true, durationMs: this.now() - startedAt, error: failure };
    this.setState('cleanup-pending', failure);
    return result;
  }

  /** Close the transport and child process, bounded by closeTimeoutMs. Retryable until confirmed. */
  async close(): Promise<McpCloseResult> {
    this.closing = true;
    this.lifetime.abort(new Error('MCP connection closed'));
    return this.closeInternal(true);
  }
}

export function createMcpConnection(options: McpClientOptions): McpConnection {
  return new McpConnection(options);
}

/** Convenience: create and connect one connection. */
export async function connectMcp(options: McpClientOptions, signal?: AbortSignal): Promise<McpConnection> {
  const connection = new McpConnection(options);
  await connection.connect(signal);
  return connection;
}
