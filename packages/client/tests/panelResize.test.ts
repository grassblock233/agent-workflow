import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import PanelSeparator from '../src/layout/PanelSeparator';
import {
  usePanelResize,
  type PanelResizeCollapse,
} from '../src/layout/usePanelResize';

class ResizeObserverStub {
  static instances: ResizeObserverStub[] = [];
  readonly observed: Element[] = [];
  disconnected = false;
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    ResizeObserverStub.instances.push(this);
  }

  observe(target: Element) {
    this.observed.push(target);
  }

  unobserve() {}

  disconnect() {
    this.disconnected = true;
  }

  fire() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

type StorageMode = 'normal' | 'throwing';

function installDom(
  t: TestContext,
  options: { seed?: Record<string, string>; storage?: StorageMode } = {},
) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  if (options.seed) {
    for (const [key, value] of Object.entries(options.seed)) dom.window.localStorage.setItem(key, value);
  }
  const storage =
    options.storage === 'throwing'
      ? {
          getItem() {
            throw new Error('storage unavailable');
          },
          setItem() {
            throw new Error('storage unavailable');
          },
        }
      : dom.window.localStorage;
  ResizeObserverStub.instances = [];
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    localStorage: storage,
    ResizeObserver: ResizeObserverStub,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const cleanups: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });
  return {
    dom,
    window: dom.window,
    document: dom.window.document,
    addCleanup(cleanup: () => void | Promise<void>) {
      cleanups.push(cleanup);
    },
  };
}

async function fireObservers() {
  await act(async () => {
    for (const observer of ResizeObserverStub.instances) {
      if (!observer.disconnected) observer.fire();
    }
  });
}

