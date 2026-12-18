import type { Response } from 'express';
import type { Notice, RunEventSource } from '@weave/core';

function encode(e: Notice) {
  return (
    ('seq' in e ? 'id: ' + e.seq + '\n' : '') + 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n'
  );
}

/**
 * SSE transport for one connection. The core event source supplies live notices and persisted
 * pages; this side holds the response, replay loop, heartbeat and bounded send queue.
 */
export function subscribeEventStream(
  source: RunEventSource,
  id: string,
  after: number,
  res: Response,
  capacity = 512,
) {
  let blocked = false,
    ended = false,
    replaying = true,
    last = after,
    queued = 0;
  const queue: Notice[] = [],
    gaps = new Set<string>();
  let unsubscribe = () => {};
  const close = () => {
    if (ended) return;
    ended = true;
    unsubscribe();
    clearInterval(heartbeat);
    res.end();
  };
  const write = (e: Notice) => {
    if ('seq' in e) {
      if (e.seq <= last) return;
      if (e.seq !== last + 1) {
        close();
        return;
      }
      last = e.seq;
    }
    blocked = !res.write(encode(e));
  };
  const offer = (e: Notice) => {
    if (ended) return;
    if (!blocked && !replaying) {
      write(e);
      return;
    }
    const bytes = Buffer.byteLength(encode(e));
    if (queue.length >= capacity || queued + bytes > 2 * 1024 * 1024) {
      if ('seq' in e) close();
      else gaps.add(String((e.payload as { invocationId?: string }).invocationId ?? 'run'));
      return;
    }
    queue.push(e);
    queued += bytes;
  };
  const flush = () => {
    while (!ended && !blocked && queue.length) {
      const next = queue.shift()!;
      queued -= Buffer.byteLength(encode(next));
      write(next);
    }
    if (!ended && !blocked && gaps.size) {
      write({ runId: id, type: 'stream.gap', payload: { invocations: [...gaps] } });
      gaps.clear();
    }
  };
  const heartbeat = setInterval(() => {
    if (!blocked && !ended) blocked = !res.write(': heartbeat\n\n');
  }, 15000);
  unsubscribe = source.listen(id, offer, close);
  res.on('close', close);
  res.on('drain', () => {
    blocked = false;
    if (!replaying) flush();
  });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const high = source.highWater(id);
  if (!Number.isSafeInteger(after) || after < 0 || after > high) {
    res.write('event: snapshot.required\ndata: {}\n\n');
    close();
    return;
  }
  const replay = () => {
    if (ended) return;
    while (last < high) {
      const page = source.page(id, last, high, 128);
      if (!page.length) {
        close();
        return;
      }
      for (const e of page) {
        write(e);
        if (ended) return;
        if (blocked) {
          res.once('drain', replay);
          return;
        }
      }
    }
    replaying = false;
    flush();
  };
  replay();
  return close;
}
