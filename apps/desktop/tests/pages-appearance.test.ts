import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const page = (name: string) => fileURLToPath(new URL(`../pages/${name}`, import.meta.url));
const chromeScript = readFileSync(page('chrome.js'), 'utf8');
const htmls = {
  index: readFileSync(page('index.html'), 'utf8'),
  loading: readFileSync(page('loading.html'), 'utf8'),
  fault: readFileSync(page('fault.html'), 'utf8'),
};

type AppState = {
  theme?: 'light' | 'dark';
  themeSource?: 'light' | 'dark' | 'system';
  accent?: string;
  maximized?: boolean;
};

type Listener = (state: AppState) => void;

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 去掉外置脚本标签后用 JSDOM 解析页面，再手动执行 chrome.js，避免加载真实 Electron 桥接。 */
function boot(html: string, bridge?: Record<string, unknown>) {
  const markup = html.replace(/<script[^>]*\bsrc="[^"]+"[^>]*><\/script>/g, '');
  const dom = new JSDOM(markup, { url: 'file:///pages/index.html', runScripts: 'outside-only' });
  if (bridge !== undefined) (dom.window as unknown as { weave: unknown }).weave = bridge;
  dom.window.eval(chromeScript);
  return dom;
}

function rootOf(dom: JSDOM): HTMLElement {
  return dom.window.document.documentElement;
}

test('chrome.js 先同步应用初始外观，windowState 推送再切换 .dark 与 data-accent', async () => {
  const listeners: Listener[] = [];
  let resolveState: ((value: unknown) => void) | undefined;
  const dom = boot(htmls.loading, {
    initialAppearance: { theme: 'dark', themeSource: 'dark', accent: 'green' },
    windowState: () =>
      new Promise((resolve) => {
        resolveState = resolve;
      }),
    onWindowState: (listener: Listener) => {
      listeners.push(listener);
      return () => undefined;
    },
  });

  // 首帧前已写入 .dark 与 data-accent，不再写 data-theme。
  const root = rootOf(dom);
  assert.equal(root.classList.contains('dark'), true);
  assert.equal(root.dataset.accent, 'green');
  assert.equal(root.hasAttribute('data-theme'), false);

  resolveState?.({ ok: true, value: { theme: 'light', themeSource: 'light', accent: 'blue' } });
  await tick();
  assert.equal(root.classList.contains('dark'), false);
  assert.equal(root.dataset.accent, 'blue');

  for (const listener of listeners) listener({ theme: 'dark', themeSource: 'system', accent: 'purple' });
  assert.equal(root.classList.contains('dark'), true);
  assert.equal(root.dataset.accent, 'purple');

  // 未知主题色与 app.css 的 normalizeAccent 一致，回落到黑白灰。
  for (const listener of listeners) listener({ theme: 'light', accent: 'unknown' });
  assert.equal(root.classList.contains('dark'), false);
  assert.equal(root.dataset.accent, 'gray');
  dom.window.close();
});

test('chrome.js 驱动窗口按钮：最小化/最大化/还原/关闭与禁用态', async () => {
  const calls: string[] = [];
  let state: AppState = { theme: 'light', accent: 'gray', maximized: false };
  const dom = boot(htmls.loading, {
    initialAppearance: { theme: 'light', themeSource: 'light', accent: 'gray' },
    windowState: async () => ({ ok: true, value: state }),
    windowAction: async (action: string) => {
      calls.push(action);
      state =
        action === 'toggleMaximize'
          ? { ...state, maximized: !state.maximized }
          : state;
      return { ok: true, value: state };
    },
    onWindowState: () => () => undefined,
  });
  await tick();
  const document = dom.window.document;
  const minimize = document.querySelector('[data-window-action="minimize"]') as HTMLButtonElement;
  const maximize = document.querySelector('[data-window-action="toggleMaximize"]') as HTMLButtonElement;
  const close = document.querySelector('[data-window-action="requestClose"]') as HTMLButtonElement;
  assert.equal(minimize.disabled, false);
  assert.equal(maximize.getAttribute('aria-label'), '最大化');

  minimize.click();
  await tick();
  maximize.click();
  await tick();
  assert.deepEqual(calls, ['minimize', 'toggleMaximize']);
  assert.equal(maximize.getAttribute('aria-label'), '还原');
  assert.equal(maximize.title, '还原');
  assert.equal(maximize.textContent, '❐');

  maximize.click();
  await tick();
  assert.equal(maximize.getAttribute('aria-label'), '最大化');
  assert.equal(maximize.textContent, '□');

  close.click();
  await tick();
  assert.deepEqual(calls, ['minimize', 'toggleMaximize', 'toggleMaximize', 'requestClose']);
  dom.window.close();

  const noBridge = boot(htmls.loading);
  await tick();
  for (const button of noBridge.window.document.querySelectorAll('[data-window-action]')) {
    assert.equal((button as HTMLButtonElement).disabled, true);
  }
  noBridge.window.close();
});

test('桌面静态页都保留 CSP 与外置脚本，不再包含内联脚本或样式', () => {
  for (const [name, html] of Object.entries(htmls)) {
    assert.match(html, /http-equiv="Content-Security-Policy"/, name);
    assert.match(html, /script-src 'self'/, name);
    assert.match(html, /style-src 'self'/, name);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/.test(html), false, `${name} 不应含内联脚本`);
    assert.equal(/<style\b/.test(html), false, `${name} 不应含内联样式`);

    // chrome.js 外置且位于 head 中、先于样式表，用于首帧前写入 .dark/data-accent。
    const head = html.slice(0, html.indexOf('</head>'));
    const body = html.slice(html.indexOf('</head>'));
    assert.match(head, /<script src="chrome\.js"><\/script>/, name);
    assert.equal(head.indexOf('chrome.js') < head.indexOf('pages.css'), true, name);
    assert.equal(body.includes('chrome.js'), false, `${name} 不应在 body 重复加载 chrome.js`);
  }
  // 故障页动作仍由外置 fault.js 驱动，且位于 body 末尾以便 DOM 可查询。
  assert.match(htmls.fault, /<script src="fault\.js"><\/script>\s*<\/body>/);
});
