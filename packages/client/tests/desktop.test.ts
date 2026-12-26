import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Summary } from '@weave/contracts';
import {
  DesktopNavigationAdapter,
  BrowserNavigationAdapter,
  createNavigationAdapter,
  type NavigationEnvironment,
} from '../src/projects/navigation';
import {
  buildDesktopMenus,
  firstEnabledItem,
  isEditableTarget,
  lastEnabledItem,
  shortcutLabel,
  stepEnabledItem,
  stepMenu,
  EMPTY_DESKTOP_SHELL_STATE,
} from '../src/desktop/menus';
import {
  pickDesktopDirectory,
  revealError,
  type DesktopBridge,
} from '../src/desktop/bridge';
import { groupBackgroundRuns, isActiveRun } from '../src/projects/logic';

function createEnv(initialHash = '') {
  let hash = initialHash;
  const hashListeners = new Set<() => void>();
  const popListeners = new Set<() => void>();
  const env: NavigationEnvironment = {
    hash: () => hash,
    setHash: (next) => {
      hash = next.startsWith('#') ? next : '#' + next;
      for (const listener of [...hashListeners]) listener();
    },
    replaceHash: (next) => {
      hash = next;
    },
    clearHash: () => {
      hash = '';
    },
    onHashChange: (listener) => {
      hashListeners.add(listener);
      return () => hashListeners.delete(listener);
    },
    onPopState: (listener) => {
      popListeners.add(listener);
      return () => popListeners.delete(listener);
    },
  };
  return { env, current: () => hash };
}

function createBridge(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const base = {
    activateProject: async (projectId: string, workflowId?: string) => {
      calls.push({ method: 'activateProject', args: [projectId, workflowId] });
      return { ok: true as const, value: { windowId: 'window-2', created: true, focused: true } };
    },
    closeProjectWindow: async () => {
      calls.push({ method: 'closeProjectWindow', args: [] });
      return { ok: true as const, value: { closed: true, windowId: 'window-1' } };
    },
    showWelcome: async () => {
      calls.push({ method: 'showWelcome', args: [] });
      return { ok: true as const, value: { windowId: 'window-1' } };
    },
    onCommand: () => () => undefined,
    ...overrides,
  };
  return { bridge: base as unknown as DesktopBridge, calls };
}

test('浏览器导航适配器继续使用 hash：进入工程、切换视图与返回欢迎页', async () => {
  const state = createEnv('');
  const adapter = new BrowserNavigationAdapter(state.env);
  assert.equal(adapter.kind, 'browser');
  assert.equal(adapter.role, 'welcome');
  const routes: string[] = [];
  const unsubscribe = adapter.subscribe((route) =>
    routes.push(route.screen === 'welcome' ? 'welcome' : route.projectId + ':' + route.view),
  );
  await adapter.enter('p1', 'w1');
  assert.equal(state.current(), '#project/p1/workflow/w1');
  assert.equal(adapter.role, 'project');
  assert.equal(adapter.projectId, 'p1');
  adapter.navigate('project/p1/settings');
  assert.equal(state.current(), '#project/p1/settings');
  assert.equal(adapter.current().screen, 'project');
  await adapter.welcome();
  assert.equal(state.current(), '');
  assert.equal(adapter.current().screen, 'welcome');
  assert.deepEqual(routes, ['p1:workflow', 'p1:settings', 'welcome']);
  unsubscribe();
  adapter.navigate('project/p2/workflow/w2');
  assert.equal(routes.length, 3, '取消订阅后不再收到路由变化');
  adapter.dispose();
});

