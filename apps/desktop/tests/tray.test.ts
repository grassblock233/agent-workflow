import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  TrayQueryError,
  createTrayController,
  detectTrayAvailability,
  indicatorServiceOf,
  type TrayAvailability,
  type TrayBusQuery,
  type TrayController,
  type TrayMenuItem,
  type TrayPort,
  type TrayWindowAccessor,
  type TrayWindowInfo,
} from '../src/main/tray';

const AVAILABLE: TrayAvailability = {
  available: true,
  hostRegistered: true,
  indicatorRegistered: true,
};

// 生产代码对超时/轮询定时器调用 unref()，避免阻塞进程退出；node:test 在没有 ref 句柄时
// 会提前判定事件循环已结束。挂一个 ref 的保活定时器，让这些超时在测试里也能触发。
const keepAlive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepAlive));

class FakeTray implements TrayPort {
  tooltips: string[] = [];
  menus: TrayMenuItem[][] = [];
  clicks: (() => void)[] = [];
  doubleClicks: (() => void)[] = [];
  destroyed = false;

  setToolTip(text: string): void {
    this.tooltips.push(text);
  }
  setMenu(items: TrayMenuItem[]): void {
    this.menus.push(items);
  }
  onClick(listener: () => void): void {
    this.clicks.push(listener);
  }
  onDoubleClick(listener: () => void): void {
    this.doubleClicks.push(listener);
  }
  destroy(): void {
    this.destroyed = true;
  }
  click(): void {
    for (const listener of [...this.clicks]) listener();
  }
  doubleClick(): void {
    for (const listener of [...this.doubleClicks]) listener();
  }
  lastMenu(): TrayMenuItem[] {
    return this.menus.at(-1) ?? [];
  }
}

function flatten(items: TrayMenuItem[]): TrayMenuItem[] {
  return items.flatMap((item) => [item, ...(item.submenu ? flatten(item.submenu) : [])]);
}

function findMenu(items: TrayMenuItem[], label: string): TrayMenuItem | undefined {
  return flatten(items).find((item) => item.label === label);
}

function makeAccessor(initial: TrayWindowInfo[]) {
  const calls = {
    hide: [] as string[],
    minimize: [] as string[],
    focus: [] as string[],
    failedFocus: [] as string[],
    welcome: 0,
  };
  const fail = new Set<string>();
  const windows: TrayWindowAccessor = {
    list: () => [...initial],
    hide: (windowId) => {
      calls.hide.push(windowId);
    },
    minimize: (windowId) => {
      calls.minimize.push(windowId);
    },
    focus: (windowId) => {
      if (fail.has(windowId)) {
        calls.failedFocus.push(windowId);
        return false;
      }
      calls.focus.push(windowId);
      return true;
    },
    showWelcome: () => {
      calls.welcome++;
    },
  };
  return { windows, calls, fail };
}

function makeController(
  options: {
    tray?: FakeTray;
    createReturnsNull?: boolean;
    windows?: TrayWindowAccessor;
    detect?: () => Promise<TrayAvailability>;
    quit?: () => void;
    verifyTimeoutMs?: number;
    verifyIntervalMs?: number;
    monitorIntervalMs?: number;
    timer?: {
      setInterval(fn: () => void, ms: number): unknown;
      clearInterval(handle: unknown): void;
    };
    createThrows?: boolean;
  } = {},
) {
  const tray = options.tray === undefined ? new FakeTray() : options.tray;
  const accessor = options.windows ? undefined : makeAccessor([]);
  const windows = options.windows ?? accessor!.windows;
  let quitCalls = 0;
  const controller: TrayController = createTrayController({
    createTray: () => {
      if (options.createThrows) throw Error('TRAY_CREATE_FAILED');
      return options.createReturnsNull ? null : tray;
    },
    windows,
    requestQuit: () => {
      quitCalls++;
      options.quit?.();
    },
    detect: options.detect ?? (async () => AVAILABLE),
    verifyTimeoutMs: options.verifyTimeoutMs ?? 0,
    verifyIntervalMs: options.verifyIntervalMs ?? 1,
    monitorIntervalMs: options.monitorIntervalMs ?? 0,
    ...(options.timer ? { timer: options.timer } : {}),
  });
  return { controller, tray, accessor, quitCalls: () => quitCalls };
}

