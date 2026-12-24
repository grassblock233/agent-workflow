import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import DirectoryDialog from '../src/projects/DirectoryDialog';
import { api, type DirectoryListing } from '../src/api/index';

test('目录读取失败后可返回主目录，初次读取完成不会打断搜索', async t => {
  const dom = new JSDOM('<button id="open"></button><main></main>');
  const { document, HTMLDialogElement } = dom.window;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window, document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.querySelector('main')!);
  const requests: string[] = [];
  let resolveHome!: (value: DirectoryListing) => void;
  t.mock.method(api, 'workspaceDirectories', async (path: string) => {
    requests.push(path);
    if (path) throw Error('ENOENT');
    return new Promise<DirectoryListing>(resolve => { resolveHome = resolve; });
  });
  let selected: string | undefined;
  try {
    await act(async () => root.render(createElement(DirectoryDialog, {
      title: '选择目录', initialPath: '/moved', trigger: { current: document.querySelector('button') },
      onClose: () => {}, onSelect: path => { selected = path; },
    })));
    const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name);
    assert.equal(button('选择当前目录')?.disabled, true);
    const home = button('浏览主目录');
    assert.ok(home, '初始目录已移动时应能改选主目录');
    await act(async () => home.click());
    const search = document.querySelector<HTMLInputElement>('input[type=search]')!;
    search.focus();
    await act(async () => resolveHome({ path: '/home/user', parentPath: '/home', directories: [] }));
    assert.equal(document.activeElement, search);
    await act(async () => button('选择当前目录')!.click());
    assert.deepEqual(requests, ['/moved', '']);
    assert.equal(selected, '/home/user');
  } finally {
    await act(async () => root.unmount());
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
