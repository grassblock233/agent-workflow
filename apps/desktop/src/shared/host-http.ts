/** Host 内部就绪检查与恢复摘要读取使用的本机 HTTP 会话（T03 接入桌面凭证后替换）。 */

export type HostHttpSession = { cookie: string; csrf: string };

export const HOST_HTTP_TIMEOUT_MS = 3000;

function assertLoopback(address: string): void {
  const url = new URL(address);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw Error('HOST_ADDRESS_INVALID');
  }
}

/**
 * 通过现有 Web 会话来确认端口确实提供 Weave API。
 * 返回值中的 Cookie 和 CSRF 只供内部请求使用，不写入日志或页面。
 */
export async function openHostSession(
  address: string,
  timeoutMs: number = HOST_HTTP_TIMEOUT_MS,
): Promise<HostHttpSession> {
  assertLoopback(address);
  const response = await fetch(address + '/api/v1/session', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== 200) throw Error('HOST_SESSION_FAILED');
  const rawCookie = response.headers.get('set-cookie');
  if (!rawCookie) throw Error('HOST_SESSION_MISSING');
  const cookie = rawCookie.split(';')[0];
  if (!cookie.startsWith('weave_session=')) throw Error('HOST_SESSION_MISSING');
  const body = (await response.json()) as { csrf?: unknown };
  if (typeof body?.csrf !== 'string' || body.csrf.length < 16) throw Error('HOST_SESSION_INVALID');
  return { cookie, csrf: body.csrf };
}

/** 读取 Host 的恢复待处理列表长度；不可用时返回 null，调用方不能把它当作零。 */
export async function readRecoveryPending(
  address: string,
  cookie: string,
  timeoutMs: number = HOST_HTTP_TIMEOUT_MS,
): Promise<number | null> {
  assertLoopback(address);
  try {
    const response = await fetch(address + '/api/v1/projects/recovery', {
      method: 'GET',
      headers: { Accept: 'application/json', Cookie: cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) return null;
    const body: unknown = await response.json();
    return Array.isArray(body) ? body.length : null;
  } catch {
    return null;
  }
}
