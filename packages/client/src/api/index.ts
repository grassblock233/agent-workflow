import type {
  AgentDefinition,
  ProjectModule,
  Resource,
  Workflow,
  Catalog,
  NodeType,
} from '@weave/contracts';
export type DirectoryListing = {
  path: string;
  parentPath: string | null;
  directories: { name: string; path: string }[];
};
export type RequestError = Error & {
  code?: string;
  currentVersion?: number;
  status?: number;
  details?: Record<string, unknown>;
};
export const prefix = '/api/v1/';
let session: Promise<string> | undefined;
const getSession = () =>
  (session ??= fetch(prefix + 'session')
    .then(async (r) => {
      if (!r.ok) throw Error('无法建立本机会话');
      return (await r.json()).csrf as string;
    })
    .catch((e) => {
      session = undefined;
      throw e;
    }));
export async function request<T>(
  path: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
  signal?: AbortSignal,
  timeoutMs = 30000,
): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const projectStart = method === 'POST' && /^projects[/][^/]+[/]runs$/.test(path);
  // Retain only an opaque key and digest while the server result is uncertain.
  let slot = '';
  if (!projectStart && method !== 'GET' && !path.endsWith('/credential') && path !== 'providers/discover' &&
      !(path === 'providers' && body && typeof body === 'object' && 'key' in body) &&
      path !== 'workflows/validate' && !path.endsWith('/prompt-preview')) {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(JSON.stringify([method, path, payload])),
    );
    slot =
      'weave.pending.' +
      Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
  }
  const key = (slot && sessionStorage.getItem(slot)) || crypto.randomUUID();
  for (let retry = 0; ; retry++) {
    const csrf = await getSession();
    let response: Response, result;
    if (slot) sessionStorage.setItem(slot, key);
    try {
      response = await fetch(prefix + path, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Weave-CSRF': csrf, 'Idempotency-Key': key },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
        body: payload,
      });
      result = await response.json();
    } catch (e) {
      if (signal?.aborted) throw e;
      if (projectStart) throw Error('未收到启动结果，请先核对运行历史。');
      if (retry) throw slot ? Error('尚未收到命令回执。请保留原内容重试，系统将核对同一条命令。') : e;
      continue;
    }
    if (
      slot &&
      response.status < 500 &&
      result.code !== 'SESSION_REQUIRED' &&
      sessionStorage.getItem(slot) === key
    )
      sessionStorage.removeItem(slot);
    if (!retry && result.code === 'SESSION_REQUIRED') {
      session = undefined;
      continue;
    }
    if (!response.ok) {
      const conflict = response.status === 409 && result.code === 'VERSION_CONFLICT';
      const message = conflict
        ? '版本发生变化，请重新载入或另存副本。' + (result.message ?? '')
        : (result.message ?? result.code ?? '请求失败');
      // Keep machine-readable fields so callers can branch on copy or version conflicts.
      throw Object.assign(new Error(message), {
        code: result.code,
        currentVersion: result.currentVersion,
        status: response.status,
        details: result,
      }) satisfies RequestError;
    }
    return result;
  }
}
export const api = {
  async workspaceDirectories(path: string, signal: AbortSignal): Promise<DirectoryListing> {
    const data = await request<{
      entries: DirectoryListing['directories'];
      path: string;
      parent: string | null;
    }>('directories?path=' + encodeURIComponent(path), undefined, 'GET', signal);
    return { directories: data.entries, path: data.path, parentPath: data.parent };
  },
  async catalog(): Promise<Catalog> {
    const keys = ['providers', 'models', 'agent-templates', 'workspaces', 'workflows'];
    return Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await request(k)]))) as Catalog;
  },
  nodes: () => request<{ nodes: NodeType[]; operators: string[]; tools: string[] }>('node-types'),
};
export type NodeCatalog = Awaited<ReturnType<typeof api.nodes>> & {
  /** Latest merged agent definitions, used to derive Agent node ports in the editor. */
  agents?: Resource<AgentDefinition>[];
  /** All versions of project workflows, used to resolve call node ports and versions. */
  workspace?: import('@weave/contracts').Workspace;
  projectWorkflows?: Resource<Workflow>[];
  /** All versions of project modules, used to resolve module node ports and versions. */
  projectModules?: Resource<ProjectModule>[];
};
export function status(value: string) {
  return (
    (
      {
        running: '运行中',
        waiting: '等待中',
        pending: '未开始',
        completed: '已完成',
        paused: '已暂停',
        pausing: '暂停中',
        cancelling: '取消中',
        cancelled: '已取消',
        failed: '失败',
        skipped: '已跳过',
        blocked: '已阻塞',
        expanded: '已展开',
        superseded: '已替换',
      } as Record<string, string>
    )[value] ?? value
  );
}
export const toText = (value: unknown) =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2);
