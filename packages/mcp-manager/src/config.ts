import { contentDigest, stableStringify, validateMcpClientConfig, type McpTransportConfig, type McpDiagnostic, type McpStreamableHttpTransportConfig, type McpStdioTransportConfig } from '@weave/mcp-client';

export type McpReconnectConfig = {
  enabled?: boolean;
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
};

export type ResolvedMcpReconnectConfig = {
  enabled: boolean;
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
};

export type McpServerConfigInput = {
  connectionId: string;
  version?: number;
  name?: string;
  enabled?: boolean;
  serverId?: string;
  transport: McpTransportConfig;
  startupTimeoutMs?: number;
  toolCallTimeoutMs?: number;
  closeTimeoutMs?: number;
  reconnect?: McpReconnectConfig;
  toolLoading?: 'eager' | 'on-demand';
  exclusiveResourceKey?: string;
};

export type McpServerConfig = {
  connectionId: string;
  version: number;
  name: string;
  enabled: boolean;
  serverId: string;
  transport: McpTransportConfig;
  startupTimeoutMs: number;
  toolCallTimeoutMs: number;
  closeTimeoutMs: number;
  reconnect: ResolvedMcpReconnectConfig;
  toolLoading: 'eager' | 'on-demand';
  exclusiveResourceKey?: string;
};

export type McpValidationResult = {
  ok: boolean;
  config?: McpServerConfig;
  diagnostics: McpDiagnostic[];
};

const CONNECTION_ID = /^[A-Za-z0-9_-]{1,32}$/;
const EXCLUSIVE_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const CREDENTIAL_TEMPLATE = /\$\{credential:([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}/g;
const CREDENTIAL_PREFIX = '${credential:';
const TOP_LEVEL_KEYS = new Set([
  'connectionId',
  'version',
  'name',
  'enabled',
  'serverId',
  'transport',
  'startupTimeoutMs',
  'toolCallTimeoutMs',
  'closeTimeoutMs',
  'reconnect',
  'toolLoading',
  'exclusiveResourceKey',
]);
const RECONNECT_KEYS = new Set(['enabled', 'maxAttempts', 'initialDelayMs', 'maxDelayMs']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function templateRefs(value: string): string[] {
  const refs: string[] = [];
  for (const match of value.matchAll(CREDENTIAL_TEMPLATE)) {
    if (match[1] !== undefined) refs.push(match[1]);
  }
  return refs;
}

const SENSITIVE_FIELD = /(token|secret|password|passwd|api[_-]?key|auth(?:orization)?|cookie|credential|session)/i;

function validateSensitiveLiteral(
  key: string,
  value: string,
  field: string,
  diagnostics: McpDiagnostic[],
): void {
  if (!SENSITIVE_FIELD.test(key)) return;
  const residual = value.replace(CREDENTIAL_TEMPLATE, '').trim();
  if (!residual || /^(bearer|basic|token)$/i.test(residual)) return;
  diagnostics.push({
    code: 'MCP_INVALID_CONFIG',
    message: 'sensitive fields must reference credentials with ${credential:REF} instead of storing literal values',
    field,
  });
}

/** Names referenced by env/header templates in config order, without resolving values. */
export function extractCredentialRefs(config: Pick<McpServerConfig, 'transport'>): string[] {
  const transport = config.transport;
  const values = transport.type === 'stdio' ? Object.values(transport.env ?? {}) : Object.values(transport.headers ?? {});
  const refs = new Set<string>();
  for (const value of values) {
    for (const ref of templateRefs(value)) refs.add(ref);
  }
  return [...refs];
}

function validateTemplateValue(value: string, field: string, diagnostics: McpDiagnostic[]): string {
  const refs = templateRefs(value);
  for (const ref of refs) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ref)) {
      diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: `invalid credential reference "${ref}"`, field });
    }
  }
  let residual = value.replace(CREDENTIAL_TEMPLATE, '');
  if (residual.includes(CREDENTIAL_PREFIX)) {
    diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'malformed credential template; use ${credential:REF} with REF matching [A-Za-z0-9][A-Za-z0-9._-]{0,63}', field });
  }
  return value.replace(CREDENTIAL_TEMPLATE, 'resolved');
}