async function dispatchPointer(
  target: Element,
  type: string,
  init: { x?: number; y?: number; pointerId?: number; button?: number } = {},
) {
  const win = target.ownerDocument.defaultView!;
  const event = new win.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.x ?? 0,
    clientY: init.y ?? 0,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function pressKey(target: Element, key: string) {
  const win = target.ownerDocument.defaultView!;
  const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

function mockPointerCapture(handle: HTMLElement) {
  const captured = new Set<number>();
  Object.defineProperty(handle, 'setPointerCapture', {
    configurable: true,
    value: (pointerId: number) => {
      captured.add(pointerId);
    },
  });
  Object.defineProperty(handle, 'releasePointerCapture', {
    configurable: true,
    value: (pointerId: number) => {
      captured.delete(pointerId);
    },
  });
  return captured;
}

function trackInlineWidth(element: HTMLElement, property: string, fallback: () => number) {
  Object.defineProperty(element, 'offsetWidth', {
    configurable: true,
    get: () => {
      const inline = Number.parseFloat(element.style.getPropertyValue(property));
      return Number.isFinite(inline) ? inline : fallback();
    },
  });
}

function trackInlineHeight(element: HTMLElement, fallback: () => number) {
  Object.defineProperty(element, 'offsetHeight', {
    configurable: true,
    get: () => {
      const inline = Number.parseFloat(element.style.height);
      return Number.isFinite(inline) ? inline : fallback();
    },
  });
}

type CollapseRecorder = {
  collapsed: boolean;
  previews: boolean[];
  commits: boolean[];
};

type HorizontalHarnessProps = {
  panel: RefObject<HTMLElement | null>;
  side: 'left' | 'right';
  label: string;
  className: string;
  minWidth: number;
  maxWidth: number | ((panel: HTMLElement) => number);
  widthProperty: string;
  controls: string;
  collapse?: PanelResizeCollapse;
};

/** Mirrors how shell/card/canvas call sites wire the resize hook to PanelSeparator. */
function HorizontalHarness(props: HorizontalHarnessProps) {
  const resize = usePanelResize({
    axis: 'horizontal',
    side: props.side,
    panel: props.panel,
    min: props.minWidth,
    max: props.maxWidth,
    widthProperty: props.widthProperty,
    ...(props.collapse ? { collapse: props.collapse } : {}),
  });
  return createElement(PanelSeparator, {
    axis: 'horizontal',
    label: props.label,
    controls: props.controls,
    className: props.className,
    handleRef: resize.handleRef,
    ...resize.handleProps,
  });
}

type VerticalHarnessProps = {
  storageKey: string;
  minHeight: number;
  maxHeight: number | ((panel: HTMLElement) => number);
  label: string;
  controls?: string;
};

/** Mirrors BottomPanel: the hook measures the separator's parent element. */
function VerticalHarness(props: VerticalHarnessProps) {
  const resize = usePanelResize({
    axis: 'vertical',
    min: props.minHeight,
    max: props.maxHeight,
    storageKey: props.storageKey,
  });
  return createElement(PanelSeparator, {
    axis: 'vertical',
    label: props.label,
    controls: props.controls,
    handleRef: resize.handleRef,
    ...resize.handleProps,
  });
}

type HorizontalOptions = {
  side?: 'left' | 'right';
  minWidth?: number;
  maxWidth?: number | ((panel: HTMLElement) => number);
  widthProperty?: string;
  initialWidth?: number;
  initialStyle?: string;
  parentWidth?: number;
  collapse?: CollapseRecorder;
  seed?: Record<string, string>;
  storage?: StorageMode;
};

async function mountHorizontal(t: TestContext, options: HorizontalOptions = {}) {
  const env = installDom(t, {
    ...(options.seed ? { seed: options.seed } : {}),
    ...(options.storage ? { storage: options.storage } : {}),
  });
  const { document } = env;
  const widthProperty = options.widthProperty ?? '--test-width';
  const side = options.side ?? 'right';
  const minWidth = options.minWidth ?? 180;
  const maxWidth = options.maxWidth ?? 360;
  let fallbackWidth = options.initialWidth ?? 228;

  const panel = document.createElement('div');
  const parent = document.createElement('div');
  if (options.parentWidth !== undefined) {
    const parentWidth = options.parentWidth;
    Object.defineProperty(parent, 'offsetWidth', { configurable: true, get: () => parentWidth });
    parent.append(panel);
    document.body.append(parent);
  } else {
    document.body.append(panel);
  }
  if (options.initialStyle !== undefined) panel.style.setProperty(widthProperty, options.initialStyle);
  trackInlineWidth(panel, widthProperty, () => fallbackWidth);

  const handleRoot = document.createElement('div');
  document.body.append(handleRoot);
  const panelRef: RefObject<HTMLElement | null> = { current: panel };
  const collapseOption = options.collapse;
  const collapse: PanelResizeCollapse | undefined = collapseOption
    ? {
        collapsed: collapseOption.collapsed,
        onPreview: (collapsed) => collapseOption.previews.push(collapsed),
        onCommit: (collapsed) => collapseOption.commits.push(collapsed),
      }
    : undefined;
  const root = createRoot(handleRoot);
  await act(async () => {
    root.render(
      createElement(HorizontalHarness, {
        panel: panelRef,
        side,
        label: '调整面板宽度',
        className: 'left-resize',
        minWidth,
        maxWidth,
        widthProperty,
        controls: 'panel-body',
        ...(collapse ? { collapse } : {}),
      }),
    );
  });
  const handle = handleRoot.querySelector<HTMLDivElement>('[role="separator"]')!;
  const captured = mockPointerCapture(handle);
  let mounted = true;
  env.addCleanup(async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => root.unmount());
  });
  return {
    env,
    document,
    panel,
    handle,
    captured,
    widthProperty,
    setFallbackWidth(value: number) {
      fallbackWidth = value;
    },
    async unmount() {
      if (!mounted) return;
      mounted = false;
      await act(async () => root.unmount());
    },
  };
}

type VerticalOptions = {
  storageKey?: string;
  minHeight?: number;
  maxHeight?: number | ((panel: HTMLElement) => number);
  initialHeight?: number;
  workspaceHeight?: number;
  seed?: Record<string, string>;
  storage?: StorageMode;
};

async function mountVertical(t: TestContext, options: VerticalOptions = {}) {
  const storageKey = options.storageKey ?? 'weave.studio.bottomHeight';
  const env = installDom(t, {
    ...(options.seed ? { seed: options.seed } : {}),
    ...(options.storage ? { storage: options.storage } : {}),
  });
  const { document } = env;
  const minHeight = options.minHeight ?? 120;
  const maxHeight = options.maxHeight ?? 500;
  const workspaceHeight = options.workspaceHeight ?? 800;
  let fallbackHeight = options.initialHeight ?? 300;

  const workspace = document.createElement('section');
  workspace.className = 'studio-workspace';
  Object.defineProperty(workspace, 'clientHeight', { configurable: true, get: () => workspaceHeight });
  const panel = document.createElement('section');
  panel.className = 'studio-bottom';
  workspace.append(panel);
  document.body.append(workspace);
  trackInlineHeight(panel, () => fallbackHeight);

  const root = createRoot(panel);
  await act(async () => {
    root.render(
      createElement(VerticalHarness, {
        storageKey,
        minHeight,
        maxHeight,
        label: '调整底部面板高度',
        controls: 'studio-bottom-panel',
      }),
    );
  });
  const handle = panel.querySelector<HTMLDivElement>('[role="separator"]')!;
  const captured = mockPointerCapture(handle);
  let mounted = true;
  env.addCleanup(async () => {
    if (!mounted) return;
    mounted = false;
    await act(async () => root.unmount());
  });
  return {
    env,
    document,
    workspace,
    panel,
    handle,
    captured,
    storageKey,
    async unmount() {
      if (!mounted) return;
      mounted = false;
      await act(async () => root.unmount());
    },
  };
}