test('桌面欢迎页：进入工程交给主进程，不通过 hash 切换，失败返回错误码', async () => {
  const { bridge, calls } = createBridge();
  const state = createEnv('');
  const adapter = new DesktopNavigationAdapter(bridge, state.env);
  assert.equal(adapter.role, 'welcome');
  const routes: string[] = [];
  adapter.subscribe((route) => routes.push(route.screen));
  assert.deepEqual(await adapter.enter('p1', 'w1'), { ok: true });
  assert.deepEqual(calls[0], { method: 'activateProject', args: ['p1', 'w1'] });
  assert.equal(state.current(), '', '欢迎页不通过 hash 进入工程');
  assert.equal(routes.length, 0);
  adapter.navigate('project/p2/workflow/w2');
  assert.deepEqual(calls[1], { method: 'activateProject', args: ['p2', 'w2'] });
  assert.equal(state.current(), '');
  adapter.dispose();

  const failing = createBridge({
    activateProject: async () => ({ ok: false as const, code: 'DIRECTORY_ALREADY_OPEN' }),
  });
  const failedAdapter = new DesktopNavigationAdapter(failing.bridge, createEnv('').env);
  assert.deepEqual(await failedAdapter.enter('p1'), { ok: false, code: 'DIRECTORY_ALREADY_OPEN' });
  failedAdapter.dispose();
});

test('桌面工程窗口：只接受本工程路由，跨工程改为 activateProject 并恢复原路由', async () => {
  const { bridge, calls } = createBridge();
  const state = createEnv('#project/p1/workflow/w1');
  const adapter = new DesktopNavigationAdapter(bridge, state.env);
  assert.equal(adapter.kind, 'desktop');
  assert.equal(adapter.role, 'project');
  assert.equal(adapter.projectId, 'p1');
  const routes: string[] = [];
  adapter.subscribe((route) =>
    routes.push(route.screen === 'welcome' ? 'welcome' : route.projectId + ':' + route.view),
  );
  adapter.navigate('project/p1/models');
  assert.equal(state.current(), '#project/p1/models');
  const current = adapter.current();
  assert.equal(current.screen === 'project' && current.view, 'models');
  adapter.navigate('project/p2/workflow/w2');
  assert.deepEqual(calls[0], { method: 'activateProject', args: ['p2', 'w2'] });
  assert.equal(state.current(), '#project/p1/models', '当前窗口不跟随跨工程导航');
  assert.equal(routes.includes('p2:workflow'), false);
  // 页面被直接改 hash 时也恢复登记路由并请求打开目标工程窗口。
  state.env.setHash('#project/p2/workflow/w2');
  assert.deepEqual(calls[1], { method: 'activateProject', args: ['p2', 'w2'] });
  assert.equal(state.current(), '#project/p1/models');
  const restored = adapter.current();
  assert.equal(restored.screen === 'project' && restored.projectId, 'p1');
  // 返回欢迎页只请求主进程聚焦/销毁窗口，不把当前工程窗口 hash 改成欢迎页。
  assert.deepEqual(await adapter.welcome(), { ok: true });
  assert.deepEqual(calls.at(-1), { method: 'closeProjectWindow', args: [] });
  assert.equal(state.current(), '#project/p1/models');
  adapter.dispose();
});

test('桌面工程窗口关闭失败时返回错误码，页面可保留窗口重试', async () => {
  const { bridge } = createBridge({
    closeProjectWindow: async () => ({ ok: false as const, code: 'WINDOW_NOT_FOUND' }),
  });
  const adapter = new DesktopNavigationAdapter(bridge, createEnv('#project/p1').env);
  assert.deepEqual(await adapter.welcome(), { ok: false, code: 'WINDOW_NOT_FOUND' });
  adapter.dispose();
});

test('导航适配器工厂：有桥接用桌面适配器，无桥接用浏览器适配器', () => {
  const { bridge } = createBridge();
  assert.equal(createNavigationAdapter(bridge, createEnv('').env).kind, 'desktop');
  assert.equal(createNavigationAdapter(undefined, createEnv('').env).kind, 'browser');
});

