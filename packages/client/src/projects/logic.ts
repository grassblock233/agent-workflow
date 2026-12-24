import type {
  Catalog,
  MissingDependency,
  ModelResource,
  ProjectInfo,
  ProjectTemplateSummary,
  RecentProject,
  Resource,
  Summary,
  Workflow,
} from '@weave/contracts';

export function mergeProjectCatalog(base: Catalog, project: ProjectInfo): Catalog {
  const agents = project.agents;
  const agentIds = new Set(agents.map((row) => row.id));
  const workflows = project.workflows;
  const workflowIds = new Set(workflows.map((row) => row.id));
  return {
    ...base,
    'agent-templates': [...agents, ...base['agent-templates'].filter((row) => !agentIds.has(row.id))],
    workflows: [...workflows, ...base.workflows.filter((row) => !workflowIds.has(row.id))],
  };
}

export type ProjectView = 'workflow' | 'models' | 'agents' | 'tools' | 'modules' | 'templates' | 'runs' | 'settings';

export type ProjectPageView = Exclude<ProjectView, 'workflow'>;

export type ProjectRoute =
  | { screen: 'welcome' }
  | { screen: 'project'; projectId: string; workflowId?: string; view: ProjectView; runId?: string };

export type ProjectErrorContext = 'create' | 'open' | 'recent' | 'save' | 'library' | 'move';

export type DirectoryRow = { name: string; path: string };

function decode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseHash(hash: string): ProjectRoute {
  const raw = (hash.startsWith('#') ? hash.slice(1) : hash).replace(/^\/+/, '');
  if (!raw || raw === 'welcome') return { screen: 'welcome' };
  const parts = raw.split('/');
  if (parts[0] !== 'project' || !parts[1]) return { screen: 'welcome' };
  const projectId = decode(parts[1]);
  // `#project/:id/run/:runId` remains a deep link: the workbench resolves it to the workflow's
  // active canvas or a read-only snapshot instead of rendering a separate run page.
  if (parts[2] === 'run' && parts[3])
    return { screen: 'project', projectId, view: 'runs', runId: decode(parts[3]) };
  if (parts[2] === 'workflow' && parts[3])
    return { screen: 'project', projectId, workflowId: decode(parts[3]), view: 'workflow' };
  if (
    parts[2] === 'models' ||
    parts[2] === 'agents' ||
    parts[2] === 'tools' ||
    parts[2] === 'templates' ||
    parts[2] === 'modules' ||
    parts[2] === 'runs' ||
    parts[2] === 'settings'
  )
    return { screen: 'project', projectId, view: parts[2] };
  return { screen: 'project', projectId, view: 'workflow' };
}

export function projectHash(projectId: string, workflowId?: string) {
  const base = 'project/' + encodeURIComponent(projectId);
  return workflowId ? base + '/workflow/' + encodeURIComponent(workflowId) : base;
}

export function projectPageHash(projectId: string, view: ProjectPageView) {
  return 'project/' + encodeURIComponent(projectId) + '/' + view;
}

export function projectRunHash(projectId: string, runId: string) {
  return 'project/' + encodeURIComponent(projectId) + '/run/' + encodeURIComponent(runId);
}

export function restoreWorkflowTabs(project: ProjectInfo, raw: string | null) {
  const available = new Set(project.workflows.map((workflow) => workflow.id));
  let saved: unknown;
  try {
    saved = JSON.parse(raw ?? 'null');
  } catch {
    saved = null;
  }
  // Older versions stored just the ordered IDs after a drag.
  const record = saved && typeof saved === 'object' ? saved : {};
  const ids = 'tabs' in record ? record.tabs : record;
  const active = 'active' in record ? record.active : undefined;
  const tabs = Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === 'string' && available.delete(id))
    : [];
  return { tabs, active: typeof active === 'string' && tabs.includes(active) ? active : tabs[0] };
}

export function pickWorkflow(project: ProjectInfo, workflowId?: string): Resource<Workflow> | undefined {
  return project.workflows.find((w) => w.id === workflowId) ?? project.workflows[0];
}