const emptyPanelRef: RefObject<HTMLElement | null> = { current: null };

function horizontalMarkup(over: Partial<HorizontalHarnessProps> = {}) {
  return renderToStaticMarkup(
    createElement(HorizontalHarness, {
      panel: emptyPanelRef,
      side: 'right',
      label: '调整侧栏宽度',
      className: 'studio-side-resize',
      minWidth: 180,
      maxWidth: 360,
      widthProperty: '--studio-side-width',
      controls: 'studio-sidebar',
      ...over,
    }),
  );
}

function verticalMarkup(over: Partial<VerticalHarnessProps> = {}) {
  return renderToStaticMarkup(
    createElement(VerticalHarness, {
      storageKey: 'weave.studio.bottomHeight',
      minHeight: 120,
      maxHeight: 500,
      label: '调整底部面板高度',
      controls: 'studio-bottom-panel',
      ...over,
    }),
  );
}

test('默认导出保持分隔条 class、ARIA 与折叠禁用契约（静态渲染）', () => {
  const sidebar = horizontalMarkup({
    collapse: { collapsed: false, onPreview: () => undefined, onCommit: () => undefined },
  });
  assert.match(sidebar, /<div class="tasks-panel-resize [^"]*studio-side-resize"/);
  assert.match(sidebar, /role="separator"/);
  assert.match(sidebar, /aria-label="调整侧栏宽度"/);
  assert.match(sidebar, /aria-orientation="vertical"/);
  assert.match(sidebar, /aria-controls="studio-sidebar"/);
  assert.match(sidebar, /aria-valuemin="180"/);
  assert.match(sidebar, /tabindex="0"/);
  assert.match(sidebar, /aria-hidden="false"/);
  // Dynamic values and deprecation markers must not be rendered before layout sync.
  assert.doesNotMatch(sidebar, /aria-valuemax|aria-valuenow/);
  assert.doesNotMatch(sidebar, /aria-valuetext|data-collapse-ready|data-resizing=/);

  const collapsed = horizontalMarkup({
    collapse: { collapsed: true, onPreview: () => undefined, onCommit: () => undefined },
  });
  assert.match(collapsed, /tabindex="-1"/);
  assert.match(collapsed, /aria-hidden="true"/);

  // Without collapse (card/canvas detail) aria-hidden is absent, not "false".
  const card = horizontalMarkup({
    side: 'left',
    className: 'left-resize',
    label: '调整卡片宽度',
    minWidth: 260,
    maxWidth: 920,
    widthProperty: '--studio-card-width',
    controls: 'studio-card',
  });
  assert.match(card, /<div class="tasks-panel-resize [^"]*left-resize"/);
  assert.match(card, /aria-valuemin="260"/);
  assert.match(card, /aria-orientation="vertical"/);
  assert.match(card, /tabindex="0"/);
  assert.doesNotMatch(card, /aria-hidden/);

  const bottom = verticalMarkup();
  assert.match(bottom, /<div class="studio-height-resize [^"]*"/);
  assert.match(bottom, /role="separator"/);
  assert.match(bottom, /aria-label="调整底部面板高度"/);
  assert.match(bottom, /aria-orientation="horizontal"/);
  assert.match(bottom, /aria-controls="studio-bottom-panel"/);
  assert.match(bottom, /aria-valuemin="120"/);
  assert.match(bottom, /tabindex="0"/);
  assert.doesNotMatch(bottom, /aria-hidden|aria-valuemax|aria-valuenow|aria-valuetext|data-collapse-ready/);
});

