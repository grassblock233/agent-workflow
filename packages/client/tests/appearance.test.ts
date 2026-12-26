import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { build } from 'esbuild';
import {
  ACCENT_KEY,
  APPEARANCE_KEY,
  applyAppearance,
  normalizeAccent,
  normalizeMode,
  readStoredAccent,
  readStoredMode,
  resolveAppearance,
  watchWebAppearance,
  type AccentName,
  type AppearanceMode,
} from '../src/lib/appearance';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const entry = root + 'apps/web/src/appearance.ts';

async function buildStartupScript(): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    alias: { '@': root + 'packages/client/src' },
    logLevel: 'silent',
  });
  const output = result.outputFiles[0];
  assert.ok(output, '启动脚本应生成产物');
  return output.text;
}

type StartupInput = {
  storage?: Record<string, string>;
  systemDark?: boolean;
  desktop?: { theme: 'light' | 'dark'; themeSource: AppearanceMode; accent: AccentName };
};

function runStartup(script: string, input: StartupInput) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    runScripts: 'dangerously',
    url: 'http://localhost/',
  });
  const { window } = dom;
  for (const [key, value] of Object.entries(input.storage ?? {})) {
    window.localStorage.setItem(key, value);
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: input.systemDark === true && query.includes('prefers-color-scheme: dark'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
  if (input.desktop) window.weave = { initialAppearance: input.desktop };
  window.eval(script);
  const rootElement = window.document.documentElement;
  return {
    dark: rootElement.classList.contains('dark'),
    accent: rootElement.dataset.accent,
  };
}

const cases: {
  name: string;
  input: StartupInput & { web: { mode?: string; accent?: string; systemDark: boolean } };
  expected: { colorScheme: 'light' | 'dark'; accent: AccentName };
}[] = [
  {
    name: '未保存偏好时跟随系统浅色并使用默认主题色',
    input: { web: { systemDark: false } },
    expected: { colorScheme: 'light', accent: 'gray' },
  },
  {
    name: '固定深色与绿色主题色',
    input: { storage: { [APPEARANCE_KEY]: 'dark', [ACCENT_KEY]: 'green' }, web: { mode: 'dark', accent: 'green', systemDark: false } },
    expected: { colorScheme: 'dark', accent: 'green' },
  },
  {
    name: '固定浅色忽略系统深色',
    input: { storage: { [APPEARANCE_KEY]: 'light' }, systemDark: true, web: { mode: 'light', systemDark: true } },
    expected: { colorScheme: 'light', accent: 'gray' },
  },
  {
    name: '系统跟随随系统深色切换并保留蓝色主题色',
    input: { storage: { [ACCENT_KEY]: 'blue' }, systemDark: true, web: { accent: 'blue', systemDark: true } },
    expected: { colorScheme: 'dark', accent: 'blue' },
  },
  {
    name: '非法偏好回退到系统跟随与黑白灰',
    input: { storage: { [APPEARANCE_KEY]: 'weird', [ACCENT_KEY]: 'red' }, web: { mode: 'weird', accent: 'red', systemDark: false } },
    expected: { colorScheme: 'light', accent: 'gray' },
  },
];

test('外观纯规则：模式、主题色与系统输入决定根元素状态', () => {
  assert.equal(normalizeMode('dark'), 'dark');
  assert.equal(normalizeMode('weird'), 'system');
  assert.equal(normalizeAccent('purple'), 'purple');
  assert.equal(normalizeAccent(undefined), 'gray');
  assert.deepEqual(resolveAppearance({ mode: 'system', accent: 'blue', systemDark: true }), {
    colorScheme: 'dark',
    accent: 'blue',
  });
  assert.deepEqual(resolveAppearance({ mode: 'light', accent: 'purple', systemDark: true }), {
    colorScheme: 'light',
    accent: 'purple',
  });
  assert.equal(readStoredMode({ getItem: () => 'light' }), 'light');
  assert.equal(readStoredMode({ getItem: () => null }), 'system');
  assert.equal(readStoredAccent({ getItem: () => 'green' }), 'green');
  assert.equal(readStoredAccent({ getItem: () => null }), 'gray');

  const rootElement = new JSDOM('<!doctype html><html></html>').window.document.documentElement;
  applyAppearance(rootElement, { colorScheme: 'dark', accent: 'purple' });
  assert.equal(rootElement.classList.contains('dark'), true);
  assert.equal(rootElement.dataset.accent, 'purple');
  applyAppearance(rootElement, { colorScheme: 'light', accent: 'gray' });
  assert.equal(rootElement.classList.contains('dark'), false);
  assert.equal(rootElement.dataset.accent, 'gray');
});

test('外置启动脚本与运行时解析规则在相同输入下输出一致', async () => {
  const script = await buildStartupScript();
  for (const item of cases) {
    const resolved = resolveAppearance({
      mode: item.input.web.mode,
      accent: item.input.web.accent,
      systemDark: item.input.web.systemDark,
    });
    assert.deepEqual(resolved, item.expected, item.name);
    assert.deepEqual(
      runStartup(script, item.input),
      { dark: item.expected.colorScheme === 'dark', accent: item.expected.accent },
      item.name,
    );
  }
});

test('桌面加载前脚本优先采用主进程推送的外观而不是网页存储', async () => {
  const script = await buildStartupScript();
  assert.deepEqual(
    runStartup(script, {
      storage: { [APPEARANCE_KEY]: 'light', [ACCENT_KEY]: 'green' },
      systemDark: false,
      desktop: { theme: 'dark', themeSource: 'system', accent: 'purple' },
    }),
    { dark: true, accent: 'purple' },
  );
  assert.deepEqual(
    runStartup(script, {
      systemDark: true,
      desktop: { theme: 'dark', themeSource: 'light', accent: 'blue' },
    }),
    { dark: false, accent: 'blue' },
  );
});

test('Web 外观订阅响应同源存储与系统配色变化', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const globals = globalThis as { window?: unknown; document?: unknown };
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  globals.window = dom.window;
  globals.document = dom.window.document;
  let systemDark = true;
  let mediaListener: (() => void) | undefined;
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      get matches() {
        return systemDark && query.includes('prefers-color-scheme: dark');
      },
      media: query,
      addEventListener: (_type: string, listener: () => void) => {
        mediaListener = listener;
      },
      removeEventListener: () => {
        mediaListener = undefined;
      },
    }),
  });
  const stop = watchWebAppearance();
  try {
    const rootElement = dom.window.document.documentElement;
    assert.equal(rootElement.classList.contains('dark'), true);
    systemDark = false;
    mediaListener?.();
    assert.equal(rootElement.classList.contains('dark'), false);
    dom.window.localStorage.setItem(APPEARANCE_KEY, 'dark');
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: APPEARANCE_KEY }));
    assert.equal(rootElement.classList.contains('dark'), true);
    dom.window.localStorage.setItem(ACCENT_KEY, 'green');
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: ACCENT_KEY }));
    assert.equal(rootElement.dataset.accent, 'green');
  } finally {
    stop();
    globals.window = previousWindow;
    globals.document = previousDocument;
  }
});

test('启动脚本不内联样式或依赖外部字体脚本', async () => {
  const script = await buildStartupScript();
  const source = readFileSync(entry, 'utf8');
  assert.match(source, /@\/lib\/appearance/);
  assert.equal(script.includes('<style'), false);
  assert.equal(script.includes('http://'), false);
  assert.equal(script.includes('https://'), false);
  assert.ok(script.length < 4000, '启动脚本应保持很小');
});
