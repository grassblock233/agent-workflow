import { McpConnection, type McpClientOptions, type McpCloseResult } from './connection.ts';
import { McpError, errorMessage, type McpDiagnostic, type McpErrorCode } from './errors.ts';

export type McpProbeOptions = {
  signal?: AbortSignal;
  /** Whole-probe budget; defaults to 10000ms. */
  timeoutMs?: number;
  maxPages?: number;
  maxToolNames?: number;
};

export type McpProbeResult = {
  /** Connection and listing outcome; close is reported separately. */
  ok: boolean;
  stage?: 'connect' | 'list';
  connected: boolean;
  listed: boolean;
  serverInfo?: { name: string; version: string };
  tools: string[];
  truncated: boolean;
  diagnostics: McpDiagnostic[];
  error?: { code: McpErrorCode; message: string; retryable?: boolean };
  close: McpCloseResult;
  closed: boolean;
  cleanupPending: boolean;
  durationMs: number;
};

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

function validateProbeOptions(options: McpProbeOptions): { timeoutMs: number; maxPages: number; maxToolNames: number; signal?: AbortSignal } {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxPages = options.maxPages ?? 16;
  const maxToolNames = options.maxToolNames ?? 512;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('probe: timeoutMs must be a positive finite number');
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new TypeError('probe: maxPages must be a positive safe integer');
  if (!Number.isSafeInteger(maxToolNames) || maxToolNames < 1) throw new TypeError('probe: maxToolNames must be a positive safe integer');
  return { timeoutMs, maxPages, maxToolNames, ...(options.signal === undefined ? {} : { signal: options.signal }) };
}

/**
 * One-shot MCP probe: connect, read server identity and tool names, always
 * close, and report probe and cleanup results separately. It never publishes
 * a catalog and never registers tools.
 */
export async function probe(options: McpClientOptions, probeOptions: McpProbeOptions = {}): Promise<McpProbeResult> {
  const spec = validateProbeOptions(probeOptions);
  const startedAt = Date.now();
  let connection: McpConnection | undefined;
  let connected = false;
  let listed = false;
  let stage: 'connect' | 'list' = 'connect';
  let serverInfo: { name: string; version: string } | undefined;
  let tools: string[] = [];
  let truncated = false;
  let diagnostics: McpDiagnostic[] = [];
  let failure: McpError | undefined;
  let timedOut = false;
  let callerAborted = false;

  const controller = new AbortController();
  const onCallerAbort = (): void => {
    callerAborted = true;
    controller.abort(spec.signal?.reason);
  };
  if (spec.signal?.aborted === true) onCallerAbort();
  else spec.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('MCP probe timed out'));
  }, spec.timeoutMs);

  try {
    if (controller.signal.aborted) {
      failure = new McpError(callerAborted ? 'MCP_ABORTED' : 'MCP_TIMEOUT', callerAborted ? 'MCP probe aborted' : `MCP probe timed out after ${spec.timeoutMs}ms`);
    } else {
      connection = new McpConnection({
        ...options,
        startupTimeoutMs: spec.timeoutMs,
        listTimeoutMs: spec.timeoutMs,
        closeTimeoutMs: options.closeTimeoutMs,
      });
      try {
        await connection.connect(controller.signal);
        connected = true;
        stage = 'list';
        const catalog = await connection.listTools({
          signal: controller.signal,
          maxPages: spec.maxPages,
          maxTools: spec.maxToolNames,
          timeoutMs: spec.timeoutMs,
        });
        diagnostics = [...catalog.diagnostics];
        if (catalog.pages > 0) {
          listed = true;
          tools = catalog.tools.map(tool => tool.rawName);
          truncated = catalog.truncated || catalog.tools.length >= spec.maxToolNames;
        }
        if (!catalog.complete && catalog.pages === 0) {
          const first = catalog.diagnostics[0];
          failure = new McpError((first?.code as McpErrorCode | undefined) ?? 'MCP_REQUEST_FAILED', first?.message ?? 'MCP tools/list failed', { retryable: true });
        }
      } catch (error) {
        if (timedOut) {
          failure = new McpError('MCP_TIMEOUT', `MCP probe timed out after ${spec.timeoutMs}ms`, { retryable: true, cause: error });
        } else if (callerAborted) {
          failure = new McpError('MCP_ABORTED', 'MCP probe aborted', { retryable: true, cause: error });
        } else if (error instanceof McpError) {
          failure = error;
        } else {
          failure = new McpError(stage === 'connect' ? 'MCP_CONNECT_FAILED' : 'MCP_REQUEST_FAILED', errorMessage(error), { retryable: true, cause: error });
        }
      }
      if (connection.serverInfo !== undefined) serverInfo = connection.serverInfo;
      if (timedOut && failure === undefined) {
        failure = new McpError('MCP_TIMEOUT', `MCP probe timed out after ${spec.timeoutMs}ms`, { retryable: true });
      }
      if (callerAborted && failure === undefined) {
        failure = new McpError('MCP_ABORTED', 'MCP probe aborted', { retryable: true });
      }
    }
  } finally {
    clearTimeout(timer);
    spec.signal?.removeEventListener('abort', onCallerAbort);
    if (connection !== undefined) {
      try {
        if (connection.serverInfo !== undefined) serverInfo = connection.serverInfo;
        if (failure !== undefined && !connected) stage = 'connect';
      } catch {
        // Ignore identity read failures during cleanup.
      }
    }
  }

  let closeResult: McpCloseResult;
  if (connection === undefined) {
    closeResult = { closed: true, cleanupPending: false, durationMs: 0 };
  } else {
    try {
      closeResult = await connection.close();
    } catch (error) {
      closeResult = {
        closed: false,
        cleanupPending: true,
        durationMs: 0,
        error: new McpError('MCP_CLEANUP_PENDING', `MCP probe cleanup failed: ${errorMessage(error)}`),
      };
    }
  }
  const ok = connected && listed && failure === undefined;
  return {
    ok,
    ...(failure === undefined ? {} : { stage }),
    connected,
    listed,
    ...(serverInfo === undefined ? {} : { serverInfo }),
    tools,
    truncated,
    diagnostics,
    ...(failure === undefined ? {} : { error: { code: failure.code, message: failure.message, ...(failure.retryable === undefined ? {} : { retryable: failure.retryable }) } }),
    close: closeResult,
    closed: closeResult.closed,
    cleanupPending: closeResult.cleanupPending,
    durationMs: Date.now() - startedAt,
  };
}

/** Alias used by management surfaces. */
export const probeMcp = probe;
