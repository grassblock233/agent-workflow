import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpDiagnostic } from './errors.ts';

export type McpStdioTransportConfig = {
  type: 'stdio';
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
};

export type McpStreamableHttpTransportConfig = {
  type: 'streamable-http';
  url: string;
  headers?: Readonly<Record<string, string>>;
};

export type McpTransportConfig = McpStdioTransportConfig | McpStreamableHttpTransportConfig;

export type McpClientConfigInput = {
  transport: McpTransportConfig;
  startupTimeoutMs?: number;
  toolCallTimeoutMs?: number;
  closeTimeoutMs?: number;
  listTimeoutMs?: number;
};

export type ResolvedMcpClientConfig = {
  transport: McpTransportConfig;
  startupTimeoutMs: number;
  toolCallTimeoutMs: number;
  closeTimeoutMs: number;
  listTimeoutMs: number;
};

export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
export const DEFAULT_LIST_TIMEOUT_MS = 30_000;

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CREDENTIAL_TEMPLATE = /\$\{credential:[^}]*\}/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function timeoutDiagnostic(name: string, value: unknown): McpDiagnostic | undefined {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    return { code: 'MCP_INVALID_CONFIG', message: `${name} must be a positive safe integer`, field: name };
  }
  return undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.startsWith('127.');
}

export function isLoopbackUrl(url: URL): boolean {
  return isLoopbackHost(url.hostname);
}

/** Validate client timeouts and transport fields, filling defaults without resolving credentials. */
export function validateMcpClientConfig(input: unknown): { ok: boolean; config?: ResolvedMcpClientConfig; diagnostics: McpDiagnostic[] } {
  const diagnostics: McpDiagnostic[] = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, diagnostics: [{ code: 'MCP_INVALID_CONFIG', message: 'MCP client config must be an object' }] };
  }
  const record = input as Record<string, unknown>;
  const transportRaw = record.transport;
  if (transportRaw === null || typeof transportRaw !== 'object' || Array.isArray(transportRaw)) {
    return { ok: false, diagnostics: [{ code: 'MCP_INVALID_CONFIG', message: 'transport must be an object', field: 'transport' }] };
  }
  const transport = transportRaw as Record<string, unknown>;
  const type = transport.type;
  let normalizedTransport: McpTransportConfig | undefined;
  if (type === 'stdio') {
    if (typeof transport.command !== 'string' || transport.command.trim() === '') {
      diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'stdio command must be a non-empty string', field: 'transport.command' });
    } else if (transport.command.includes('\0') || CREDENTIAL_TEMPLATE.test(transport.command)) {
      diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'stdio command must not contain NUL or credential templates; credentials belong in env or headers', field: 'transport.command' });
    }
    const args: string[] = [];
    if (transport.args !== undefined) {
      if (!Array.isArray(transport.args) || transport.args.some(item => typeof item !== 'string')) {
        diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'stdio args must be an array of strings', field: 'transport.args' });
      } else {
        for (const [index, arg] of transport.args.entries()) {
          if (CREDENTIAL_TEMPLATE.test(arg)) {
            diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'credentials must not appear in stdio arguments', field: `transport.args[${index}]` });
          }
          args.push(arg);
        }
      }
    }
    let cwd: string | undefined;
    if (transport.cwd !== undefined) {
      if (typeof transport.cwd !== 'string' || transport.cwd.trim() === '') {
        diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'stdio cwd must be a non-empty string', field: 'transport.cwd' });
      } else if (CREDENTIAL_TEMPLATE.test(transport.cwd)) {
        diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'credentials must not appear in stdio cwd', field: 'transport.cwd' });
      } else {
        cwd = transport.cwd;
      }
    }
    const env: Record<string, string> = {};
    if (transport.env !== undefined) {
      if (transport.env === null || typeof transport.env !== 'object' || Array.isArray(transport.env)) {
        diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'stdio env must be an object of strings', field: 'transport.env' });
      } else {
        for (const [key, value] of Object.entries(transport.env as Record<string, unknown>)) {
          if (key === '' || key.includes('=') || key.includes('\0')) {
            diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: `invalid environment variable name "${key}"`, field: 'transport.env' });
            continue;
          }
          if (typeof value !== 'string') {
            diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: `environment variable "${key}" must be a string`, field: `transport.env.${key}` });
            continue;
          }
          if (CREDENTIAL_TEMPLATE.test(value)) {
            diagnostics.push({ code: 'MCP_CREDENTIALS_UNRESOLVED', message: `credential template in environment variable "${key}" must be resolved before connecting`, field: `transport.env.${key}` });
            continue;
          }
          env[key] = value;
        }
      }
    }
    if (diagnostics.length === 0) {
      normalizedTransport = {
        type: 'stdio',
        command: transport.command as string,
        args,
        env,
        ...(cwd === undefined ? {} : { cwd }),
      };
    }
  } else if (type === 'streamable-http') {
    let url: URL | undefined;
    if (typeof transport.url !== 'string' || transport.url.trim() === '') {
      diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'streamable-http url must be a non-empty string', field: 'transport.url' });
    } else if (CREDENTIAL_TEMPLATE.test(transport.url)) {
      diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'credentials must not appear in the URL; use headers', field: 'transport.url' });
    } else {
      try {
        url = new URL(transport.url);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
          diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'streamable-http url must use https (loopback may use http)', field: 'transport.url' });
        } else if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
          diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'plain HTTP is only allowed for loopback MCP servers', field: 'transport.url' });
        }
        if (url.username !== '' || url.password !== '') {
          diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'credentials must not be embedded in the URL', field: 'transport.url' });
        }
      } catch {
        diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'streamable-http url is not a valid URL', field: 'transport.url' });
      }
    }
    const headers: Record<string, string> = {};
    if (transport.headers !== undefined) {
      if (transport.headers === null || typeof transport.headers !== 'object' || Array.isArray(transport.headers)) {
        diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'streamable-http headers must be an object of strings', field: 'transport.headers' });
      } else {
        for (const [key, value] of Object.entries(transport.headers as Record<string, unknown>)) {
          if (!HEADER_NAME.test(key)) {
            diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: `invalid header name "${key}"`, field: 'transport.headers' });
            continue;
          }
          if (typeof value !== 'string' || /[\r\n]/.test(value)) {
            diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: `header "${key}" must be a string without line breaks`, field: `transport.headers.${key}` });
            continue;
          }
          if (CREDENTIAL_TEMPLATE.test(value)) {
            diagnostics.push({ code: 'MCP_CREDENTIALS_UNRESOLVED', message: `credential template in header "${key}" must be resolved before connecting`, field: `transport.headers.${key}` });
            continue;
          }
          headers[key] = value;
        }
      }
    }
    if (diagnostics.length === 0 && url !== undefined) {
      normalizedTransport = { type: 'streamable-http', url: url.href, headers };
    }
  } else {
    diagnostics.push({ code: 'MCP_INVALID_CONFIG', message: 'transport.type must be "stdio" or "streamable-http"', field: 'transport.type' });
  }

  const startupTimeoutMs = record.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const toolCallTimeoutMs = record.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
  const closeTimeoutMs = record.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const listTimeoutMs = record.listTimeoutMs ?? startupTimeoutMs;
  for (const [name, value] of [
    ['startupTimeoutMs', startupTimeoutMs],
    ['toolCallTimeoutMs', toolCallTimeoutMs],
    ['closeTimeoutMs', closeTimeoutMs],
    ['listTimeoutMs', listTimeoutMs],
  ] as const) {
    const diagnostic = timeoutDiagnostic(name, value);
    if (diagnostic !== undefined) diagnostics.push(diagnostic);
  }
  if (diagnostics.length > 0 || normalizedTransport === undefined) return { ok: false, diagnostics };
  return {
    ok: true,
    config: {
      transport: normalizedTransport,
      startupTimeoutMs: startupTimeoutMs as number,
      toolCallTimeoutMs: toolCallTimeoutMs as number,
      closeTimeoutMs: closeTimeoutMs as number,
      listTimeoutMs: listTimeoutMs as number,
    },
    diagnostics: [],
  };
}