test('欢迎页菜单只保留应用级命令，不出现工程专用菜单', () => {
  const menus = buildDesktopMenus({ role: 'welcome' });
  assert.deepEqual(
    menus.map((menu) => menu.label),
    ['文件', '编辑', '视图', '帮助'],
  );
  const labels = menus.flatMap((menu) =>
    menu.items.flatMap((item) => (item.kind === 'item' ? [item.label] : [])),
  );
  assert.ok(labels.includes('新建工程'));
  assert.ok(labels.includes('打开工程…'));
  assert.ok(labels.includes('最近工程…'));
  assert.ok(labels.includes('退出织序'));
  assert.equal(labels.includes('保存'), false);
  assert.equal(labels.includes('关闭工程'), false);
  assert.equal(labels.includes('欢迎页'), false);
  assert.equal(labels.includes('切换侧栏'), false);
  assert.equal(labels.includes('切换底部面板'), false);
  assert.ok(labels.includes('缩放复位'));
  const edit = menus.find((menu) => menu.id === 'edit')!;
  const editItems = edit.items.filter((item) => item.kind === 'item');
  assert.ok(editItems.length > 0);
  assert.equal(editItems.every((item) => item.kind === 'item' && item.disabled === true), true);
});

test('工程菜单按能力启用编辑/视图命令，文本编辑焦点优先启用', () => {
  const shell = {
    ...EMPTY_DESKTOP_SHELL_STATE,
    hasProject: true,
    activeWorkflow: true,
    canSave: true,
    canCloseProject: true,
    hasTabs: true,
    workflowView: true,
    canUndo: true,
    canRedo: false,
    canCopy: true,
    canCut: true,
    canPaste: false,
    canSelectAll: true,
    sidebarAvailable: true,
    bottomAvailable: true,
  };
  const menus = buildDesktopMenus({ role: 'project', shell });
  const file = menus.find((menu) => menu.id === 'file')!;
  const item = (menuId: string, action: string) => {
    const menu = menus.find((row) => row.id === menuId)!;
    const entry = menu.items.find((row) => row.kind === 'item' && row.action === action);
    return entry && entry.kind === 'item' ? entry : undefined;
  };
  assert.equal(item('file', 'save')?.disabled, false);
  assert.equal(item('file', 'close-project')?.disabled, false);
  const closeTab = item('file', 'close-tab');
  assert.equal(closeTab?.label, '关闭当前标签');
  assert.equal(closeTab?.shortcut, 'Ctrl+W');
  assert.equal(item('edit', 'undo')?.disabled, false);
  assert.equal(item('edit', 'redo')?.disabled, true);
  assert.equal(item('edit', 'paste')?.disabled, true);
  assert.equal(item('edit', 'copy')?.disabled, false);
  assert.equal(item('view', 'toggle-sidebar')?.disabled, false);
  assert.equal(item('view', 'toggle-bottom')?.disabled, false);
  assert.equal(item('view', 'show-welcome')?.disabled, undefined);
  assert.ok(file.items.some((entry) => entry.kind === 'item' && entry.label === '保存'));

  // 文本框焦点：编辑命令全部启用，交给原生文本编辑。
  const editing = buildDesktopMenus({ role: 'project', shell, editableFocused: true });
  for (const action of ['undo', 'redo', 'cut', 'copy', 'paste', 'select-all']) {
    const entry = editing
      .find((menu) => menu.id === 'edit')!
      .items.find((row) => row.kind === 'item' && row.action === action);
    assert.equal(entry?.kind === 'item' ? entry.disabled : undefined, false, action);
  }
  assert.equal(shortcutLabel('save'), 'Ctrl+S');
  assert.equal(shortcutLabel('open-project'), 'Ctrl+O');
  assert.equal(shortcutLabel('quit'), 'Ctrl+Q');
  // 底部面板在资源页不可用。
  const resource = buildDesktopMenus({
    role: 'project',
    shell: { ...shell, bottomAvailable: false },
  });
  const bottom = resource
    .find((menu) => menu.id === 'view')!
    .items.find((row) => row.kind === 'item' && row.action === 'toggle-bottom');
  assert.equal(bottom?.kind === 'item' ? bottom.disabled : undefined, true);
});

