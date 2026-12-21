import { useErrorToast, useSuccessToast } from '../primitives/SuccessToasts';
import { useEffect, useRef, useState } from 'react';
import type { Catalog, ModelResource, ProjectInfo, Provider, Resource } from '@weave/contracts';
import { modelApi, providerApi } from '../api/library';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { modelOptionLabel, describeProjectError } from '../projects/logic';
import ModelDialog, { effortLabels, modelEffort } from './ModelDialog';
import ProviderDialog from './ProviderDialog';
import ProviderTestDialog from './ProviderTestDialog';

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

type ProviderTarget = { row?: Resource<Provider>; credentialFirst?: boolean };
type ModelTarget = { row?: Resource<ModelResource> };
type TestTarget = { provider: Resource<Provider>; initialModelId?: string };

export default function ModelLibrary({
  providerToRepair,
  onRepairOpened,
  project,
  catalog,
  resourcesError,
  onReloadResources,
  onReloadProject,
  onProjectUpdate,
}: Props) {
  const trigger = useRef<HTMLElement | null>(null);
  const [providerDialog, setProviderDialog] = useState<ProviderTarget>();
  const [modelDialog, setModelDialog] = useState<ModelTarget>();
  const [testDialog, setTestDialog] = useState<TestTarget>();
  const notify = useSuccessToast();
  const report = useErrorToast();
  const [busyKey, setBusyKey] = useState('');
  const [defaultBusy, setDefaultBusy] = useState(false);

  useEffect(() => {
    if (!providerToRepair || !catalog) return;
    const row = catalog.providers.find((p) => p.id === providerToRepair);
    if (row && !row.value.available) {
      trigger.current = document.getElementById('credential-' + row.id);
      setProviderDialog({ row, credentialFirst: true });
    } else if (!row) report('找不到对应的供应商，请检查模型配置。');
    onRepairOpened?.();
  }, [providerToRepair, catalog, onRepairOpened, report]);

  async function refresh() {
    await Promise.resolve(onReloadResources());
    try {
      await Promise.resolve(onReloadProject());
    } catch {
      // Resource changes are already visible; a stale project refresh is reported by the shell.
    }
  }

  async function setDefault(value: string) {
    setDefaultBusy(true);
    try {
      const updated = await projects.update(project.id, { defaultModelId: value || null });
      onProjectUpdate(updated);
      const label =
        value === ''
          ? '使用默认模型'
          : (catalog?.models.find((model) => model.id === value)?.value.name ?? value);
      notify('已更新工程默认模型：' + label);
    } catch (error) {
      report(describeProjectError(error, 'library'));
    } finally {
      setDefaultBusy(false);
    }
  }

  async function removeProvider(row: Resource<Provider>) {
    if (busyKey) return;
    const used = catalog?.models.filter((model) => model.value.providerId === row.id).length ?? 0;
    if (
      !confirm(
        `删除供应商“${row.value.name}”？` +
          (used ? `\n仍有 ${used} 个模型引用它，删除后这些模型将不可用。` : '') +
          '\n本机保存的凭据不会出现在页面中。',
      )
    )
      return;
    setBusyKey('provider:' + row.id);
    try {
      await providerApi.remove(row.id, row.version);
      await refresh();
      notify('已删除供应商“' + row.value.name + '”。');
    } catch (error) {
      report(describeProjectError(error, 'library'));
    } finally {
      setBusyKey('');
    }
  }

  async function removeModel(row: Resource<ModelResource>) {
    if (busyKey) return;
    if (
      !confirm(
        `删除模型“${row.value.name}”？` +
          (project.defaultModelId === row.id ? '\n它是当前工程的默认模型，删除后请重新选择默认模型。' : ''),
      )
    )
      return;
    setBusyKey('model:' + row.id);
    try {
      await modelApi.remove(row.id, row.version);
      await refresh();
      notify('已删除模型“' + row.value.name + '”。');
    } catch (error) {
      report(describeProjectError(error, 'library'));
    } finally {
      setBusyKey('');
    }
  }

  const defaultModel = catalog?.models.find((model) => model.id === project.defaultModelId);
  const missingDefault = !!project.defaultModelId && !!catalog && !defaultModel;

  return (
    <div className="lib-page">
      <header className="lib-head">
        <div>
          <h1>模型库</h1>
          <p>
            管理本机供应商、模型与凭据。凭据只保存在本机服务，不会写入工程目录；页面只显示“已设置/缺少”，不回显原文。
          </p>
        </div>
        <div className="lib-head-actions">
          <button
            type="button"
            className="proj-btn"
            onClick={() => {
              void refresh();
            }}
          >
            <Icon name="arrow-clockwise" size={14} /> 刷新
          </button>
        </div>
      </header>
      {resourcesError && (
        <div className="proj-alert" role="alert">
          <span>读取本机资源失败：{resourcesError}</span>
          <button type="button" className="proj-btn" onClick={() => void refresh()}>
            重试
          </button>
        </div>
      )}
      {!catalog && !resourcesError && (
        <p className="proj-hint" role="status">
          正在读取本机供应商与模型…
        </p>
      )}
      {catalog && (
        <>
          <section className="lib-card">
            <header className="lib-card-head">
              <div>
                <h2><Icon name="sliders" size={17} /> 工程默认模型</h2>
                <p>新角色和未显式指定模型的运行会优先使用它；可随时在模型库或工程设置中调整。</p>
              </div>
            </header>
            <div className="lib-default-row">
              <label className="proj-field">
                <span className="proj-label">当前默认模型</span>
                <select
                  aria-label="工程默认模型"
                  value={project.defaultModelId ?? ''}
                  disabled={defaultBusy}
                  onChange={(event) => void setDefault(event.target.value)}
                >
                  <option value="">使用默认模型（不指定工程覆盖）</option>
                  {catalog.models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {modelOptionLabel(model)}
                    </option>
                  ))}
                  {missingDefault && (
                    <option value={project.defaultModelId!}>{project.defaultModelId}（模型不存在）</option>
                  )}
                </select>
              </label>
              <p className="proj-hint">
                当前：
                {defaultModel ? modelOptionLabel(defaultModel) : (project.defaultModelId ?? '使用默认模型')}
                。默认模型只引用本机资源；分享工程时不会携带凭据。
              </p>
            </div>
          </section>

          <section className="lib-card">
            <header className="lib-card-head">
              <div>
                <h2><Icon name="diagram-3" size={17} /> 供应商</h2>
                <p>连接地址、协议与凭据状态。连接测试会发送一次最小模型请求。</p>
              </div>
              <button
                type="button"
                className="proj-btn primary"
                onClick={(event) => {
                  trigger.current = event.currentTarget;
                  setProviderDialog({});
                }}
              >
                <Icon name="plus-lg" size={14} /> 新建供应商
              </button>
            </header>
            {catalog.providers.length ? (
              <ul className="lib-list">
                {catalog.providers.map((provider) => {
                  const count = catalog.models.filter(
                    (model) => model.value.providerId === provider.id,
                  ).length;
                  return (
                    <li className="lib-row" key={provider.id}>
                      <div className="lib-row-main">
                        <div className="lib-row-title">
                          <strong>{provider.value.name}</strong>
                          <span className="proj-badge">{provider.value.protocol}</span>
                          <span className={'proj-badge ' + (provider.value.available ? '' : 'warn')}>
                            {provider.value.available ? '凭据可用' : '缺少凭据'}
                          </span>
                        </div>
                        <code className="lib-code">{provider.value.baseURL}</code>
                        <small>
                          {provider.id} · {count} 个模型
                          {provider.value.vendor ? ' · ' + provider.value.vendor : ''}
                        </small>
                      </div>
                      <div className="lib-row-actions">
                        <button
                          type="button"
                          className="proj-btn"
                          onClick={(event) => {
                            trigger.current = event.currentTarget;
                            setTestDialog({ provider });
                          }}
                        >
                          <Icon name="play-fill" size={12} /> 测试连接
                        </button>
                        <button
                          id={'credential-' + provider.id}
                          type="button"
                          className="proj-btn"
                          onClick={(event) => {
                            trigger.current = event.currentTarget;
                            setProviderDialog({ row: provider, credentialFirst: true });
                          }}
                        >
                          <Icon name="lock" size={12} /> 设置凭据
                        </button>
                        <button
                          type="button"
                          className="proj-btn"
                          onClick={(event) => {
                            trigger.current = event.currentTarget;
                            setProviderDialog({ row: provider });
                          }}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="proj-btn danger"
                          disabled={busyKey === 'provider:' + provider.id}
                          onClick={() => void removeProvider(provider)}
                        >
                          删除
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="lib-empty">
                <strong>还没有供应商</strong>
                <p>新建一个供应商后，可以添加模型并设置凭据。</p>
                <button
                  type="button"
                  className="proj-btn primary"
                  onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setProviderDialog({});
                  }}
                >
                  <Icon name="plus-lg" size={14} /> 新建供应商
                </button>
              </div>
            )}
          </section>

          <section className="lib-card">
            <header className="lib-card-head">
              <div>
                <h2><Icon name="cpu" size={17} /> 模型</h2>
                <p>模型 ID、上下文窗口、输出上限与工具能力。默认模型可在上方选择。</p>
              </div>
              <button
                type="button"
                className="proj-btn primary"
                onClick={(event) => {
                  trigger.current = event.currentTarget;
                  setModelDialog({});
                }}
              >
                <Icon name="plus-lg" size={14} /> 新建模型
              </button>
            </header>
            {catalog.models.length ? (
              <ul className="lib-list">
                {catalog.models.map((model) => {
                  const provider = catalog.providers.find((row) => row.id === model.value.providerId);
                  const isDefault = project.defaultModelId === model.id;
                  return (
                    <li className="lib-row" key={model.id}>
                      <div className="lib-row-main">
                        <div className="lib-row-title">
                          <strong>{model.value.name}</strong>
                          {isDefault && <span className="proj-badge">工程默认</span>}
                          <span className={'proj-badge ' + (provider?.value.available ? '' : 'warn')}>
                            {provider?.value.available ? '凭据可用' : '缺少凭据'}
                          </span>
                        </div>
                        <code className="lib-code">{model.value.id}</code>
                        <small>
                          {provider?.value.name ?? model.value.providerId} · 窗口{' '}
                          {model.value.window} · 最大输出 {model.value.maxOutput} · 思考 {effortLabels[modelEffort(model.value)]}
                          {model.value.maxInput != null ? ' · 最大输入 ' + model.value.maxInput : ''}
                          {model.value.outputCapability != null
                            ? ' · 供应商输出上限 ' + model.value.outputCapability
                            : ''}
                          {' · '}
                          {model.value.tools === false ? '不支持原生工具' : '支持原生工具'}
                        </small>
                      </div>
                      <div className="lib-row-actions">
                        {provider && (
                          <button
                            type="button"
                            className="proj-btn"
                            onClick={(event) => {
                              trigger.current = event.currentTarget;
                              setTestDialog({ provider, initialModelId: model.id });
                            }}
                          >
                            <Icon name="play-fill" size={12} /> 测试连接
                          </button>
                        )}
                        {!isDefault && (
                          <button
                            type="button"
                            className="proj-btn"
                            disabled={defaultBusy}
                            onClick={() => void setDefault(model.id)}
                          >
                            设为工程默认
                          </button>
                        )}
                        <button
                          type="button"
                          className="proj-btn"
                          onClick={(event) => {
                            trigger.current = event.currentTarget;
                            setModelDialog({ row: model });
                          }}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="proj-btn danger"
                          disabled={busyKey === 'model:' + model.id}
                          onClick={() => void removeModel(model)}
                        >
                          删除
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="lib-empty">
                <strong>还没有模型</strong>
                <p>添加模型配置后，可在工程中选择默认模型或供角色引用。</p>
                <button
                  type="button"
                  className="proj-btn primary"
                  onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setModelDialog({});
                  }}
                >
                  <Icon name="plus-lg" size={14} /> 新建模型
                </button>
              </div>
            )}
          </section>
        </>
      )}
      {providerDialog && catalog && (
        <ProviderDialog
          trigger={trigger}
          row={providerDialog.row}
          credentialFirst={providerDialog.credentialFirst}
          onClose={() => setProviderDialog(undefined)}
          onSaved={async () => {
            await refresh();
            notify(providerDialog.row ? '已更新供应商。' : '已创建供应商。');
          }}
        />
      )}
      {modelDialog && catalog && (
        <ModelDialog
          trigger={trigger}
          row={modelDialog.row}
          catalog={catalog}
          onClose={() => setModelDialog(undefined)}
          onSaved={async () => {
            await refresh();
            notify(modelDialog.row ? '已更新模型。' : '已创建模型。');
          }}
        />
      )}
      {testDialog && (
        <ProviderTestDialog
          trigger={trigger}
          provider={testDialog.provider}
          models={(catalog?.models ?? []).filter(
            (model) => model.value.providerId === testDialog.provider.id,
          )}
          initialModelId={testDialog.initialModelId}
          defaultModelId={project.defaultModelId}
          onClose={() => setTestDialog(undefined)}
        />
      )}
    </div>
  );
}