/** Values that must never appear in diagnostics or results. */
export function transportSecrets(transport: McpTransportConfig, extra: readonly string[] = []): string[] {
  const values: string[] = [...extra];
  if (transport.type === 'stdio') {
    for (const value of Object.values(transport.env ?? {})) values.push(value);
  } else {
    for (const value of Object.values(transport.headers ?? {})) values.push(value);
  }
  return values;
}

function scrubbedEnv(extra: Readonly<Record<string, string>>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(getDefaultEnvironment())) {
    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(key)) continue;
    base[key] = value;
  }
  return { ...base, ...extra };
}

export type McpTransportHooks = {
  /** Receives redacted stderr chunks when the transport exposes a stderr stream. */
  onStderr?: (chunk: string) => void;
  redact?: (text: string) => string;
};

export type McpTransportFactory = (config: McpTransportConfig, hooks: McpTransportHooks) => Transport;

/** Build the SDK transport. Credential values are supplied by the caller in env/headers. */
export function createSdkTransport(config: McpTransportConfig, hooks: McpTransportHooks = {}): Transport {
  let transport: Transport;
  if (config.type === 'stdio') {
    const stdio = new StdioClientTransport({
      command: config.command,
      args: [...(config.args ?? [])],
      env: scrubbedEnv(config.env ?? {}),
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
      stderr: 'pipe',
    });
    attachStderr(stdio, hooks);
    transport = stdio;
  } else {
    const http = new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers: { ...(config.headers ?? {}) }, redirect: 'error' },
      redirectPolicy: 'same-origin',
    });
    transport = http;
  }
  return transport;
}

function attachStderr(transport: Transport, hooks: McpTransportHooks): void {
  const stream = (transport as unknown as { stderr?: unknown }).stderr;
  if (stream === null || stream === undefined || typeof stream !== 'object') return;
  const readable = stream as { on?: (event: string, listener: (chunk: unknown) => void) => unknown };
  if (typeof readable.on !== 'function') return;
  readable.on('data', (chunk: unknown) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const redacted = hooks.redact === undefined ? text : hooks.redact(text);
    try {
      hooks.onStderr?.(redacted);
    } catch {
      // A stderr observer failure must not break protocol traffic.
    }
  });
}

/** Bounded, redacted stderr buffer; protocol stdout stays owned by the SDK transport. */
export class StderrCollector {
  private text = '';
  private droppedBytes = 0;
  private readonly maxBytes: number;
  private readonly maxChars: number;

  constructor(maxBytes = 8192) {
    this.maxBytes = maxBytes;
    this.maxChars = maxBytes;
  }

  append(chunk: string): void {
    this.text += chunk;
    if (this.text.length > this.maxChars) {
      const removed = this.text.slice(0, this.text.length - this.maxChars);
      this.droppedBytes += Buffer.byteLength(removed, 'utf8');
      this.text = this.text.slice(-this.maxChars);
    }
  }

  clear(): void {
    this.text = '';
    this.droppedBytes = 0;
  }

  read(): { text: string; bytes: number; truncated: boolean; droppedBytes: number } {
    return {
      text: this.text,
      bytes: Buffer.byteLength(this.text, 'utf8'),
      truncated: this.droppedBytes > 0,
      droppedBytes: this.droppedBytes,
    };
  }
}
