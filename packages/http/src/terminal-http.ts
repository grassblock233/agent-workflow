import type { Request, Response, Router } from 'express';
import type { Service } from '@weave/core';
import { terminalError, type TerminalStreamEvent, type TerminalWatch } from '@weave/terminal';

export type TerminalRoutesOptions = {
  /** 已通过 Cookie/CSRF 或桌面桥接鉴权的会话标识；终端只对该标识与工程可见。 */
  owner: string;
  heartbeatMs?: number;
  capacity?: number;
};

const DEFAULT_HEARTBEAT_MS = 15000;
const MAX_QUEUE_EVENTS = 512;
const MAX_QUEUE_BYTES = 2 * 1024 * 1024;

function frame(event: TerminalStreamEvent): string {
  if (event.type === 'output' || event.type === 'exit') {
    return (
      'id: ' +
      event.seq +
      '\nevent: ' +
      event.type +
      '\ndata: ' +
      JSON.stringify(event) +
      '\n\n'
    );
  }
  return 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n';
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value))
    throw terminalError('INVALID_REQUEST', 400);
  return value as Record<string, unknown>;
}

function cursor(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw terminalError('INVALID_NUMBER', 400);
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw terminalError('INVALID_NUMBER', 400);
}

/** 终端事件流：回放缓冲、报告缺口、慢连接有界排队并在超限时断开等待客户端补读。 */
function streamEvents(
  req: Request,
  res: Response,
  service: Service,
  owner: string,
  projectId: string,
  terminalId: string,
  options: TerminalRoutesOptions,
) {
  const heartbeatMs =
    typeof options.heartbeatMs === 'number' && options.heartbeatMs > 0
      ? options.heartbeatMs
      : DEFAULT_HEARTBEAT_MS;
  const capacity =
    typeof options.capacity === 'number' && options.capacity > 0
      ? Math.floor(options.capacity)
      : MAX_QUEUE_EVENTS;
  const last = req.get('Last-Event-ID');
  const after = cursor(last && /^\d+$/.test(last) ? last : req.query.after);

  let blocked = false;
  let ended = false;
  let ending = false;
  let queuedBytes = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  const queue: string[] = [];
  let detach = () => {};
  let cleanup = () => {};

  const finish = (closeResponse: boolean) => {
    if (ended) return;
    ended = true;
    detach();
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    if (closeResponse) {
      try {
        res.end();
      } catch {
        // 连接已关闭。
      }
    }
  };
  const flush = () => {
    while (!ended && !blocked && queue.length) {
      const next = queue.shift()!;
      queuedBytes -= Buffer.byteLength(next);
      try {
        blocked = !res.write(next);
      } catch {
        finish(false);
        return;
      }
    }
    if (!ended && !blocked && ending) finish(true);
  };
  const write = (text: string, terminal = false) => {
    if (ended) return;
    if (terminal) ending = true;
    if (blocked || queue.length) {
      const bytes = Buffer.byteLength(text);
      if (queue.length >= capacity || queuedBytes + bytes > MAX_QUEUE_BYTES) {
        // 慢连接不无限积累内存：断开后客户端以 Last-Event-ID 重连并按回滚区补读/收到缺口。
        finish(true);
        return;
      }
      queue.push(text);
      queuedBytes += bytes;
      return;
    }
    try {
      blocked = !res.write(text);
    } catch {
      finish(false);
      return;
    }
    if (ending && !blocked) finish(true);
  };

  const watch: TerminalWatch = service.terminals.watch(
    projectId,
    owner,
    terminalId,
    after,
    (event) => {
      if (ended) return;
      write(frame(event), event.type === 'exit' || event.type === 'closed');
    },
  );
  detach = watch.detach;
  cleanup = () => finish(false);
  res.once('close', cleanup);
  res.on('drain', () => {
    if (ended) return;
    blocked = false;
    flush();
  });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  if (watch.gap) {
    write(frame(watch.gap));
    if (watch.gap.reason === 'ahead') {
      ending = true;
      if (!blocked && !queue.length) finish(true);
      return;
    }
  }
  let sawExit = false;
  for (const event of watch.replay) {
    if (event.type === 'exit') sawExit = true;
    write(frame(event));
  }
  if (watch.exited) {
    if (!sawExit) {
      write(
        frame({
          type: 'closed',
          id: terminalId,
          processEnded: watch.processEnded ?? true,
        }),
        true,
      );
    } else {
      ending = true;
      if (!blocked && !queue.length) finish(true);
    }
    return;
  }
  heartbeat = setInterval(() => {
    if (ended || blocked || queue.length || ending) return;
    try {
      blocked = !res.write(': heartbeat\n\n');
    } catch {
      finish(false);
    }
  }, heartbeatMs);
  heartbeat.unref?.();
}

export function terminalRoutes(
  api: Router,
  service: Service,
  options: TerminalRoutesOptions,
) {
  if (typeof options?.owner !== 'string' || !options.owner)
    throw Error('TERMINAL_SESSION_REQUIRED');
  const owner = options.owner;
  const route =
    (handler: (req: Request, res: Response) => Promise<void> | void) =>
    (req: Request, res: Response, next: (error?: unknown) => void) => {
      Promise.resolve()
        .then(() => handler(req, res))
        .catch(next);
    };
  const project = (req: Request) => String(req.params.id);
  const terminal = (req: Request) => String(req.params.terminalId);

  api.get(
    '/projects/:id/terminals',
    route((req, res) => {
      const terminals = service.terminals.list(project(req), owner);
      res.json(service.filter.clean({ projectId: project(req), terminals }));
    }),
  );
  api.post(
    '/projects/:id/terminals',
    route(async (req, res) => {
      const body = bodyObject(req.body);
      const summary = await service.terminals.create(project(req), owner, {
        cols: body.cols,
        rows: body.rows,
      });
      res.json(service.filter.clean(summary));
    }),
  );
  api.get(
    '/projects/:id/terminals/:terminalId',
    route((req, res) => {
      const summary = service.terminals.get(project(req), owner, terminal(req));
      res.json(service.filter.clean(summary));
    }),
  );
  api.get(
    '/projects/:id/terminals/:terminalId/events',
    route((req, res) => {
      streamEvents(req, res, service, owner, project(req), terminal(req), options);
    }),
  );
  api.post(
    '/projects/:id/terminals/:terminalId/input',
    route((req, res) => {
      const body = bodyObject(req.body);
      const request: { data: unknown; seq?: unknown } = { data: body.data };
      if (body.seq !== undefined) request.seq = body.seq;
      const result = service.terminals.input(
        project(req),
        owner,
        terminal(req),
        request as { data: string; seq?: number },
      );
      res.json(result);
    }),
  );
  api.post(
    '/projects/:id/terminals/:terminalId/resize',
    route((req, res) => {
      const body = bodyObject(req.body);
      const result = service.terminals.resize(project(req), owner, terminal(req), {
        cols: body.cols,
        rows: body.rows,
      });
      res.json(result);
    }),
  );
  api.delete(
    '/projects/:id/terminals/:terminalId',
    route(async (req, res) => {
      const result = await service.terminals.close(project(req), owner, terminal(req));
      res.json(result);
    }),
  );
}
