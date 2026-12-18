import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';

export type RecordedRequest = {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};

export type FakeHostOptions = {
  credential: string;
};

export type FakeHost = {
  address: string;
  credential: string;
  cookie: string;
  csrf: string;
  requests: RecordedRequest[];
  sessionOpens: number;
  sessionRequired: number;
  streamClosed: number;
  close(): Promise<void>;
};

const TOKEN = 'x-weave-desktop-token';

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
    });
    req.on('end', () => resolve(text));
    req.on('error', () => resolve(text));
  });
}

/**
 * 模仿桌面 Host 的 bridge 校验与响应，用于在普通 Node 测试中验证主进程代理：
 * 会话端点只接受凭证；其余端点同时要求凭证、会话 Cookie、真实 Host/Origin 与 CSRF。
 */
export async function startFakeHost(options: FakeHostOptions): Promise<FakeHost> {
  const cookie = randomBytes(32).toString('hex');
  const csrf = randomBytes(32).toString('hex');
  const state: FakeHost = {
    address: '',
    credential: options.credential,
    cookie,
    csrf,
    requests: [],
    sessionOpens: 0,
    sessionRequired: 0,
    streamClosed: 0,
    close: async () => undefined,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readBody(req);
    state.requests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: { ...req.headers },
      body,
    });
    if (req.headers[TOKEN] !== state.credential) {
      json(res, 403, { code: 'BRIDGE_AUTH_REQUIRED' });
      return;
    }
    if (url.pathname === '/api/v1/session' && req.method === 'GET') {
      state.sessionOpens += 1;
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': `weave_session=${state.cookie}; Path=/; HttpOnly; SameSite=Strict`,
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ csrf: state.csrf }));
      return;
    }
    const expectedOrigin = `http://${req.headers.host}`;
    if (req.headers.origin !== expectedOrigin) {
      json(res, 403, { code: 'ORIGIN_DENIED' });
      return;
    }
    if (req.headers.cookie !== `weave_session=${state.cookie}`) {
      json(res, 403, { code: 'SESSION_REQUIRED' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-weave-csrf'] !== state.csrf) {
      state.sessionRequired += 1;
      json(res, 403, { code: 'SESSION_REQUIRED' });
      return;
    }

    if (url.pathname === '/api/v1/echo') {
      json(
        res,
        200,
        {
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'] ?? null,
          csrf: req.headers['x-weave-csrf'] ?? null,
          idempotency: req.headers['idempotency-key'] ?? null,
          lastEventId: req.headers['last-event-id'] ?? null,
          body,
        },
        {
          'set-cookie': 'extra=1; Path=/',
          'x-weave-desktop-token': state.credential,
          'x-powered-by': 'fake',
          'cache-control': 'no-store',
        },
      );
      return;
    }
    if (url.pathname === '/api/v1/redirect') {
      res.writeHead(302, { location: 'https://example.invalid/elsewhere' });
      res.end('redirecting');
      return;
    }
    if (url.pathname === '/api/v1/force-session-required') {
      state.sessionRequired += 1;
      json(res, 403, { code: 'SESSION_REQUIRED' });
      return;
    }
    if (url.pathname === '/api/v1/download') {
      const chunks = [Buffer.from('ZIP-'), Buffer.from('CHUNK-1-'), Buffer.from('CHUNK-2')];
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': 'attachment; filename="delivery.zip"',
        'content-length': String(chunks.reduce((sum, chunk) => sum + chunk.length, 0)),
      });
      void (async () => {
        for (const chunk of chunks) {
          res.write(chunk);
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        res.end();
      })();
      return;
    }
    if (url.pathname === '/api/v1/stream') {
      const after = url.searchParams.get('after') ?? '';
      const last = req.headers['last-event-id'] ?? '';
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(
        `event: ready\ndata: ${JSON.stringify({ after, last })}\n\n`,
      );
      let index = 0;
      const timer = setInterval(() => {
        index += 1;
        res.write(`id: ${index}\nevent: tick\ndata: {"n":${index}}\n\n`);
        if (index >= 20) {
          clearInterval(timer);
          res.end();
        }
      }, 50);
      const close = () => {
        clearInterval(timer);
        state.streamClosed += 1;
      };
      req.on('close', close);
      res.on('close', close);
      return;
    }
    json(res, 404, { code: 'NOT_FOUND' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('FAKE_HOST_ADDRESS');
  state.address = `http://127.0.0.1:${address.port}`;
  let closing: Promise<void> | undefined;
  state.close = () => {
    if (closing) return closing;
    closing = new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    return closing;
  };
  return state;
}
