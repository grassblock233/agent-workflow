/**
 * 主进程与 Host 内部就绪检查使用的回环 HTTP 会话。
 * 凭证只放在内部鉴权头中，不进入 URL、命令行、环境变量或日志；Cookie 与 CSRF 只保留在内存。
 */

export const BRIDGE_TOKEN_HEADER = 'x-weave-desktop-token';
export const HOST_HTTP_TIMEOUT_MS = 3000;
export type HostHttpSession = { cookie: string; csrf: string };
export type HostHttpOptions = { timeoutMs?: number; signal?: AbortSignal };

const CREDENTIAL_PATTERN = /^[0-9a-f]{64}$/;
const COOKIE_PATTERN = /^weave_session=[0-9a-f]{64}$/;

function assertLoopback(address: string): void {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw Error('HOST_ADDRESS_INVALID');
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw Error('HOST_ADDRESS_INVALID');
  }
}

function assertCredential(credential: string): void {
  if (typeof credential !== 'string' || !CREDENTIAL_PATTERN.test(credential)) {
    throw Error('HOST_CREDENTIAL_INVALID');
  }
}

function signalFor(options: HostHttpOptions): AbortSignal {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? HOST_HTTP_TIMEOUT_MS);
  return options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
}

function tokenHeaders(credential: string, extra: Record<string, string> = {}): Headers {
  return new Headers({
    Accept: 'application/json',
    [BRIDGE_TOKEN_HEADER]: credential,
    ...extra,
  });
}

/**
 * 用桌面凭证建立内部会话，返回 Host 发放的 Cookie 与 CSRF。
 * 普通 Web 实例不接受该头作为认证替代；这里不带页面 Cookie 或来源头，避免改变 Web 校验。
 */
export async function openHostSession(
  address: string,
  credential: string,
  options: HostHttpOptions = {},
): Promise<HostHttpSession> {
  assertLoopback(address);
  assertCredential(credential);
  const response = await fetch(address + '/api/v1/session', {
    method: 'GET',
    headers: tokenHeaders(credential),
    redirect: 'error',
    signal: signalFor(options),
  });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw Error('HOST_SESSION_FAILED');
  }
  const rawCookie = response.headers.get('set-cookie');
  if (!rawCookie) throw Error('HOST_SESSION_MISSING');
  const cookie = rawCookie.split(';')[0].trim();
  if (!COOKIE_PATTERN.test(cookie)) throw Error('HOST_SESSION_MISSING');
  let body: { csrf?: unknown };
  try {
    body = (await response.json()) as { csrf?: unknown };
  } catch {
    throw Error('HOST_SESSION_INVALID');
  }
  if (typeof body?.csrf !== 'string' || body.csrf.length < 16) throw Error('HOST_SESSION_INVALID');
  return { cookie, csrf: body.csrf };
}

/** 读取 Host 的恢复待处理列表长度；不可用时返回 null，调用方不能把它当作零。 */
export async function readRecoveryPending(
  address: string,
  credential: string,
  session: HostHttpSession,
  options: HostHttpOptions = {},
): Promise<number | null> {
  assertLoopback(address);
  assertCredential(credential);
  try {
    const response = await fetch(address + '/api/v1/projects/recovery', {
      method: 'GET',
      headers: tokenHeaders(credential, { Cookie: session.cookie }),
      redirect: 'error',
      signal: signalFor(options),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body: unknown = await response.json();
    return Array.isArray(body) ? body.length : null;
  } catch {
    return null;
  }
}
