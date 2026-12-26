import { TriangleAlertIcon } from 'lucide-react';
import type { LibraryAgent } from '../api/library';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import type { McpServerReferences, McpTransport } from './McpEditorParts';

export type McpProbeConfirm = {
  draft: Record<string, unknown>;
  args: string[];
  envKeys: string[];
  refs: string[];
  host: string;
  cwd: string;
};

export type McpConfirmAction =
  | { kind: 'save' }
  | { kind: 'enable' }
  | { kind: 'disable' }
  | { kind: 'delete' }
  | ({ kind: 'probe' } & McpProbeConfirm);

/** 测试连接确认：展示即将启动的程序/参数或目标主机、凭据引用名，确认前不保存。 */
export function McpProbeConfirmPanel({
  transport,
  confirm,
  busy,
  onConfirm,
  onCancel,
}: {
  transport: 'stdio' | 'streamable-http';
  confirm: McpProbeConfirm;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const command = (confirm.draft.transport as McpTransport | undefined)?.command;
  return (
    <section className="lib-section flex flex-col gap-2" aria-label="测试连接确认">
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={3} className="text-sm font-semibold">
            测试连接确认（保存前测试草稿）
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {transport === 'stdio' ? (
            <>
              <p className="text-xs text-muted-foreground">
                程序：<code>{String(command)}</code>
              </p>
              <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                参数（分项）：
                {confirm.args.length
                  ? confirm.args.map((arg, index) => (
                      <code key={index} className="mr-1.5">
                        {arg || '""'}
                      </code>
                    ))
                  : '（无）'}
              </p>
              <p className="text-xs text-muted-foreground">
                工作目录：<code>{confirm.cwd || '继承本机服务进程工作目录'}</code>
              </p>
              <p className="text-xs text-muted-foreground">
                环境变量名：{confirm.envKeys.length ? confirm.envKeys.join('、') : '（无）'}
                {confirm.refs.length ? ' · 凭据引用名：' + confirm.refs.join('、') : ''}
              </p>
              <InlineAlert tone="warning">
                确认后将启动本机进程并执行工具发现，测试完成后关闭进程；不会保存配置或注册业务工具。
              </InlineAlert>
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                目标主机：<code>{confirm.host || '尚未填写 URL'}</code>
              </p>
              <p className="text-xs text-muted-foreground">
                凭据引用名：{confirm.refs.length ? confirm.refs.join('、') : '（无）'}
              </p>
              <InlineAlert tone="warning">
                确认后将连接目标主机并读取工具目录，不会保存配置或注册业务工具。
              </InlineAlert>
            </>
          )}
        </CardContent>
        <CardFooter className="lib-toolbar flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={onConfirm}>
            确认并测试
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            取消测试
          </Button>
        </CardFooter>
      </Card>
    </section>
  );
}

const ACTION_META = {
  save: {
    aria: '保存修改确认',
    title: (connectionId: string) => '确认保存对 ' + connectionId + ' 的修改',
    description:
      '修改会改变服务目标或加载方式，旧工程绑定目标随即失效，需要重新绑定并确认授权；活动连接会被断开重建。',
    confirm: '确认保存修改',
  },
  enable: {
    aria: '启用服务确认',
    title: (connectionId: string) => '确认启用 ' + connectionId,
    description:
      '启用会连接该服务并读取工具目录（可能启动本机进程或连接远端主机）；工程授权与角色绑定不会自动放宽。',
    confirm: '确认启用',
  },
  disable: {
    aria: '停用服务确认',
    title: (connectionId: string) => '确认停用 ' + connectionId,
    description:
      '停用会断开活动连接并阻止新运行加载该服务；已绑定工程需要重新启用，工具授权保留。',
    confirm: '确认停用',
  },
  delete: {
    aria: '删除服务确认',
    title: (connectionId: string) => '确认删除 ' + connectionId,
    description:
      '删除会移除本机共享配置及其凭据引用解析入口；已绑定工程与角色绑定需要修复。',
    confirm: '确认删除',
  },
} as const;

/** 保存/启用/停用/删除的确认区：列出当前工程与已知工程的引用与活动连接范围。 */
export function McpActionConfirmPanel({
  kind,
  connectionId,
  aliases,
  boundRoles,
  activeLeases,
  otherProjects,
  references,
  busy,
  deleteDisabled,
  onConfirm,
  onCancel,
}: {
  kind: 'save' | 'enable' | 'disable' | 'delete';
  connectionId: string;
  aliases: string[];
  boundRoles: LibraryAgent[];
  activeLeases: number;
  otherProjects: { projectId: string; name?: string }[];
  references?: McpServerReferences;
  busy: boolean;
  deleteDisabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const meta = ACTION_META[kind];
  const deleting = kind === 'delete';
  return (
    <section className="lib-section flex flex-col gap-2" aria-label={meta.aria}>
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={3} className="text-sm font-semibold">
            {meta.title(connectionId)}
          </CardTitle>
          <CardDescription>{meta.description}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>
            已知影响范围：工程绑定 {aliases.length ? aliases.join('、') : '无'} · 已绑定角色{' '}
            {boundRoles.length} 个
            {boundRoles.length
              ? '（' + boundRoles.map((agent) => agent.name || agent.id).join('、') + '）'
              : ''}{' '}
            · 活动连接 {activeLeases} · 其他已知工程{' '}
            {otherProjects.length
              ? otherProjects.map((entry) => entry.name || entry.projectId).join('、')
              : '无'}
          </p>
          {!references && (
            <InlineAlert tone="warning">
              未能读取其他工程引用范围；本机已知影响范围以上述当前工程数据为准。
            </InlineAlert>
          )}
          {deleting && activeLeases > 0 && (
            <Alert variant="destructive" className="w-fit max-w-full">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>
                仍有 {activeLeases} 个活动连接，需等待运行结束或停用后释放，当前不能删除。
              </AlertDescription>
            </Alert>
          )}
          {kind === 'save' && (
            <p className="lib-hint text-xs text-muted-foreground">
              保存后请重新测试并在工程中重新确认绑定目标与工具授权。
            </p>
          )}
        </CardContent>
        <CardFooter className="lib-toolbar flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={deleting ? 'destructive' : 'default'}
            size="sm"
            disabled={busy || (deleting && deleteDisabled)}
            onClick={onConfirm}
          >
            {meta.confirm}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
        </CardFooter>
      </Card>
    </section>
  );
}