test('托盘检测要求宿主已登记且指示器属于当前进程，失败原因可区分', async () => {
  const calls: string[][] = [];
  const query =
    (host: unknown, items: unknown, pids: Record<string, number>): TrayBusQuery =>
    async (args) => {
      calls.push([...args]);
      if (args[0] === 'get-property') {
        if (args[4] === 'IsStatusNotifierHostRegistered') return host;
        if (args[4] === 'RegisteredStatusNotifierItems') return items;
        return undefined;
      }
      if (args[0] === 'call' && args[4] === 'GetConnectionUnixProcessID') {
        return [pids[String(args[6])] ?? 1];
      }
      return undefined;
    };

  // AppIndicator 的 @ 与 KDE 的 / 分隔都要识别，且只匹配当前 PID。
  for (const separator of ['@', '/']) {
    calls.length = 0;
    const detected = await detectTrayAvailability({
      platform: 'linux',
      pid: 4321,
      query: query(true, [`:1.42${separator}StatusNotifierItem`, ':1.43/OtherItem'], {
        ':1.42': 4321,
        ':1.43': 9999,
      }),
    });
    assert.deepEqual(detected, AVAILABLE);
    assert.ok(
      calls.some(
        (args) =>
          args[0] === 'call' &&
          args[4] === 'GetConnectionUnixProcessID' &&
          args[6] === ':1.42',
      ),
    );
  }
  assert.equal(indicatorServiceOf(':1.42@/org/ayatana/NotificationItem/weave'), ':1.42');
  assert.equal(indicatorServiceOf(''), undefined);

  assert.deepEqual(
    await detectTrayAvailability({
      platform: 'linux',
      pid: 4321,
      query: query(false, [':1.42/StatusNotifierItem'], { ':1.42': 4321 }),
    }),
    { available: false, reason: 'host-missing' },
  );
  assert.deepEqual(
    await detectTrayAvailability({
      platform: 'linux',
      pid: 4321,
      query: query(true, 'not-an-array', {}),
    }),
    { available: false, reason: 'indicator-missing' },
  );
  assert.deepEqual(
    await detectTrayAvailability({
      platform: 'linux',
      pid: 4321,
      query: query(true, [':1.42/StatusNotifierItem'], { ':1.42': 9999 }),
    }),
    { available: false, reason: 'indicator-unregistered' },
  );
  assert.deepEqual(
    await detectTrayAvailability({
      platform: 'linux',
      pid: 4321,
      query: query(true, [], {}),
    }),
    { available: false, reason: 'indicator-unregistered' },
  );
  assert.deepEqual(
    await detectTrayAvailability({ platform: 'darwin', pid: 4321, query: query(true, [], {}) }),
    { available: false, reason: 'unsupported-platform' },
  );

  for (const [failure, expected] of [
    ['TOOL_MISSING', 'tool-missing'],
    ['NO_BUS', 'no-bus'],
    ['TIMEOUT', 'timeout'],
    ['QUERY_FAILED', 'query-failed'],
  ] as const) {
    assert.deepEqual(
      await detectTrayAvailability({
        platform: 'linux',
        pid: 4321,
        query: async () => {
          throw new TrayQueryError(failure);
        },
      }),
      { available: false, reason: expected },
    );
  }

  // 注入的查询一直不返回时，总时限仍要给出 timeout 而不是挂起。
  const begun = Date.now();
  const timed = await detectTrayAvailability({
    platform: 'linux',
    pid: 4321,
    timeoutMs: 20,
    query: () => new Promise(() => undefined),
  });
  assert.deepEqual(timed, { available: false, reason: 'timeout' });
  assert.ok(Date.now() - begun < 1000);
});