/** Replace `${credential:REF}` values in env/header values using resolved secrets. */
export function resolveTransportTemplates(transport: McpTransportConfig, values: ReadonlyMap<string, string>): McpTransportConfig {
  const substitute = (value: string): string => value.replace(CREDENTIAL_TEMPLATE, (whole, ref: string) => values.get(ref) ?? whole);
  if (transport.type === 'stdio') {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(transport.env ?? {})) env[key] = substitute(value);
    const normalized: McpStdioTransportConfig = {
      type: 'stdio',
      command: transport.command,
      args: [...(transport.args ?? [])],
      env,
      ...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
    };
    return normalized;
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(transport.headers ?? {})) headers[key] = substitute(value);
  const normalized: McpStreamableHttpTransportConfig = { type: 'streamable-http', url: transport.url, headers };
  return normalized;
}

/** Validate and normalize one versioned server config. Never calls a credential resolver. */
export function validateServerConfig(input: unknown): McpValidationResult {
  const diagnostics: McpDiagnostic[] = [];
  if (!isRecord(input)) return { ok: false, diagnostics: [{ code: 'MCP_INVALID_CONFIG', message: 'MCP server config must be an object' }] };
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: `unknown config field "${key}"`, field: key });
  }
  const connectionId = input.connectionId;
  if (typeof connectionId !== 'string' || !CONNECTION_ID.test(connectionId)) {
    diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'connectionId must be 1-32 letters, digits, underscores or hyphens', field: 'connectionId' });
  }
  const version = input.version ?? 1;
  if (!Number.isSafeInteger(version) || (version as number) < 1) {
    diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'version must be a positive safe integer', field: 'version' });
  }
  const name = input.name ?? connectionId;
  if (typeof name !== 'string') diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'name must be a string', field: 'name' });
  const enabled = input.enabled ?? false;
  if (typeof enabled !== 'boolean') diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'enabled must be a boolean', field: 'enabled' });
  const serverId = input.serverId ?? connectionId;
  if (typeof serverId !== 'string' || !CONNECTION_ID.test(serverId)) {
    diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'serverId must be 1-32 letters, digits, underscores or hyphens', field: 'serverId' });
  }
  const toolLoading = input.toolLoading ?? 'eager';
  if (toolLoading !== 'eager' && toolLoading !== 'on-demand') {
    diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'toolLoading must be "eager" or "on-demand"', field: 'toolLoading' });
  }
  let exclusiveResourceKey: string | undefined;
  if (input.exclusiveResourceKey !== undefined) {
    if (typeof input.exclusiveResourceKey !== 'string' || !EXCLUSIVE_KEY.test(input.exclusiveResourceKey)) {
      diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'exclusiveResourceKey must be 1-128 letters, digits or ._:-', field: 'exclusiveResourceKey' });
    } else {
      exclusiveResourceKey = input.exclusiveResourceKey;
    }
  }

  // Transport: allow credential templates only in env/header values. Validate a
  // sanitized copy with the client rules so URL, headers, command and limits share one implementation.
  const rawTransport = input.transport;
  if (!isRecord(rawTransport)) {
    diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'transport must be an object', field: 'transport' });
  }
  let normalizedTransport: McpTransportConfig | undefined;
  if (isRecord(rawTransport)) {
    const sanitized: Record<string, unknown> = { ...rawTransport };
    if (rawTransport.type === 'stdio') {
      if (typeof rawTransport.command === 'string' && rawTransport.command.includes(CREDENTIAL_PREFIX)) {
        diagnostics.push({ code: 'MCP_CREDENTIAL_PLACEMENT', message: 'credentials must not appear in stdio command; use env', field: 'transport.command' });
        sanitized.command = rawTransport.command.replace(CREDENTIAL_TEMPLATE, 'resolved');
      }
      if (Array.isArray(rawTransport.args)) {
        sanitized.args = rawTransport.args.map((arg, index) => {
          if (typeof arg === 'string' && arg.includes(CREDENTIAL_PREFIX)) {
            diagnostics.push({ code: 'MCP_CREDENTIAL_PLACEMENT', message: 'credentials must not appear in stdio arguments; use env', field: `transport.args[${index}]` });
            return arg.replace(CREDENTIAL_TEMPLATE, 'resolved');
          }
          return arg;
        });
      }
      if (typeof rawTransport.cwd === 'string' && rawTransport.cwd.includes(CREDENTIAL_PREFIX)) {
        diagnostics.push({ code: 'MCP_CREDENTIAL_PLACEMENT', message: 'credentials must not appear in stdio cwd; use env', field: 'transport.cwd' });
        sanitized.cwd = rawTransport.cwd.replace(CREDENTIAL_TEMPLATE, 'resolved');
      }
      if (isRecord(rawTransport.env)) {
        const env: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(rawTransport.env)) {
          if (typeof value === 'string')
            validateSensitiveLiteral(key, value, `transport.env.${key}`, diagnostics);
          env[key] = typeof value === 'string' ? validateTemplateValue(value, `transport.env.${key}`, diagnostics) : value;
        }
        sanitized.env = env;
      }
      if (typeof rawTransport.args === 'object' && rawTransport.args !== null && !Array.isArray(rawTransport.args)) {
        // Let the client validator report the shape error.
      }
      normalizedTransport = {
        type: 'stdio',
        command: typeof rawTransport.command === 'string' ? rawTransport.command : '',
        args: Array.isArray(rawTransport.args) ? rawTransport.args.filter((arg): arg is string => typeof arg === 'string') : [],
        env: isRecord(rawTransport.env) ? Object.fromEntries(Object.entries(rawTransport.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {},
        ...(typeof rawTransport.cwd === 'string' ? { cwd: rawTransport.cwd } : {}),
      };
    } else if (rawTransport.type === 'streamable-http') {
      if (typeof rawTransport.url === 'string' && rawTransport.url.includes(CREDENTIAL_PREFIX)) {
        diagnostics.push({ code: 'MCP_CREDENTIAL_PLACEMENT', message: 'credentials must not appear in the URL; use headers', field: 'transport.url' });
        sanitized.url = rawTransport.url.replace(CREDENTIAL_TEMPLATE, 'resolved');
      }
      if (isRecord(rawTransport.headers)) {
        const headers: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(rawTransport.headers)) {
          if (typeof value === 'string')
            validateSensitiveLiteral(key, value, `transport.headers.${key}`, diagnostics);
          headers[key] = typeof value === 'string' ? validateTemplateValue(value, `transport.headers.${key}`, diagnostics) : value;
        }
        sanitized.headers = headers;
      }
      normalizedTransport = {
        type: 'streamable-http',
        url: typeof rawTransport.url === 'string' ? rawTransport.url : '',
        headers: isRecord(rawTransport.headers) ? Object.fromEntries(Object.entries(rawTransport.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {},
      };
    }
    const clientValidation = validateMcpClientConfig({
      transport: sanitized as unknown as McpTransportConfig,
      startupTimeoutMs: input.startupTimeoutMs,
      toolCallTimeoutMs: input.toolCallTimeoutMs,
      closeTimeoutMs: input.closeTimeoutMs,
    });
    for (const diagnostic of clientValidation.diagnostics) {
      // Client diagnostic fields are relative to client config; prefix transport paths only when needed.
      diagnostics.push(diagnostic);
    }
  }

  let reconnect: ResolvedMcpReconnectConfig = { enabled: true, maxAttempts: 10, initialDelayMs: 500, maxDelayMs: 30_000 };
  if (input.reconnect !== undefined) {
    if (!isRecord(input.reconnect)) {
      diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'reconnect must be an object', field: 'reconnect' });
    } else {
      for (const key of Object.keys(input.reconnect)) {
        if (!RECONNECT_KEYS.has(key)) diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: `unknown reconnect field "${key}"`, field: `reconnect.${key}` });
      }
      const r = input.reconnect;
      const enabledValue = r.enabled ?? reconnect.enabled;
      if (typeof enabledValue !== 'boolean') diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'reconnect.enabled must be a boolean', field: 'reconnect.enabled' });
      const maxAttempts = r.maxAttempts ?? reconnect.maxAttempts;
      if (!Number.isSafeInteger(maxAttempts) || (maxAttempts as number) < 0) diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'reconnect.maxAttempts must be a non-negative safe integer', field: 'reconnect.maxAttempts' });
      const initialDelayMs = r.initialDelayMs ?? reconnect.initialDelayMs;
      if (!Number.isSafeInteger(initialDelayMs) || (initialDelayMs as number) < 1) diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'reconnect.initialDelayMs must be a positive safe integer', field: 'reconnect.initialDelayMs' });
      const maxDelayMs = r.maxDelayMs ?? reconnect.maxDelayMs;
      if (!Number.isSafeInteger(maxDelayMs) || (maxDelayMs as number) < 1) diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'reconnect.maxDelayMs must be a positive safe integer', field: 'reconnect.maxDelayMs' });
      if (Number.isSafeInteger(initialDelayMs) && Number.isSafeInteger(maxDelayMs) && (initialDelayMs as number) > (maxDelayMs as number)) {
        diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'reconnect.initialDelayMs must not exceed reconnect.maxDelayMs', field: 'reconnect.initialDelayMs' });
      }
      reconnect = {
        enabled: typeof enabledValue === 'boolean' ? enabledValue : reconnect.enabled,
        maxAttempts: maxAttempts as number,
        initialDelayMs: initialDelayMs as number,
        maxDelayMs: maxDelayMs as number,
      };
    }
  }

  if (diagnostics.length > 0 || normalizedTransport === undefined) return { ok: false, diagnostics };
  const timeouts = validateMcpClientConfig({ transport: normalizedTransport, startupTimeoutMs: input.startupTimeoutMs, toolCallTimeoutMs: input.toolCallTimeoutMs, closeTimeoutMs: input.closeTimeoutMs });
  // The second validation is only for resolved timeout defaults; it does not resolve credentials.
  const resolvedTimeouts = timeouts.ok && timeouts.config !== undefined
    ? timeouts.config
    : { startupTimeoutMs: 30_000, toolCallTimeoutMs: 60_000, closeTimeoutMs: 5_000, listTimeoutMs: 30_000 };
  const config: McpServerConfig = {
    connectionId: connectionId as string,
    version: version as number,
    name: name as string,
    enabled: enabled as boolean,
    serverId: serverId as string,
    transport: normalizedTransport,
    startupTimeoutMs: resolvedTimeouts.startupTimeoutMs,
    toolCallTimeoutMs: resolvedTimeouts.toolCallTimeoutMs,
    closeTimeoutMs: resolvedTimeouts.closeTimeoutMs,
    reconnect,
    toolLoading: toolLoading as 'eager' | 'on-demand',
    ...(exclusiveResourceKey === undefined ? {} : { exclusiveResourceKey }),
  };
  return { ok: true, config, diagnostics: [] };
}

/**
 * Target fingerprint covers program/URL, args, cwd, non-secret transport
 * fields, timeouts, reconnect policy, tool loading and credential reference
 * identities (raw templates). It excludes display names and credential values.
 */
export function targetFingerprint(config: McpServerConfig): string {
  return contentDigest(stableStringify({
    serverId: config.serverId,
    transport: config.transport,
    startupTimeoutMs: config.startupTimeoutMs,
    toolCallTimeoutMs: config.toolCallTimeoutMs,
    closeTimeoutMs: config.closeTimeoutMs,
    reconnect: config.reconnect,
    toolLoading: config.toolLoading,
    exclusiveResourceKey: config.exclusiveResourceKey ?? null,
  }));
}
