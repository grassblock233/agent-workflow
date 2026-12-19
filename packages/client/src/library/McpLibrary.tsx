import Icon from '../primitives/Icon';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Resource, Workspace } from '@weave/contracts';
import { request } from '../api/index';
import { libraryApi, type LibraryAgent } from '../api/library';
import { cleanErrorMessage, describeProjectError, errorCode } from '../projects/logic';

type Transport = {
  type: 'stdio' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
};
type Server = {
  connectionId: string;
  name: string;
  enabled: boolean;
  serverId?: string;
  state: string;
  configVersion: number;
  activeLeases: number;
  lastError?: { code: string; message: string };
  missingCredentials?: string[];
  cleanupPending?: { message: string } | null;
  catalog?: { revision: string; stale: boolean; toolCount: number };
  config: {
    connectionId: string;
    version: number;
    name: string;
    enabled: boolean;
    transport: Transport;
    toolLoading: 'eager' | 'on-demand';
    startupTimeoutMs?: number;
    toolCallTimeoutMs?: number;
    closeTimeoutMs?: number;
    reconnect?: unknown;
    exclusiveResourceKey?: string;
  };
  fingerprint?: string;
  cachedAt?: number;
};
type ToolInfo = {
  rawName: string;
  publicName: string;
  description: string;
  digest: string;
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
};
type Operation = {
  operationId: string;
  status: 'running' | 'completed' | 'failed';
  result?: {
    ok?: boolean;
    connected?: boolean;
    listed?: boolean;
    tools?: string[];
    truncated?: boolean;
    closed?: boolean;
    cleanupPending?: boolean;
    state?: string;
    error?: { code: string; message: string };
    diagnostics?: { code: string; message: string }[];
  };
  error?: { code: string; message: string };
};
type ServerReferences = {
  connectionId: string;
  projects: {
    projectId: string;
    name?: string;
    bindings: { serverId: string; targetDigest: string }[];
  }[];
};
type FormState = {
  connectionId: string;
  name: string;
  type: 'stdio' | 'streamable-http';
  command: string;
  args: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
  toolLoading: 'eager' | 'on-demand';
};
type ProbeState = {
  ok: boolean;
  key: string;
  connectionId: string;
  tools: string[];
  closed: boolean;
  cleanupPending: boolean;
  error?: string;
  draft: boolean;
};
type ConfirmAction =
  | { kind: 'save' }
  | { kind: 'enable' }
  | { kind: 'disable' }
  | { kind: 'delete' }
  | {
      kind: 'probe';
      draft: Record<string, unknown>;
      args: string[];
      envKeys: string[];
      refs: string[];
      host: string;
      cwd: string;
    };

const GRANT_LABEL: Record<string, string> = { deny: '禁止', ask: '每次询问', allow: '允许' };
const STATE_LABEL: Record<string, string> = {
  disabled: '已停用',
  idle: '空闲',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  'waiting-credentials': '等待凭据',
  failed: '连接失败',
  'cleanup-pending': '清理未确认',
};
function stateText(server: Server) {
  return server.enabled ? (STATE_LABEL[server.state] ?? server.state) : '已停用';
}

const blank = (): FormState => ({
  connectionId: '',
  name: '',
  type: 'stdio',
  command: '',
  args: '',
  env: '',
  cwd: '',
  url: '',
  headers: '',
  toolLoading: 'on-demand',
});

function formFromConfig(config: Server['config']): FormState {
  const transport = config.transport;
  return {
    connectionId: config.connectionId,
    name: config.name,
    type: transport.type,
    command: transport.command ?? '',
    args: (transport.args ?? []).join(' '),
    env: JSON.stringify(transport.env ?? {}, null, 2),
    cwd: transport.cwd ?? '',
    url: transport.url ?? '',
    headers: JSON.stringify(transport.headers ?? {}, null, 2),
    toolLoading: config.toolLoading === 'eager' ? 'eager' : 'on-demand',
  };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
    );
  return value;
}

function probeKey(config: { connectionId?: string; transport?: Transport; toolLoading?: string }) {
  return JSON.stringify(
    stable({
      connectionId: config.connectionId ?? '',
      transport: config.transport ?? {},
      toolLoading: config.toolLoading ?? 'on-demand',
    }),
  );
}

function targetOf(config: { transport?: Transport; toolLoading?: string }) {
  return JSON.stringify(stable({ transport: config.transport ?? {}, toolLoading: config.toolLoading ?? 'on-demand' }));
}

