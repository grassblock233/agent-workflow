import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { RevealItem } from '../shared/bridge';

export type RevealPlan =
  | { ok: true; kind: 'directory' | 'file'; path: string }
  | { ok: false; code: string };

export type HostRevealResult = { ok: true; path: string } | { ok: false; code: string };

/** Host 侧只读核对：工程真实目录，以及运行/交付项的已核对本机位置。 */
export type RevealHost = {
  project(projectId: string): Promise<HostRevealResult>;
  target(
    projectId: string,
    query: { kind: 'run'; runId: string } | { kind: 'delivery'; artifactId: string },
  ): Promise<HostRevealResult>;
};

function mapHostCode(code: string | undefined): string {
  if (code === 'REVEAL_NOT_LOCAL') return 'REVEAL_NOT_LOCAL';
  if (
    code === 'REVEAL_PATH_NOT_FOUND' ||
    code === 'ARTIFACT_NOT_FOUND' ||
    code === 'RUN_NOT_FOUND' ||
    code === 'PROJECT_NOT_FOUND'
  )
    return 'REVEAL_NOT_FOUND';
  if (code === 'HOST_UNAVAILABLE') return 'HOST_UNAVAILABLE';
  return 'REVEAL_FAILED';
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function realDirectory(path: string): string | null {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function realFile(path: string): string | null {
  try {
    const real = realpathSync(path);
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function manifestMatches(root: string, projectId: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(root, '.weave', 'project.json'), 'utf8')) as {
      id?: unknown;
    };
    return raw?.id === projectId;
  } catch {
    return false;
  }
}

/**
 * 把页面的“在文件管理器中显示”请求解析为受认可的本地位置：
 * - 只定位当前窗口登记的工程目录、日志目录，或 Host 已核对的运行/交付文件；
 * - 未知、不属于当前工程、目录越界或虚拟交付项返回稳定错误码，不交给系统打开；
 * - 虚拟交付项由页面先下载，不把仓库相对路径当本机路径。
 */
export async function resolveReveal(input: {
  item: RevealItem;
  callerProjectId?: string;
  logDirectory: string;
  host: RevealHost | undefined;
}): Promise<RevealPlan> {
  const { item, callerProjectId, logDirectory, host } = input;
  if (item.kind === 'log') {
    const real = realDirectory(logDirectory);
    return real ? { ok: true, kind: 'directory', path: real } : { ok: false, code: 'REVEAL_NOT_FOUND' };
  }
  if (!item.projectId) return { ok: false, code: 'INVALID_ARGUMENT' };
  if (!callerProjectId || callerProjectId !== item.projectId)
    return { ok: false, code: 'REVEAL_FORBIDDEN' };
  if (!host) return { ok: false, code: 'HOST_UNAVAILABLE' };

  let projectResult: HostRevealResult;
  try {
    projectResult = await host.project(item.projectId);
  } catch {
    return { ok: false, code: 'HOST_UNAVAILABLE' };
  }
  if (!projectResult.ok) return { ok: false, code: mapHostCode(projectResult.code) };
  const root = realDirectory(projectResult.path);
  if (!root || !manifestMatches(root, item.projectId))
    return { ok: false, code: 'REVEAL_NOT_FOUND' };

  if (item.kind === 'project') return { ok: true, kind: 'directory', path: root };

  let target: HostRevealResult;
  try {
    if (item.kind === 'run') {
      if (!item.runId) return { ok: false, code: 'INVALID_ARGUMENT' };
      target = await host.target(item.projectId, { kind: 'run', runId: item.runId });
    } else if (item.kind === 'delivery') {
      if (!item.artifactId) return { ok: false, code: 'INVALID_ARGUMENT' };
      target = await host.target(item.projectId, {
        kind: 'delivery',
        artifactId: item.artifactId,
      });
    } else {
      return { ok: false, code: 'INVALID_ARGUMENT' };
    }
  } catch {
    return { ok: false, code: 'HOST_UNAVAILABLE' };
  }
  if (!target.ok) return { ok: false, code: mapHostCode(target.code) };
  const file = realFile(target.path);
  // 文件必须位于已核验的工程目录内；符号链接越界或不存在都不交给系统打开。
  if (!file || !inside(root, file)) return { ok: false, code: 'REVEAL_NOT_FOUND' };
  // run 与 delivery 若返回目录也不允许：只定位已生成/确认的文件。
  if (!existsSync(file)) return { ok: false, code: 'REVEAL_NOT_FOUND' };
  return { ok: true, kind: 'file', path: file };
}