test('水平面板从存储恢复宽度，键盘按方向调整并持久化', async (t) => {
  const view = await mountHorizontal(t, {
    side: 'right',
    widthProperty: '--panel-width',
    seed: { '--panel-width': '300' },
  });
  const storage = view.env.window.localStorage;
  assert.ok(view.handle.classList.contains('tasks-panel-resize'));
  assert.ok(view.handle.classList.contains('left-resize'));
  assert.equal(view.handle.getAttribute('role'), 'separator');
  assert.equal(view.handle.getAttribute('aria-orientation'), 'vertical');
  assert.equal(view.handle.getAttribute('aria-label'), '调整面板宽度');
  assert.equal(view.handle.getAttribute('aria-controls'), 'panel-body');
  assert.equal(view.handle.getAttribute('aria-valuemin'), '180');
  assert.equal(view.handle.getAttribute('aria-valuemax'), '360');
  assert.equal(view.handle.getAttribute('aria-valuenow'), '300');
  assert.equal(view.handle.getAttribute('aria-hidden'), null);
  assert.equal(view.handle.getAttribute('tabindex'), '0');
  assert.equal(view.panel.style.getPropertyValue('--panel-width'), '300px');

  // side='right' means dragging left narrows the sidebar.
  const left = await pressKey(view.handle, 'ArrowLeft');
  assert.equal(left.defaultPrevented, true);
  assert.equal(view.panel.style.getPropertyValue('--panel-width'), '284px');
  assert.equal(storage.getItem('--panel-width'), '284');

  const right = await pressKey(view.handle, 'ArrowRight');
  assert.equal(right.defaultPrevented, true);
  assert.equal(view.panel.style.getPropertyValue('--panel-width'), '300px');
  assert.equal(storage.getItem('--panel-width'), '300');

  await pressKey(view.handle, 'Home');
  assert.equal(view.panel.style.getPropertyValue('--panel-width'), '180px');
  assert.equal(storage.getItem('--panel-width'), '180');

  await pressKey(view.handle, 'End');
  assert.equal(view.panel.style.getPropertyValue('--panel-width'), '360px');
  assert.equal(storage.getItem('--panel-width'), '360');

  const ignored = await pressKey(view.handle, 'Enter');
  assert.equal(ignored.defaultPrevented, false);
  assert.equal(view.panel.style.getPropertyValue('--panel-width'), '360px');

  // Layout observer keeps the ARIA value in step with the rendered width.
  await fireObservers();
  assert.equal(view.handle.getAttribute('aria-valuenow'), '360');
  assert.equal(view.handle.getAttribute('aria-valuemax'), '360');
  assert.equal(view.handle.getAttribute('aria-valuetext'), null);
  assert.equal(view.handle.getAttribute('data-collapse-ready'), null);
});

test('水平面板的函数上限随父容器计算，方向键按侧向增减且 End 不持久化', async (t) => {
  const maxWidth = (panel: HTMLElement) =>
    Math.min(480, (panel.parentElement?.offsetWidth ?? 700) - 220);
  const view = await mountHorizontal(t, {
    side: 'left',
    minWidth: 200,
    maxWidth,
    widthProperty: '--panel',
    initialWidth: 300,
    parentWidth: 900,
  });
  const storage = view.env.window.localStorage;
  assert.equal(view.handle.getAttribute('aria-valuemax'), '480');
  assert.equal(view.handle.getAttribute('aria-valuenow'), '300');

  const observers = ResizeObserverStub.instances.filter((observer) => !observer.disconnected);
  assert.equal(observers.length, 1);
  assert.deepEqual(observers[0].observed, [view.panel, view.panel.parentElement]);

  // Canvas detail: side='left' widens with ArrowLeft and narrows with ArrowRight.
  await pressKey(view.handle, 'ArrowLeft');
  assert.equal(view.panel.style.getPropertyValue('--panel'), '316px');
  assert.equal(storage.getItem('--panel'), null);

  await pressKey(view.handle, 'ArrowRight');
  assert.equal(view.panel.style.getPropertyValue('--panel'), '300px');

  await pressKey(view.handle, 'End');
  assert.equal(view.panel.style.getPropertyValue('--panel'), '480px');
  assert.equal(storage.getItem('--panel'), null);

  await fireObservers();
  assert.equal(view.handle.getAttribute('aria-valuenow'), '480');

  await pressKey(view.handle, 'Home');
  assert.equal(view.panel.style.getPropertyValue('--panel'), '200px');
  assert.equal(storage.getItem('--panel'), null);
});

