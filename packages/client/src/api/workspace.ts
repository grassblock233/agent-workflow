import { prefix, type RequestError } from './index';

/** 工程目录内的 Git 变更项；`path` 与 `originalPath` 均为工程相对路径。 */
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
  path: string;
  originalPath?: string;
  status: GitChangeStatus;
  index: string;
  worktree: string;
};
export type GitChanges = {
  projectId: string;
  root: string;
  repository: string | null;
  status: 'ready' | 'unborn' | 'missing';
  changes: GitChange[];
  truncated?: boolean;
};

function errorOf(payload: unknown, status: number, fallback: string): RequestError {
  const value = (payload ?? {}) as { code?: unknown; message?: unknown; currentVersion?: unknown };
  const message =
    typeof value.message === 'string' && value.message
      ? value.message
      : typeof value.code === 'string' && value.code
        ? value.code
        : fallback;
  return Object.assign(new Error(message), {
    code: typeof value.code === 'string' ? value.code : undefined,
    currentVersion: typeof value.currentVersion === 'number' ? value.currentVersion : undefined,
    status,
  }) satisfies RequestError;
}

export const workspaceApi = {
  async gitChanges(projectId: string, signal?: AbortSignal): Promise<GitChanges> {
    const timeout = AbortSignal.timeout(20000);
    let response: Response;
    try {
      response = await fetch(prefix + 'workspaces/' + encodeURIComponent(projectId) + '/git/changes', {
        credentials: 'same-origin',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw Object.assign(new Error('无法连接本机服务，请稍后重试。'), { code: 'NETWORK_UNAVAILABLE' });
    }
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw errorOf(payload, response.status, '请求失败');
    return payload as GitChanges;
  },
};

/** Git 变更状态的中文文案。 */
export const GIT_CODE_LABELS: Record<string, string> = {
  M: '已修改',
  A: '已新增',
  D: '已删除',
  R: '已重命名',
  C: '已复制',
  '?': '未跟踪',
  U: '冲突',
  T: '类型变更',
};

export function gitCodeLabel(code: string): string {
  return GIT_CODE_LABELS[code] ?? code;
}

const GIT_STATUS_LABELS: Record<GitChangeStatus, string> = {
  modified: '已修改',
  added: '已新增',
  deleted: '已删除',
  renamed: '已重命名',
  copied: '已复制',
  untracked: '未跟踪',
  conflict: '冲突',
  typechange: '类型变更',
};

export function gitStatusLabel(status: GitChangeStatus): string {
  return GIT_STATUS_LABELS[status] ?? status;
}

/** 列表左侧的简短标识；冲突与未跟踪使用约定符号，其余按主导状态取字母。 */
export function gitMarker(change: GitChange): string {
  switch (change.status) {
    case 'conflict':
      return 'U';
    case 'untracked':
      return '?';
    case 'renamed':
      return 'R';
    case 'copied':
      return 'C';
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
    case 'typechange':
      return 'T';
    default:
      return 'M';
  }
}

/**
 * 同一路径同时存在暂存与未暂存修改时保留两种状态提示；
 * 返回去重后按“暂存”“未暂存”顺序排列的状态字母。
 */
export function gitCodes(change: GitChange): { staged: string; unstaged: string; conflict: boolean } {
  const conflict =
    change.status === 'conflict' ||
    change.index === 'U' ||
    change.worktree === 'U' ||
    ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(change.index + change.worktree);
  const staged = change.index && change.index !== ' ' ? change.index : '';
  const unstaged = change.worktree && change.worktree !== ' ' ? change.worktree : '';
  return { staged, unstaged, conflict };
}