test('有托盘时隐藏窗口，菜单支持打开、按工程选择、欢迎页与退出', async () => {
  const list: TrayWindowInfo[] = [
    { windowId: 'w-project-a', role: 'project', projectId: 'project-a', projectName: '工程 A' },
    { windowId: 'w-project-b', role: 'project', projectId: 'project-b', projectName: '工程 B' },
    { windowId: 'w-welcome', role: 'welcome', title: '欢迎' },
  ];
  const accessor = makeAccessor(list);
  const { controller, tray, quitCalls } = makeController({
    windows: accessor.windows,
    detect: async () => AVAILABLE,
  });
  assert.equal(await controller.start(), true);
  assert.equal(controller.isAvailable(), true);
  assert.equal(tray.tooltips.at(-1), '织序 Weave');

  let menu = tray.lastMenu();
  assert.ok(findMenu(menu, '打开织序'));
  assert.ok(findMenu(menu, '显示欢迎页'));
  assert.ok(findMenu(menu, '退出织序'));
  const projectMenu = findMenu(menu, '按工程选择窗口');
  assert.deepEqual(
    projectMenu?.submenu?.map((item) => item.label),
    ['工程 A', '工程 B'],
  );

  // 单击与双击都恢复最近窗口。
  tray.click();
  assert.deepEqual(accessor.calls.focus, ['w-project-a']);
  tray.doubleClick();
  assert.deepEqual(accessor.calls.focus, ['w-project-a', 'w-project-a']);

  // 按工程选择窗口只聚焦对应工程，不创建新窗口或重载页面。
  projectMenu?.submenu?.[1]?.click?.();
  assert.deepEqual(accessor.calls.focus, ['w-project-a', 'w-project-a', 'w-project-b']);
  assert.deepEqual(accessor.calls.hide, []);
  assert.deepEqual(accessor.calls.minimize, []);

  findMenu(menu, '显示欢迎页')?.click?.();
  assert.equal(accessor.calls.welcome, 1);
  findMenu(menu, '退出织序')?.click?.();
  assert.equal(quitCalls(), 1);

  controller.setPendingCount(3);
  assert.equal(tray.tooltips.at(-1), '织序 Weave · 3 项待处理');
  menu = tray.lastMenu();
  const pending = findMenu(menu, '待处理 3 项');
  assert.ok(pending);
  assert.equal(pending?.enabled, false);
  controller.setPendingCount(0);
  assert.equal(findMenu(tray.lastMenu(), '待处理 3 项'), undefined);

  // 有托盘时关闭窗口是隐藏；窗口对象和页面都未被销毁或重载。
  assert.equal(controller.handleWindowClose('w-project-a'), 'hide');
  assert.deepEqual(accessor.calls.hide, ['w-project-a']);
  assert.deepEqual(accessor.calls.minimize, []);
  assert.equal(list.length, 3);
  assert.equal(controller.handleWindowClose('missing-window'), 'allow');

  controller.destroy();
  assert.equal(tray.destroyed, true);
  assert.equal(controller.isAvailable(), false);
  assert.equal(controller.handleWindowClose('w-project-a'), 'allow');
});

test('无托盘、检测失败、超时、指示器未登记或创建失败时关闭窗口走最小化', async () => {
  const reasons = [
    'unsupported-platform',
    'tool-missing',
    'no-bus',
    'timeout',
    'query-failed',
    'host-missing',
    'indicator-missing',
    'indicator-unregistered',
  ] as const;
  for (const reason of reasons) {
    const accessor = makeAccessor([{ windowId: 'w1', role: 'project', projectId: 'p1' }]);
    const { controller, tray } = makeController({
      windows: accessor.windows,
      detect: async () => ({ available: false, reason }),
      verifyTimeoutMs: 0,
    });
    assert.equal(await controller.start(), false, reason);
    assert.equal(controller.isAvailable(), false, reason);
    assert.equal(controller.unavailableReason(), reason);
    assert.equal(tray.destroyed, true, reason);
    assert.equal(controller.handleWindowClose('w1'), 'minimize', reason);
    assert.deepEqual(accessor.calls.hide, [], reason);
    assert.deepEqual(accessor.calls.minimize, ['w1'], reason);
    controller.destroy();
  }

  const broken = makeController({
    createThrows: true,
    windows: makeAccessor([{ windowId: 'w1', role: 'project', projectId: 'p1' }]).windows,
  });
  assert.equal(await broken.controller.start(), false);
  assert.equal(broken.controller.unavailableReason(), 'tray-create-failed');
  assert.equal(broken.controller.handleWindowClose('w1'), 'minimize');

  const missing = makeController({ createReturnsNull: true });
  assert.equal(await missing.controller.start(), false);
  assert.equal(missing.controller.unavailableReason(), 'tray-create-failed');
});