test('菜单键盘辅助：跳过禁用项循环、首末项与顶层切换', () => {
  const items = [
    { kind: 'item' as const, action: 'undo' as const, label: '撤销', disabled: true },
    { kind: 'item' as const, action: 'redo' as const, label: '重做' },
    { kind: 'separator' as const },
    { kind: 'item' as const, action: 'copy' as const, label: '复制' },
    { kind: 'item' as const, action: 'paste' as const, label: '粘贴', disabled: true },
  ];
  assert.equal(stepEnabledItem(items, -1, 1), 1);
  assert.equal(stepEnabledItem(items, 1, 1), 3);
  assert.equal(stepEnabledItem(items, 3, 1), 1, '跳过禁用项并回到首项');
  assert.equal(stepEnabledItem(items, 1, -1), 3);
  assert.equal(firstEnabledItem(items), 1);
  assert.equal(lastEnabledItem(items), 3);
  assert.equal(stepEnabledItem([], -1, 1), -1);
  assert.equal(stepMenu(0, -1, 4), 3);
  assert.equal(stepMenu(3, 1, 4), 0);
});

test('文本输入判定：输入框与 contenteditable 优先，按钮与禁用控件不接管编辑快捷键', () => {
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'INPUT', disabled: true }), false);
  assert.equal(isEditableTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isEditableTarget({ tagName: 'SELECT' }), false);
  assert.equal(isEditableTarget(null), false);
  assert.equal(isEditableTarget('input'), false);
});

test('桌面目录选择：取消原样返回，失败映射稳定错误码，桥接缺失返回不可用', async () => {
  const selected = await pickDesktopDirectory('create-project', '/tmp/a', {
    chooseDirectory: async (purpose: string, hint?: string) => {
      assert.equal(purpose, 'create-project');
      assert.equal(hint, '/tmp/a');
      return { status: 'selected', path: '/tmp/a' };
    },
  } as unknown as DesktopBridge);
  assert.deepEqual(selected, { status: 'selected', path: '/tmp/a' });

  const cancelled = await pickDesktopDirectory('open-project', undefined, {
    chooseDirectory: async () => ({ status: 'cancelled' }),
  } as unknown as DesktopBridge);
  assert.deepEqual(cancelled, { status: 'cancelled' });

  const failed = await pickDesktopDirectory('move-project', undefined, {
    chooseDirectory: async () => ({ status: 'failed', code: 'DIALOG_FAILED' }),
  } as unknown as DesktopBridge);
  assert.deepEqual(failed, { status: 'failed', code: 'DIALOG_FAILED' });

  const thrown = await pickDesktopDirectory('open-project', undefined, {
    chooseDirectory: async () => {
      throw Error('boom');
    },
  } as unknown as DesktopBridge);
  assert.deepEqual(thrown, { status: 'failed', code: 'DIALOG_FAILED' });
  assert.deepEqual(await pickDesktopDirectory('open-project', undefined, undefined), {
    status: 'unavailable',
  });
});