export function sortRecent(records: RecentProject[]): RecentProject[] {
  return [...records].sort((a, b) => {
    const left = Date.parse(a.lastOpenedAt);
    const right = Date.parse(b.lastOpenedAt);
    return (Number.isNaN(right) ? 0 : right) - (Number.isNaN(left) ? 0 : left);
  });
}

const activeRunStatuses = new Set(['running', 'waiting', 'pausing', 'paused', 'cancelling']);

/** 是否仍有后台任务持有工程引用或待处理交互。 */
export function isActiveRun(run: Pick<Summary, 'status' | 'pending'>): boolean {
  return run.pending > 0 || activeRunStatuses.has(run.status);
}

export type BackgroundRunGroup = { projectId: string; name: string; runs: Summary[] };

/** 欢迎页后台任务入口：按工程聚合仍在运行的根运行，名称优先取最近记录。 */
export function groupBackgroundRuns(
  runs: Summary[],
  recent: RecentProject[],
): BackgroundRunGroup[] {
  const names = new Map(recent.map((record) => [record.projectId, record.name]));
  const groups = new Map<string, Summary[]>();
  for (const run of runs) {
    if (!isActiveRun(run)) continue;
    const list = groups.get(run.workspaceId) ?? [];
    list.push(run);
    groups.set(run.workspaceId, list);
  }
  return [...groups]
    .map(([projectId, list]) => ({
      projectId,
      name: names.get(projectId) ?? projectId,
      runs: [...list].sort(
        (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
      ),
    }))
    .sort((left, right) => {
      const leftTime = Math.max(...left.runs.map((run) => Date.parse(run.updatedAt) || 0));
      const rightTime = Math.max(...right.runs.map((run) => Date.parse(run.updatedAt) || 0));
      return rightTime - leftTime;
    });
}

export function filterDirectories(
  directories: DirectoryRow[],
  filter: string,
  includeHidden: boolean,
): DirectoryRow[] {
  const query = filter.trim().normalize('NFC').toLowerCase();
  return directories.filter(
    ({ name }) => (includeHidden || !name.startsWith('.')) && name.normalize('NFC').toLowerCase().includes(query),
  );
}

export type Crumb = { label: string; path: string };

export function breadcrumbs(path: string): Crumb[] {
  if (!path) return [];
  const share = /^(\\\\(?![?.]\\)[^\\]+\\[^\\]+)(?:\\(.*))?$/.exec(path);
  if (share) {
    let current = share[1];
    const crumbs = [{ label: current, path: current }];
    for (const label of (share[2] ?? '').split('\\').filter(Boolean)) {
      current += '\\' + label;
      crumbs.push({ label, path: current });
    }
    return crumbs;
  }
  const windows = /^([A-Za-z]:)([\\/])(.*)$/.exec(path);
  if (windows) {
    const separator = windows[2];
    const root = windows[1] + separator;
    const crumbs: Crumb[] = [{ label: windows[1], path: root }];
    let current = root;
    for (const part of windows[3].split(/[\\/]+/).filter(Boolean)) {
      current = current.endsWith(separator) ? current + part : current + separator + part;
      crumbs.push({ label: part, path: current });
    }
    return crumbs;
  }
  if (path.startsWith('/')) {
    const crumbs: Crumb[] = [{ label: '/', path: '/' }];
    let current = '';
    for (const part of path.split('/').filter(Boolean)) {
      current += '/' + part;
      crumbs.push({ label: part, path: current });
    }
    return crumbs;
  }
  return [{ label: path, path }];
}

const pad = (value: number) => String(value).padStart(2, '0');

export function formatOpenedAt(value: string, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const diff = now.getTime() - date.getTime();
  if (diff >= 0 && diff < 60_000) return '刚刚';
  if (diff >= 0 && diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, now)) return '今天 ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(date, yesterday)) return '昨天 ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  );
}

export function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  );
}

const missingKindText: Record<string, string> = {
  model: '模型',
  credential: '凭据',
  agent: '角色',
  module: '模块',
  tool: '工具',
  git: 'Git',
  file: '文件',
  skill: '技能',
  mcp: 'MCP 服务',
  mcpTool: 'MCP 工具',
};

export function missingKindLabel(kind: string): string {
  return missingKindText[kind] ?? kind;
}

