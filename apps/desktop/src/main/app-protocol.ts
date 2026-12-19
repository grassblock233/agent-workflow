import { createReadStream, readFileSync, realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { HOST_UNAVAILABLE_CODE, type HostProxy } from './host-proxy';
import { API_PREFIX, isSafeStaticPath, rawPathname } from './transport-path';

export const APP_PROTOCOL_SCHEME = 'weave-app';
export const APP_PROTOCOL_HOST = 'app';
export const APP_URL = APP_PROTOCOL_SCHEME + '://' + APP_PROTOCOL_HOST + '/';

/**
 * 随包 Web 页面的最小内容安全策略：脚本、样式、字体与 API 连接只来自同一固定来源；
 * React 的内联样式与 Blob 下载所需的例外单独列出。
 */
export const APP_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self'",
  "frame-src 'self'",
  "child-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

const MANIFEST_PATH = /^web\/([A-Za-z0-9._@/-]+)$/;

export type WebAsset = {
  path: string;
  file: string;
  size: number;
  type: string;
};

export type WebAssets = {
  root: string;
  rootReal: string;
  files: Map<string, WebAsset>;
};

type ManifestEntry = { path?: unknown; size?: unknown };

function failText(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(message, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extra,
    },
  });
}

/**
 * 只从随包资源清单读取 Web 静态文件。清单之外的路径、内嵌目录、异常编码与缺失文件
 * 一律按未登记处理；缺失脚本不会回退为 index.html。
 */
export function loadWebAssets(options: { manifest: string; web: string }): WebAssets {
  const root = resolve(options.web);
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    throw Error('WEB_ROOT_MISSING');
  }
  let parsed: { files?: unknown };
  try {
    parsed = JSON.parse(readFileSync(options.manifest, 'utf8')) as { files?: unknown };
  } catch {
    throw Error('WEB_MANIFEST_INVALID');
  }
  if (!Array.isArray(parsed?.files)) throw Error('WEB_MANIFEST_INVALID');
  const files = new Map<string, WebAsset>();
  for (const raw of parsed.files as ManifestEntry[]) {
    if (typeof raw?.path !== 'string') throw Error('WEB_MANIFEST_INVALID');
    const match = MANIFEST_PATH.exec(raw.path);
    if (!match) continue;
    const relative = match[1];
    if (!relative || relative.includes('//')) throw Error('WEB_MANIFEST_INVALID');
    if (!isSafeStaticPath('/' + relative)) throw Error('WEB_MANIFEST_INVALID');
    if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 0) {
      throw Error('WEB_MANIFEST_INVALID');
    }
    const key = '/' + relative;
    if (files.has(key)) throw Error('WEB_MANIFEST_INVALID');
    const file = resolve(root, ...relative.split('/'));
    if (file !== root && !file.startsWith(root + sep)) throw Error('WEB_MANIFEST_INVALID');
    files.set(key, {
      path: raw.path,
      file,
      size: raw.size,
      type: MIME[extname(relative).toLowerCase()] ?? 'application/octet-stream',
    });
  }
  if (!files.has('/index.html')) throw Error('WEB_INDEX_MISSING');
  return { root, rootReal, files };
}

async function serveStatic(assets: WebAssets, request: Request, rawPath: string): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return failText(405, 'Method Not Allowed', { allow: 'GET, HEAD' });
  }
  if (!isSafeStaticPath(rawPath)) return failText(400, 'Bad Request');
  const asset = assets.files.get(rawPath === '/' ? '/index.html' : rawPath);
  if (!asset) return failText(404, 'Not Found');
  let real: string;
  try {
    real = await realpath(asset.file);
  } catch {
    return failText(404, 'Not Found');
  }
  if (real !== assets.rootReal && !real.startsWith(assets.rootReal + sep)) {
    return failText(404, 'Not Found');
  }
  let info;
  try {
    info = await stat(real);
  } catch {
    return failText(404, 'Not Found');
  }
  if (!info.isFile()) return failText(404, 'Not Found');
  const headers = new Headers({
    'content-type': asset.type,
    'content-length': String(info.size),
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  if (asset.type.startsWith('text/html')) {
    headers.set('content-security-policy', APP_CONTENT_SECURITY_POLICY);
  }
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  const stream = Readable.toWeb(createReadStream(real)) as ReadableStream<Uint8Array>;
  return new Response(stream, { status: 200, headers });
}

export type AppProtocolOptions = {
  assets: WebAssets;
  proxy: () => HostProxy | undefined;
};

/**
 * 注册到 Electron 的固定来源处理器：主机只能是 app；`/api/v1/` 代理到当前 Host，
 * 其余路径只按清单提供静态文件。任何未知协议、主机、方法或编码都返回明确拒绝。
 */
export function createAppProtocolHandler(
  options: AppProtocolOptions,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return failText(400, 'Bad Request');
    }
    if (
      url.protocol !== APP_PROTOCOL_SCHEME + ':' ||
      url.hostname !== APP_PROTOCOL_HOST ||
      url.port !== '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return failText(400, 'Bad Request');
    }
    const rawPath = rawPathname(request.url);
    if (rawPath.startsWith(API_PREFIX)) {
      const proxy = options.proxy();
      if (!proxy) {
        return new Response(JSON.stringify({ code: HOST_UNAVAILABLE_CODE }), {
          status: 503,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      }
      return proxy.handle(request);
    }
    if (rawPath === API_PREFIX.slice(0, -1)) return failText(404, 'Not Found');
    if (rawPath.startsWith('/api/')) return failText(404, 'Not Found');
    return serveStatic(options.assets, request, rawPath);
  };
}
