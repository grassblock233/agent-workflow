import { useId } from 'react';
import { TriangleAlertIcon, WrenchIcon } from 'lucide-react';
import type { Resource, Workspace } from '@weave/contracts';
import type { LibraryAgent } from '../api/library';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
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
import {
  GRANT_LABEL,
  stateText,
  toolParamText,
  type McpServer,
  type McpToolInfo,
} from './McpEditorParts';

/** 服务状态与诊断（只读）。 */
export function McpStatusSection({
  detail,
  probeText,
}: {
  detail: McpServer;
  probeText: string;
}) {
  return (
    <section className="lib-section flex flex-col gap-1" aria-label="服务状态">
      <h4 className="text-sm font-semibold">状态与诊断</h4>
      <p className="lib-hint text-xs text-muted-foreground">
        连接状态 {stateText(detail)} · 本机指纹{' '}
        {detail.fingerprint ? detail.fingerprint.slice(0, 19) + '…' : '未提供'}
      </p>
      <p className="lib-hint text-xs text-muted-foreground">
        活动连接 {detail.activeLeases} · 上次成功目录{' '}
        {detail.catalog
          ? (detail.cachedAt ? new Date(detail.cachedAt).toLocaleString('zh-CN') : '有缓存') +
            '（工具 ' + detail.catalog.toolCount + ' 个' + (detail.catalog.stale ? '，已过期' : '') + '）'
          : '无缓存'}
      </p>
      <p className="lib-hint text-xs text-muted-foreground">测试结果：{probeText}</p>
      {detail.lastError && (
        <Alert variant="destructive" className="w-fit max-w-full">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription>
            最近错误 {detail.lastError.code}: {detail.lastError.message}
          </AlertDescription>
        </Alert>
      )}
      {detail.missingCredentials?.length ? (
        <Alert variant="warning" className="w-fit max-w-full">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription>缺少凭据：{detail.missingCredentials.join('、')}</AlertDescription>
        </Alert>
      ) : null}
      {detail.cleanupPending?.message && (
        <Alert variant="warning" className="w-fit max-w-full">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription>清理未确认：{detail.cleanupPending.message}</AlertDescription>
        </Alert>
      )}
    </section>
  );
}