const missingReasonText: Record<string, string> = {
  MISSING_CREDENTIAL: '供应商缺少凭据',
  MODEL_NOT_FOUND: '模型不存在',
  MODEL_TOOLS_UNSUPPORTED: '模型不支持工具调用',
  PROVIDER_NOT_FOUND: '模型引用的供应商不存在',
  AGENT_NOT_FOUND: '找不到角色',
  AGENT_VERSION_MISSING: '找不到角色',
  MODULE_NOT_FOUND: '找不到模块',
  TOOL_NOT_FOUND: '模型或工具不满足要求',
  GIT_NOT_FOUND: '未找到可用的 Git 仓库',
  FILE_NOT_FOUND: '找不到引用的文件',
};

export function missingDependencyText(dependency: MissingDependency): string {
  const code = /^[A-Z][A-Z0-9_]{2,}/.exec(dependency.reason)?.[0] ?? '';
  const prefix = missingReasonText[code] ?? '依赖缺失';
  const detail = cleanErrorMessage(dependency.reason);
  return detail ? `${prefix}（${detail}）` : prefix;
}

export function templateSourceLabel(
  templateId: string | undefined,
  templates: ProjectTemplateSummary[] | undefined,
): string | undefined {
  if (!templateId) return undefined;
  return templates?.find((t) => t.id === templateId)?.name ?? (templates ? templateId : undefined);
}

export function modelOptionLabel(resource: Resource<ModelResource>): string {
  const name = resource.value.name?.trim();
  return name && name !== resource.id ? `${name}（${resource.id}）` : resource.id;
}

const prerequisiteText: Record<string, string> = {
  model: '可用的本机模型',
  credential: '供应商凭据',
  git: 'Git 仓库与提交权限',
  agent: '角色定义',
  module: '可用模块',
  tool: '工具授权',
  file: '工作区文件',
};

export function prerequisiteLabel(value: string): string {
  return prerequisiteText[value] ?? value;
}

export function nextWorkflowName(names: string[]): string {
  const base = '新工作流';
  if (!names.includes(base)) return base;
  for (let index = 2; ; index++) {
    const candidate = base + ' ' + index;
    if (!names.includes(candidate)) return candidate;
  }
}

export function createProjectProblem(draft: { name: string; path: string }): string | undefined {
  if (!draft.name.trim()) return '请输入工程名称。';
  if (!draft.path.trim()) return '请选择工程目录。';
  return undefined;
}

export function workflowNameProblem(name: string): string | undefined {
  return name.trim() ? undefined : '请输入工作流名称。';
}

const projectErrorFallback: Record<ProjectErrorContext, string> = {
  create: '无法创建工程，请重试。',
  open: '无法打开工程，请重试。',
  recent: '无法打开工程，请重试。',
  save: '保存失败，请重试。',
  library: '操作失败，请重试。',
  move: '迁移工程失败，请重试。',
};

