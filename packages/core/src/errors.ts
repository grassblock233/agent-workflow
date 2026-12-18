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
  const code = message.match(/^[A-Z_]{3,}/)?.[0] ?? 'INVALID_REQUEST';
  const configured = (error as Error & { status?: unknown }).status;
  const status =
    typeof configured === 'number' && configured >= 400 && configured <= 599
      ? configured
      : error instanceof Conflict
        ? 409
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
