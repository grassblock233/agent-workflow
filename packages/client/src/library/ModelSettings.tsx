import Select from '../primitives/Select';
import { useErrorToast, useSuccessToast } from '../primitives/SuccessToasts';
import { useEffect, useRef, useState } from 'react';
import type { Catalog, ModelResource, ProjectInfo, Provider, Resource } from '@weave/contracts';
import { providerApi } from '../api/library';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { describeProjectError } from '../projects/logic';
import ProviderEditor from './ProviderEditor';
import ProviderTestDialog from './ProviderTestDialog';
import ModelDeleteDialog from './ModelDeleteDialog';
import './model-settings.css';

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
  const notify = useSuccessToast();
  const report = useErrorToast();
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
    <div className="model-settings">
      {resourcesError && (
        <div role="alert">
          {resourcesError}{' '}
          <button className="proj-btn" onClick={() => void onReloadResources()}>
            重试
          </button>
        </div>
      )}
      {!catalog ? (
        <span>正在读取模型…</span>
      ) : (
        <>
          <label className="proj-field">
            <span className="proj-label">工程默认模型</span>
            <Select
              disabled={busy || !!editing || !available.length}
              value={active}
              onChange={(e) => void changeDefault(e.target.value === 'default' ? '' : e.target.value)}
            >
              {!available.some((m) => m.id === active) && (
                <option disabled value={active}>
                  {available.length ? '原模型不可用，请重新选择' : '暂无可用模型，请添加模型提供商'}
                </option>
              )}
              {available.map((m) => (
                <option key={m.id} value={m.id}>
                  {label(m)}
                </option>
              ))}
            </Select>
          </label>
          <p className="proj-hint">API 密钥仅保存在本机。未单独指定模型的角色使用工程默认模型。</p>
          {providers.map((row) => {
            const list = models.filter((m) => m.value.providerId === row.id);
            const configured = row.value.available;
            const masked = row.id.startsWith('~');
            return (
              <div key={row.id} className="model-provider">
                <div className="model-bar">
                  <strong>
                    {masked ? '配置与密钥冲突，请删除后重新添加' : row.id === 'default' && row.value.name === 'DeepSeek'
                      ? 'DeepSeek API'
                      : row.value.name}
                  </strong>
                  <span className="model-status" data-ready={!!configured}>
                    {configured ? '已配置 API 密钥' : '未配置 API 密钥'}
                  </span>
                  <div className="model-actions">
                    {(typeof editing !== 'object' || editing.id !== row.id) && (
                      <>
                        <button
                          className="proj-btn"
                          disabled={busy || !!editing || masked || !list.length}
                          onClick={(e) => {
                            trigger.current = e.currentTarget;
                            setTesting(row);
                          }}
                        >
                          测试连接
                        </button>
                        <button
                          className="proj-btn"
                          disabled={busy || !!editing || masked}
                          onClick={() => setEditing(row)}
                        >
                          编辑
                        </button>
                        <button
                          className="proj-btn danger"
                          disabled={!!editing || busy}
                          onClick={() => setDeleting(row)}
                        >
                          删除
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {typeof editing === 'object' && editing.id === row.id ? (
                  editor(editing)
                ) : (
                  <div className="model-summary">
                    {list.map((m) => m.value.id).join(' · ') || '尚未添加模型'}
                  </div>
                )}
              </div>
            );
          })}
          {editing === 'new'
            ? editor()
            : !editing && (
                <button className="proj-btn model-add" disabled={busy} onClick={() => setEditing('new')}>
                  <Icon name="plus-lg" size={14} />
                  添加模型提供商
                </button>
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
              将删除本机的提供商「<strong>{deleting.value.name}</strong>」
              {deleteCount > 0 && `及其下的 ${deleteCount} 个模型`}，并清除为它保存的 API 密钥。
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