function credentialRefs(transport: Transport) {
  const refs = new Set<string>();
  const values =
    transport.type === 'stdio' ? Object.values(transport.env ?? {}) : Object.values(transport.headers ?? {});
  for (const value of values)
    if (typeof value === 'string')
      for (const match of value.matchAll(/\$\{credential:([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}/g))
        refs.add(match[1]!);
  return [...refs];
}

function mcpError(cause: unknown, fallback: 'save' | 'library') {
  const code = errorCode(cause);
  if (code === 'MCP_INVALID_CONFIG') {
    const detail = cleanErrorMessage(cause instanceof Error ? cause.message : '');
    return 'MCP 配置无效' + (detail ? '：' + detail : '，请检查程序、参数、URL 与请求头。');
  }
  if (code === 'MCP_CREDENTIALS_MISSING' || code === 'MCP_CREDENTIALS_UNAVAILABLE')
    return '缺少引用的本机凭据，请先在“凭据引用”中配置后重试。';
  if (code === 'MCP_VERSION_CONFLICT' || code === 'VERSION_CONFLICT')
    return '服务配置版本已变化，请刷新后重新载入；当前草稿已保留。';
  if (code === 'MCP_IN_USE') return '仍有活动连接或使用中的实例，暂时无法删除该服务。';
  if (code === 'MCP_CLEANUP_PENDING') return '上一次连接清理尚未确认，暂不能重启或再次探测；请稍后重试。';
  if (code === 'MCP_UNAVAILABLE') return '无法连接 MCP 服务，请检查配置与凭据后重新测试。';
  if (code === 'MCP_SERVER_NOT_FOUND') return 'MCP 服务配置不存在，可能已被删除；请刷新列表。';
  if (code === 'CONFIRMATION_REQUIRED') return '该操作需要确认后才能执行。';
  return describeProjectError(cause, fallback);
}

function toolParamText(tool: ToolInfo) {
  const properties = tool.inputSchema?.properties ?? {};
  const names = Object.keys(properties);
  const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema!.required : [];
  return { count: names.length, names, required };
}

export default function McpLibrary({ projectId }: { projectId: string }) {
  const [servers, setServers] = useState<Server[]>([]);
  const [workspaces, setWorkspaces] = useState<Resource<Workspace>[]>([]);
  const [agents, setAgents] = useState<LibraryAgent[]>([]);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<Server>();
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [references, setReferences] = useState<ServerReferences>();
  const [form, setForm] = useState<FormState>(blank());
  const [alias, setAlias] = useState('');
  const [secretRef, setSecretRef] = useState('');
  const [secret, setSecret] = useState('');
  const [credentials, setCredentials] = useState<{ ref: string; configured: boolean; version: number }[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [probeState, setProbeState] = useState<ProbeState>();
  const [confirm, setConfirm] = useState<ConfirmAction>();
  const selectedRef = useRef<string | undefined>(selected);
  selectedRef.current = selected;
  const busyRef = useRef(false);
  busyRef.current = busy;
  const dirtyRef = useRef(false);
  const loadRef = useRef<() => Promise<void>>(async () => undefined);

  const workspace = workspaces.find((row) => row.id === projectId);
  const aliases = detail
    ? Object.entries(workspace?.value.mcpBindings ?? {})
        .filter(([, binding]) => binding.connectionId === detail.connectionId)
        .map(([name]) => name)
    : [];
  const boundAliasesFor = useCallback(
    (connectionId: string, row?: Resource<Workspace>) => {
      const current = row ?? workspace;
      return Object.entries(current?.value.mcpBindings ?? {})
        .filter(([, binding]) => binding.connectionId === connectionId)
        .map(([name]) => name);
    },
    [workspace],
  );
  const rolesForAliases = useCallback(
    (names: string[]) => {
      const set = new Set(names);
      return agents.filter((agent) => (agent.value.mcp ?? []).some((binding) => set.has(binding.serverId)));
    },
    [agents],
  );
  const rolesForTool = useCallback(
    (names: string[], rawName: string) => {
      const set = new Set(names);
      return agents.filter((agent) =>
        (agent.value.mcp ?? []).some(
          (binding) => set.has(binding.serverId) && (binding.tools ?? []).includes(rawName),
        ),
      );
    },
    [agents],
  );

  const openToolCatalog = useCallback(async (connectionId: string) => {
    try {
      const result = await request<{ tools: ToolInfo[] }>(
        'mcp/servers/' + encodeURIComponent(connectionId) + '/tools',
      );
      setTools(result.tools);
    } catch {
      setTools([]);
    }
  }, []);

  const loadReferences = useCallback(async (connectionId: string) => {
    try {
      setReferences(
        await request<ServerReferences>('mcp/servers/' + encodeURIComponent(connectionId) + '/references'),
      );
    } catch {
      setReferences(undefined);
    }
  }, []);

  const select = useCallback(
    async (connectionId: string, list: Server[]) => {
      dirtyRef.current = false;
      selectedRef.current = connectionId;
      setSelected(connectionId);
      setError('');
      setConfirm(undefined);
      const server = list.find((entry) => entry.connectionId === connectionId);
      setDetail(server);
      if (!server) {
        setTools([]);
        setReferences(undefined);
        return;
      }
      setForm(formFromConfig(server.config));
      await openToolCatalog(connectionId);
      await loadReferences(connectionId);
    },
    [loadReferences, openToolCatalog],
  );

  const load = useCallback(
    async (options: { selectId?: string; preserveDraft?: boolean } = {}) => {
      try {
        const data = await request<{ servers: Server[] }>('mcp/servers');
        setServers(data.servers);
        const rows = await request<Resource<Workspace>[]>('workspaces');
        setWorkspaces(rows);
        const creds = await request<{ credentials: { ref: string; configured: boolean; version: number }[] }>(
          'mcp/credentials',
        );
        setCredentials(creds.credentials);
        try {
          setAgents(await libraryApi.agents(projectId));
        } catch {
          // Role counts are supplemental; keep the management page usable when agents cannot load.
        }
        const target = options.selectId ?? selectedRef.current;
        if (target) {
          const server = data.servers.find((entry) => entry.connectionId === target);
          if (server) {
            if (options.preserveDraft && dirtyRef.current) {
              // 后台事件与探测回执不能覆盖尚未保存的草稿；只刷新状态与目录。
              setDetail(server);
              await openToolCatalog(target);
              await loadReferences(target);
            } else {
              await select(target, data.servers);
            }
          }
        }
      } catch (cause) {
        setError(describeProjectError(cause, 'library'));
      }
    },
    [projectId, select, openToolCatalog, loadReferences],
  );
  loadRef.current = () => load();

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const stream = new EventSource(
      '/api/v1/projects/' + encodeURIComponent(projectId) + '/capability-events',
    );
    // 保存/探测/启停等操作进行中时跳过事件驱动的重载；操作完成路径会主动刷新状态。
    const refresh = () => {
      if (busyRef.current) return;
      void loadRef.current();
    };
    for (const type of ['mcp.status', 'mcp.tools.changed', 'mcp.operation']) {
      stream.addEventListener(type, refresh);
    }
    // EventSource 自动重连；首连已有挂载时加载，断线重连后重新拉取完整快照。
    let opened = false;
    stream.onopen = () => {
      if (opened) refresh();
      opened = true;
    };
    return () => {
      for (const type of ['mcp.status', 'mcp.tools.changed', 'mcp.operation']) {
        stream.removeEventListener(type, refresh);
      }
      stream.onopen = null;
      stream.close();
    };
  }, [projectId]);

  function updateForm(patch: Partial<FormState>) {
    dirtyRef.current = true;
    setError('');
    setNotice('');
    setProbeState(undefined);
    setConfirm(undefined);
    setForm((current) => ({ ...current, ...patch }));
  }

  function draftConfig() {
    let env: Record<string, string> = {};
    let headers: Record<string, string> = {};
    try {
      env = form.env.trim() ? JSON.parse(form.env) : {};
      headers = form.headers.trim() ? JSON.parse(form.headers) : {};
    } catch {
      throw Error('环境变量或请求头不是合法 JSON');
    }
    if (!form.connectionId.trim()) throw Error('请填写连接标识');
    if (form.type === 'stdio' && !form.command.trim()) throw Error('请填写要启动的程序');
    if (form.type === 'streamable-http' && !form.url.trim()) throw Error('请填写 MCP 服务 URL');
    const transport: Transport =
      form.type === 'stdio'
        ? {
            type: 'stdio',
            command: form.command.trim(),
            args: form.args.trim() ? form.args.trim().split(/\s+/) : [],
            env,
            ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
          }
        : { type: 'streamable-http', url: form.url.trim(), headers };
    const { version: _version, connectionId: _connectionId, ...base } =
      (detail?.config as Record<string, unknown> | undefined) ?? {};
    return {
      ...base,
      connectionId: form.connectionId.trim(),
      name: form.name.trim() || form.connectionId.trim(),
      enabled: detail?.enabled ?? false,
      transport,
      toolLoading: form.toolLoading === 'eager' ? 'eager' : 'on-demand',
    };
  }

  function draftView() {
    try {
      return { config: draftConfig() as Record<string, unknown> & {
        connectionId: string;
        transport: Transport;
        toolLoading: string;
      } };
    } catch (cause) {
      return { error: (cause as Error).message };
    }
  }

  const view = draftView();
  const draft = view.config;
  const draftProbeKey = draft ? probeKey(draft) : '';
  const targetChanged = !!detail && !!draft && targetOf(draft) !== targetOf(detail.config);
  const needsProbe = !detail || targetChanged;
  const probeFresh = !!draft && probeState?.ok === true && probeState.key === draftProbeKey;
  const canSave = !busy && !!draft && (!needsProbe || probeFresh);
  const canEnable = !!detail && !detail.enabled && !busy;
  const canDelete = !!detail && detail.activeLeases === 0 && !busy;

  function openProbe() {
    if (busy) return;
    setError('');
    setNotice('');
    if (!draft) {
      setError(view.error ?? '请先补全服务配置。');
      return;
    }
    const transport = draft.transport;
    const args = transport.type === 'stdio' ? (transport.args ?? []) : [];
    const envKeys = transport.type === 'stdio' ? Object.keys(transport.env ?? {}) : [];
    const refs = credentialRefs(transport);
    let host = '';
    if (transport.type === 'streamable-http') {
      try {
        host = new URL(transport.url ?? '').host;
      } catch {
        host = transport.url ?? '';
      }
    }
    setConfirm({
      kind: 'probe',
      draft,
      args,
      envKeys,
      refs,
      host,
      cwd: transport.type === 'stdio' ? (transport.cwd ?? '') : '',
    });
  }

  const waitOperation = async (operationId: string) => {
    for (let i = 0; i < 300; i++) {
      const operation = await request<Operation>('mcp/operations/' + encodeURIComponent(operationId));
      if (operation.status !== 'running') return operation;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw Error('操作仍在执行，请稍后查看状态');
  };

  async function confirmProbe() {
    if (!confirm || confirm.kind !== 'probe' || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    const key = probeKey(confirm.draft);
    setConfirm(undefined);
    try {
      const started = await request<{ operationId: string }>('mcp/servers/probe', {
        draft: confirm.draft,
        confirmed: true,
      });
      const operation = await waitOperation(started.operationId);
      if (operation.status === 'failed') {
        const message = operation.error?.message ?? '探测失败';
        setProbeState({
          ok: false,
          key,
          connectionId: String(confirm.draft.connectionId ?? ''),
          tools: [],
          closed: false,
          cleanupPending: false,
          error: message,
          draft: !detail,
        });
        setError('测试连接失败：' + mcpError(Error(message), 'save'));
        await load({ preserveDraft: true });
        return;
      }
      const result = operation.result ?? {};
      const ok = result.ok === true || (result.ok === undefined && result.connected === true && result.listed !== false);
      const tools = Array.isArray(result.tools) ? result.tools : [];
      const cleanupPending = result.cleanupPending === true || result.closed === false;
      const failure =
        result.error?.message ??
        result.diagnostics?.find((item) => item.message)?.message ??
        (ok ? '' : '连接或工具发现失败');
      setProbeState({
        ok,
        key,
        connectionId: String(confirm.draft.connectionId ?? ''),
        tools,
        closed: result.closed !== false,
        cleanupPending,
        ...(ok ? {} : { error: failure }),
        draft: !detail,
      });
      if (ok) {
        setNotice(
          '测试连接成功：连接成功 · 工具 ' +
            tools.length +
            ' 个' +
            (tools.length ? '（' + tools.slice(0, 8).join('、') + (tools.length > 8 ? '…' : '') + '）' : '') +
            ' · 关闭 ' +
            (result.closed === false ? '待确认' : '成功') +
            (result.truncated ? ' · 目录已截断' : '') +
            (cleanupPending ? ' · 清理尚未确认，暂不能启用或重启' : ''),
        );
      } else {
        setError('测试连接失败：' + failure + '。草稿已保留，可修正后重新测试。');
      }
      await load({ preserveDraft: true });
    } catch (cause) {
      setProbeState({
        ok: false,
        key,
        connectionId: String(confirm.draft.connectionId ?? ''),
        tools: [],
        closed: false,
        cleanupPending: false,
        error: (cause as Error).message,
        draft: !detail,
      });
      setError('测试连接失败：' + mcpError(cause, 'save') + '。草稿已保留，可修正后重新测试。');
    } finally {
      setBusy(false);
    }
  }

  async function doSave(config: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirm(undefined);
    try {
      if (detail) {
        await request(
          'mcp/servers/' + encodeURIComponent(detail.connectionId),
          { expectedVersion: detail.config.version, value: config },
          'PUT',
        );
        setNotice('MCP 服务配置已保存；目标变化后需要重新确认工程授权。');
      } else {
        await request('mcp/servers', { value: config });
        setNotice('MCP 服务已保存，默认停用；测试成功后可启用。');
      }
      dirtyRef.current = false;
      await load({ selectId: String(config.connectionId) });
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  function requestSave() {
    if (busy || !draft) return;
    if (needsProbe && !probeFresh) {
      setError('请先测试连接；测试成功后才能保存（新服务与修改目标均需先测试）。');
      return;
    }
    if (targetChanged) {
      setConfirm({ kind: 'save' });
      return;
    }
    void doSave(draft);
  }

  async function doAction(kind: 'enable' | 'disable' | 'delete') {
    if (!detail || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirm(undefined);
    try {
      if (kind === 'delete') {
        await request(
          'mcp/servers/' + encodeURIComponent(detail.connectionId) + '?expectedVersion=' + detail.config.version,
          undefined,
          'DELETE',
        );
        setNotice('MCP 服务配置已删除。');
        selectedRef.current = undefined;
        setSelected(undefined);
        setDetail(undefined);
        setTools([]);
        setReferences(undefined);
        setForm(blank());
        setProbeState(undefined);
        dirtyRef.current = false;
        await load();
        return;
      }
      const started = await request<{ operationId: string }>(
        'mcp/servers/' + encodeURIComponent(detail.connectionId) + '/' + kind,
        { expectedVersion: detail.config.version, ...(kind === 'enable' ? { confirmed: true } : {}) },
      );
      const operation = await waitOperation(started.operationId);
      if (operation.status === 'failed') throw Error(operation.error?.message ?? '操作失败');
      setNotice(
        kind === 'enable'
          ? '服务已启用；连接与工具目录会随状态刷新。'
          : '服务已停用；新运行按预检和启动校验处理，活动连接会断开。',
      );
      await load({ preserveDraft: true });
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  async function runAction(action: 'restart' | 'refresh') {
    if (busy || !detail) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const started = await request<{ operationId: string }>(
        'mcp/servers/' + encodeURIComponent(detail.connectionId) + '/' + action,
        { expectedVersion: detail.config.version },
      );
      const operation = await waitOperation(started.operationId);
      if (operation.status === 'failed') throw Error(operation.error?.message ?? '操作失败');
      setNotice(action === 'restart' ? '重启操作已完成。' : '工具目录已刷新。');
      await load({ preserveDraft: true });
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }

  async function updateWorkspace(next: Workspace) {
    if (!workspace) throw Error('工作区不存在');
    await request('workspaces', { id: projectId, expectedVersion: workspace.version, value: next }, 'POST');
    await load({ preserveDraft: true });
  }
  async function bind() {
    if (!detail || !workspace || !alias.trim() || busy) return;
    setError('');
    setNotice('');
    try {
      if (!detail.fingerprint) throw Error('服务指纹尚未就绪，请刷新后重试。');
      const next: Workspace = {
        ...workspace.value,
        mcpBindings: {
          ...(workspace.value.mcpBindings ?? {}),
          [alias.trim()]: { connectionId: detail.connectionId, targetDigest: detail.fingerprint },
        },
        mcpGrants: { ...(workspace.value.mcpGrants ?? {}), [alias.trim()]: workspace.value.mcpGrants?.[alias.trim()] ?? {} },
      };
      await updateWorkspace(next);
      setNotice('工程已绑定别名 ' + alias.trim() + '。');
      setAlias('');
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    }
  }
  async function saveGrant(serverId: string, tool: string, grant: string) {
    if (!workspace || busy) return;
    setError('');
    setNotice('');
    try {
      await updateWorkspace({
        ...workspace.value,
        mcpGrants: {
          ...(workspace.value.mcpGrants ?? {}),
          [serverId]: { ...(workspace.value.mcpGrants?.[serverId] ?? {}), [tool]: grant as any },
        },
      });
      setNotice('工具授权已保存：' + serverId + ' / ' + tool + ' → ' + (GRANT_LABEL[grant] ?? grant) + '。');
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    }
  }
  async function saveCredential() {
    if (!secretRef.trim() || !secret) return;
    setError('');
    setNotice('');
    try {
      const existing = credentials.find((entry) => entry.ref === secretRef.trim());
      await request(
        'mcp/credentials/' + encodeURIComponent(secretRef.trim()),
        { secret, ...(existing ? { expectedVersion: existing.version } : {}) },
        'PUT',
      );
      setSecret('');
      setNotice('凭据已保存，仅显示配置状态。');
      await load({ preserveDraft: true });
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    }
  }

  function addService() {
    selectedRef.current = undefined;
    dirtyRef.current = false;
    setSelected(undefined);
    setDetail(undefined);
    setTools([]);
    setReferences(undefined);
    setForm(blank());
    setProbeState(undefined);
    setConfirm(undefined);
    setError('');
    setNotice('');
    setAlias('');
  }

  const otherProjects = (references?.projects ?? []).filter((entry) => entry.projectId !== projectId);
  const boundRoles = rolesForAliases(aliases);
  const probeShown = probeState && probeState.connectionId === (detail?.connectionId ?? form.connectionId.trim());
  const probeText = probeShown
    ? probeState!.ok
      ? '成功（工具 ' + probeState!.tools.length + ' 个' + (probeState!.cleanupPending ? '；清理尚未确认' : '') + '）'
      : '失败：' + (probeState!.error ?? '未知原因')
    : '本次会话尚未测试';

  return (
    <div className="lib-mcp-page">
      <div className="cap-bar">
        <span className="cap-summary">本机共享服务</span>
        <button type="button" className="proj-btn" onClick={() => void load({ preserveDraft: true })}><Icon name="arrow-clockwise" size={14} />刷新</button>
        <button type="button" className="proj-btn primary" onClick={addService}>
          <Icon name="plus-lg" size={14} />添加服务
        </button>
      </div>
      {error && (
        <div className="proj-alert" role="alert">
          <span>{error}</span>
          <button type="button" className="proj-btn" onClick={() => void load({ preserveDraft: true })}>重试</button>
        </div>
      )}
      {notice && <p className="proj-hint" role="status">{notice}</p>}
      {confirm?.kind === 'probe' && (
        <section className="lib-section" aria-label="测试连接确认">
          <h3>测试连接确认（保存前测试草稿）</h3>
          {form.type === 'stdio' ? (
            <>
              <p className="proj-hint">程序：<code>{String(confirm.draft.transport && (confirm.draft.transport as Transport).command)}</code></p>
              <p className="proj-hint">
                参数（分项）：
                {confirm.args.length
                  ? confirm.args.map((arg, index) => (
                      <code key={index} style={{ marginRight: 6 }}>{arg || '""'}</code>
                    ))
                  : '（无）'}
              </p>
              <p className="proj-hint">
                工作目录：<code>{confirm.cwd || '继承本机服务进程工作目录'}</code>
              </p>
              <p className="proj-hint">
                环境变量名：{confirm.envKeys.length ? confirm.envKeys.join('、') : '（无）'}
                {confirm.refs.length ? ' · 凭据引用名：' + confirm.refs.join('、') : ''}
              </p>
              <p className="proj-alert">
                确认后将启动本机进程并执行工具发现，测试完成后关闭进程；不会保存配置或注册业务工具。
              </p>
            </>
          ) : (
            <>
              <p className="proj-hint">目标主机：<code>{confirm.host || '尚未填写 URL'}</code></p>
              <p className="proj-hint">
                凭据引用名：{confirm.refs.length ? confirm.refs.join('、') : '（无）'}
              </p>
              <p className="proj-alert">
                确认后将连接目标主机并读取工具目录，不会保存配置或注册业务工具。
              </p>
            </>
          )}
          <div className="lib-toolbar">
            <button type="button" className="proj-btn primary" disabled={busy} onClick={() => void confirmProbe()}>
              确认并测试
            </button>
            <button type="button" className="proj-btn" disabled={busy} onClick={() => setConfirm(undefined)}>
              取消测试
            </button>
          </div>
        </section>
      )}
      {confirm && confirm.kind !== 'probe' && detail && (
        <section
          className="lib-section"
          aria-label={
            confirm.kind === 'save'
              ? '保存修改确认'
              : confirm.kind === 'enable'
                ? '启用服务确认'
                : confirm.kind === 'disable'
                  ? '停用服务确认'
                  : '删除服务确认'
          }
        >
          <h3>
            {confirm.kind === 'save'
              ? '确认保存对 ' + detail.connectionId + ' 的修改'
              : confirm.kind === 'enable'
                ? '确认启用 ' + detail.connectionId
                : confirm.kind === 'disable'
                  ? '确认停用 ' + detail.connectionId
                  : '确认删除 ' + detail.connectionId}
          </h3>
          <p className="proj-hint">
            {confirm.kind === 'save'
              ? '修改会改变服务目标或加载方式，旧工程绑定目标随即失效，需要重新绑定并确认授权；活动连接会被断开重建。'
              : confirm.kind === 'enable'
                ? '启用会连接该服务并读取工具目录（可能启动本机进程或连接远端主机）；工程授权与角色绑定不会自动放宽。'
                : confirm.kind === 'disable'
                  ? '停用会断开活动连接并阻止新运行加载该服务；已绑定工程需要重新启用，工具授权保留。'
                  : '删除会移除本机共享配置及其凭据引用解析入口；已绑定工程与角色绑定需要修复。'}
          </p>
          <div className="proj-hint">
            <p>
              已知影响范围：工程绑定 {aliases.length ? aliases.join('、') : '无'} · 已绑定角色 {boundRoles.length} 个
              {boundRoles.length ? '（' + boundRoles.map((agent) => agent.name || agent.id).join('、') + '）' : ''} · 活动连接{' '}
              {detail.activeLeases} · 其他已知工程{' '}
              {otherProjects.length ? otherProjects.map((entry) => entry.name || entry.projectId).join('、') : '无'}
            </p>
            {!references && <p className="proj-alert">未能读取其他工程引用范围；本机已知影响范围以上述当前工程数据为准。</p>}
            {confirm.kind === 'delete' && detail.activeLeases > 0 && (
              <p className="proj-alert">仍有 {detail.activeLeases} 个活动连接，需等待运行结束或停用后释放，当前不能删除。</p>
            )}
            {confirm.kind === 'save' && (
              <p className="lib-hint">保存后请重新测试并在工程中重新确认绑定目标与工具授权。</p>
            )}
          </div>
          <div className="lib-toolbar">
            <button
              type="button"
              className="proj-btn primary"
              disabled={busy || (confirm.kind === 'delete' && !canDelete)}
              onClick={() => {
                if (confirm.kind === 'save') {
                  if (draft) void doSave(draft);
                } else void doAction(confirm.kind);
              }}
            >
              {confirm.kind === 'save'
                ? '确认保存修改'
                : confirm.kind === 'enable'
                  ? '确认启用'
                  : confirm.kind === 'disable'
                    ? '确认停用'
                    : '确认删除'}
            </button>
            <button type="button" className="proj-btn" disabled={busy} onClick={() => setConfirm(undefined)}>
              取消
            </button>
          </div>
        </section>
      )}
      <div className="lib-skill-layout">
        <div className="cap-directory">
          <h3>服务列表 <span className="studio-count">{servers.length}</span></h3>
          <ul className="lib-skill-list" aria-label="MCP 服务列表">
            {servers.map((server) => {
              const rowAliases = boundAliasesFor(server.connectionId);
              const rowRoles = rolesForAliases(rowAliases);
              return (
                <li key={server.connectionId}>
                  <button
                    type="button"
                    className={'lib-skill-row' + (selected === server.connectionId ? ' active' : '')}
                    onClick={() => void select(server.connectionId, servers)}
                  >
                    <strong><Icon name="diagram-3" size={15} />{server.name}</strong>
                    <small>
                      <span className="cap-state" data-enabled={server.enabled}>{stateText(server)}</span>
                      {server.config.transport.type} · 工具{' '}
                      {server.catalog?.toolCount ?? 0} · 工程绑定 {rowAliases.length} · 角色 {rowRoles.length}
                    </small>
                  </button>
                </li>
              );
            })}
            {!servers.length && <li className="lib-hint">尚未配置 MCP 服务</li>}
          </ul>
        </div>
        <section className="lib-skill-detail" aria-label="MCP 服务详情">
          <h3>{detail ? '编辑服务 ' + detail.connectionId : '添加 MCP 服务'}</h3>
          <h4>本机共享配置</h4>
          <p className="lib-hint">
            以下配置保存在本机状态并在多个工程间共享；凭据只写入本机引用，回读只显示是否已配置。保存新服务时默认停用。
          </p>
          <div className="cap-fields">
            <label className="proj-field">
              <span>连接标识</span>
              <input value={form.connectionId} disabled={!!detail} onChange={(event) => updateForm({ connectionId: event.target.value })} />
            </label>
            <label className="proj-field">
              <span>显示名称</span>
              <input value={form.name} onChange={(event) => updateForm({ name: event.target.value })} />
            </label>
            <label className="proj-field">
              <span>传输</span>
              <select value={form.type} onChange={(event) => updateForm({ type: event.target.value as FormState['type'] })}>
                <option value="stdio">stdio（本机命令）</option>
                <option value="streamable-http">Streamable HTTP</option>
              </select>
            </label>
            <label className="proj-field">
              <span>加载方式</span>
              <select
                value={form.toolLoading}
                onChange={(event) => updateForm({ toolLoading: event.target.value as FormState['toolLoading'] })}
              >
                <option value="on-demand">按需加载</option>
                <option value="eager">首轮直接加载</option>
              </select>
            </label>
          </div>
          <div className="cap-fields">
            {form.type === 'stdio' ? (
              <>
                <label className="proj-field">
                  <span>程序</span>
                  <input value={form.command} onChange={(event) => updateForm({ command: event.target.value })} />
                </label>
                <label className="proj-field">
                  <span>参数（空格分隔）</span>
                  <input value={form.args} onChange={(event) => updateForm({ args: event.target.value })} />
                </label>
                <label className="proj-field cap-wide">
                  <span>工作目录（可选）</span>
                  <input value={form.cwd} placeholder="留空继承本机服务进程工作目录" onChange={(event) => updateForm({ cwd: event.target.value })} />
                </label>
                <label className="proj-field">
                  <span>环境变量 JSON（可用 {'${credential:引用名}'}）</span>
                  <textarea rows={3} value={form.env} onChange={(event) => updateForm({ env: event.target.value })} />
                </label>
              </>
            ) : (
              <>
                <label className="proj-field cap-wide">
                  <span>URL</span>
                  <input value={form.url} onChange={(event) => updateForm({ url: event.target.value })} />
                </label>
                <label className="proj-field">
                  <span>请求头 JSON（可用 {'${credential:引用名}'}）</span>
                  <textarea rows={3} value={form.headers} onChange={(event) => updateForm({ headers: event.target.value })} />
                </label>
              </>
            )}
          </div>
          {!draft && view.error && <p className="proj-alert">{view.error}</p>}
          {needsProbe && draft && !probeFresh && (
            <p className="proj-hint">
              {detail
                ? '程序、参数、工作目录、URL 或加载方式已修改；请先点击“测试连接”，测试成功后才能保存。'
                : '新服务需先点击“测试连接”，测试成功后才能保存；测试失败会保留草稿。'}
            </p>
          )}
          <div className="lib-toolbar">
            <button type="button" className="proj-btn primary" disabled={!canSave} onClick={requestSave}>
              保存
            </button>
            <button type="button" className="proj-btn" disabled={busy} onClick={openProbe}>
              测试连接
            </button>
            {detail && (
              <>
                <button
                  type="button"
                  className="proj-btn"
                  disabled={!canEnable}
                  onClick={() => setConfirm({ kind: 'enable' })}
                >
                  启用
                </button>
                <button
                  type="button"
                  className="proj-btn"
                  disabled={busy || !detail.enabled}
                  onClick={() => setConfirm({ kind: 'disable' })}
                >
                  停用
                </button>
                <button type="button" className="proj-btn" disabled={busy} onClick={() => void runAction('refresh')}>刷新目录</button>
                <button type="button" className="proj-btn" disabled={busy} onClick={() => void runAction('restart')}>重启连接</button>
                <button type="button" className="proj-btn danger" disabled={busy} onClick={() => setConfirm({ kind: 'delete' })}>删除服务</button>
              </>
            )}
          </div>
          {detail && (
            <>
              <section className="lib-section" aria-label="服务状态">
                <h4>状态与诊断</h4>
                <p className="lib-hint">
                  连接状态 {stateText(detail)} · 配置版本 v{detail.config.version} · 本机指纹{' '}
                  {detail.fingerprint ? detail.fingerprint.slice(0, 19) + '…' : '未提供'}
                </p>
                <p className="lib-hint">
                  活动连接 {detail.activeLeases} · 上次成功目录{' '}
                  {detail.catalog
                    ? (detail.cachedAt ? new Date(detail.cachedAt).toLocaleString('zh-CN') : '有缓存') +
                      '（工具 ' + detail.catalog.toolCount + ' 个' + (detail.catalog.stale ? '，已过期' : '') + '）'
                    : '无缓存'}
                </p>
                <p className="lib-hint">测试结果：{probeText}</p>
                {detail.lastError && (
                  <p className="proj-alert">最近错误 {detail.lastError.code}: {detail.lastError.message}</p>
                )}
                {detail.missingCredentials?.length ? (
                  <p className="proj-alert">缺少凭据：{detail.missingCredentials.join('、')}</p>
                ) : null}
                {detail.cleanupPending?.message && (
                  <p className="proj-alert">清理未确认：{detail.cleanupPending.message}</p>
                )}
              </section>
              <section aria-label="工具目录">
                <h4>工具目录</h4>
                <p className="lib-hint">
                  工具行显示原始名称、参数、当前工程授权与已绑定角色数；授予策略在下方“当前工程绑定与授权”中修改。
                </p>
                {!tools.length && <p className="proj-hint">暂无工具目录缓存。</p>}
                {tools.map((tool) => {
                  const params = toolParamText(tool);
                  const grants = aliases.map(
                    (serverId) =>
                      serverId + '：' + (GRANT_LABEL[workspace?.value.mcpGrants?.[serverId]?.[tool.rawName] ?? 'deny'] ?? '禁止'),
                  );
                  const roleCount = rolesForTool(aliases, tool.rawName).length;
                  return (
                    <div key={tool.rawName} className="lib-tool-param">
                      <div className="lib-row-title">
                        <code>{tool.publicName}</code>
                        <span className="lib-code">{tool.rawName}</span>
                      </div>
                      <p className="lib-hint">{tool.description}</p>
                      <p className="lib-hint">
                        参数 {params.count} 个
                        {params.names.length ? '（' + params.names.join('、') + '）' : ''}
                        {params.required.length ? ' · 必填 ' + params.required.join('、') : ''}
                      </p>
                      <p className="lib-hint">
                        当前工程授权：{grants.length ? grants.join('；') : '未绑定当前工程'} · 已绑定角色 {roleCount}
                      </p>
                    </div>
                  );
                })}
              </section>
              <section aria-label="当前工程绑定与授权">
                <h4>当前工程绑定与授权</h4>
                <p className="lib-hint">
                  工程绑定与工具授权只对当前工程生效，保存前会核对服务目标指纹；未绑定别名或授权为禁止的工具不会出现在角色可调用范围。
                </p>
                <p className="lib-hint">
                  当前工程已绑定别名：{aliases.length ? aliases.join('、') : '无'} · 已绑定角色 {boundRoles.length} 个
                  {boundRoles.length ? '（' + boundRoles.map((agent) => agent.name || agent.id).join('、') + '）' : ''}
                </p>
                <div className="lib-toolbar">
                  <label className="proj-field">
                    <span>逻辑别名</span>
                    <input value={alias} placeholder="github" onChange={(event) => setAlias(event.target.value)} />
                  </label>
                  <button type="button" className="proj-btn" disabled={busy} onClick={() => void bind()}>绑定到工程</button>
                </div>
                {aliases.map((serverId) => (
                  <div key={serverId}>
                    <strong>{serverId} → {detail.connectionId}</strong>
                    {tools.map((tool) => (
                      <label key={tool.rawName} className="proj-field">
                        <span>{tool.publicName}</span>
                        <select
                          aria-label={'工具授权 ' + serverId + ' ' + tool.publicName}
                          value={workspace?.value.mcpGrants?.[serverId]?.[tool.rawName] ?? 'deny'}
                          disabled={busy}
                          onChange={(event) => void saveGrant(serverId, tool.rawName, event.target.value)}
                        >
                          <option value="deny">禁止</option>
                          <option value="ask">每次询问</option>
                          <option value="allow">允许</option>
                        </select>
                      </label>
                    ))}
                  </div>
                ))}
              </section>
              <section>
                <h4>凭据引用</h4>
                <p className="lib-hint">
                  凭据仅写入本机，回读只显示是否已配置；在环境变量或请求头中使用 {'${credential:引用名}'}。
                </p>
                <div className="lib-toolbar">
                  <label className="proj-field">
                    <span>引用名</span>
                    <input value={secretRef} onChange={(event) => setSecretRef(event.target.value)} />
                  </label>
                  <label className="proj-field">
                    <span>密钥</span>
                    <input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} />
                  </label>
                  <button type="button" className="proj-btn" onClick={() => void saveCredential()}>保存凭据</button>
                </div>
                <ul className="lib-hint">
                  {credentials.map((entry) => (
                    <li key={entry.ref}>{entry.ref} · {entry.configured ? '已配置' : '未配置'} · v{entry.version}</li>
                  ))}
                </ul>
              </section>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
