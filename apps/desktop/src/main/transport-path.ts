/** 固定来源协议与 API 代理共享的路径解析与拒绝规则。 */

export const API_PREFIX = '/api/v1/';
export const MAX_PATH_LENGTH = 4096;
export const MAX_QUERY_LENGTH = 16 * 1024;

/** 从原始 URL 取出未规范化的路径，避免 WHATWG URL 把 `..` 与 `%2e%2e` 悄悄折叠。 */
export function rawPathname(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) return '';
  const rest = url.slice(schemeEnd + 3);
  const query = rest.search(/[?#]/);
  const authorityEnd = query >= 0 ? Math.min(query, rest.length) : rest.length;
  const slash = rest.indexOf('/');
  if (slash < 0 || slash > authorityEnd) return '/';
  return query >= 0 ? rest.slice(slash, query) : rest.slice(slash);
}

const STATIC_SEGMENT = /^[A-Za-z0-9._@-]+$/;

/** 静态资源只接受随包 Web 构建中使用的 ASCII 路径，任何编码、反斜杠与点段都拒绝。 */
export function isSafeStaticPath(rawPath: string): boolean {
  if (rawPath === '/') return true;
  if (
    rawPath.length === 0 ||
    rawPath.length > MAX_PATH_LENGTH ||
    rawPath.includes('%') ||
    rawPath.includes('\\') ||
    rawPath.includes('\0') ||
    rawPath.includes('//')
  ) {
    return false;
  }
  if (!rawPath.startsWith('/')) return false;
  const segments = rawPath.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  return segments.every((segment) => STATIC_SEGMENT.test(segment));
}

/**
 * `/api/v1/` 下的路径允许客户端按 ID 做百分号编码，但拒绝编码后的分隔符、
 * 点段、空段、控制字符与异常编码。规范化后的路径只由这些安全段组成。
 */
export function isSafeApiPath(rawPath: string): boolean {
  if (!rawPath.startsWith(API_PREFIX)) return false;
  if (rawPath.length > MAX_PATH_LENGTH) return false;
  const rest = rawPath.slice(API_PREFIX.length);
  if (!rest) return false;
  for (const segment of rest.split('/')) {
    if (!segment) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.length > 512) return false;
    if (/[/\\\0]/.test(decoded)) return false;
    if (/[\u0000-\u001f\u007f]/.test(decoded)) return false;
  }
  return true;
}
