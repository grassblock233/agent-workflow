import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_WINDOW_GEOMETRY,
  WindowGeometryStore,
  decodeWindowGeometry,
  isWindowVisibleOn,
  resolveWindowBounds,
  type WindowRect,
} from '../src/main/window-geometry';

const PRIMARY: WindowRect = { x: 0, y: 0, width: 1920, height: 1080 };
const SECONDARY: WindowRect = { x: 1920, y: 0, width: 1600, height: 900 };

test('窗口几何恢复：仍在可见区域时保留位置与尺寸并限制在工作区内', () => {
  const saved = { x: 120, y: 80, width: 1280, height: 840, maximized: false };
  assert.deepEqual(resolveWindowBounds(saved, [PRIMARY]), {
    x: 120,
    y: 80,
    width: 1280,
    height: 840,
  });
  // 部分越界时收回工作区，尺寸保持不小于最小尺寸。
  assert.deepEqual(resolveWindowBounds({ ...saved, x: 1500, y: -40 }, [PRIMARY]), {
    x: 640,
    y: 0,
    width: 1280,
    height: 840,
  });
});

test('窗口几何恢复：外接屏移除或越界时回落到当前工作区居中', () => {
  const onSecondary = { x: 2100, y: 100, width: 1200, height: 800, maximized: false };
  // 副屏仍在：保留在副屏。
  assert.deepEqual(resolveWindowBounds(onSecondary, [PRIMARY, SECONDARY]), {
    x: 2100,
    y: 100,
    width: 1200,
    height: 800,
  });
  // 副屏移除：回落到主工作区居中。
  const fallback = resolveWindowBounds(onSecondary, [PRIMARY]);
  assert.equal(fallback.width, 1200);
  assert.equal(fallback.height, 800);
  assert.equal(fallback.x, Math.round((1920 - 1200) / 2));
  assert.equal(fallback.y, Math.round((1080 - 800) / 2));
  // 保存位置只有极小可见区域时同样回落。
  const mostlyOffscreen = { x: 1900, y: 1000, width: 1200, height: 800, maximized: false };
  assert.equal(isWindowVisibleOn(mostlyOffscreen, [PRIMARY]), false);
  assert.equal(resolveWindowBounds(mostlyOffscreen, [PRIMARY]).x, 360);
  // 无效尺寸使用默认尺寸并居中。
  const huge = { x: 0, y: 0, width: 4000, height: 3000, maximized: false };
  const clamped = resolveWindowBounds(huge, [PRIMARY]);
  assert.deepEqual(clamped, { x: 0, y: 0, width: 1920, height: 1080 });
});

test('窗口几何恢复：小尺寸不低于最小值，尺寸超过工作区时裁剪', () => {
  const tiny = { x: 10, y: 10, width: 200, height: 120, maximized: false };
  const restored = resolveWindowBounds(tiny, [PRIMARY]);
  assert.equal(restored.width, DEFAULT_WINDOW_GEOMETRY.minWidth);
  assert.equal(restored.height, DEFAULT_WINDOW_GEOMETRY.minHeight);
  const smallScreen: WindowRect = { x: 0, y: 0, width: 800, height: 500 };
  const onSmall = resolveWindowBounds(
    { x: 0, y: 0, width: 1280, height: 840, maximized: false },
    [smallScreen],
  );
  assert.deepEqual(onSmall, { x: 0, y: 0, width: 800, height: 500 });
  // 没有已保存记录时按默认尺寸居中。
  assert.deepEqual(resolveWindowBounds(undefined, [PRIMARY]), {
    x: 320,
    y: 120,
    width: 1280,
    height: 840,
  });
});

test('窗口几何记录解析忽略无效字段与非法工程 ID', () => {
  const decoded = decodeWindowGeometry({
    welcome: { x: 1, y: 2, width: 1280, height: 840, maximized: true },
    projects: {
      'project-a': { x: 10, y: 20, width: 1000, height: 700, maximized: false },
      '../bad': { x: 0, y: 0, width: 900, height: 600, maximized: false },
      broken: { x: 'nope', y: 0, width: 900, height: 600 },
    },
  });
  assert.deepEqual(decoded, {
    welcome: { x: 1, y: 2, width: 1280, height: 840, maximized: true },
    projects: { 'project-a': { x: 10, y: 20, width: 1000, height: 700, maximized: false } },
  });
  assert.deepEqual(decodeWindowGeometry(null), { projects: {} });
  assert.deepEqual(decodeWindowGeometry({ welcome: { x: NaN, y: 0, width: 1, height: 1 } }), {
    projects: {},
  });
});

test('窗口几何存储按欢迎页与工程 ID 分开保存并容错损坏文件', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave geometry '));
  try {
    const file = join(root, 'nested', 'window-state.json');
    const store = new WindowGeometryStore(file);
    assert.equal(store.welcome(), undefined);
    assert.equal(store.project('project-a'), undefined);
    store.set('welcome', undefined, { x: 0, y: 0, width: 1280, height: 840, maximized: false });
    store.set('project', 'project-a', { x: 100, y: 60, width: 1100, height: 760, maximized: true });
    store.set('project', 'project-b', { x: 20, y: 20, width: 900, height: 600, maximized: false });
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      format: number;
      welcome: { width: number };
      projects: Record<string, { maximized: boolean }>;
    };
    assert.equal(raw.format, 1);
    assert.equal(raw.welcome.width, 1280);
    assert.equal(raw.projects['project-a']?.maximized, true);
    assert.equal(raw.projects['project-b']?.maximized, false);

    const reopened = new WindowGeometryStore(file);
    assert.deepEqual(reopened.welcome(), { x: 0, y: 0, width: 1280, height: 840, maximized: false });
    assert.deepEqual(reopened.project('project-a'), {
      x: 100,
      y: 60,
      width: 1100,
      height: 760,
      maximized: true,
    });
    // 非工程角色没有 ID 时忽略写入，不抛错。
    reopened.set('project', undefined, { x: 0, y: 0, width: 1, height: 1, maximized: false });

    writeFileSync(file, '{broken json', 'utf8');
    const errors: string[] = [];
    const corrupted = new WindowGeometryStore(file, (event) => errors.push(event));
    assert.deepEqual(corrupted.welcome(), undefined);
    assert.ok(errors.includes('window.geometry.read_failed'));
    // 损坏后仍可重新写入有效记录。
    corrupted.set('welcome', undefined, { x: 1, y: 2, width: 1280, height: 840, maximized: false });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).welcome.x, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
