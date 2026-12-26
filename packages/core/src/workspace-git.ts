import { readdirSync, existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { devNull } from 'node:os';
const run = promisify(execFile);
const env = Object.fromEntries(
  ['PATH', 'HOME', 'USER', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'TMP', 'TEMP', 'LANG'].map((k) => [
    k,
    process.env[k],
  ]),
);
async function gitBytes(cwd: string, ...args: string[]) {
  const { stdout } = await run(
    'git',
    [
      '--no-optional-locks',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=' + devNull,
      ...args,
    ],
    {
      cwd,
      encoding: 'buffer',
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' },
    },
  );
  return stdout;
}
async function git(cwd: string, ...args: string[]) {
  const stdout = await gitBytes(cwd, ...args);
  return stdout.toString('utf8').replace(/\r?\n$/, '');
}


/** 工程目录内的文件级 Git 变更状态。只包含清单所需字段，不含文件正文。 */
export type GitChangeStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflict'
  | 'typechange';

export type GitChange = {
  /** 工程相对路径；重命名跨界时只保留工程内一端。 */
  path: string;
  /** 重命名/复制两端都在工程内时的原路径（工程相对）。 */
  originalPath?: string;
  status: GitChangeStatus;
  /** 暂存区状态字母，无暂存变更时为空格；未跟踪为 `?`。 */
  index: string;
  /** 工作区状态字母，无工作区变更时为空格；未跟踪为 `?`。 */
  worktree: string;
};

export type GitChanges = {
  projectId: string;
  /** 已解析的工程目录（真实路径）。 */
  root: string;
  /** 所属 Git 工作树顶层目录；无仓库时为 null。 */
  repository: string | null;
  status: 'ready' | 'unborn' | 'missing';
  changes: GitChange[];
  truncated?: boolean;
};

type GitFailure = {
  code: number | string;
  stderr: string;
  message: string;
};

type RawEntry = {
  x: string;
  y: string;
  path: string;
  oldPath?: string;
};

const MAX_CHANGES = 5000;
const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const PRIORITY: Record<GitChangeStatus, number> = {
  conflict: 8,
  renamed: 7,
  deleted: 6,
  added: 5,
  untracked: 4,
  typechange: 3,
  modified: 2,
  copied: 1,
};

function gitError(code: string, status: number, detail?: string) {
  const error = new Error(detail ? code + ' ' + detail : code) as Error & {
    code: string;
    status: number;
  };
  error.code = code;
  error.status = status;
  return error;
}

function failureOf(error: unknown): GitFailure {
  const value = error as { code?: unknown; stderr?: unknown; message?: unknown };
  let stderr = '';
  if (typeof value?.stderr === 'string') stderr = value.stderr;
  else if (Buffer.isBuffer(value?.stderr)) stderr = value.stderr.toString('utf8');
  else if (value?.stderr instanceof Uint8Array)
    stderr = Buffer.from(value.stderr).toString('utf8');
  return {
    code:
      typeof value?.code === 'number' || typeof value?.code === 'string' ? value.code : 0,
    stderr,
    message: typeof value?.message === 'string' ? value.message : String(error),
  };
}

function notRepository(failure: GitFailure): boolean {
  return /not a git repository/i.test(failure.stderr);
}

/**
 * 判断工程目录或其任一上级目录是否含有 `.git` 标记。`rev-parse` 在仓库损坏或无法读取时
 * 也会报 “not a git repository”；此时按不可用报告，不伪装成“没有仓库”。
 */
function hasGitMarker(directory: string): boolean {
  let current = directory;
  for (;;) {
    const marker = join(current, '.git');
    if (existsSync(marker)) {
      if (current === directory) return true;
      try {
        if (!statSync(marker).isDirectory() || readdirSync(marker).length) return true;
      } catch { return true; }
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function failedGit(failure: GitFailure, code: string): Error {
  if (failure.code === 'ENOENT')
    return gitError('GIT_UNAVAILABLE', 503, '未找到 git 可执行文件');
  const detail = failure.stderr.trim() || failure.message;
  return gitError(code, code === 'GIT_UNAVAILABLE' ? 503 : 500, detail.slice(0, 400));
}

/** 解析 `git status --porcelain=v1 -z`；路径以 NUL 分隔，重命名第二项为原路径。 */
function parsePorcelainZ(buffer: Buffer): RawEntry[] {
  const parts = buffer.toString('utf8').split('\0');
  const entries: RawEntry[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!part) continue;
    if (part.length < 4 || part[2] !== ' ')
      throw gitError('GIT_CHANGES_FAILED', 500, '无法解析 Git 状态输出');
    const x = part[0]!;
    const y = part[1]!;
    const path = part.slice(3);
    let oldPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      oldPath = parts[i + 1];
      if (oldPath === undefined || oldPath === '')
        throw gitError('GIT_CHANGES_FAILED', 500, 'Git 重命名条目缺少原路径');
      i += 1;
    }
    entries.push({ x, y, path, ...(oldPath !== undefined ? { oldPath } : {}) });
  }
  return entries;
}

function statusFromCodes(x: string, y: string): GitChangeStatus {
  if (x === 'U' || y === 'U') return 'conflict';
  if (x === 'D' || y === 'D') return 'deleted';
  if (x === 'A' || y === 'A') return 'added';
  if (x === 'T' || y === 'T') return 'typechange';
  return 'modified';
}

function shiftRename(code: string, replacement: 'A' | 'D'): string {
  return code === 'R' || code === 'C' ? replacement : code;
}

function scopeOf(repository: string, project: string): string {
  const value = relative(repository, project);
  if (value === '') return '';
  if (isAbsolute(value) || value === '..' || value.startsWith('..' + sep))
    throw gitError('PROJECT_DIRECTORY_INVALID', 400, '工程目录不在所属 Git 工作树内');
  return value.split(sep).join('/');
}

/**
 * 读取工程目录内的 Git 变更清单。范围以工程目录为界，按完整路径组件过滤（`app/` 不匹配
 * `app-old/`），重命名分别核对两端；只返回工程相对路径，不返回仓库其他目录的条目。
 */
export async function projectGitChanges(projectId: string, projectDirectory: string): Promise<GitChanges> {
  let project: string;
  try {
    project = realpathSync(projectDirectory);
  } catch {
    throw gitError('PROJECT_DIRECTORY_INVALID', 404, '工程目录不可用');
  }
  let directory = false;
  try {
    directory = statSync(project).isDirectory();
  } catch {
    directory = false;
  }
  if (!directory) throw gitError('PROJECT_DIRECTORY_INVALID', 404, '工程目录不可用');

  let top: string | null = null;
  try {
    const value = await git(project, 'rev-parse', '--show-toplevel');
    top = value.trim() || null;
  } catch (error) {
    const failure = failureOf(error);
    if (notRepository(failure)) {
      if (hasGitMarker(project))
        throw gitError('REPOSITORY_UNAVAILABLE', 503, '无法读取 Git 仓库');
      return {
        projectId,
        root: project,
        repository: null,
        status: 'missing',
        changes: [],
      };
    }
    throw failedGit(failure, 'GIT_CHANGES_FAILED');
  }
  if (!top) throw gitError('REPOSITORY_UNAVAILABLE', 503, '无法读取 Git 仓库');

  let repository: string;
  try {
    repository = realpathSync(top);
  } catch {
    throw gitError('REPOSITORY_UNAVAILABLE', 503, 'Git 仓库目录不可用');
  }
  const scope = scopeOf(repository, project);
  const inScope = (path: string): boolean =>
    scope === '' ? path.length > 0 : path.startsWith(scope + '/');
  const projectPath = (path: string): string =>
    scope === '' ? path : path.slice(scope.length + 1);

  let unborn = false;
  try {
    await git(repository, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
  } catch (error) {
    const failure = failureOf(error);
    // 无首次提交时 rev-parse 以 1 退出且无 stderr；其他失败按读取失败处理。
    if (failure.code === 1) unborn = true;
    else throw failedGit(failure, 'GIT_CHANGES_FAILED');
  }

  let raw: Buffer;
  try {
    raw = await gitBytes(
      repository,
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
      '--ignore-submodules=none',
      '-z',
    );
  } catch (error) {
    const failure = failureOf(error);
    if (failure.code === 'ENOENT') throw failedGit(failure, 'GIT_UNAVAILABLE');
    throw failedGit(failure, 'GIT_CHANGES_FAILED');
  }

  const merged = new Map<string, GitChange>();
  const add = (entry: GitChange) => {
    const existing = merged.get(entry.path);
    if (!existing) {
      merged.set(entry.path, entry);
      return;
    }
    const status =
      PRIORITY[entry.status] > PRIORITY[existing.status] ? entry.status : existing.status;
    const next: GitChange = {
      path: existing.path,
      status,
      index: existing.index !== ' ' ? existing.index : entry.index,
      worktree: existing.worktree !== ' ' ? existing.worktree : entry.worktree,
    };
    const originalPath = existing.originalPath ?? entry.originalPath;
    if (originalPath !== undefined) next.originalPath = originalPath;
    merged.set(entry.path, next);
  };

  for (const rawEntry of parsePorcelainZ(raw)) {
    const { x, y, path, oldPath } = rawEntry;
    const xy = x + y;
    const rename = x === 'R' || x === 'C' || y === 'R' || y === 'C';
    const renamed = x === 'R' || y === 'R';
    if (xy === '??') {
      if (!inScope(path)) continue;
      const target = projectPath(path);
      add({ path: target, status: 'untracked', index: x, worktree: y });
      continue;
    }
    if (rename && oldPath !== undefined) {
      const newInScope = inScope(path);
      const oldInScope = inScope(oldPath);
      const newPath = newInScope ? projectPath(path) : undefined;
      const originalPath = oldInScope ? projectPath(oldPath) : undefined;
      const newVisible = newPath !== undefined;
      const oldVisible = originalPath !== undefined;
      if (newVisible && oldVisible) {
        add({
          path: newPath,
          originalPath,
          status: renamed ? 'renamed' : 'copied',
          index: x,
          worktree: y,
        });
        continue;
      }
      if (newVisible) {
        // 从工程外移入：只报告工程内新增路径，原路径留在工程外不返回。
        add({
          path: newPath,
          status: 'added',
          index: shiftRename(x, 'A'),
          worktree: shiftRename(y, 'A'),
        });
        continue;
      }
      if (oldVisible) {
        // 移出工程：只报告工程内删除路径，不泄露新路径。
        add({
          path: originalPath,
          status: 'deleted',
          index: shiftRename(x, 'D'),
          worktree: shiftRename(y, 'D'),
        });
      }
      continue;
    }
    if (!inScope(path)) continue;
    const target = projectPath(path);
    if (UNMERGED.has(xy)) {
      add({ path: target, status: 'conflict', index: x, worktree: y });
      continue;
    }
    add({
      path: target,
      status: statusFromCodes(x, y),
      index: x,
      worktree: y,
    });
  }

  const changes = [...merged.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const truncated = changes.length > MAX_CHANGES;
  return {
    projectId,
    root: project,
    repository,
    status: unborn ? 'unborn' : 'ready',
    changes: truncated ? changes.slice(0, MAX_CHANGES) : changes,
    ...(truncated ? { truncated: true } : {}),
  };
}
