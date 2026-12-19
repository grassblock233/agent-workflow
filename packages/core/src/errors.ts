import { Conflict } from '@weave/dao';

export type ErrorDescription = {
  status: number;
  code: string;
  message: string;
  currentVersion?: number;
};

/** Map application errors to the existing HTTP status and response fields without exposing secrets. */
export function describeError(error: Error, sanitize: (text: string) => string): ErrorDescription {
  const message = sanitize(error.message);
  const rawCode = (error as Error & { code?: unknown }).code;
  const code =
    typeof rawCode === 'string' && /^[A-Z_]{3,}$/.test(rawCode)
      ? rawCode
      : message.match(/^[A-Z_]{3,}/)?.[0] ?? 'INVALID_REQUEST';
  const configured = (error as Error & { status?: unknown }).status;
  const conflict = new Set([
    'VERSION_CONFLICT',
    'DIGEST_CHANGED',
    'SKILL_DIGEST_CHANGED',
    'SKILL_CONFLICT',
    'RESOURCE_REFERENCED',
    'TARGET_CHANGED',
    'CAPABILITY_CHANGED',
    'MCP_CLEANUP_PENDING',
    'MCP_VERSION_CONFLICT',
    'MCP_CATALOG_CHANGED',
    'MCP_IN_USE',
    'PROJECT_BUSY',
    'INTERACTION_CONFLICT',
    'IDEMPOTENCY_CONFLICT',
  ]);
  const unavailable = new Set([
    'MCP_UNAVAILABLE',
    'MCP_CREDENTIALS_MISSING',
    'PROJECT_LOCK_UNAVAILABLE',
  ]);
  const status =
    typeof configured === 'number' && configured >= 400 && configured <= 599
      ? configured
      : error instanceof Conflict || conflict.has(code)
        ? 409
        : unavailable.has(code)
          ? 503
          : code.endsWith('_NOT_FOUND')
            ? 404
            : /DENIED|REVOKED|FORBIDDEN|READ_ONLY/.test(code)
              ? 403
              : 400;
  return {
    status,
    code,
    message,
    ...(error instanceof Conflict && error.currentVersion !== undefined
      ? { currentVersion: error.currentVersion }
      : {}),
  };
}