test('后台任务按工程聚合，只统计非终态或仍有待处理交互的运行', () => {
  const run = (over: Partial<Summary>): Summary =>
    ({
      id: 'run-1',
      version: 1,
      lastEventSeq: 0,
      status: 'running',
      title: '运行',
      workspaceId: 'p1',
      workflowId: 'w1',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      pending: 0,
      ...over,
    }) as Summary;
  assert.equal(isActiveRun(run({ status: 'completed' })), false);
  assert.equal(isActiveRun(run({ status: 'completed', pending: 1 })), true);
  assert.equal(isActiveRun(run({ status: 'paused' })), true);
  const groups = groupBackgroundRuns(
    [
      run({ id: 'r1', workspaceId: 'p1', updatedAt: '2026-12-19T00:01:00.000Z' }),
      run({ id: 'r2', workspaceId: 'p2', title: '另一个', updatedAt: '2026-12-19T00:02:00.000Z' }),
      run({ id: 'r3', workspaceId: 'p1', status: 'completed', updatedAt: '2026-12-19T00:03:00.000Z' }),
    ],
    [{ projectId: 'p1', path: '/tmp/p1', name: '工程甲', lastOpenedAt: '', exists: true }],
  );
  assert.deepEqual(
    groups.map((group) => [group.projectId, group.name, group.runs.map((entry) => entry.id)]),
    [
      ['p2', 'p2', ['r2']],
      ['p1', '工程甲', ['r1']],
    ],
  );
});

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function readRepo(relative: string): string {
  return readFileSync(repoRoot + relative, 'utf8');
}

/** 取 CSS 中某个 `--name: light-dark(值, 值)` 的取值对，用于核对桌面静态页与 app.css 不漂移。 */
function lightDarkPair(css: string, name: string): string | undefined {
  return css.match(new RegExp(`--${name}:\\s*light-dark\\(([^)]+)\\)`))?.[1]?.trim();
}

