import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Response } from 'express';
import type { Notice, PersistedEvent, RunEventSource } from '../src/events';
import { subscribeEventStream } from '../src/event-stream';

class FakeSource implements RunEventSource {
  private listeners = new Map<string, Set<{ onEvent: (event: Notice) => void; onClose: () => void }>>();
  private events: PersistedEvent[] = [];
  private seq = 0;
  listen(runId: string, onEvent: (event: Notice) => void, onClose: () => void) {
    const set = this.listeners.get(runId) ?? new Set();
    this.listeners.set(runId, set);
    const listener = { onEvent, onClose };
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(runId);
    };
  }
  highWater() {
    return this.seq;
  }
  page(_runId: string, after: number, through: number, limit: number) {
    return this.events
      .filter((event) => event.seq > after && event.seq <= through)
      .slice(0, limit);
  }
  send(runId = 'r') {
    const event: PersistedEvent = {
      runId,
      seq: ++this.seq,
      type: 'run.updated',
      time: new Date().toISOString(),
      payload: {},
    };
    this.events.push(event);
    this.emit(event);
    return event;
  }
  emit(notice: Notice) {
    for (const listener of [...(this.listeners.get(notice.runId) ?? [])])
      listener.onEvent(notice);
  }
  close() {
    for (const set of [...this.listeners.values()])
      for (const listener of [...set]) listener.onClose();
  }
}

class Sink extends EventEmitter {
  frames: string[] = [];
  blocked = false;
  ended = false;
  writeHead() {}
  flushHeaders() {}
  write(frame: string) {
    this.frames.push(frame);
    return !this.blocked;
  }
  end() {
    this.ended = true;
  }
  drain() {
    this.blocked = false;
    this.emit('drain');
  }
  ids() {
    return this.frames.flatMap((f) => (f.startsWith('id: ') ? [Number(f.split('\n')[0].slice(4))] : []));
  }
}

function fixture(t: TestContext) {
  const source = new FakeSource();
  t.after(() => source.close());
  const open = (after: number, slow = false, capacity = 512) => {
    const sink = new Sink();
    sink.blocked = slow;
    subscribeEventStream(source, 'r', after, sink as unknown as Response, capacity);
    return sink;
  };
  return { source, open };
}

test('补读超过一页时加入的新事件排在高水位之后，没有重复和缺号', (t) => {
  const { source, open } = fixture(t);
  for (let i = 0; i < 135; i++) source.send();
  const sink = open(0, true);
  assert.deepEqual(sink.ids(), [1]);
  source.send();
  source.send();
  sink.drain();
  source.send();
  assert.deepEqual(
    sink.ids(),
    Array.from({ length: 138 }, (_, i) => i + 1),
  );
  const invalid = open(200);
  assert.equal(invalid.ended, true);
  assert.match(invalid.frames[0], /snapshot.required/);
});

test('慢连接提示瞬时缺口，持久队列满则按最后序号重连，独立订阅不受影响', (t) => {
  const { source, open } = fixture(t);
  source.send();
  const slow = open(1, true, 2),
    fast = open(1, false, 2);
  const delta = () => source.emit({ runId: 'r', type: 'stream.delta', payload: { invocationId: 'x' } });
  delta();
  delta();
  delta();
  delta();
  slow.drain();
  assert.match(slow.frames.at(-1)!, /^event: stream.gap/);
  assert.ok(fast.frames.every((f) => !f.includes('stream.gap')));
  slow.blocked = true;
  source.send();
  source.send();
  source.send();
  source.send();
  assert.equal(slow.ended, true);
  assert.deepEqual(slow.ids(), [2]);
  assert.deepEqual(open(2).ids(), [3, 4, 5]);
  assert.deepEqual(fast.ids(), [2, 3, 4, 5]);
});
