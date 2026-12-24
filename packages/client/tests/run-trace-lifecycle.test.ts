import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';
import { projects } from '../src/api/projects';
import { useRunTrace } from '../src/run/useRunTrace';
import type { TracePage, TraceQuery } from '../src/run/types';

test('切换节点时首帧无旧记录，迟到的旧续页不会解除新续页的加载锁', async t => {
  const dom = new JSDOM('<main></main>');
  const { document } = dom.window;
  for (const [key, value] of Object.entries({ window: dom.window, document, IS_REACT_ACT_ENVIRONMENT: true })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.querySelector('main')!);
  const pending: { signal: AbortSignal; finish: () => void }[] = [];
  t.mock.method(projects, 'trace', async (_project: string, _run: string, query: TraceQuery, signal: AbortSignal) => {
    const id = query.node!;
    const next = query.limit!;
    if (!query.after) return {
      entries: Array.from({ length: next }, (_, i) => ({
        id: i ? id + i : id, time: '', nodeInvocationId: id, type: 'business', detail: {},
      })), more: true, next,
    };
    return new Promise<TracePage>(resolve => pending.push({
      signal, finish: () => resolve({ entries: [], more: false, next: query.after! }),
    }));
  });
  let view!: ReturnType<typeof useRunTrace>;
  const renders: string[][] = [];
  function View({ node, enabled }: { node: string; enabled: boolean }) {
    view = useRunTrace('project', 'run', { node }, 0, enabled);
    renders.push(view.entries.map(row => row.id));
    return null;
  }
  const show = (node: string, enabled = true) => act(async () => {
    root.render(createElement(View, { node, enabled }));
  });
  try {
    await show('A');
    assert.equal(view.entries[0].id, 'A');
    await act(async () => { void view.loadMore(); });
    renders.length = 0;
    await show('B');
    assert.deepEqual(renders[0], []);
    assert.equal(pending[0].signal.aborted, true);
    await act(async () => { void view.loadMore(); });
    await act(async () => { pending[0].finish(); });
    assert.equal(view.loadingMore, true);
    assert.equal(view.entries[0].id, 'B');
    await show('B', false);
    assert.equal(pending[1].signal.aborted, true);
    assert.deepEqual(view.entries, []);
    assert.equal(view.loadingMore, false);
    await act(async () => { pending[1].finish(); });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
