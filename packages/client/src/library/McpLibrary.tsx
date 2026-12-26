import { useCallback, useEffect, useRef, useState } from 'react';
import { PlusIcon, RefreshCwIcon } from 'lucide-react';
import type { Resource, Workspace } from '@weave/contracts';
import { request } from '../api/index';
import { libraryApi, type LibraryAgent } from '../api/library';
import { notifySuccess } from '../lib/notify';
import { cleanErrorMessage, describeProjectError, errorCode } from '../projects/logic';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  McpActionConfirmPanel,
  McpProbeConfirmPanel,
  type McpConfirmAction,
} from './McpConfirmSections';
import {
  GRANT_LABEL,
  McpServerFields,
  McpServerList,
  type McpFormState,
  type McpProbeState,
  type McpServer,
  type McpServerReferences,
  type McpToolInfo,
  type McpTransport,
} from './McpEditorParts';
import {
  McpBindingsSection,
  McpCredentialsSection,
  McpStatusSection,
  McpToolCatalogSection,
} from './McpServerSections';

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

const blank = (): McpFormState => ({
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

function formFromConfig(config: McpServer['config']): McpFormState {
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

function probeKey(config: { connectionId?: string; transport?: McpTransport; toolLoading?: string }) {
  return JSON.stringify(
    stable({
      connectionId: config.connectionId ?? '',
      transport: config.transport ?? {},
      toolLoading: config.toolLoading ?? 'on-demand',
    }),
  );
}

function targetOf(config: { transport?: McpTransport; toolLoading?: string }) {
  return JSON.stringify(stable({ transport: config.transport ?? {}, toolLoading: config.toolLoading ?? 'on-demand' }));
}

function credentialRefs(transport: McpTransport) {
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
    return '服务配置已变化，请重新读取当前配置；当前草稿已保留。';
  if (code === 'MCP_IN_USE') return '仍有活动连接或使用中的实例，暂时无法删除该服务。';
  if (code === 'MCP_CLEANUP_PENDING') return '上一次连接清理尚未确认，暂不能重启或再次探测；请稍后重试。';
  if (code === 'MCP_UNAVAILABLE') return '无法连接 MCP 服务，请检查配置与凭据后重新测试。';
  if (code === 'MCP_SERVER_NOT_FOUND') return 'MCP 服务配置不存在，可能已被删除；请刷新列表。';
  if (code === 'CONFIRMATION_REQUIRED') return '该操作需要确认后才能执行。';
  return describeProjectError(cause, fallback);
}

export default function McpLibrary({ projectId }: { projectId: string }) {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [workspaces, setWorkspaces] = useState<Resource<Workspace>[]>([]);
  const [agents, setAgents] = useState<LibraryAgent[]>([]);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<McpServer>();
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  const [references, setReferences] = useState<McpServerReferences>();
  const [form, setForm] = useState<McpFormState>(blank());
  const [alias, setAlias] = useState('');
  const [secretRef, setSecretRef] = useState('');
  const [secret, setSecret] = useState('');
  const [credentials, setCredentials] = useState<{ ref: string; configured: boolean; version: number }[]>([]);
  const [error, setError] = useState('');
  const notify = notifySuccess;
  const [busy, setBusy] = useState(false);
  const [probeState, setProbeState] = useState<McpProbeState>();
  const [confirm, setConfirm] = useState<McpConfirmAction>();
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
      const result = await request<{ tools: McpToolInfo[] }>(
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
        await request<McpServerReferences>('mcp/servers/' + encodeURIComponent(connectionId) + '/references'),
      );
    } catch {
      setReferences(undefined);
    }
  }, []);

  const select = useCallback(
    async (connectionId: string, list: McpServer[]) => {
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
        const data = await request<{ servers: McpServer[] }>('mcp/servers');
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

  function updateForm(patch: Partial<McpFormState>) {
    dirtyRef.current = true;
    setError('');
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
    const transport: McpTransport =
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
        transport: McpTransport;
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
        notify(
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
    setConfirm(undefined);
    try {
      if (detail) {
        await request(
          'mcp/servers/' + encodeURIComponent(detail.connectionId),
          { expectedVersion: detail.config.version, value: config },
          'PUT',
        );
        notify('MCP 服务配置已保存；目标变化后需要重新确认工程授权。');
      } else {
        await request('mcp/servers', { value: config });
        notify('MCP 服务已保存，默认停用；测试成功后可启用。');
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
    setConfirm(undefined);
    try {
      if (kind === 'delete') {
        await request(
          'mcp/servers/' + encodeURIComponent(detail.connectionId) + '?expectedVersion=' + detail.config.version,
          undefined,
          'DELETE',
        );
        notify('MCP 服务配置已删除。');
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
      notify(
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
    try {
      const started = await request<{ operationId: string }>(
        'mcp/servers/' + encodeURIComponent(detail.connectionId) + '/' + action,
        { expectedVersion: detail.config.version },
      );
      const operation = await waitOperation(started.operationId);
      if (operation.status === 'failed') throw Error(operation.error?.message ?? '操作失败');
      notify(action === 'restart' ? '重启操作已完成。' : '工具目录已刷新。');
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
      notify('工程已绑定别名 ' + alias.trim() + '。');
      setAlias('');
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    }
  }
  async function saveGrant(serverId: string, tool: string, grant: string) {
    if (!workspace || busy) return;
    setError('');
    try {
      await updateWorkspace({
        ...workspace.value,
        mcpGrants: {
          ...(workspace.value.mcpGrants ?? {}),
          [serverId]: { ...(workspace.value.mcpGrants?.[serverId] ?? {}), [tool]: grant as any },
        },
      });
      notify('工具授权已保存：' + serverId + ' / ' + tool + ' → ' + (GRANT_LABEL[grant] ?? grant) + '。');
    } catch (cause) {
      setError(mcpError(cause, 'save'));
    }
  }
  async function saveCredential() {
    if (!secretRef.trim() || !secret) return;
    setError('');
    try {
      const existing = credentials.find((entry) => entry.ref === secretRef.trim());
      await request(
        'mcp/credentials/' + encodeURIComponent(secretRef.trim()),
        { secret, ...(existing ? { expectedVersion: existing.version } : {}) },
        'PUT',
      );
      setSecret('');
      notify('凭据已保存，仅显示配置状态。');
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
    <div className="lib-mcp-page flex min-w-0 flex-col gap-3 text-[13px] leading-relaxed wrap-anywhere">
      <div className="cap-bar flex flex-wrap items-center gap-2">
        <span className="cap-summary text-xs text-muted-foreground">本机共享服务</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void load({ preserveDraft: true })}
        >
          <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
          刷新
        </Button>
        <Button type="button" size="sm" onClick={addService}>
          <PlusIcon data-icon="inline-start" aria-hidden="true" />
          添加服务
        </Button>
      </div>
      {error && (
        <InlineAlert
          tone="destructive"
          action={{ label: '重试', onClick: () => void load({ preserveDraft: true }) }}
        >
          {error}
        </InlineAlert>
      )}
      {confirm?.kind === 'probe' && (
        <McpProbeConfirmPanel
          transport={form.type}
          confirm={confirm}
          busy={busy}
          onConfirm={() => void confirmProbe()}
          onCancel={() => setConfirm(undefined)}
        />
      )}
      {confirm && confirm.kind !== 'probe' && detail && (
        <McpActionConfirmPanel
          kind={confirm.kind}
          connectionId={detail.connectionId}
          aliases={aliases}
          boundRoles={boundRoles}
          activeLeases={detail.activeLeases}
          otherProjects={otherProjects}
          references={references}
          busy={busy}
          deleteDisabled={!canDelete}
          onConfirm={() => {
            if (confirm.kind === 'save') {
              if (draft) void doSave(draft);
            } else void doAction(confirm.kind);
          }}
          onCancel={() => setConfirm(undefined)}
        />
      )}
      <div className="lib-skill-layout grid items-start gap-4 max-[900px]:grid-cols-1 min-[901px]:grid-cols-[minmax(240px,26%)_minmax(0,1fr)]">
        <McpServerList
          servers={servers}
          selected={selected}
          boundAliasesFor={(connectionId) => boundAliasesFor(connectionId)}
          rolesForAliases={rolesForAliases}
          onSelect={(connectionId) => void select(connectionId, servers)}
        />
        <section className="lib-skill-detail flex min-w-0 flex-col gap-3 rounded-[min(var(--radius-4xl),24px)] bg-card p-5 shadow-sm ring-1 ring-foreground/5 max-[580px]:p-3.5" aria-label="MCP 服务详情">
          <h3 className="text-base font-semibold">
            {detail ? '编辑服务 ' + detail.connectionId : '添加 MCP 服务'}
          </h3>
          <h4 className="text-sm font-semibold">本机共享配置</h4>
          <p className="lib-hint text-xs text-muted-foreground">
            以下配置保存在本机状态并在多个工程间共享；凭据只写入本机引用，回读只显示是否已配置。保存新服务时默认停用。
          </p>
          <McpServerFields form={form} editing={!!detail} onUpdate={updateForm} />
          {!draft && view.error && <InlineAlert tone="destructive">{view.error}</InlineAlert>}
          {needsProbe && draft && !probeFresh && (
            <p className="text-xs text-muted-foreground">
              {detail
                ? '程序、参数、工作目录、URL 或加载方式已修改；请先点击“测试连接”，测试成功后才能保存。'
                : '新服务需先点击“测试连接”，测试成功后才能保存；测试失败会保留草稿。'}
            </p>
          )}
          <div className="lib-toolbar flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={!canSave} onClick={requestSave}>
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              保存
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={openProbe}>
              测试连接
            </Button>
            {detail && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canEnable}
                  onClick={() => setConfirm({ kind: 'enable' })}
                >
                  启用
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || !detail.enabled}
                  onClick={() => setConfirm({ kind: 'disable' })}
                >
                  停用
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void runAction('refresh')}
                >
                  刷新目录
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void runAction('restart')}
                >
                  重启连接
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  onClick={() => setConfirm({ kind: 'delete' })}
                >
                  删除服务
                </Button>
              </>
            )}
          </div>
          {detail && (
            <>
              <McpStatusSection detail={detail} probeText={probeText} />
              <McpToolCatalogSection
                tools={tools}
                aliases={aliases}
                workspace={workspace}
                rolesForTool={rolesForTool}
              />
              <McpBindingsSection
                detail={detail}
                tools={tools}
                aliases={aliases}
                workspace={workspace}
                boundRoles={boundRoles}
                alias={alias}
                busy={busy}
                onAliasChange={setAlias}
                onBind={() => void bind()}
                onSaveGrant={(serverId, tool, grant) => void saveGrant(serverId, tool, grant)}
              />
              <McpCredentialsSection
                credentials={credentials}
                secretRef={secretRef}
                secret={secret}
                onSecretRefChange={setSecretRef}
                onSecretChange={setSecret}
                onSave={() => void saveCredential()}
              />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
