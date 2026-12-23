import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { RunNotice } from '../src/run/RunInspector';

test('关闭运行提示后，同一提示刷新仍隐藏，新提示可见', async () => {
  const { window } = new JSDOM('<main></main>');
  const container = window.document.querySelector('main')!;
  Object.assign(globalThis, { window, document: window.document });
  const root = createRoot(container);
  try {
    for (const kind of ['waiting', 'reason'] as const) {
      const render = (key: string) => flushSync(() => {
        root.render(createElement(RunNotice, { kind, text: '等待答复', key }));
      });
      render(kind);
      flushSync(() => container.querySelector('button')!.click());
      assert.equal(container.textContent, '');
      render(kind);
      assert.equal(container.textContent, '');
      render(kind + '-next');
      assert.match(container.textContent, /等待答复/);
    }
  } finally {
    root.unmount();
    await new Promise<void>(resolve => setImmediate(resolve));
    window.close();
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  }
});