test('侧栏拖动：过冲预览不写存储，松手提交折叠与最小宽度', async (t) => {
  const collapse: CollapseRecorder = { collapsed: false, previews: [], commits: [] };
  const view = await mountHorizontal(t, {
    side: 'right',
    widthProperty: '--test-width',
    initialWidth: 360,
    initialStyle: '360px',
    collapse,
    seed: { '--test-width': '360' },
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  const down = await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 9 });
  assert.equal(down.defaultPrevented, true);
  assert.equal(view.document.activeElement, handle);
  assert.ok(view.captured.has(9));
  assert.equal(handle.getAttribute('data-resizing'), '');
  assert.equal(storage.getItem('--test-width'), '360');

  // 360 + (340 - 500) = 200: still above the minimum, free drag disables the transition.
  await dispatchPointer(handle, 'pointermove', { x: 340, y: 40, pointerId: 9 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '200px');
  assert.equal(handle.getAttribute('data-resizing'), 'free');
  assert.equal(storage.getItem('--test-width'), '360');
  assert.deepEqual(collapse.previews, []);

  // 120 is below the minimum: the visual width clamps to 180 while the pointer keeps moving.
  await dispatchPointer(handle, 'pointermove', { x: 260, y: 40, pointerId: 9 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '180px');
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.equal(storage.getItem('--test-width'), '360');
  assert.deepEqual(collapse.previews, []);

  // 110 crosses the 68px overscroll threshold: collapse preview, width stays at the minimum.
  await dispatchPointer(handle, 'pointermove', { x: 250, y: 40, pointerId: 9 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '180px');
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.deepEqual(collapse.previews, [true]);
  assert.notEqual(view.document.activeElement, handle);
  assert.equal(storage.getItem('--test-width'), '360');

  await dispatchPointer(handle, 'pointerup', { x: 250, y: 40, pointerId: 9 });
  assert.deepEqual(collapse.commits, [true]);
  assert.equal(panel.style.getPropertyValue('--test-width'), '180px');
  assert.equal(storage.getItem('--test-width'), '180');
  assert.equal(handle.getAttribute('data-resizing'), null);
  assert.equal(handle.getAttribute('aria-valuetext'), null);
  assert.equal(handle.getAttribute('data-collapse-ready'), null);

  // Non-primary buttons do not start a drag.
  await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 10, button: 2 });
  assert.equal(handle.getAttribute('data-resizing'), null);
  assert.equal(view.captured.has(10), false);
});

test('松手位置跨过阈值时在释放时完成折叠预览与提交', async (t) => {
  const collapse: CollapseRecorder = { collapsed: false, previews: [], commits: [] };
  const view = await mountHorizontal(t, {
    side: 'right',
    initialWidth: 228,
    initialStyle: '228px',
    collapse,
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 3 });
  // 228 + (390 - 500) = 118: above the 112 close threshold, so still expanded on move.
  await dispatchPointer(handle, 'pointermove', { x: 390, y: 40, pointerId: 3 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '180px');
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.deepEqual(collapse.previews, []);
  assert.deepEqual(collapse.commits, []);

  // Release at 110: the release coordinate itself crosses the collapse threshold.
  await dispatchPointer(handle, 'pointerup', { x: 382, y: 40, pointerId: 3 });
  assert.deepEqual(collapse.previews, [true]);
  assert.deepEqual(collapse.commits, [true]);
  assert.equal(panel.style.getPropertyValue('--test-width'), '180px');
  assert.equal(storage.getItem('--test-width'), '180');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('侧栏从图标栏拖出：44px 展开阈值、最小宽度夹紧与松手持久化', async (t) => {
  const collapse: CollapseRecorder = { collapsed: true, previews: [], commits: [] };
  const view = await mountHorizontal(t, {
    side: 'right',
    initialWidth: 56,
    collapse,
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;
  assert.equal(handle.getAttribute('tabindex'), '-1');
  assert.equal(handle.getAttribute('aria-hidden'), 'true');
  assert.equal(handle.getAttribute('aria-valuenow'), '180');

  const down = await dispatchPointer(handle, 'pointerdown', { x: 100, y: 40, pointerId: 4 });
  assert.equal(down.defaultPrevented, true);
  assert.notEqual(view.document.activeElement, handle);
  assert.equal(handle.getAttribute('data-resizing'), '');

  // 56 + 43 = 99: still under the 44px pull distance, so the rail stays collapsed.
  await dispatchPointer(handle, 'pointermove', { x: 143, y: 40, pointerId: 4 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '');
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.deepEqual(collapse.previews, []);

  // 100 crosses the pull threshold: expand preview and clamp the width up to the minimum.
  await dispatchPointer(handle, 'pointermove', { x: 144, y: 40, pointerId: 4 });
  assert.deepEqual(collapse.previews, [false]);
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.equal(panel.style.getPropertyValue('--test-width'), '180px');
  assert.equal(storage.getItem('--test-width'), null);

  // 210 is inside the free range, so the sidebar follows the pointer without a transition.
  await dispatchPointer(handle, 'pointermove', { x: 254, y: 40, pointerId: 4 });
  assert.equal(handle.getAttribute('data-resizing'), 'free');
  assert.equal(panel.style.getPropertyValue('--test-width'), '210px');
  assert.equal(storage.getItem('--test-width'), null);

  await dispatchPointer(handle, 'pointerup', { x: 254, y: 40, pointerId: 4 });
  assert.deepEqual(collapse.commits, [false]);
  assert.equal(panel.style.getPropertyValue('--test-width'), '210px');
  assert.equal(storage.getItem('--test-width'), '210');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('侧栏取消或丢失指针捕获回滚到起始宽度与折叠状态', async (t) => {
  const collapse: CollapseRecorder = { collapsed: false, previews: [], commits: [] };
  const view = await mountHorizontal(t, {
    side: 'right',
    initialWidth: 228,
    initialStyle: '228px',
    collapse,
    seed: { '--test-width': '228' },
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 5 });
  await dispatchPointer(handle, 'pointermove', { x: 287, y: 40, pointerId: 5 });
  assert.deepEqual(collapse.previews, [true]);
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.equal(panel.style.getPropertyValue('--test-width'), '228px');

  await dispatchPointer(handle, 'lostpointercapture', { pointerId: 5 });
  assert.deepEqual(collapse.previews, [true, false]);
  assert.deepEqual(collapse.commits, []);
  assert.equal(panel.style.getPropertyValue('--test-width'), '228px');
  assert.equal(storage.getItem('--test-width'), '228');
  assert.equal(handle.getAttribute('data-resizing'), null);

  // pointercancel on an expanded drag restores the pre-drag width without persisting.
  await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 6 });
  await dispatchPointer(handle, 'pointermove', { x: 400, y: 40, pointerId: 6 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '180px');
  assert.equal(storage.getItem('--test-width'), '228');
  await dispatchPointer(handle, 'pointercancel', { pointerId: 6 });
  assert.deepEqual(collapse.previews, [true, false, false]);
  assert.deepEqual(collapse.commits, []);
  assert.equal(panel.style.getPropertyValue('--test-width'), '228px');
  assert.equal(storage.getItem('--test-width'), '228');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('折叠状态下继续左拖后松手不提交并恢复起始宽度', async (t) => {
  const collapse: CollapseRecorder = { collapsed: true, previews: [], commits: [] };
  const view = await mountHorizontal(t, {
    side: 'right',
    initialWidth: 56,
    collapse,
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  await dispatchPointer(handle, 'pointerdown', { x: 100, y: 40, pointerId: 2 });
  await dispatchPointer(handle, 'pointermove', { x: 90, y: 40, pointerId: 2 });
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.equal(panel.style.getPropertyValue('--test-width'), '');
  assert.deepEqual(collapse.previews, []);

  await dispatchPointer(handle, 'pointerup', { x: 90, y: 40, pointerId: 2 });
  assert.deepEqual(collapse.previews, []);
  assert.deepEqual(collapse.commits, []);
  assert.equal(panel.style.getPropertyValue('--test-width'), '');
  assert.equal(storage.getItem('--test-width'), null);
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('卡片/画布拖动：拖动中只预览，松手才写存储；取消恢复起始宽度', async (t) => {
  const view = await mountHorizontal(t, {
    side: 'left',
    minWidth: 260,
    maxWidth: 920,
    initialWidth: 400,
    initialStyle: '400px',
    seed: { '--test-width': '400' },
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  const down = await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 4 });
  // Card/canvas drags do not prevent default on pointerdown (only collapse mode does).
  assert.equal(down.defaultPrevented, false);
  assert.equal(view.document.activeElement, handle);
  assert.equal(handle.getAttribute('data-resizing'), '');

  // side='left': dragging left widens the card. 400 + (500 - 450) = 450.
  await dispatchPointer(handle, 'pointermove', { x: 450, y: 40, pointerId: 4 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '450px');
  assert.equal(handle.getAttribute('data-resizing'), '');
  assert.equal(storage.getItem('--test-width'), '400');

  await dispatchPointer(handle, 'pointermove', { x: 400, y: 40, pointerId: 4 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '500px');
  assert.equal(storage.getItem('--test-width'), '400');

  await dispatchPointer(handle, 'pointercancel', { pointerId: 4 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '400px');
  assert.equal(storage.getItem('--test-width'), '400');
  assert.equal(handle.getAttribute('data-resizing'), null);

  // A normal release persists the last previewed width once.
  await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 7 });
  await dispatchPointer(handle, 'pointermove', { x: 450, y: 40, pointerId: 7 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '450px');
  assert.equal(storage.getItem('--test-width'), '400');
  await dispatchPointer(handle, 'pointerup', { x: 450, y: 40, pointerId: 7 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '450px');
  assert.equal(storage.getItem('--test-width'), '450');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('拖动中卸载分隔条会恢复起始宽度并撤销折叠预览', async (t) => {
  const collapse: CollapseRecorder = { collapsed: false, previews: [], commits: [] };
  const view = await mountHorizontal(t, {
    side: 'right',
    initialWidth: 228,
    initialStyle: '228px',
    collapse,
    seed: { '--test-width': '228' },
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 8 });
  await dispatchPointer(handle, 'pointermove', { x: 300, y: 40, pointerId: 8 });
  assert.deepEqual(collapse.previews, [true]);
  assert.equal(handle.getAttribute('data-resizing'), 'snap');
  assert.equal(panel.style.getPropertyValue('--test-width'), '228px');

  await view.unmount();
  assert.deepEqual(collapse.previews, [true, false]);
  assert.deepEqual(collapse.commits, []);
  assert.equal(panel.style.getPropertyValue('--test-width'), '228px');
  assert.equal(storage.getItem('--test-width'), '228');
});

test('底部面板从存储恢复高度并按函数上限夹紧，键盘与 ARIA 生效', async (t) => {
  const maxHeight = (panel: HTMLElement) =>
    Math.max(160, Math.round((panel.closest('.studio-workspace')?.clientHeight ?? 700) * 0.65));
  const view = await mountVertical(t, {
    workspaceHeight: 800,
    maxHeight,
    seed: { 'weave.studio.bottomHeight': '260' },
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  assert.equal(view.panel.style.height, '260px');
  assert.ok(handle.classList.contains('studio-height-resize'));
  assert.equal(handle.getAttribute('role'), 'separator');
  assert.equal(handle.getAttribute('aria-orientation'), 'horizontal');
  assert.equal(handle.getAttribute('aria-label'), '调整底部面板高度');
  assert.equal(handle.getAttribute('aria-controls'), 'studio-bottom-panel');
  assert.equal(handle.getAttribute('aria-valuemin'), '120');
  assert.equal(handle.getAttribute('aria-valuemax'), '520');
  assert.equal(handle.getAttribute('aria-valuenow'), '260');
  assert.equal(handle.getAttribute('aria-hidden'), null);
  assert.equal(handle.getAttribute('tabindex'), '0');

  const up = await pressKey(handle, 'ArrowUp');
  assert.equal(up.defaultPrevented, true);
  assert.equal(panel.style.height, '276px');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '276');

  await pressKey(handle, 'ArrowDown');
  assert.equal(panel.style.height, '260px');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '260');

  await pressKey(handle, 'End');
  assert.equal(panel.style.height, '520px');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '520');

  await fireObservers();
  assert.equal(handle.getAttribute('aria-valuenow'), '520');
  assert.equal(handle.getAttribute('aria-valuemax'), '520');

  await pressKey(handle, 'Home');
  assert.equal(panel.style.height, '120px');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '120');

  const ignored = await pressKey(handle, 'ArrowLeft');
  assert.equal(ignored.defaultPrevented, false);
  assert.equal(panel.style.height, '120px');
  assert.equal(handle.getAttribute('aria-valuetext'), null);
  assert.equal(handle.getAttribute('data-collapse-ready'), null);
});

test('底部面板拖动：预览不写存储，松手保存，丢失捕获回滚', async (t) => {
  const view = await mountVertical(t, {
    seed: { 'weave.studio.bottomHeight': '260' },
  });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;

  const down = await dispatchPointer(handle, 'pointerdown', { y: 500, x: 30, pointerId: 6 });
  assert.equal(down.defaultPrevented, false);
  assert.equal(view.document.activeElement, handle);
  assert.ok(view.captured.has(6));
  assert.equal(handle.getAttribute('data-resizing'), '');

  // Moving up 20px grows the bottom panel from 260 to 280; storage waits for release.
  await dispatchPointer(handle, 'pointermove', { y: 480, x: 30, pointerId: 6 });
  assert.equal(panel.style.height, '280px');
  assert.equal(handle.getAttribute('data-resizing'), '');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '260');

  await dispatchPointer(handle, 'pointerup', { y: 480, x: 30, pointerId: 6 });
  assert.equal(panel.style.height, '280px');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '280');
  assert.equal(handle.getAttribute('data-resizing'), null);

  // Drag to 310, then lose the pointer without releasing: restore the drag start height.
  await dispatchPointer(handle, 'pointerdown', { y: 500, x: 30, pointerId: 7 });
  await dispatchPointer(handle, 'pointermove', { y: 470, x: 30, pointerId: 7 });
  assert.equal(panel.style.height, '310px');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '280');
  await dispatchPointer(handle, 'lostpointercapture', { pointerId: 7 });
  assert.equal(panel.style.height, '280px');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '280');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('底部面板未移动就松手时保存当前高度（旧行为）', async (t) => {
  const view = await mountVertical(t, { initialHeight: 300 });
  const storage = view.env.window.localStorage;
  const { handle, panel } = view;
  assert.equal(storage.getItem('weave.studio.bottomHeight'), null);

  await dispatchPointer(handle, 'pointerdown', { y: 500, x: 30, pointerId: 1 });
  await dispatchPointer(handle, 'pointerup', { y: 500, x: 30, pointerId: 1 });
  assert.equal(panel.style.height, '');
  assert.equal(storage.getItem('weave.studio.bottomHeight'), '300');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('底部面板超过上限的存储值按上限恢复', async (t) => {
  const view = await mountVertical(t, {
    maxHeight: 500,
    seed: { 'weave.studio.bottomHeight': '900' },
  });
  assert.equal(view.panel.style.height, '500px');
  assert.equal(view.handle.getAttribute('aria-valuemax'), '500');
  assert.equal(view.handle.getAttribute('aria-valuenow'), '500');
  assert.equal(view.env.window.localStorage.getItem('weave.studio.bottomHeight'), '900');
});

test('存储不可用时水平面板的键盘与拖动仍可用', async (t) => {
  const view = await mountHorizontal(t, {
    side: 'right',
    initialWidth: 228,
    storage: 'throwing',
  });
  const { handle, panel } = view;
  assert.equal(handle.getAttribute('aria-valuenow'), '228');

  await pressKey(handle, 'ArrowLeft');
  assert.equal(panel.style.getPropertyValue('--test-width'), '212px');

  await dispatchPointer(handle, 'pointerdown', { x: 500, y: 40, pointerId: 1 });
  await dispatchPointer(handle, 'pointermove', { x: 550, y: 40, pointerId: 1 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '262px');
  await dispatchPointer(handle, 'pointerup', { x: 550, y: 40, pointerId: 1 });
  assert.equal(panel.style.getPropertyValue('--test-width'), '262px');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('存储不可用时垂直面板的键盘与拖动仍可用', async (t) => {
  const view = await mountVertical(t, { storage: 'throwing', initialHeight: 300 });
  const { handle, panel } = view;
  await pressKey(handle, 'ArrowUp');
  assert.equal(panel.style.height, '316px');

  await dispatchPointer(handle, 'pointerdown', { y: 500, x: 30, pointerId: 2 });
  await dispatchPointer(handle, 'pointermove', { y: 480, x: 30, pointerId: 2 });
  assert.equal(panel.style.height, '336px');
  await dispatchPointer(handle, 'pointerup', { y: 480, x: 30, pointerId: 2 });
  assert.equal(panel.style.height, '336px');
  assert.equal(handle.getAttribute('data-resizing'), null);
});

test('水平函数上限小于最小值时仍按函数上限夹紧（保留旧行为）', async (t) => {
  const view = await mountHorizontal(t, {
    side: 'right',
    minWidth: 200,
    maxWidth: () => 120,
    initialWidth: 300,
  });
  assert.equal(view.handle.getAttribute('aria-valuemax'), '120');
  assert.equal(view.handle.getAttribute('aria-valuenow'), '200');

  await pressKey(view.handle, 'End');
  assert.equal(view.panel.style.getPropertyValue('--test-width'), '120px');
  // Function limits never persisted horizontal widths.
  assert.equal(view.env.window.localStorage.getItem('--test-width'), null);
});

test('垂直上限小于最小值时保持最小值（保留旧行为）', async (t) => {
  const view = await mountVertical(t, {
    minHeight: 120,
    maxHeight: () => 50,
    initialHeight: 300,
  });
  assert.equal(view.handle.getAttribute('aria-valuemax'), '120');
  assert.equal(view.handle.getAttribute('aria-valuenow'), '300');

  await pressKey(view.handle, 'End');
  assert.equal(view.panel.style.height, '120px');
  assert.equal(view.env.window.localStorage.getItem('weave.studio.bottomHeight'), '120');
});
