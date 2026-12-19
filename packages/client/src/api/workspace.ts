import { prefix, type RequestError } from './index';

/** 终端会话摘要；与 `@weave/terminal` 的公开摘要保持一致，不包含终端输入/输出正文。 */
export type TerminalStatus = 'running' | 'exited';
export type TerminalExit = { code: number; signal?: number; at: number };
export type TerminalHostKind = 'pty' | 'shell';
export type TerminalSummary = {
  id: string;
  projectId: string;
  title: string;
  shell: string;
  status: TerminalStatus;
  cols: number;
  rows: number;
  createdAt: number;
  host: TerminalHostKind;
  exit?: TerminalExit;
};
export type TerminalInputResult = {
  id: string;
  accepted: true;
  seq?: number;
  duplicate?: true;
};
export type TerminalResizeResult = { id: string; cols: number; rows: number };
export type TerminalCleanupFailure = {
  code: string;
  message: string;
  remaining: number[];
};
export type TerminalCloseResult = {
  id: string;
  closed: true;
  processEnded: boolean;
  cleanup?: TerminalCleanupFailure;
};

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

const base = 'projects';

function encode(value: string) {
  return encodeURIComponent(value);
}

let csrfToken: string | undefined;
let csrfPromise: Promise<string> | undefined;

async function csrf(signal?: AbortSignal): Promise<string> {
  if (csrfToken) return csrfToken;
  csrfPromise ??= fetch(prefix + 'session', {
    method: 'GET',
    credentials: 'same-origin',
    signal,
  })
    .then(async (response) => {
      if (!response.ok) throw Error('无法建立本机会话');
      const payload = (await response.json()) as { csrf?: unknown };
      if (typeof payload.csrf !== 'string' || !payload.csrf) throw Error('无法建立本机会话');
      csrfToken = payload.csrf;
      return csrfToken;
    })
    .catch((error) => {
      csrfPromise = undefined;
      throw error;
    });
  return csrfPromise;
}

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

type FetchOptions = {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 网络失败时写入错误码；终端输入用独立错误码提示“结果未确认”，不自动重发。 */
  networkCode?: string;
};

/**
 * 终端与 Git 清单使用自己的请求封装：
 * - 不自动重试非幂等写入（尤其是终端输入），送达不确定时把错误交给调用方提示；
 * - 不把终端输入/输出写入 sessionStorage 或 Idempotency-Key 存储；
 * - 错误保留稳定错误码与 HTTP 状态，供面板展示具体原因。
 */
async function call<T>(path: string, options: FetchOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (method !== 'GET') {
    headers['X-Weave-CSRF'] = await csrf(options.signal);
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? (method === 'GET' ? 15000 : 30000));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(prefix + path, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const wrapped = Error(
      options.networkCode === 'TERMINAL_INPUT_UNCERTAIN'
        ? '输入结果未确认，未自动重发；请重新连接终端后再继续输入。'
        : '无法连接本机服务，请稍后重试。',
    ) as RequestError;
    wrapped.code = options.networkCode ?? 'NETWORK_UNAVAILABLE';
    throw wrapped;
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (!response.ok) throw errorOf(payload, response.status, '请求失败');
  return payload as T;
}

const project = (projectId: string) => base + '/' + encode(projectId);
const terminalBase = (projectId: string, terminalId: string) =>
  project(projectId) + '/terminals/' + encode(terminalId);

export const workspaceApi = {
  terminalList(projectId: string, signal?: AbortSignal): Promise<{
    projectId: string;
    terminals: TerminalSummary[];
  }> {
    return call(project(projectId) + '/terminals', { signal });
  },
  terminalCreate(
    projectId: string,
    size: { cols: number; rows: number },
    signal?: AbortSignal,
  ): Promise<TerminalSummary> {
    return call(project(projectId) + '/terminals', {
      method: 'POST',
      body: { cols: size.cols, rows: size.rows },
      signal,
      networkCode: 'TERMINAL_CREATE_UNCERTAIN',
    });
  },
  terminalInput(
    projectId: string,
    terminalId: string,
    data: string,
    seq: number,
    signal?: AbortSignal,
  ): Promise<TerminalInputResult> {
    return call(terminalBase(projectId, terminalId) + '/input', {
      method: 'POST',
      body: { data, seq },
      signal,
      timeoutMs: 15000,
      networkCode: 'TERMINAL_INPUT_UNCERTAIN',
    });
  },
  terminalResize(
    projectId: string,
    terminalId: string,
    cols: number,
    rows: number,
    signal?: AbortSignal,
  ): Promise<TerminalResizeResult> {
    return call(terminalBase(projectId, terminalId) + '/resize', {
      method: 'POST',
      body: { cols, rows },
      signal,
    });
  },
  terminalClose(
    projectId: string,
    terminalId: string,
    signal?: AbortSignal,
  ): Promise<TerminalCloseResult> {
    return call(terminalBase(projectId, terminalId), { method: 'DELETE', signal });
  },
  terminalEventsUrl(projectId: string, terminalId: string, after = 0): string {
    return (
      prefix +
      project(projectId) +
      '/terminals/' +
      encode(terminalId) +
      '/events?after=' +
      encode(String(after))
    );
  },
  gitChanges(projectId: string, signal?: AbortSignal): Promise<GitChanges> {
    return call('workspaces/' + encode(projectId) + '/git/changes', { signal, timeoutMs: 20000 });
  },
};

/** 列表与终端提示使用的中文状态文案。 */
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
