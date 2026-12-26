import { useEffect, useRef, useState } from 'react';
import { PlusIcon } from 'lucide-react';
import type { Catalog, ModelResource, ProjectInfo, Provider, Resource } from '@weave/contracts';
import { providerApi } from '../api/library';
import { projects } from '../api/projects';
import { notifyError, notifySuccess } from '../lib/notify';
import { describeProjectError } from '../projects/logic';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import ProviderEditor from './ProviderEditor';
import ProviderTestDialog from './ProviderTestDialog';
import ModelDeleteDialog from './ModelDeleteDialog';

type Props = {
  providerToRepair?: string;
  onRepairOpened?: () => void;
  project: ProjectInfo;
  catalog?: Catalog;
  resourcesError?: string;
  onReloadResources: () => Promise<void> | void;
  onReloadProject: () => Promise<unknown> | unknown;
  onProjectUpdate: (project: ProjectInfo) => void;
};

export default function ModelSettings(props: Props) {
  const { project, catalog, resourcesError, onReloadResources, onReloadProject, onProjectUpdate } =
    props;
  const [editing, setEditing] = useState<Resource<Provider> | 'new'>();
  const { providerToRepair, onRepairOpened } = props;
  const [focusKey, setFocusKey] = useState(false);
  useEffect(() => {
    if (!providerToRepair || !catalog) return;
    const provider = catalog.providers.find((row) => row.id === providerToRepair);
    if (provider) {
      setEditing(provider);
      setFocusKey(true);
    }
    onRepairOpened?.();
  }, [catalog, providerToRepair, onRepairOpened]);
  const [testing, setTesting] = useState<Resource<Provider>>();
  const [deleting, setDeleting] = useState<Resource<Provider>>();
  const trigger = useRef<HTMLElement | null>(null);
  const notify = notifySuccess;
  const report = notifyError;
  const [busy, setBusy] = useState(false);
  async function refresh() {
    await onReloadResources();
    await onReloadProject();
  }
  async function changeDefault(value: string) {
    setBusy(true);
    try {
      onProjectUpdate(await projects.update(project.id, { defaultModelId: value || null }));
      notify('已更新工程默认模型');
    } catch (error) {
      report(describeProjectError(error, 'library'));
    } finally {
      setBusy(false);
    }
  }
  const providers = [...(catalog?.providers ?? [])].sort(
    (a, b) => Number(b.id === 'default') - Number(a.id === 'default'),
  );
  const models = catalog?.models ?? [];
  const deleteCount = deleting ? models.filter(m => m.value.providerId === deleting.id).length : 0;
  const active = project.defaultModelId || 'default';
  const available = models.filter((m) => providers.some((p) => p.id === m.value.providerId));
  const label = (m: Resource<ModelResource>) =>
    [providers.find((p) => p.id === m.value.providerId)?.value.name,
      m.value.name !== '默认模型' && m.value.name !== m.value.id ? m.value.name : '', m.value.id]
      .filter(Boolean).join(' · ');
  const defaultItems = [
    ...(available.some((m) => m.id === active)
      ? []
      : [{
          value: active,
          label: available.length ? '原模型不可用，请重新选择' : '暂无可用模型，请添加模型提供商',
          disabled: true,
        }]),
    ...available.map((m) => ({ value: m.id, label: label(m), disabled: false })),
  ];
  const activeLabel =
    defaultItems.find((item) => item.value === active)?.label ?? available[0]?.id ?? '';
  const editor = (row?: Resource<Provider>) => (
    <ProviderEditor
      focusKey={focusKey}
      row={row}
      models={models.filter((m) => m.value.providerId === row?.id)}
      onCancel={() => {
        setFocusKey(false);
        setEditing(undefined);
      }}
      onSaved={async () => {
        setFocusKey(false);
        setEditing(undefined);
        await refresh();
      }}
    />
  );
  return (
    <div className="model-settings flex flex-col gap-3">
      {resourcesError && (
        <InlineAlert
          tone="destructive"
          action={{ label: '重试', onClick: () => void onReloadResources() }}
        >
          {resourcesError}
        </InlineAlert>
      )}
      {!catalog ? (
        <div
          className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
          role="status"
        >
          <Spinner aria-hidden="true" className="size-3.5" />
          正在读取模型…
        </div>
      ) : (
        <>
          <Field>
            <FieldLabel htmlFor="model-default">工程默认模型</FieldLabel>
            <Select
              items={defaultItems.map(({ label: itemLabel, value }) => ({ label: itemLabel, value }))}
              value={active}
              disabled={busy || !!editing || !available.length}
              onValueChange={(value) => {
                if (value == null) return;
                const next = String(value);
                if (next === active) return;
                void changeDefault(next === 'default' ? '' : next);
              }}
            >
              <SelectTrigger id="model-default" className="w-full">
                <SelectValue>{activeLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {defaultItems.map((item) => (
                    <SelectItem key={item.value} value={item.value} disabled={item.disabled}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <FieldDescription>
              API 密钥仅保存在本机。未单独指定模型的角色使用工程默认模型。
            </FieldDescription>
          </Field>
          {providers.map((row) => {
            const list = models.filter((m) => m.value.providerId === row.id);
            const configured = row.value.available;
            const masked = row.id.startsWith('~');
            const editingThis = typeof editing === 'object' && editing.id === row.id;
            return (
              <Card key={row.id} size="sm" className="model-provider">
                <CardHeader className="model-bar flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <CardTitle className="model-provider-name">
                      {masked ? '配置与密钥冲突，请删除后重新添加' : row.id === 'default' && row.value.name === 'DeepSeek'
                        ? 'DeepSeek API'
                        : row.value.name}
                    </CardTitle>
                    <Badge
                      variant={configured ? 'success' : 'secondary'}
                      className="model-status"
                      data-ready={!!configured}
                    >
                      {configured ? '已配置 API 密钥' : '未配置 API 密钥'}
                    </Badge>
                  </div>
                  <CardAction className="model-actions flex flex-wrap items-center gap-1.5 self-center">
                    {(typeof editing !== 'object' || editing.id !== row.id) && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy || !!editing || masked || !list.length}
                          onClick={(e) => {
                            trigger.current = e.currentTarget;
                            setTesting(row);
                          }}
                        >
                          测试连接
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy || !!editing || masked}
                          onClick={() => setEditing(row)}
                        >
                          编辑
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={!!editing || busy}
                          onClick={() => setDeleting(row)}
                        >
                          删除
                        </Button>
                      </>
                    )}
                  </CardAction>
                </CardHeader>
                {editingThis ? (
                  <CardContent className="min-w-0">{editor(editing)}</CardContent>
                ) : (
                  <CardContent className="model-summary text-xs text-muted-foreground">
                    {list.map((m) => m.value.id).join(' · ') || '尚未添加模型'}
                  </CardContent>
                )}
              </Card>
            );
          })}
          {editing === 'new' ? (
            <Card size="sm" className="model-provider">
              <CardContent className="min-w-0">{editor()}</CardContent>
            </Card>
          ) : (
            !editing && (
                <Button
                  type="button"
                  variant="outline"
                  className="model-add"
                  disabled={busy}
                  onClick={() => setEditing('new')}
                >
                  <PlusIcon data-icon="inline-start" aria-hidden="true" />
                  添加模型提供商
                </Button>
            )
          )}
          {deleting && (
            <ModelDeleteDialog
              title="是否删除模型提供商？"
              confirmLabel="确认删除"
              onClose={() => setDeleting(undefined)}
              onConfirm={async () => {
                await providerApi.remove(deleting.id, deleting.version);
                await refresh();
                notify('已删除模型提供商');
              }}
            >
              <p>
                将删除本机的提供商「<strong>{deleting.value.name}</strong>」
                {deleteCount > 0 && `及其下的 ${deleteCount} 个模型`}，并清除为它保存的 API 密钥。
              </p>
              <p>此操作无法撤销。{deleteCount > 0 && '使用这些模型的工程和角色需要重新选择模型。'}</p>
            </ModelDeleteDialog>
          )}
          {testing && (
            <ProviderTestDialog
              trigger={trigger}
              provider={testing}
              models={models.filter((m) => m.value.providerId === testing.id)}
              defaultModelId={active}
              onClose={() => setTesting(undefined)}
            />
          )}
        </>
      )}
    </div>
  );
}