/** 工具目录：原始名称、参数、当前工程授权与已绑定角色数。 */
export function McpToolCatalogSection({
  tools,
  aliases,
  workspace,
  rolesForTool,
}: {
  tools: McpToolInfo[];
  aliases: string[];
  workspace?: Resource<Workspace>;
  rolesForTool: (names: string[], rawName: string) => LibraryAgent[];
}) {
  return (
    <section className="lib-section flex flex-col gap-2" aria-label="工具目录">
      <h4 className="text-sm font-semibold">工具目录</h4>
      <p className="lib-hint text-xs text-muted-foreground">
        工具行显示原始名称、参数、当前工程授权与已绑定角色数；授予策略在下方“当前工程绑定与授权”中修改。
      </p>
      {!tools.length && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <WrenchIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>暂无工具目录缓存。</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      <ItemGroup className="gap-2">
        {tools.map((tool) => {
          const params = toolParamText(tool);
          const grants = aliases.map(
            (serverId) =>
              serverId +
              '：' +
              (GRANT_LABEL[workspace?.value.mcpGrants?.[serverId]?.[tool.rawName] ?? 'deny'] ?? '禁止'),
          );
          const roleCount = rolesForTool(aliases, tool.rawName).length;
          return (
            <Item
              key={tool.rawName}
              variant="outline"
              className="lib-tool-param flex-col items-stretch gap-1.5"
            >
              <div className="lib-row-title flex flex-wrap items-center gap-2">
                <code className="font-mono text-sm font-semibold">{tool.publicName}</code>
                <span className="lib-code min-w-0 wrap-anywhere text-xs text-muted-foreground">{tool.rawName}</span>
              </div>
              <p className="lib-hint text-xs text-muted-foreground">{tool.description}</p>
              <p className="lib-hint text-xs text-muted-foreground">
                参数 {params.count} 个
                {params.names.length ? '（' + params.names.join('、') + '）' : ''}
                {params.required.length ? ' · 必填 ' + params.required.join('、') : ''}
              </p>
              <p className="lib-hint text-xs text-muted-foreground">
                当前工程授权：{grants.length ? grants.join('；') : '未绑定当前工程'} · 已绑定角色 {roleCount}
              </p>
            </Item>
          );
        })}
      </ItemGroup>
    </section>
  );
}

const GRANT_ITEMS = Object.entries(GRANT_LABEL).map(([value, label]) => ({ value, label }));

/** 当前工程绑定与工具授权：别名绑定 + 每个工具的授权策略（受控 Select）。 */
export function McpBindingsSection({
  detail,
  tools,
  aliases,
  workspace,
  boundRoles,
  alias,
  busy,
  onAliasChange,
  onBind,
  onSaveGrant,
}: {
  detail: McpServer;
  tools: McpToolInfo[];
  aliases: string[];
  workspace?: Resource<Workspace>;
  boundRoles: LibraryAgent[];
  alias: string;
  busy: boolean;
  onAliasChange: (value: string) => void;
  onBind: () => void;
  onSaveGrant: (serverId: string, tool: string, grant: string) => void;
}) {
  const baseId = useId();
  return (
    <section className="lib-section flex flex-col gap-2" aria-label="当前工程绑定与授权">
      <h4 className="text-sm font-semibold">当前工程绑定与授权</h4>
      <p className="lib-hint text-xs text-muted-foreground">
        工程绑定与工具授权只对当前工程生效，保存前会核对服务目标指纹；未绑定别名或授权为禁止的工具不会出现在角色可调用范围。
      </p>
      <p className="lib-hint text-xs text-muted-foreground">
        当前工程已绑定别名：{aliases.length ? aliases.join('、') : '无'} · 已绑定角色 {boundRoles.length} 个
        {boundRoles.length
          ? '（' + boundRoles.map((agent) => agent.name || agent.id).join('、') + '）'
          : ''}
      </p>
      <div className="lib-toolbar flex flex-wrap items-end gap-2">
        <Field className="min-w-40 flex-1">
          <FieldLabel htmlFor="mcp-alias">逻辑别名</FieldLabel>
          <Input
            id="mcp-alias"
            value={alias}
            placeholder="github"
            onChange={(event) => onAliasChange(event.target.value)}
          />
        </Field>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onBind}>
          绑定到工程
        </Button>
      </div>
      {aliases.map((serverId, aliasIndex) => (
        <div key={serverId} className="flex flex-col gap-2">
          <strong className="text-sm font-semibold">
            {serverId} → {detail.connectionId}
          </strong>
          {tools.map((tool, toolIndex) => {
            const grantId = baseId + '-grant-' + aliasIndex + '-' + toolIndex;
            return (
              <Field key={tool.rawName}>
                <FieldLabel htmlFor={grantId}>{tool.publicName}</FieldLabel>
                <Select
                  items={GRANT_ITEMS}
                  value={workspace?.value.mcpGrants?.[serverId]?.[tool.rawName] ?? 'deny'}
                  disabled={busy}
                  onValueChange={(value) => {
                    if (value != null) onSaveGrant(serverId, tool.rawName, String(value));
                  }}
                >
                  <SelectTrigger
                    id={grantId}
                    aria-label={'工具授权 ' + serverId + ' ' + tool.publicName}
                    className="w-full sm:w-48"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {GRANT_ITEMS.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
            );
          })}
        </div>
      ))}
    </section>
  );
}

/** 凭据引用：只写入、不回读；列表只显示引用名与是否已配置。 */
export function McpCredentialsSection({
  credentials,
  secretRef,
  secret,
  onSecretRefChange,
  onSecretChange,
  onSave,
}: {
  credentials: { ref: string; configured: boolean; version: number }[];
  secretRef: string;
  secret: string;
  onSecretRefChange: (value: string) => void;
  onSecretChange: (value: string) => void;
  onSave: () => void;
}) {
  return (
    <section className="lib-section flex flex-col gap-2">
      <h4 className="text-sm font-semibold">凭据引用</h4>
      <p className="lib-hint text-xs text-muted-foreground">
        凭据仅写入本机，回读只显示是否已配置；在环境变量或请求头中使用 {'${credential:引用名}'}。
      </p>
      <div className="lib-toolbar flex flex-wrap items-end gap-2">
        <Field className="min-w-40 flex-1">
          <FieldLabel htmlFor="mcp-secret-ref">引用名</FieldLabel>
          <Input
            id="mcp-secret-ref"
            value={secretRef}
            onChange={(event) => onSecretRefChange(event.target.value)}
          />
        </Field>
        <Field className="min-w-40 flex-1">
          <FieldLabel htmlFor="mcp-secret">密钥</FieldLabel>
          <Input
            id="mcp-secret"
            type="password"
            value={secret}
            onChange={(event) => onSecretChange(event.target.value)}
          />
        </Field>
        <Button type="button" variant="outline" size="sm" onClick={onSave}>
          保存凭据
        </Button>
      </div>
      <ul className="lib-hint flex flex-col gap-1 text-xs text-muted-foreground">
        {credentials.map((entry) => (
          <li key={entry.ref}>
            {entry.ref} · {entry.configured ? '已配置' : '未配置'}
          </li>
        ))}
      </ul>
    </section>
  );
}
