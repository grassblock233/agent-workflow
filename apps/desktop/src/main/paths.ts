import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import type { HostPaths } from '../shared/control';

/** 应用私有目录名，与 Web 的 data/、logs/ 用途分开。 */
export const APP_DIRECTORY = 'weave';

type DesktopRoots = {
  configHome: string;
  dataHome: string;
  stateHome: string;
  cacheHome: string;
  configDir: string;
  dataDir: string;
  stateDir: string;
  cacheDir: string;
};

export type DesktopPaths = DesktopRoots & {
  logsDir: string;
  databaseFile: string;
  worktreesDir: string;
  desktopConfigFile: string;
  electronDataDir: string;
  electronCacheDir: string;
};

export type PathIssue = {
  code:
    | 'DIR_CREATE_FAILED'
    | 'DIR_NOT_DIRECTORY'
    | 'DIR_PERMISSIONS_FAILED'
    | 'DIR_PERMISSIONS_REPAIRED';
  path: string;
};

function absoluteOrNull(value: string | undefined): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return null;
  return isAbsolute(value) ? resolve(value) : null;
}

/**
 * XDG 变量只接受绝对路径；未设置、空值或相对路径逐项回退默认目录。
 * 返回的根路径已经规范化为绝对路径，工作目录不参与解析。
 */
export function resolveXdgPaths(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  home: string = homedir(),
): DesktopPaths {
  const baseHome = absoluteOrNull(home) ?? resolve(homedir());
  const configHome = absoluteOrNull(env.XDG_CONFIG_HOME) ?? join(baseHome, '.config');
  const dataHome = absoluteOrNull(env.XDG_DATA_HOME) ?? join(baseHome, '.local', 'share');
  const stateHome = absoluteOrNull(env.XDG_STATE_HOME) ?? join(baseHome, '.local', 'state');
  const cacheHome = absoluteOrNull(env.XDG_CACHE_HOME) ?? join(baseHome, '.cache');
  const configDir = join(configHome, APP_DIRECTORY);
  const dataDir = join(dataHome, APP_DIRECTORY);
  const stateDir = join(stateHome, APP_DIRECTORY);
  const cacheDir = join(cacheHome, APP_DIRECTORY);
  return completePaths(
    { configHome, dataHome, stateHome, cacheHome, configDir, dataDir, stateDir, cacheDir },
    join,
  );
}

export function resolveDesktopPaths(
  env: NodeJS.ProcessEnv,
  home = homedir(),
  platform = process.platform,
): DesktopPaths {
  if (platform !== 'win32' || env.WEAVE_DESKTOP_DEV === '1') return resolveXdgPaths(env, home);
  // 盘符相对路径和仅以反斜杠开头的路径均依赖工作目录或当前盘符。
  const root = (value: string | undefined, fallback: string) =>
    value && !value.includes('\0') && win32.isAbsolute(value) && win32.parse(value).root.length > 1
      ? win32.normalize(value)
      : win32.join(home, 'AppData', fallback);
  const configHome = root(env.APPDATA, 'Roaming');
  const local = win32.join(root(env.LOCALAPPDATA, 'Local'), APP_DIRECTORY);
  return completePaths(
    {
      configHome,
      dataHome: local,
      stateHome: local,
      cacheHome: local,
      configDir: win32.join(configHome, APP_DIRECTORY),
      dataDir: win32.join(local, 'data'),
      stateDir: win32.join(local, 'state'),
      cacheDir: win32.join(local, 'cache'),
    },
    win32.join,
  );
}

function completePaths(roots: DesktopRoots, join: typeof win32.join): DesktopPaths {
  const { configDir, dataDir, stateDir, cacheDir } = roots;
  return {
    ...roots,
    logsDir: join(stateDir, 'logs'),
    databaseFile: join(dataDir, 'workflows.sqlite'),
    worktreesDir: join(stateDir, 'worktrees'),
    desktopConfigFile: join(configDir, 'desktop.json'),
    electronDataDir: join(dataDir, 'electron'),
    electronCacheDir: join(cacheDir, 'electron'),
  };
}

export function hostPathsFor(paths: DesktopPaths, templatesDir: string): HostPaths {
  return {
    config: paths.configDir,
    data: paths.dataDir,
    state: paths.stateDir,
    cache: paths.cacheDir,
    logs: paths.logsDir,
    worktrees: paths.worktreesDir,
    templates: templatesDir,
    database: paths.databaseFile,
  };
}

/**
 * Windows 继承用户目录 ACL，Linux 创建应用私有目录并收紧到 0700。已有目录权限过宽时尝试修复并返回可记录的提示；
 * 真正的创建或权限失败由调用方按启动故障处理。
 */
export function ensurePrivateDirectory(dir: string): PathIssue | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = statSync(dir);
    if (!stat.isDirectory()) return { code: 'DIR_NOT_DIRECTORY', path: dir };
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        return { code: 'DIR_PERMISSIONS_FAILED', path: dir };
      }
      return { code: 'DIR_PERMISSIONS_REPAIRED', path: dir };
    }
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EEXIST' || code === 'ENOTDIR'
      ? { code: 'DIR_NOT_DIRECTORY', path: dir }
      : { code: 'DIR_CREATE_FAILED', path: dir };
  }
}

export function ensurePrivateDirectories(dirs: readonly string[]): PathIssue[] {
  const issues: PathIssue[] = [];
  for (const dir of dirs) {
    const issue = ensurePrivateDirectory(dir);
    if (issue) issues.push(issue);
  }
  return issues;
}

export function ensureDesktopDirectories(paths: DesktopPaths): PathIssue[] {
  return ensurePrivateDirectories([
    paths.configDir,
    paths.dataDir,
    paths.stateDir,
    paths.cacheDir,
    paths.logsDir,
    paths.electronDataDir,
    paths.electronCacheDir,
  ]);
}

export function pathIssueIsFatal(issue: PathIssue): boolean {
  return issue.code !== 'DIR_PERMISSIONS_REPAIRED';
}