test('主题令牌：app.css 与桌面静态页统一为 .dark + data-accent 的语义色板', () => {
  const appCss = readRepo('packages/client/src/styles/app.css');
  const pages = readRepo('apps/desktop/pages/pages.css');
  const windows = readRepo('apps/desktop/src/main/windows.ts');

  assert.match(appCss, /:root\s*\{[^}]*color-scheme:\s*light/s);
  assert.match(appCss, /\.dark\s*\{\s*color-scheme:\s*dark/);
  assert.match(appCss, /light-dark\(/);
  assert.match(appCss, /\[data-accent='green'\]/);
  assert.match(appCss, /--primary:\s*var\(--brand\)/);

  // 静态页只在 .dark 上切暗色，data-accent 只切主题色；不再保留 data-theme 或系统媒体查询双轨。
  assert.match(pages, /:root\s*\{[^}]*color-scheme:\s*light/s);
  assert.match(pages, /\.dark\s*\{\s*color-scheme:\s*dark/);
  assert.match(pages, /\[data-accent='green'\]/);
  assert.match(pages, /--primary:\s*var\(--brand\)/);
  assert.match(pages, /\.page-bar/);
  assert.equal(pages.includes('data-theme'), false);
  assert.equal(pages.includes('prefers-color-scheme'), false);
  for (const token of ['background', 'foreground', 'card', 'muted-foreground', 'border']) {
    const expected = lightDarkPair(appCss, token);
    assert.ok(expected, `app.css 缺少 --${token}`);
    assert.equal(lightDarkPair(pages, token), expected, `pages.css 的 --${token} 与 app.css 不一致`);
  }

  // 原生窗口背景色与 --background 令牌一致，首帧前后不出现异色底。
  const background = lightDarkPair(appCss, 'background')!;
  const [light, dark] = background.split(',').map((value) => value.trim());
  assert.ok(light && dark);
  assert.ok(windows.includes(`'${dark}' : '${light}'`), 'windows.ts 的窗口背景应与 --background 一致');
  assert.equal(windows.includes('#111214'), false);
  assert.equal(windows.includes('#f5f6f8'), false);

  assert.equal(revealError('REVEAL_NOT_LOCAL').includes('下载'), true);
  assert.equal(revealError('REVEAL_FORBIDDEN').includes('当前工程'), true);
});

test('桌面标题栏：drag 区域与层叠契约保留在 app.css，视觉规则由组件与工具类表达', () => {
  const desktop = readRepo('packages/client/src/styles/app.css');

  assert.match(desktop, /-webkit-app-region: drag/);
  assert.match(desktop, /-webkit-app-region: no-drag/);
  assert.match(desktop, /\.desktop-titlebar\s*\{[^}]*z-index:\s*30/s);
  assert.match(desktop, /\.desktop-frame__content\s*\{[^}]*z-index:\s*0/s);
  assert.match(desktop, /\.desktop-frame__content\s*\{[^}]*isolation:\s*isolate/s);
  assert.match(desktop, /\.desktop-notice\s*\{\s*z-index:\s*1500/);
  assert.match(desktop, /\.desktop-downloads\s*\{\s*z-index:\s*1400/);

  // 标题栏、菜单、窗口按钮、公告与下载的视觉已迁到 Tailwind/组件；旧规则不能再回流。
  for (const removed of [
    '.desktop-titlebar__menu {',
    '.desktop-titlebar__menu-item',
    '.desktop-titlebar__control:focus-visible',
    '.desktop-download {',
    '.desktop-about__list',
    '--legacy-',
    '--desktop-titlebar-height',
  ]) {
    assert.equal(desktop.includes(removed), false, 'app.css 仍包含桌面旧规则：' + removed);
  }
});

test('桌面标题栏组件：Lucide 图标与 shadcn DropdownMenu/Button，保留窗口按钮名称与菜单语义', () => {
  const frame = readRepo('packages/client/src/desktop/DesktopFrame.tsx');
  const desktop = readRepo('packages/client/src/styles/app.css');

  assert.equal(frame.includes('primitives/'), false);
  assert.equal(frame.includes('bootstrap-icons'), false);
  assert.equal(frame.includes('bi-'), false);
  assert.equal(/<i\b/.test(frame), false);
  assert.match(frame, /from 'lucide-react'/);
  for (const icon of ['NetworkIcon', 'ListIcon', 'MinusIcon', 'SquareIcon', 'CopyIcon', 'XIcon']) {
    assert.ok(frame.includes(icon), '缺少 Lucide 图标：' + icon);
  }
  for (const component of ['DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem']) {
    assert.ok(frame.includes(component), '缺少 shadcn 组件：' + component);
  }

  // 标题栏高度、拖动区、双击最大化、菜单与窗口按钮的可访问名称保持可核对。
  assert.match(frame, /desktop-titlebar[^"]*\bh-9\b/);
  assert.match(frame, /onDoubleClick=\{toggleBlankMaximize\}/);
  assert.match(frame, /role="menubar"/);
  assert.match(frame, /aria-label="应用菜单"/);
  assert.match(frame, /<span>菜单<\/span>/);
  assert.match(frame, /aria-label="最小化"/);
  assert.match(frame, /aria-label=\{windowState\?\.maximized \? '还原' : '最大化'\}/);
  assert.match(frame, /aria-label="关闭"/);
  assert.match(frame, /className="desktop-titlebar__drag\b/);
  assert.match(desktop, /\.desktop-titlebar__drag\s*\{\s*-webkit-app-region:\s*drag/);
  assert.match(frame, /aria-label=\{menu\.label\}/);
  assert.match(frame, /<DropdownMenuShortcut aria-hidden="true">\{item\.shortcut\}<\/DropdownMenuShortcut>/);
  assert.match(frame, /disabled=\{item\.disabled === true\}/);
  assert.match(frame, /variant=\{item\.danger \? 'destructive' : 'default'\}/);
  assert.match(frame, /stepMenu\(/);
  // 公告与下载使用 Alert + role=status；下载进度使用 shadcn Progress，不手写进度条。
  assert.match(frame, /role="status"[\s\S]*?className="desktop-notice/);
  assert.match(frame, /desktop-downloads[\s\S]*?aria-live="polite"/);
  assert.match(frame, /from '@\/components\/ui\/progress'/);
  assert.match(frame, /<Progress[\s\S]*?value=\{percent\}[\s\S]*?aria-label=\{`下载进度：\$\{download\.filename\}`\}/);
});
