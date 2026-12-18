export type McpErrorCode =
  | 'MCP_INVALID_CONFIG'
  | 'MCP_INVALID_ARGUMENTS'
  | 'MCP_NOT_CONNECTED'
  | 'MCP_ABORTED'
  | 'MCP_TIMEOUT'
  | 'MCP_CONNECT_FAILED'
  | 'MCP_CONNECTION_LOST'
  | 'MCP_PROTOCOL_ERROR'
  | 'MCP_REQUEST_FAILED'
  | 'MCP_TOOL_ERROR'
  | 'MCP_RESULT_INVALID'
  | 'MCP_SCHEMA_INVALID'
  | 'MCP_UNKNOWN_OUTCOME'
  | 'MCP_CLEANUP_PENDING'
  | 'MCP_CREDENTIALS_UNAVAILABLE';

export type McpDiagnostic = {
  code: string;
  message: string;
  field?: string;
  rawName?: string;
  publicName?: string;
  path?: string;
  retryable?: boolean;
  references?: readonly { rawName?: string; publicName?: string; path?: string }[];
};

export class McpError extends Error {
  readonly code: McpErrorCode;
  readonly retryable?: boolean;
  readonly details?: unknown;

  constructor(code: McpErrorCode, message: string, options: { retryable?: boolean; details?: unknown; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'McpError';
    this.code = code;
    this.retryable = options.retryable;
    this.details = options.details;
  }

  toDiagnostic(field?: string): McpDiagnostic {
    return {
      code: this.code,
      message: this.message,
      ...(field === undefined ? {} : { field }),
      ...(this.retryable === undefined ? {} : { retryable: this.retryable }),
    };
  }
}

export function isMcpError(error: unknown): error is McpError {
  return error instanceof McpError;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
