import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopConfigStore, DEFAULT_DESKTOP_CONFIG } from '../src/main/config';
import {
  ensureDesktopDirectories,
  ensurePrivateDirectory,
  pathIssueIsFatal,
  resolveXdgPaths,
} from '../src/main/paths';

function temp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'weave desktop paths '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('XDG 默认目录与绝对路径覆盖', () => {
  const defaults = resolveXdgPaths({}, '/home/example');
  assert.equal(defaults.configDir, '/home/example/.config/weave');
  assert.equal(defaults.dataDir, '/home/example/.local/share/weave');
  assert.equal(defaults.stateDir, '/home/example/.local/state/weave');
  assert.equal(defaults.cacheDir, '/home/example/.cache/weave');
  assert.equal(defaults.logsDir, '/home/example/.local/state/weave/logs');
  assert.equal(defaults.databaseFile, '/home/example/.local/share/weave/workflows.sqlite');
  assert.equal(defaults.worktreesDir, '/home/example/.local/state/weave/worktrees');
  assert.equal(defaults.desktopConfigFile, '/home/example/.config/weave/desktop.json');
  assert.equal(defaults.electronDataDir, '/home/example/.local/share/weave/electron');
  assert.equal(defaults.electronCacheDir, '/home/example/.cache/weave/electron');

  const custom = resolveXdgPaths(
    {
      XDG_CONFIG_HOME: '/tmp/weave-config',
      XDG_DATA_HOME: '/tmp/weave-data/',
      XDG_STATE_HOME: '/tmp/weave-state',
      XDG_CACHE_HOME: '/tmp/weave-cache',
    },
    '/home/example',
  );
  assert.equal(custom.configDir, '/tmp/weave-config/weave');
  assert.equal(custom.dataDir, '/tmp/weave-data/weave');
  assert.equal(custom.stateDir, '/tmp/weave-state/weave');
  assert.equal(custom.cacheDir, '/tmp/weave-cache/weave');
});

test('XDG 逐项拒绝空值、相对路径与非法字符', () => {
  const paths = resolveXdgPaths(
    {
      XDG_CONFIG_HOME: '',
      XDG_DATA_HOME: 'relative/data',
      XDG_STATE_HOME: '.state',
      XDG_CACHE_HOME: '/tmp/cache\u0000bad',
    },
    '/home/example',
  );
  assert.equal(paths.configHome, '/home/example/.config');
  assert.equal(paths.dataHome, '/home/example/.local/share');
  assert.equal(paths.stateHome, '/home/example/.local/state');
  assert.equal(paths.cacheHome, '/home/example/.cache');
  assert.equal(paths.configDir, '/home/example/.config/weave');
  assert.equal(paths.cacheDir, '/home/example/.cache/weave');
});

test('私有目录按 0700 创建，过宽权限被修复并报告', (t) => {
  const root = temp(t);
  const created = join(root, 'fresh', 'nested');
  assert.equal(ensurePrivateDirectory(created), null);
  assert.equal(statSync(created).mode & 0o777, 0o700);

  const wide = join(root, 'wide');
  mkdirSync(wide, { mode: 0o755 });
  chmodSync(wide, 0o755);
  const issue = ensurePrivateDirectory(wide);
  assert.equal(issue?.code, 'DIR_PERMISSIONS_REPAIRED');
  assert.equal(pathIssueIsFatal(issue!), false);
  assert.equal(statSync(wide).mode & 0o777, 0o700);

  const file = join(root, 'not-a-dir');
  writeFileSync(file, 'x');
  const notDir = ensurePrivateDirectory(file);
  assert.equal(notDir?.code, 'DIR_NOT_DIRECTORY');
  assert.equal(pathIssueIsFatal(notDir!), true);
});

test('桌面私有目录集合全部建立为 0700', (t) => {
  const root = temp(t);
  const paths = resolveXdgPaths({}, join(root, 'home'));
  const issues = ensureDesktopDirectories(paths);
  assert.deepEqual(issues, []);
  for (const dir of [
    paths.configDir,
    paths.dataDir,
    paths.stateDir,
    paths.cacheDir,
    paths.logsDir,
    paths.electronDataDir,
    paths.electronCacheDir,
  ]) {
    assert.equal(statSync(dir).isDirectory(), true);
    assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
  }
});

test('desktop.json 缺失使用默认主题，有效配置被读取', (t) => {
  const root = temp(t);
  const missing = new DesktopConfigStore(join(root, 'desktop.json'));
  assert.equal(missing.ok, true);
  assert.deepEqual(missing.value, DEFAULT_DESKTOP_CONFIG);

  const file = join(root, 'desktop.json');
  writeFileSync(file, JSON.stringify({ theme: 'dark', future: true }));
  const loaded = new DesktopConfigStore(file);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.value, { theme: 'dark', accent: 'gray' });
  loaded.save({ accent: 'purple' });
  assert.deepEqual(new DesktopConfigStore(file).value, { theme: 'dark', accent: 'purple' });
  loaded.save({ theme: 'light' });
  assert.deepEqual(new DesktopConfigStore(file).value, { theme: 'light', accent: 'purple' });
});

test('损坏配置保留原件并报告，修复前拒绝覆盖', (t) => {
  const root = temp(t);
  for (const [name, content, code] of [
    ['broken.json', '{"theme":', 'CONFIG_CORRUPT'],
    ['array.json', '[]', 'CONFIG_CORRUPT'],
    ['theme.json', JSON.stringify({ theme: 'neon' }), 'CONFIG_CORRUPT'],
    ['accent.json', JSON.stringify({ accent: 'neon' }), 'CONFIG_CORRUPT'],
  ] as const) {
    const file = join(root, name);
    writeFileSync(file, content);
    const store = new DesktopConfigStore(file);
    assert.equal(store.ok, false);
    assert.equal(store.code, code);
    assert.equal(store.value.theme, 'system');
    assert.throws(() => store.save({ theme: 'light' }), /CONFIG_CORRUPT_PRESERVED/);
    assert.equal(readFileSync(file, 'utf8'), content);
  }

  const file = join(root, 'fixable.json');
  writeFileSync(file, '{oops');
  const store = new DesktopConfigStore(file);
  assert.equal(store.ok, false);
  assert.throws(() => store.save({ theme: 'dark' }), /CONFIG_CORRUPT_PRESERVED/);
  writeFileSync(file, JSON.stringify({ theme: 'light' }));
  const reloaded = store.reload();
  assert.equal(reloaded.ok, true);
  store.save({ theme: 'dark' });
  assert.equal(new DesktopConfigStore(file).value.theme, 'dark');
  assert.equal(
    readdirSync(root).some((name) => name.includes('.tmp-')),
    false,
  );
});

test('配置目录缺失时不会凭空写入文件', (t) => {
  const root = temp(t);
  const file = join(root, 'missing-dir', 'desktop.json');
  const store = new DesktopConfigStore(file);
  assert.equal(store.ok, true);
  assert.equal(existsSync(file), false);
});
