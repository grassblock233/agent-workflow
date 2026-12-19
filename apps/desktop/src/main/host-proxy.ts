import {
  BRIDGE_TOKEN_HEADER,
  openHostSession,
  type HostHttpSession,
} from '../shared/host-http';
import { API_PREFIX, MAX_QUERY_LENGTH, isSafeApiPath, rawPathname } from './transport-path';

export const HOST_UNAVAILABLE_CODE = 'HOST_UNAVAILABLE';
export const HOST_REDIRECT_BLOCKED_CODE = 'HOST_REDIRECT_BLOCKED';

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE']);
const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'DELETE']);
const CSRF_PATTERN = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._~:-]{1,128}$/;
const LAST_EVENT_ID_PATTERN = /^\d{1,18}$/;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** 不透传给页面的响应头：Cookie 写入、内部凭证、逐跳头与可触发新导航的头。 */
const RESPONSE_HEADER_DENY = new Set([
  'set-cookie',
  'set-cookie2',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'location',
  'refresh',
  'x-weave-desktop-token',
  'x-powered-by',
]);

export type HostProxyOptions = {
  generation: string;
  credential: string;
  timeoutMs?: number;
};

type ParsedRequest = {
  method: string;
  rawPath: string;
  search: string;
};

type ParsedResult =
  | { ok: true; value: ParsedRequest }
  | { ok: false; status: number; code: string; headers?: Record<string, string> };

class BodyTooLarge extends Error {}

function jsonResponse(
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extra,
    },
  });
}

export function hostUnavailable(): Response {
  return jsonResponse(503, { code: HOST_UNAVAILABLE_CODE });
}

function parseRequest(request: Request): ParsedResult {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return { ok: false, status: 400, code: 'INVALID_URL' };
  }
  if (
    url.protocol !== 'weave-app:' ||
    url.hostname !== 'app' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return { ok: false, status: 400, code: 'INVALID_URL' };
  }
  const method = request.method.toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    return {
      ok: false,
      status: 405,
      code: 'METHOD_NOT_ALLOWED',
      headers: { allow: 'GET, HEAD, POST, PUT, DELETE' },
    };
  }
  const rawPath = rawPathname(request.url);
  if (!isSafeApiPath(rawPath)) return { ok: false, status: 400, code: 'INVALID_PATH' };
  if (url.search.length > MAX_QUERY_LENGTH) return { ok: false, status: 400, code: 'INVALID_PATH' };
  return {
    ok: true,
    value: { method, rawPath, search: url.search },
  };
}

async function readBoundedBody(request: Request): Promise<Uint8Array | undefined> {
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  if (total === 0) return undefined;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function filteredResponseHeaders(upstream: Headers): Headers {
  const headers = new Headers();
  for (const [name, value] of upstream) {
    if (RESPONSE_HEADER_DENY.has(name.toLowerCase())) continue;
    headers.append(name, value);
  }
  if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
  if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'no-referrer');
  return headers;
}

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  const mime = value.split(';')[0].trim().toLowerCase();
  return mime === 'application/json';
}

/**
 * 绑定一个 Host 代号的私有代理：
 * - 私有内存保存该代 Host 的 weave_session 与 csrf，页面只能通过 /api/v1/session 取得 csrf；
 * - 只向当前 Host 目标添加桌面凭证头，并按真实目标构造 Origin 与 Cookie；
 * - Host 换代、停止或重启时 dispose 会清空会话并中止所有在途请求与事件流。
 */
export class HostProxy {
  readonly generation: string;
  private readonly credential: string;
  private readonly timeoutMs: number;
  private readonly requests = new Set<AbortController>();
  private readonly lifetime = new AbortController();
  private address?: string;
  private session?: HostHttpSession;
  private sessionPromise?: Promise<HostHttpSession>;
  private disposed = false;

  constructor(options: HostProxyOptions) {
    this.generation = options.generation;
    this.credential = options.credential;
    this.timeoutMs = options.timeoutMs ?? 3000;
  }

  get ready(): boolean {
    return !this.disposed && this.address !== undefined;
  }

  attach(address: string): void {
    if (this.disposed) throw Error('HOST_PROXY_DISPOSED');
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
    this.address = address;
  }

  /** 启动握手阶段用凭证验证会话可用性，并保留该代会话。 */
  async verify(): Promise<void> {
    await this.ensureSession();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.address = undefined;
    this.session = undefined;
    this.sessionPromise = undefined;
    this.lifetime.abort();
    for (const controller of [...this.requests]) controller.abort();
    this.requests.clear();
  }

  async handle(request: Request): Promise<Response> {
    if (!this.ready) return hostUnavailable();
    const parsed = parseRequest(request);
    if (!parsed.ok) {
      return jsonResponse(parsed.status, { code: parsed.code }, parsed.headers ?? {});
    }
    const info = parsed.value;
    if (info.method === 'GET' && info.rawPath === API_PREFIX + 'session') {
      return this.handleSession();
    }
    return this.forward(request, info);
  }

