import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type HttpMockOptions = {
  profile?: 'normal' | 'pagination' | 'dup-tools' | 'hang-delete' | 'drop-call' | 'slow-call';
  requireAuth?: string;
};

export type HttpMock = {
  url: string;
  server: Server;
  stats: { initialize: number; list: number; call: number; posts: number; deletes: number };
  close(): Promise<void>;
};

function tool(name: string) {
  return { name, description: `${name} tool`, inputSchema: { type: 'object', properties: {}, additionalProperties: true } };
}

export async function startHttpMock(options: HttpMockOptions = {}): Promise<HttpMock> {
  const profile = options.profile ?? 'normal';
  const stats = { initialize: 0, list: 0, call: 0, posts: 0, deletes: 0 };
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    stats.posts += 1;
    if (request.headers.authorization !== undefined && options.requireAuth !== undefined && request.headers.authorization !== options.requireAuth) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (request.url !== '/mcp') {
      response.writeHead(404);
      response.end('not found');
      return;
    }
    if (request.method === 'GET') {
      response.writeHead(405);
      response.end();
      return;
    }
    if (request.method === 'DELETE') {
      stats.deletes += 1;
      if (profile === 'hang-delete') return;
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405);
      response.end();
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      let message: any;
      try {
        message = JSON.parse(body);
      } catch {
        response.writeHead(400);
        response.end('invalid json');
        return;
      }
      const handle = (item: any) => {
        if (item.method === undefined || String(item.method).startsWith('notifications/')) {
          return undefined;
        }
        const id = item.id;
        if (item.method === 'initialize') {
          stats.initialize += 1;
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: item.params?.protocolVersion ?? '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-http', version: '1.0.0' },
            },
          };
        }
        if (item.method === 'tools/list') {
          stats.list += 1;
          if (profile === 'pagination') {
            if (!item.params?.cursor) return { jsonrpc: '2.0', id, result: { tools: [tool('echo'), tool('http-only')], nextCursor: 'next' } };
            return { jsonrpc: '2.0', id, result: { tools: [tool('structured_dup')] } };
          }
          if (profile === 'dup-tools') {
            return { jsonrpc: '2.0', id, result: { tools: [tool('echo'), tool('echo'), tool('unique')] } };
          }
          return { jsonrpc: '2.0', id, result: { tools: [tool('echo'), tool('fail_business'), tool('image'), tool('structured_dup'), tool('slow')] } };
        }
        if (item.method === 'tools/call') {
          stats.call += 1;
          const name = item.params?.name;
          const args = item.params?.arguments ?? {};
          if (profile === 'drop-call' || name === 'drop') return 'drop';
          if (profile === 'slow-call' || name === 'slow') {
            return { delayed: { ms: Number(args.ms ?? 250), body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'slow done' }] } } } };
          }
          if (name === 'fail_business') {
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'business failed' }], isError: true } };
          }
          if (name === 'image') {
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'image', data: 'ZmFrZQ==', mimeType: 'image/png' }] } };
          }
          if (name === 'structured_dup') {
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true } } };
          }
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: typeof args.text === 'string' ? args.text : 'ok' }] } };
        }
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
      };
      const messages = Array.isArray(message) ? message : [message];
      const responses: unknown[] = [];
      let dropped = false;
      const finalize = (): void => {
        if (responses.length === 0) {
          if (!dropped) {
            response.writeHead(202);
            response.end();
          }
          return;
        }
        response.writeHead(200, {
          'content-type': 'application/json',
          ...(message[0]?.method === 'initialize' ? { 'mcp-session-id': 'mock-session' } : {}),
        });
        response.end(JSON.stringify(responses.length === 1 ? responses[0] : responses));
      };
      let pending = 0;
      for (const item of messages) {
        const result = handle(item);
        if (result === 'drop') {
          dropped = true;
          continue;
        }
        if (result !== undefined && typeof result === 'object' && 'delayed' in (result as object)) {
          pending += 1;
          const delayed = (result as { delayed: { ms: number; body: unknown } }).delayed;
          setTimeout(() => {
            responses.push(delayed.body);
            pending -= 1;
            if (pending === 0) finalize();
          }, delayed.ms);
          continue;
        }
        if (result !== undefined) responses.push(result);
      }
      if (pending === 0) finalize();
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    server,
    stats,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
