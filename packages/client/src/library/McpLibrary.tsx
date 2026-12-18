import { useCallback, useEffect, useRef, useState } from 'react';
import type { Resource, Workspace } from '@weave/contracts';
import { request } from '../api/index';
import { describeProjectError } from '../projects/logic';

type Transport = {
  type: 'stdio' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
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
  };
  fingerprint?: string;
  cachedAt?: number;
};
type ToolInfo = {
  rawName: string;
  publicName: string;
  description: string;
  digest: string;
};
type Operation = {
  operationId: string;
  status: 'running' | 'completed' | 'failed';
  result?: { connected?: boolean; listed?: boolean; tools?: string[]; closed?: boolean; state?: string };
  error?: { code: string; message: string };
};

const blank = () => ({
  connectionId: '',
  name: '',
  type: 'stdio' as 'stdio' | 'streamable-http',
  command: '',
  args: '',
  env: '',
  url: '',
  headers: '',
  toolLoading: 'on-demand' as 'eager' | 'on-demand',
});

export default function McpLibrary({ projectId }: { projectId: string }) {
  const [servers, setServers] = useState<Server[]>([]);
  const [workspaces, setWorkspaces] = useState<Resource<Workspace>[]>([]);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<Server>();
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [form, setForm] = useState(blank());
  const [alias, setAlias] = useState('');
  const [secretRef, setSecretRef] = useState('');
  const [secret, setSecret] = useState('');
  const [credentials, setCredentials] = useState<{ ref: string; configured: boolean; version: number }[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const loadRef = useRef<() => Promise<void>>(async () => undefined);

  const workspace = workspaces.find((row) => row.id === projectId);
  const load = useCallback(async () => {
    try {
      const data = await request<{ servers: Server[] }>('mcp/servers');
      setServers(data.servers);
      const rows = await request<Resource<Workspace>[]>('workspaces');
      setWorkspaces(rows);
      setCredentials((await request<{ credentials: { ref: string; configured: boolean; version: number }[] }>('mcp/credentials')).credentials);
      if (selected) await select(selected, data.servers);
    } catch (cause) {
      setError(describeProjectError(cause, 'library'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, selected]);
  loadRef.current = load;
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource(
      '/api/v1/projects/' + encodeURIComponent(projectId) + '/capability-events',
    );
    const refresh = () => void loadRef.current();
    for (const type of ['mcp.status', 'mcp.tools.changed', 'mcp.operation']) {
      source.addEventListener(type, refresh);
    }
    return () => {
      for (const type of ['mcp.status', 'mcp.tools.changed', 'mcp.operation']) {
        source.removeEventListener(type, refresh);
      }
      source.close();
    };
  }, [projectId]);

  async function select(connectionId: string, list = servers) {
    setSelected(connectionId);
    setError('');
    const server = list.find((entry) => entry.connectionId === connectionId);
    setDetail(server);
    if (!server) return;
    const config = server.config;
    setForm({
      connectionId,
      name: config.name,
      type: config.transport.type,
      command: config.transport.command ?? '',
      args: (config.transport.args ?? []).join(' '),
      env: JSON.stringify(config.transport.env ?? {}, null, 2),
      url: config.transport.url ?? '',
      headers: JSON.stringify(config.transport.headers ?? {}, null, 2),
      toolLoading: config.toolLoading === 'eager' ? 'eager' : 'on-demand',
    });
    try {
      const result = await request<{ tools: ToolInfo[] }>('mcp/servers/' + encodeURIComponent(connectionId) + '/tools');
      setTools(result.tools);
    } catch {
      setTools([]);
    }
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
    const transport: Transport =
      form.type === 'stdio'
        ? {
            type: 'stdio',
            command: form.command.trim(),
            args: form.args.trim() ? form.args.trim().split(/\s+/) : [],
            env,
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
  async function save() {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (!form.connectionId.trim()) throw Error('请填写连接标识');
      const value = draftConfig();
      if (detail) {
        await request('mcp/servers/' + encodeURIComponent(detail.connectionId), {
          expectedVersion: detail.config.version,
          value,
        }, 'PUT');
        setNotice('MCP 服务配置已保存；目标变化后需要重新确认工程授权。');
      } else {
        await request('mcp/servers', { value });
        setNotice('MCP 服务已保存，默认停用。');
        setSelected(form.connectionId.trim());
      }
      await load();
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  const waitOperation = async (operationId: string) => {
    for (let i = 0; i < 200; i++) {
      const operation = await request<Operation>('mcp/operations/' + encodeURIComponent(operationId));
      if (operation.status !== 'running') return operation;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw Error('操作仍在执行，请稍后查看状态');
  };
  async function runAction(action: 'probe' | 'enable' | 'disable' | 'restart' | 'refresh') {
    if (busy || !detail) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (action === 'probe') {
        const started = await request<{ operationId: string }>('mcp/servers/probe', {
          draft: draftConfig(),
          confirmed: true,
        });
        const operation = await waitOperation(started.operationId);
        if (operation.status === 'failed') throw Error(operation.error?.message ?? '探测失败');
        setNotice(
          '探测完成：连接 ' + (operation.result?.connected ? '成功' : '失败') +
            ' · 工具 ' + (operation.result?.tools?.length ?? 0) + ' 个 · 关闭 ' +
            (operation.result?.closed ? '成功' : '待确认'),
        );
      } else {
        if (action === 'enable' && !window.confirm('启用后将连接该服务并读取工具目录，确认继续？')) return;
        const started = await request<{ operationId: string }>(
          'mcp/servers/' + encodeURIComponent(detail.connectionId) + '/' + action,
          { expectedVersion: detail.config.version, ...(action === 'enable' ? { confirmed: true } : {}) },
        );
        const operation = await waitOperation(started.operationId);
        if (operation.status === 'failed') throw Error(operation.error?.message ?? '操作失败');
        setNotice('操作已完成。');
      }
      await load();
      await select(detail.connectionId);
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function updateWorkspace(next: Workspace) {
    if (!workspace) throw Error('工作区不存在');
    await request('workspaces', { id: projectId, expectedVersion: workspace.version, value: next }, 'POST');
    await load();
  }
  async function bind() {
    if (!detail || !workspace || !alias.trim()) return;
    try {
      const next: Workspace = {
        ...workspace.value,
        mcpBindings: {
          ...(workspace.value.mcpBindings ?? {}),
          [alias.trim()]: { connectionId: detail.connectionId, targetDigest: detail.fingerprint ?? '' },
        },
        mcpGrants: { ...(workspace.value.mcpGrants ?? {}), [alias.trim()]: workspace.value.mcpGrants?.[alias.trim()] ?? {} },
      };
      await updateWorkspace(next);
      setNotice('工程已绑定别名 ' + alias.trim() + '。');
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    }
  }
  async function saveGrant(serverId: string, tool: string, grant: string) {
    if (!workspace) return;
    try {
      await updateWorkspace({
        ...workspace.value,
        mcpGrants: {
          ...(workspace.value.mcpGrants ?? {}),
          [serverId]: { ...(workspace.value.mcpGrants?.[serverId] ?? {}), [tool]: grant as any },
        },
      });
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    }
  }
  async function deleteService() {
    if (!detail || !window.confirm('删除服务配置会影响引用它的工程和活动连接，确认继续？')) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request(
        'mcp/servers/' + encodeURIComponent(detail.connectionId) + '?expectedVersion=' + detail.config.version,
        undefined,
        'DELETE',
      );
      setNotice('MCP 服务配置已删除。');
      setSelected(undefined);
      setDetail(undefined);
      setTools([]);
      await load();
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    } finally {
      setBusy(false);
    }
  }
  async function saveCredential() {
    if (!secretRef.trim() || !secret) return;
    try {
      const existing = credentials.find((entry) => entry.ref === secretRef.trim());
      await request('mcp/credentials/' + encodeURIComponent(secretRef.trim()), {
        secret,
        ...(existing ? { expectedVersion: existing.version } : {}),
      }, 'PUT');
      setSecret('');
      setNotice('凭据已保存，仅显示配置状态。');
      await load();
    } catch (cause) {
      setError(describeProjectError(cause, 'save'));
    }
  }
  const aliases = Object.entries(workspace?.value.mcpBindings ?? {})
    .filter(([, binding]) => binding.connectionId === detail?.connectionId)
    .map(([name]) => name);
  return (
    <div className="lib-mcp-page">
      <div className="lib-toolbar">
        <button type="button" className="proj-btn" onClick={() => void load()}>刷新</button>
        <button
          type="button"
          className="proj-btn primary"
          onClick={() => {
            setSelected(undefined);
            setDetail(undefined);
            setForm(blank());
          }}
        >
          添加服务
        </button>
      </div>
      {error && (
        <div className="proj-alert" role="alert">
          <span>{error}</span>
          <button type="button" className="proj-btn" onClick={() => void load()}>重试</button>
        </div>
      )}
      {notice && <p className="proj-hint" role="status">{notice}</p>}
      <div className="lib-skill-layout">
        <ul className="lib-skill-list" aria-label="MCP 服务列表">
          {servers.map((server) => (
            <li key={server.connectionId}>
              <button
                type="button"
                className={'lib-skill-row' + (selected === server.connectionId ? ' active' : '')}
                onClick={() => void select(server.connectionId)}
              >
                <strong>{server.name}</strong>
                <small>
                  {server.config.transport.type} · {server.enabled ? server.state : '已停用'} · 工具 {server.catalog?.toolCount ?? 0}
                </small>
              </button>
            </li>
          ))}
          {!servers.length && <li className="lib-hint">尚未配置 MCP 服务</li>}
        </ul>
        <section className="lib-skill-detail" aria-label="MCP 服务详情">
          <h3>{detail ? '编辑服务 ' + detail.connectionId : '添加 MCP 服务'}</h3>
          <div className="lib-toolbar">
            <label className="proj-field">
              <span>连接标识</span>
              <input value={form.connectionId} disabled={!!detail} onChange={(event) => setForm({ ...form, connectionId: event.target.value })} />
            </label>
            <label className="proj-field">
              <span>显示名称</span>
              <input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
            </label>
            <label className="proj-field">
              <span>传输</span>
              <select value={form.type} onChange={(event) => setForm({ ...form, type: event.target.value as any })}>
                <option value="stdio">stdio（本机命令）</option>
                <option value="streamable-http">Streamable HTTP</option>
              </select>
            </label>
            <label className="proj-field">
              <span>加载方式</span>
              <select value={form.toolLoading} onChange={(event) => setForm({ ...form, toolLoading: event.target.value as any })}>
                <option value="on-demand">按需加载</option>
                <option value="eager">首轮直接加载</option>
              </select>
            </label>
          </div>
          {form.type === 'stdio' ? (
            <>
              <label className="proj-field">
                <span>程序</span>
                <input value={form.command} onChange={(event) => setForm({ ...form, command: event.target.value })} />
              </label>
              <label className="proj-field">
                <span>参数（空格分隔）</span>
                <input value={form.args} onChange={(event) => setForm({ ...form, args: event.target.value })} />
              </label>
              <label className="proj-field">
                <span>环境变量 JSON（可用 ${'{credential:引用名}'}）</span>
                <textarea rows={3} value={form.env} onChange={(event) => setForm({ ...form, env: event.target.value })} />
              </label>
            </>
          ) : (
            <>
              <label className="proj-field">
                <span>URL</span>
                <input value={form.url} onChange={(event) => setForm({ ...form, url: event.target.value })} />
              </label>
              <label className="proj-field">
                <span>请求头 JSON（可用 ${'{credential:引用名}'}）</span>
                <textarea rows={3} value={form.headers} onChange={(event) => setForm({ ...form, headers: event.target.value })} />
              </label>
            </>
          )}
          <div className="lib-toolbar">
            <button type="button" className="proj-btn primary" disabled={busy} onClick={() => void save()}>保存</button>
            {detail && (
              <>
                <button type="button" className="proj-btn" disabled={busy} onClick={() => void runAction('probe')}>测试连接</button>
                <button type="button" className="proj-btn" disabled={busy} onClick={() => void runAction(detail.enabled ? 'disable' : 'enable')}>
                  {detail.enabled ? '停用' : '启用'}
                </button>
                <button type="button" className="proj-btn" disabled={busy} onClick={() => void runAction('refresh')}>刷新目录</button>
                <button type="button" className="proj-btn" disabled={busy} onClick={() => void runAction('restart')}>重启连接</button>
                <button type="button" className="proj-btn danger" disabled={busy} onClick={() => void deleteService()}>删除服务</button>
              </>
            )}
          </div>
          {detail && (
            <>
              <p className="lib-hint">
                状态 {detail.state} · 配置版本 v{detail.config.version} · 活动连接 {detail.activeLeases} · 指纹 {detail.fingerprint?.slice(0, 19)}…
              </p>
              {detail.lastError && <p className="proj-alert">{detail.lastError.code}: {detail.lastError.message}</p>}
              <section>
                <h4>工具</h4>
                {!tools.length && <p className="proj-hint">暂无工具目录缓存。</p>}
                {tools.map((tool) => (
                  <div key={tool.rawName} className="lib-tool-param">
                    <div className="lib-row-title">
                      <code>{tool.publicName}</code>
                      <span className="lib-code">{tool.rawName}</span>
                    </div>
                    <p className="lib-hint">{tool.description}</p>
                  </div>
                ))}
              </section>
              <section>
                <h4>工程绑定与授权</h4>
                <div className="lib-toolbar">
                  <label className="proj-field">
                    <span>逻辑别名</span>
                    <input value={alias} placeholder="github" onChange={(event) => setAlias(event.target.value)} />
                  </label>
                  <button type="button" className="proj-btn" onClick={() => void bind()}>绑定到工程</button>
                </div>
                {aliases.map((serverId) => (
                  <div key={serverId}>
                    <strong>{serverId} → {detail.connectionId}</strong>
                    {tools.map((tool) => (
                      <label key={tool.rawName} className="proj-field">
                        <span>{tool.publicName}</span>
                        <select
                          value={workspace?.value.mcpGrants?.[serverId]?.[tool.rawName] ?? 'deny'}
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
                <p className="lib-hint">凭据仅写入本机，回读只显示是否已配置。{detail.fingerprint ? '' : ''}</p>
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
