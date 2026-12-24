import type { ProviderTestResponse, LibraryReference } from '../api/library';
import { cleanErrorMessage, errorCode } from '../projects/logic';

export type ProviderTestCategory =
  | 'ok'
  | 'address'
  | 'auth'
  | 'model_address'
  | 'capability'
  | 'credential'
  | 'provider'
  | 'invalid'
  | 'endpoint'
  | 'unknown';

export type ProviderTestSummary = {
  ok: boolean;
  code?: string;
  category: ProviderTestCategory;
  label: string;
  message: string;
  requestSent?: boolean;
  durationMs?: number;
};

const providerTestText: Record<ProviderTestCategory, string> = {
  ok: '连接成功',
  address: '地址不可达',
  auth: '认证失败',
  model_address: '模型或地址不存在',
  capability: '能力不匹配',
  credential: '缺少凭据',
  provider: '供应商错误',
  invalid: '请求无效',
  endpoint: '测试接口不可用',
  unknown: '连接测试失败',
};

const providerTestCodeCategory: Record<string, ProviderTestCategory> = {
  OK: 'ok',
  MISSING_CREDENTIAL: 'credential',
  AUTH_FAILED: 'auth',
  MODEL_OR_ADDRESS_NOT_FOUND: 'model_address',
  ADDRESS_UNREACHABLE: 'address',
  CAPABILITY_MISMATCH: 'capability',
  PROVIDER_ERROR: 'provider',
  INVALID_MODEL: 'invalid',
  MODEL_NOT_FOUND: 'model_address',
  RESOURCE_NOT_FOUND: 'model_address',
  ENDPOINT_NOT_FOUND: 'endpoint',
};

export function providerTestLabel(category: ProviderTestCategory): string {
  return providerTestText[category];
}

export function providerTestRequestText(requestSent: boolean | undefined): string {
  if (requestSent === true) return '已向供应商发送一次最小模型请求';
  if (requestSent === false) return '未向供应商发送模型请求';
  return '未提供请求发送情况';
}

export function providerTestCategory(code: string | undefined, ok: boolean): ProviderTestCategory {
  if (ok) return 'ok';
  if (code && providerTestCodeCategory[code]) return providerTestCodeCategory[code];
  return code ? 'provider' : 'unknown';
}

function providerTestMessage(category: ProviderTestCategory, raw: string): string {
  return raw || providerTestText[category];
}

export function normalizeProviderTest(payload: ProviderTestResponse): ProviderTestSummary {
  const ok = payload.ok === true;
  const category = providerTestCategory(payload.code, ok);
  const raw = typeof payload.message === 'string' ? payload.message : '';
  return {
    ok,
    ...(payload.code ? { code: payload.code } : {}),
    category,
    label: providerTestText[category],
    message: providerTestMessage(category, raw),
    ...(typeof payload.requestSent === 'boolean' ? { requestSent: payload.requestSent } : {}),
    ...(typeof payload.durationMs === 'number' ? { durationMs: payload.durationMs } : {}),
  };
}

export function providerTestFromError(error: unknown): ProviderTestSummary {
  const code = errorCode(error);
  const raw = error instanceof Error ? error.message : '';
  const detail = cleanErrorMessage(raw);
  const called =
    !!code &&
    ['AUTH_FAILED', 'ADDRESS_UNREACHABLE', 'CAPABILITY_MISMATCH', 'PROVIDER_ERROR'].includes(code);
  if (code === 'ENDPOINT_NOT_FOUND')
    return {
      ok: false,
      ...(code ? { code } : {}),
      category: 'endpoint',
      label: providerTestText.endpoint,
      message: '本机服务尚未提供连接测试接口，请更新服务后重试。',
      requestSent: false,
    };
  const category =
    code && providerTestCodeCategory[code]
      ? providerTestCodeCategory[code]
      : /failed to fetch|networkerror|load failed|fetch failed/i.test(raw)
        ? 'address'
        : 'unknown';
  const fallback =
    category === 'unknown'
      ? '连接测试失败，请检查供应商配置或稍后重试。'
      : providerTestMessage(category, detail);
  return {
    ok: false,
    ...(code ? { code } : {}),
    category,
    label: providerTestText[category],
    message: fallback,
    requestSent: called,
  };
}

export const agentScopeLabels: Record<string, string> = {
  builtin: '内置',
  global: '用户全局',
  project: '工程专属',
};

export function agentScopeLabel(scope: string): string {
  return agentScopeLabels[scope] ?? scope;
}

export function moduleScopeLabel(scope: string): string {
  return scope === 'project' ? '工程专属' : '内置';
}

export type ScopedGroup<T> = { scope: string; label: string; items: T[] };

export function groupByScope<T extends { scope: string }>(
  items: T[],
  order: string[],
  labels: (scope: string) => string,
): ScopedGroup<T>[] {
  const map = new Map<string, T[]>();
  for (const item of items) {
    if (!map.has(item.scope)) map.set(item.scope, []);
    map.get(item.scope)!.push(item);
  }
  const scopes = [
    ...order.filter((scope) => map.has(scope)),
    ...[...map.keys()].filter((s) => !order.includes(s)),
  ];
  return scopes.map((scope) => ({ scope, label: labels(scope), items: map.get(scope) ?? [] }));
}

export function referenceLabel(reference: LibraryReference): string {
  const workflow = reference.workflowName ?? reference.workflowId;
  const node = reference.label ?? reference.nodeId;
  return `${workflow} · ${node}`;
}

export function referenceSummary(references: LibraryReference[]): string {
  if (!references.length) return '未被工作流引用';
  return `被 ${references.length} 处引用：${references
    .slice(0, 3)
    .map(referenceLabel)
    .join('；')}${references.length > 3 ? ' 等' : ''}`;
}

export function searchRunHistory<T extends { id: string; workflowId: string; title: string }>(
  rows: T[], names: ReadonlyMap<string, string>, query: string,
) {
  const term = query.trim().normalize('NFC').toLowerCase();
  if (!term) return rows;
  return rows.filter(row =>
    [row.id, row.workflowId, row.title, names.get(row.workflowId)].some(value =>
      value?.normalize('NFC').toLowerCase().includes(term),
    ),
  );
}

export type RunFilter = 'all' | 'active' | 'completed' | 'failed' | 'cancelled';

export function historyWorkflowOptions(names: ReadonlyMap<string, string>, rows: { workflowId: string }[]) {
  const options = new Map(names);
  for (const { workflowId } of rows) {
    if (workflowId && !options.has(workflowId)) options.set(workflowId, '历史工作流 · ' + workflowId);
  }
  return options;
}

export function runStatusGroup(statusValue: string): Exclude<RunFilter, 'all'> {
  if (['running', 'waiting', 'pending', 'pausing', 'paused', 'cancelling'].includes(statusValue))
    return 'active';
  if (statusValue === 'completed') return 'completed';
  if (statusValue === 'cancelled') return 'cancelled';
  return 'failed';
}

export function filterRuns<T extends { status: string }>(runs: T[], filter: RunFilter): T[] {
  if (filter === 'all') return runs;
  return runs.filter((run) => runStatusGroup(run.status) === filter);
}

export function filterRunsByWorkflow<T extends { workflowId: string }>(runs: T[], workflowId: string): T[] {
  return workflowId ? runs.filter((run) => run.workflowId === workflowId) : runs;
}

export function pendingTotal<T extends { pending?: number }>(runs: T[]): number {
  return runs.reduce((total, run) => total + (typeof run.pending === 'number' ? run.pending : 0), 0);
}