  /**
   * 主进程内部只读查询：复用代 Host 的会话与代理路径，不把凭证或 Cookie 暴露给页面。
   * 仅允许 GET `/api/v1/` 路径；调用方负责校验查询参数与响应结构。
   */
  async getJson(
    path: string,
    options: { timeoutMs?: number } = {},
  ): Promise<{ status: number; body: unknown }> {
    if (!this.ready) return { status: 503, body: { code: HOST_UNAVAILABLE_CODE } };
    let url: URL;
    try {
      url = new URL('weave-app://app' + path);
    } catch {
      return { status: 400, body: { code: 'INVALID_PATH' } };
    }
    if (url.hash || !isSafeApiPath(rawPathname(url.href))) {
      return { status: 400, body: { code: 'INVALID_PATH' } };
    }
    const timeoutMs = options.timeoutMs ?? 5000;
    let response: Response;
    try {
      response = await this.handle(
        new Request(url.href, {
          method: 'GET',
          signal: AbortSignal.timeout(timeoutMs),
        }),
      );
    } catch {
      return { status: 503, body: { code: HOST_UNAVAILABLE_CODE } };
    }
    let body: unknown;
    try {
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = { code: 'INVALID_RESPONSE' };
      }
    } catch {
      return { status: 503, body: { code: HOST_UNAVAILABLE_CODE } };
    }
    return { status: response.status, body };
  }

  private async handleSession(): Promise<Response> {
    try {
      const session = await this.ensureSession();
      if (!this.ready) return hostUnavailable();
      return jsonResponse(200, { csrf: session.csrf });
    } catch {
      return hostUnavailable();
    }
  }

  private async ensureSession(): Promise<HostHttpSession> {
    if (!this.ready || !this.address) throw Error('HOST_PROXY_UNAVAILABLE');
    if (this.session) return this.session;
    if (!this.sessionPromise) {
      const opening = openHostSession(this.address, this.credential, {
        timeoutMs: this.timeoutMs,
        signal: this.lifetime.signal,
      }).then((session) => {
        if (!this.ready) throw Error('HOST_PROXY_UNAVAILABLE');
        this.session = session;
        return session;
      });
      this.sessionPromise = opening;
      opening.catch(() => {
        if (this.sessionPromise === opening) this.sessionPromise = undefined;
      });
    }
    return this.sessionPromise;
  }

  private clearSession(): void {
    this.session = undefined;
    this.sessionPromise = undefined;
  }

  private async forward(request: Request, info: ParsedRequest): Promise<Response> {
    if (!this.ready || !this.address) return hostUnavailable();
    const hasBody = METHODS_WITH_BODY.has(info.method);
    const contentType = request.headers.get('content-type');
    if (hasBody) {
      if (contentType !== null && !isJsonContentType(contentType)) {
        return jsonResponse(415, { code: 'UNSUPPORTED_MEDIA_TYPE' });
      }
    }
    let body: Uint8Array | undefined;
    if (hasBody) {
      try {
        body = await readBoundedBody(request);
      } catch (error) {
        if (error instanceof BodyTooLarge) return jsonResponse(413, { code: 'PAYLOAD_TOO_LARGE' });
        return hostUnavailable();
      }
    }
    if (body && !isJsonContentType(contentType)) {
      return jsonResponse(415, { code: 'UNSUPPORTED_MEDIA_TYPE' });
    }
    let session: HostHttpSession;
    try {
      session = await this.ensureSession();
    } catch {
      return hostUnavailable();
    }
    if (!this.ready || !this.address) return hostUnavailable();

    const target = new URL(this.address + info.rawPath + info.search);
    const headers = new Headers({
      origin: target.origin,
      cookie: session.cookie,
      [BRIDGE_TOKEN_HEADER]: this.credential,
      'accept-encoding': 'identity',
      accept: 'application/json, text/event-stream, */*',
    });
    const csrf = request.headers.get('x-weave-csrf');
    if (csrf !== null && CSRF_PATTERN.test(csrf)) headers.set('x-weave-csrf', csrf);
    const idempotency = request.headers.get('idempotency-key');
    if (idempotency !== null && IDEMPOTENCY_PATTERN.test(idempotency)) {
      headers.set('idempotency-key', idempotency);
    }
    const lastEventId = request.headers.get('last-event-id');
    if (lastEventId !== null && LAST_EVENT_ID_PATTERN.test(lastEventId)) {
      headers.set('last-event-id', lastEventId);
    }
    if (body) headers.set('content-type', 'application/json');

    const controller = new AbortController();
    this.requests.add(controller);
    const abort = () => controller.abort();
    if (request.signal.aborted) controller.abort();
    else request.signal.addEventListener('abort', abort, { once: true });
    const cleanup = () => {
      this.requests.delete(controller);
      request.signal.removeEventListener('abort', abort);
    };
    const finish = () => {
      cleanup();
      controller.abort();
    };

    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: info.method,
        headers,
        ...(body ? { body: body as BodyInit } : {}),
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch {
      cleanup();
      return hostUnavailable();
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel().catch(() => undefined);
      finish();
      return jsonResponse(502, { code: HOST_REDIRECT_BLOCKED_CODE });
    }
    const responseHeaders = filteredResponseHeaders(upstream.headers);
    if (upstream.status === 403) {
      let text = '';
      try {
        text = await upstream.text();
        const body = JSON.parse(text) as { code?: unknown };
        if (body?.code === 'SESSION_REQUIRED') this.clearSession();
      } catch {
        // 非 JSON 的业务错误原样透传。
      }
      finish();
      return new Response(text, { status: 403, headers: responseHeaders });
    }
    if (!upstream.body) {
      finish();
      return new Response(null, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    }
    const reader = upstream.body.getReader();
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      cleanup();
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controllerStream) {
        try {
          const next = await reader.read();
          if (next.done) {
            settle();
            controllerStream.close();
            return;
          }
          controllerStream.enqueue(next.value);
        } catch (error) {
          settle();
          controllerStream.error(error);
        }
      },
      async cancel(reason) {
        settle();
        controller.abort();
        await reader.cancel(reason).catch(() => undefined);
      },
    });
    return new Response(stream, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  }
}
