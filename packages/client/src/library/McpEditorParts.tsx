import { NetworkIcon } from 'lucide-react';
import { cn } from 'cn';
import type { LibraryAgent } from '../api/library';
import { Badge } from '@/components/ui/badge';
import { CountBadge } from '@/components/patterns/count-badge';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Item, ItemGroup } from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

export type McpTransport = {
  type: 'stdio' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
};
export type McpServer = {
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
    transport: McpTransport;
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
export type McpToolInfo = {
  rawName: string;
  publicName: string;
  description: string;
  digest: string;
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
};
export type McpServerReferences = {
  connectionId: string;
  projects: {
    projectId: string;
    name?: string;
    bindings: { serverId: string; targetDigest: string }[];
  }[];
};
export type McpFormState = {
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
export type McpProbeState = {
  ok: boolean;
  key: string;
  connectionId: string;
  tools: string[];
  closed: boolean;
  cleanupPending: boolean;
  error?: string;
  draft: boolean;
};

export const GRANT_LABEL: Record<string, string> = { deny: '禁止', ask: '每次询问', allow: '允许' };
export const STATE_LABEL: Record<string, string> = {
  disabled: '已停用',
  idle: '空闲',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  'waiting-credentials': '等待凭据',
  failed: '连接失败',
  'cleanup-pending': '清理未确认',
};

export function stateText(server: McpServer) {
  return server.enabled ? (STATE_LABEL[server.state] ?? server.state) : '已停用';
}

export function toolParamText(tool: McpToolInfo) {
  const properties = tool.inputSchema?.properties ?? {};
  const names = Object.keys(properties);
  const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema!.required : [];
  return { count: names.length, names, required };
}

/** MCP 服务列表：可点击行使用 Item，保留 `.lib-skill-list`/`.lib-skill-row`/`.cap-state` 钩子。 */
export function McpServerList({
  servers,
  selected,
  boundAliasesFor,
  rolesForAliases,
  onSelect,
}: {
  servers: McpServer[];
  selected?: string;
  boundAliasesFor: (connectionId: string) => string[];
  rolesForAliases: (names: string[]) => LibraryAgent[];
  onSelect: (connectionId: string) => void;
}) {
  return (
    <div className="cap-directory flex min-w-0 flex-col gap-2 rounded-[min(var(--radius-4xl),24px)] bg-card p-3 shadow-sm ring-1 ring-foreground/5">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        服务列表
        <CountBadge className="studio-count">{servers.length}</CountBadge>
      </h3>
      <ItemGroup className="lib-skill-list m-0 grid list-none gap-1 p-0 max-[900px]:max-h-60 max-[900px]:overflow-auto" aria-label="MCP 服务列表">
        {servers.map((server) => {
          const rowAliases = boundAliasesFor(server.connectionId);
          const rowRoles = rolesForAliases(rowAliases);
          return (
            <li key={server.connectionId} role="listitem" className="flex min-w-0">
              <Item
                render={<button type="button" />}
                variant="interactive"
                size="xs"
                className={cn(
                  'lib-skill-row flex-col items-stretch gap-1 text-left aria-[current=true]:bg-muted',
                  selected === server.connectionId && 'active',
                )}
                aria-current={selected === server.connectionId ? 'true' : undefined}
                onClick={() => onSelect(server.connectionId)}
              >
                <strong className="flex items-center gap-1.5 text-sm font-medium">
                  <NetworkIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  {server.name}
                </strong>
                <small className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <Badge
                    variant={server.enabled && server.state === 'connected' ? 'success' : 'secondary'}
                    className="cap-state"
                    data-enabled={server.enabled}
                  >
                    {stateText(server)}
                  </Badge>
                  {server.config.transport.type} · 工具 {server.catalog?.toolCount ?? 0} · 工程绑定{' '}
                  {rowAliases.length} · 角色 {rowRoles.length}
                </small>
              </Item>
            </li>
          );
        })}
      </ItemGroup>
      {!servers.length && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <NetworkIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>尚未配置 MCP 服务</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  );
}

const TRANSPORT_ITEMS = [
  { value: 'stdio', label: 'stdio（本机命令）' },
  { value: 'streamable-http', label: 'Streamable HTTP' },
];
const TOOL_LOADING_ITEMS = [
  { value: 'on-demand', label: '按需加载' },
  { value: 'eager', label: '首轮直接加载' },
];

/** 本机共享配置字段：连接标识、显示名称、传输、加载方式与 stdio/HTTP 分支字段。 */
export function McpServerFields({
  form,
  editing,
  onUpdate,
}: {
  form: McpFormState;
  editing: boolean;
  onUpdate: (patch: Partial<McpFormState>) => void;
}) {
  return (
    <div className="cap-fields flex flex-col gap-3">
      <FieldGroup className="cap-fields grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="mcp-connection-id">连接标识</FieldLabel>
          <Input
            id="mcp-connection-id"
            value={form.connectionId}
            disabled={editing}
            onChange={(event) => onUpdate({ connectionId: event.target.value })}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="mcp-name">显示名称</FieldLabel>
          <Input
            id="mcp-name"
            value={form.name}
            onChange={(event) => onUpdate({ name: event.target.value })}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="mcp-transport">传输</FieldLabel>
          <Select
            items={TRANSPORT_ITEMS}
            value={form.type}
            onValueChange={(value) => {
              if (value != null) onUpdate({ type: String(value) as McpFormState['type'] });
            }}
          >
            <SelectTrigger id="mcp-transport" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {TRANSPORT_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor="mcp-tool-loading">加载方式</FieldLabel>
          <Select
            items={TOOL_LOADING_ITEMS}
            value={form.toolLoading}
            onValueChange={(value) => {
              if (value != null)
                onUpdate({ toolLoading: String(value) as McpFormState['toolLoading'] });
            }}
          >
            <SelectTrigger id="mcp-tool-loading" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {TOOL_LOADING_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      </FieldGroup>
      <FieldGroup className="cap-fields grid grid-cols-1 gap-3 sm:grid-cols-2">
        {form.type === 'stdio' ? (
          <>
            <Field>
              <FieldLabel htmlFor="mcp-command">程序</FieldLabel>
              <Input
                id="mcp-command"
                value={form.command}
                onChange={(event) => onUpdate({ command: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="mcp-args">参数（空格分隔）</FieldLabel>
              <Input
                id="mcp-args"
                value={form.args}
                onChange={(event) => onUpdate({ args: event.target.value })}
              />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="mcp-cwd">工作目录（可选）</FieldLabel>
              <Input
                id="mcp-cwd"
                value={form.cwd}
                placeholder="留空继承本机服务进程工作目录"
                onChange={(event) => onUpdate({ cwd: event.target.value })}
              />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="mcp-env">
                环境变量 JSON（可用 {'${credential:引用名}'}）
              </FieldLabel>
              <Textarea
                id="mcp-env"
                rows={3}
                value={form.env}
                onChange={(event) => onUpdate({ env: event.target.value })}
              />
            </Field>
          </>
        ) : (
          <>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="mcp-url">URL</FieldLabel>
              <Input
                id="mcp-url"
                value={form.url}
                onChange={(event) => onUpdate({ url: event.target.value })}
              />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="mcp-headers">
                请求头 JSON（可用 {'${credential:引用名}'}）
              </FieldLabel>
              <Textarea
                id="mcp-headers"
                rows={3}
                value={form.headers}
                onChange={(event) => onUpdate({ headers: event.target.value })}
              />
            </Field>
          </>
        )}
      </FieldGroup>
    </div>
  );
}