const projectErrorText: Record<string, string> = {
  PROJECT_COPY_DETECTED: '这个工程目录是已有工程的副本，原工程已在本机打开过。',
  PROJECT_EXISTS: '该目录已有一个 Weave 工程，请直接打开它，或换一个空目录。',
  PROJECT_FORMAT_UNKNOWN: '该目录中的数据无法识别为 Weave 工程。',
  DIRECTORY_NOT_WRITABLE: '目录不可写，请选择有写入权限的目录。',
  INVALID_DIRECTORY: '目录不存在或无法访问，请重新选择目录。',
  MODEL_NOT_FOUND: '所选模型不存在，请重新选择模型或改用默认模型。',
  PROJECT_NOT_FOUND: '工程不存在，可能已被移动或删除。',
  PROJECT_PATH_OCCUPIED: '目标目录已被其他工程占用，请换一个目录。',
  PROJECT_BUSY: '工程已被其他窗口、进程或桌面端占用，请先关闭另一方后再试。',
  PROJECT_LEASE_INVALID: '当前页面的工程会话句柄已失效，请重新取得工程锁。',
  PROJECT_LEASE_EXPIRED: '当前页面的工程会话已过期，请重新取得工程锁后再保存。',
  PROJECT_LEASE_MISSING: '当前页面没有持有该工程的编辑引用，无法写入。',
  PROJECT_LOCK_UNAVAILABLE: '无法确认工程目录的跨进程互斥能力，已拒绝写入；请安装 util-linux flock 或更换受支持的目录。',
  PROJECT_LOCK_PERMISSION: '没有打开或锁定工程目录的权限，请修复目录权限后重试。',
  PROJECT_PATH_CHANGED: '工程目录已被移动、替换或无法访问，请重新打开。',
  PROJECT_IDENTITY_MISMATCH: '工程目录的清单与当前工程身份不一致，请重新打开并核对目录。',
  PROJECT_VERIFY_FAILED: '无法核对工程目录与清单身份，请重新打开工程或检查目录。',
  PROJECT_ALREADY_OPEN: '该工程已在另一个目录的窗口中打开；请先关闭原窗口，或另存为独立工程。',
  DIRECTORY_ALREADY_OPEN: '这个目录已在另一个工程窗口中打开，已为你聚焦该窗口。',
  HOST_UNAVAILABLE: '桌面服务暂时不可用，请稍后重试。',
  WINDOW_LOAD_FAILED: '工程窗口加载失败，请重试。',
  QUIT_IN_PROGRESS: '应用正在退出，暂时无法打开新窗口。',
  ACTIVATION_FAILED: '无法打开工程窗口，请稍后重试。',
  WINDOW_CLOSE_FAILED: '工程窗口未能关闭，请稍后重试。',
  INVALID_WINDOW: '当前窗口不能执行该操作。',
  WINDOW_NOT_FOUND: '窗口已不存在，请重试。',
  PROJECT_NOT_REGISTERED: '工程尚未在桌面登记，请重新打开。',
  PROJECT_RECOVERY_PENDING: '工程被其他进程占用或目录不可用，恢复任务已保留，解除后请重试。',
  RUN_ACTIVE: '还有运行中的任务，暂时无法完成该操作。',
  VERSION_CONFLICT: '版本已发生变化，请重新载入或另存副本。',
  PROVIDER_ID_EXISTS: '提供商 ID 已存在。请更换 ID，或取消创建后编辑已有提供商。',
  IDEMPOTENCY_CONFLICT: '上次命令的回执不一致，请重试。',
  INVALID_NAME: '工程名称无效，请填写名称后重试。',
  TEMPLATE_NOT_FOUND: '所选模板不存在，请刷新模板列表后重试。',
  INVALID_TEMPLATE: '所选模板无效，请重新选择模板。',
  AGENT_EXISTS: '工程里已有相同 ID 的角色，请修改目标 ID 或名称后重试。',
  NAME_CONFLICT: '已有同名角色，请修改名称或目标 ID 后重试。',
  GLOBAL_EXISTS: '全局已存在同 ID 的角色，可修改全局 ID/名称另存副本，或确认覆盖后重试。',
  AGENT_REFERENCED: '该角色仍被工作流引用，请先选择替换角色或取消。',
  INVALID_REPLACEMENT: '替换角色无效，请选择另一个角色后重试。',
  BUILTIN_READ_ONLY: '内置资源只读，请先复制到工程或另存为副本。',
  CREDENTIAL_IN_RESOURCE: '资源中不能包含凭据，请移除后再保存。',
  INVALID_AGENT_TEMPLATE: '角色定义无效，请检查名称和系统提示词。',
  INVALID_TEXT: '文本内容不能为空。',
  INVALID_SCOPE: '作用范围无效，请重新选择。',
  INVALID_RESOURCE: '资源内容无效，请检查后重试。',
  INVALID_MODEL: '模型配置无效，请检查模型 ID、窗口和输出上限。',
  INVALID_CREDENTIAL: '凭据无效，请重新输入。',
  COPY_VERIFY_FAILED: '目标目录复制校验失败，未完成迁移。请重试或选择其他目录。',
  RESOURCE_NOT_FOUND: '资源不存在，可能已被删除。',
  ENDPOINT_NOT_FOUND: '本机服务尚未提供该接口，请更新服务后重试。',
  MISSING_CREDENTIAL: '供应商缺少凭据，请在设置的模型配置中填写 API 密钥。',
  PROVIDER_NOT_FOUND: '模型引用的供应商不存在，请在设置的模型配置中修复。',
  RUN_NOT_FOUND: '运行记录不存在，可能已被删除。',
  INVALID_HANDOFF: '交接配置无效，请检查模板或工作流。',
  INVALID_WORKFLOW: '工作流定义无效，请检查名称等必填项。',
  INVALID_LAYOUT: '工作流布局无效，请调整节点位置后保存。',
  WORKFLOW_RECURSION: '工作流或模块调用形成了递归环，请检查调用路径。',
  INVALID_MODULE_FIELD: '模块包含不支持的配置字段，请刷新后重试。',
  INVALID_MODULE_GRAPH: '模块图无效：需要恰好一个开始节点、至少一个结束节点，并保持公开端口一致。',
  INVALID_CALL_FIELD: '工作流调用节点包含不支持的配置字段，请重新选择目标工作流。',
  INVALID_CONSTANTS: '节点常量格式无效，请检查固定值。',
};