test('隐藏后托盘消失时恢复一个最近隐藏窗口到任务栏，并从此按无托盘处理', async () => {
  const accessor = makeAccessor([
    { windowId: 'w-b', role: 'project', projectId: 'project-b', projectName: '工程 B' },
    { windowId: 'w-a', role: 'project', projectId: 'project-a', projectName: '工程 A' },
  ]);
  let detection: TrayAvailability = AVAILABLE;
  const timerCalls: { fn: () => void; ms: number }[] = [];
  let cleared = 0;
  const { controller, tray } = makeController({
    windows: accessor.windows,
    detect: async () => detection,
    monitorIntervalMs: 25,
    timer: {
      setInterval(fn, ms) {
        timerCalls.push({ fn, ms });
        return timerCalls.length;
      },
      clearInterval() {
        cleared++;
      },
    },
  });
  assert.equal(await controller.start(), true);
  assert.equal(controller.handleWindowClose('w-b'), 'hide');
  assert.equal(controller.handleWindowClose('w-a'), 'hide');
  assert.equal(timerCalls.length, 1);
  assert.equal(timerCalls[0].ms, 25);
  assert.deepEqual(accessor.calls.hide, ['w-b', 'w-a']);

  // 托盘宿主消失：探测不可用，按最近顺序恢复 w-b（最近聚焦在前），销毁托盘对象。
  detection = { available: false, reason: 'host-missing' };
  timerCalls[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(accessor.calls.focus, ['w-b']);
  assert.equal(accessor.calls.welcome, 0);
  assert.equal(tray.destroyed, true);
  assert.equal(controller.isAvailable(), false);
  assert.equal(controller.unavailableReason(), 'host-missing');
  assert.ok(cleared >= 1);

  // 之后的关闭请求按无托盘最小化；已恢复窗口不会再被重复聚焦。
  assert.equal(controller.handleWindowClose('w-a'), 'minimize');
  assert.deepEqual(accessor.calls.minimize, ['w-a']);
  assert.deepEqual(accessor.calls.focus, ['w-b']);

  // 显式 checkTrayHealth 在托盘已失联后返回 false 且不再恢复。
  assert.equal(await controller.checkTrayHealth(), false);
  assert.deepEqual(accessor.calls.focus, ['w-b']);
});

test('启动时允许指示器稍后登记，验证超时后仍走最小化', async () => {
  let attempts = 0;
  const accessor = makeAccessor([{ windowId: 'w1', role: 'project', projectId: 'p1' }]);
  const { controller, tray } = makeController({
    windows: accessor.windows,
    detect: async () => {
      attempts++;
      return attempts < 3
        ? { available: false, reason: 'indicator-unregistered' }
        : AVAILABLE;
    },
    verifyTimeoutMs: 200,
    verifyIntervalMs: 5,
  });
  assert.equal(await controller.start(), true);
  assert.equal(attempts, 3);
  assert.equal(tray.destroyed, false);
  assert.equal(controller.isAvailable(), true);
  assert.equal(controller.handleWindowClose('w1'), 'hide');

  const failedAccessor = makeAccessor([{ windowId: 'w2', role: 'project', projectId: 'p2' }]);
  const failed = makeController({
    windows: failedAccessor.windows,
    detect: async () => ({ available: false, reason: 'timeout' }),
    verifyTimeoutMs: 15,
    verifyIntervalMs: 5,
  });
  const startedAt = Date.now();
  assert.equal(await failed.controller.start(), false);
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(failed.controller.handleWindowClose('w2'), 'minimize');
  assert.deepEqual(failedAccessor.calls.minimize, ['w2']);
});

test('销毁托盘后不再拦截关闭也不再恢复隐藏窗口', async () => {
  const accessor = makeAccessor([
    { windowId: 'w1', role: 'project', projectId: 'p1' },
    { windowId: 'w2', role: 'welcome' },
  ]);
  const { controller, tray } = makeController({ windows: accessor.windows });
  assert.equal(await controller.start(), true);
  assert.equal(controller.handleWindowClose('w1'), 'hide');
  controller.handleWindowHidden('w2');
  controller.destroy();
  assert.equal(tray.destroyed, true);
  assert.equal(controller.handleWindowClose('w1'), 'allow');
  assert.deepEqual(accessor.calls.focus, []);
  assert.deepEqual(accessor.calls.hide, ['w1']);
  assert.equal(controller.restoreMostRecent(), undefined);
});