export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) return code;
  const message = error instanceof Error ? error.message : '';
  const match = /^([A-Z][A-Z0-9_]{2,})(?=\s|:|$)/.exec(message);
  return match?.[1];
}

export function cleanErrorMessage(message: string): string {
  return message.replace(/^[A-Z][A-Z0-9_]{2,}(?:\s*:\s*|\s+|$)/, '').trim();
}

export function copyConflictPath(error: unknown): string | undefined {
  const details = ((error as { details?: Record<string, unknown> } | null)?.details ?? {}) as Record<
    string,
    unknown
  >;
  for (const key of ['existingPath', 'oldPath', 'sourcePath', 'projectPath', 'path']) {
    const value = details[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  const message = error instanceof Error ? error.message : '';
  const stripped = message.replace(/^PROJECT_COPY_DETECTED\s*:?\s*/i, '').trim();
  return stripped && stripped !== message ? stripped : undefined;
}

export function copyConflictMessage(error: unknown): string {
  const path = copyConflictPath(error);
  return path
    ? `这个目录是从 ${path} 复制来的工程副本。原工程已在本机打开过，不能同时以相同的工程 ID 打开。`
    : '这个工程目录是已有工程的副本，原工程已在本机打开过。';
}

export function describeProjectError(error: unknown, context: ProjectErrorContext): string {
  const code = errorCode(error);
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (code === 'PROJECT_FORMAT_UNKNOWN' && (context === 'open' || context === 'recent'))
    return '这个目录里没有找到可打开的 Weave 工程，请选择包含 .weave/project.json 的目录。';
  if (code === 'PROJECT_FORMAT_UNKNOWN' && context === 'create')
    return '该目录中的 .weave 数据格式无法识别，请选择空目录或其他目录。';
  if (code === 'WORKFLOW_RECURSION') {
    const detail = cleanErrorMessage(raw);
    if (detail) return '工作流或模块调用形成了递归环：' + detail;
  }
  if (code && projectErrorText[code]) return projectErrorText[code];
  if (/failed to fetch|networkerror|load failed|fetch failed/i.test(raw))
    return '无法连接本机服务，请确认服务正在运行后重试。';
  const detail = cleanErrorMessage(raw);
  if (detail) return detail;
  if (raw && raw !== code && !/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) return raw;
  return code ? `${projectErrorFallback[context]}（${code}）` : projectErrorFallback[context];
}

export function recoveryPendingMessage(entry: { code: string; message: string }): string {
  if (projectErrorText[entry.code]) return projectErrorText[entry.code];
  const detail = cleanErrorMessage(entry.message);
  return detail || entry.code;
}

export function simpleError(error: unknown, fallback: string): string {
  const code = errorCode(error);
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/failed to fetch|networkerror|load failed|fetch failed/i.test(raw))
    return '无法连接本机服务，请确认服务正在运行后重试。';
  const detail = cleanErrorMessage(raw);
  if (detail) return detail;
  if (raw && raw !== code && !/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) return raw;
  return code ? `${fallback}（${code}）` : fallback;
}
