import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Catalog, MovePreview, ProjectInfo } from '@weave/core/public';
import { request } from '../api/index';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import { JsonField } from '../primitives/JsonField';
import DirectoryDialog from '../projects/DirectoryDialog';
import {
  cleanErrorMessage,
  describeProjectError,
  errorCode,
  formatDateTime,
  missingDependencyText,
  missingKindLabel,
  modelOptionLabel,
  type ProjectPageView,
} from '../projects/logic';

type Props = {
  projectId: string;
  project: ProjectInfo;
  catalog?: Catalog;
  tools?: string[];
  onProjectUpdate: (project: ProjectInfo) => void;
  onReloadProject: () => Promise<ProjectInfo>;
  onReloadResources: () => Promise<void> | void;
  onOpenPage: (view: ProjectPageView) => void;
};

function fixView(kind: string): ProjectPageView | undefined {
  if (kind === 'model' || kind === 'credential' || kind === 'tool') return 'models';
  if (kind === 'agent') return 'agents';
  if (kind === 'module') return 'modules';
  return undefined;
}

function fixLabel(kind: string): string {
  if (kind === 'model' || kind === 'credential' || kind === 'tool') return '前往模型库';
  if (kind === 'agent') return '前往 Agent 节点库';
  if (kind === 'module') return '前往模块库';
  return '';
}

export default function ProjectSettings({
  projectId,
  project,
  catalog,
  tools,
  onProjectUpdate,
  onReloadProject,
  onReloadResources,
  onOpenPage,
}: Props) {
  const dirTrigger = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState(project.name);
  const [nameBusy, setNameBusy] = useState(false);
  const [nameNotice, setNameNotice] = useState('');
  const [nameError, setNameError] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelNotice, setModelNotice] = useState('');
  const [modelError, setModelError] = useState('');
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [recheckNotice, setRecheckNotice] = useState('');
  const [recheckError, setRecheckError] = useState('');
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [preview, setPreview] = useState<MovePreview>();
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveNotice, setMoveNotice] = useState('');
  const [moveError, setMoveError] = useState('');
  const workspace = catalog?.workspaces.find((row) => row.id === projectId);
  const [grants, setGrants] = useState<Record<string, string>>(() => ({
    ...(workspace?.value.grants ?? {}),
  }));
  const [workspaceWrite, setWorkspaceWrite] = useState(() => workspace?.value.write !== false);
  const [roots, setRoots] = useState<unknown[]>(() =>
    Array.isArray(workspace?.value.roots) ? workspace.value.roots : [],
  );
  const [grantsBusy, setGrantsBusy] = useState(false);
  const [grantsNotice, setGrantsNotice] = useState('');
  const [grantsError, setGrantsError] = useState('');

  useEffect(() => {
    setName(project.name);
  }, [project.name]);

  useEffect(() => {
    if (!workspace) return;
    setGrants({ ...(workspace.value.grants ?? {}) });
    setWorkspaceWrite(workspace.value.write !== false);
    setRoots(Array.isArray(workspace.value.roots) ? workspace.value.roots : []);
    setGrantsError('');
  }, [workspace?.id, workspace?.version]);

  useEffect(() => {
    setGrantsNotice('');
    setGrantsError('');
  }, [projectId]);

  async function rename(event: FormEvent) {
    event.preventDefault();
    if (nameBusy) return;
    if (!name.trim()) {
      setNameError('请输入工程名称。');
      return;
    }
    setNameBusy(true);
    setNameError('');
    setNameNotice('');
    try {
      const updated = await projects.update(projectId, { name: name.trim() });
      onProjectUpdate(updated);
      setNameNotice('工程已重命名为“' + updated.name + '”。');
    } catch (failure) {
      setNameError(describeProjectError(failure, 'library'));
    } finally {
      setNameBusy(false);
    }
  }

  async function setDefaultModel(value: string) {
    if (modelBusy) return;
    setModelBusy(true);
    setModelError('');
    setModelNotice('');
    try {
      const updated = await projects.update(projectId, { defaultModelId: value || null });
      onProjectUpdate(updated);
      setModelNotice('默认模型已更新。');
    } catch (failure) {
      setModelError(describeProjectError(failure, 'library'));
    } finally {
      setModelBusy(false);
    }
  }

  async function recheck() {
    if (recheckBusy) return;
    setRecheckBusy(true);
    setRecheckError('');
    setRecheckNotice('');
    try {
      const updated = await onReloadProject();
      setRecheckNotice(
        updated.missing.length
          ? `重新检查完成：仍有 ${updated.missing.length} 项依赖缺失。`
          : '重新检查完成：依赖检查通过。',
      );
    } catch (failure) {
      setRecheckError(describeProjectError(failure, 'library'));
    } finally {
      setRecheckBusy(false);
    }
  }

  async function saveGrants(event: FormEvent) {
    event.preventDefault();
    if (grantsBusy || !workspace) return;
    setGrantsBusy(true);
    setGrantsNotice('');
    setGrantsError('');
    try {
      await request('workspaces', {
        id: projectId,
        value: { ...workspace.value, grants, write: workspaceWrite, roots },
        expectedVersion: workspace.version,
      });
      await onReloadResources();
      setGrantsNotice('工具授权已保存；新请求按当前授权检查，已提交的等待仍需再次核对。');
    } catch (failure) {
      setGrantsError(describeProjectError(failure, 'save'));
    } finally {
      setGrantsBusy(false);
    }
  }

  async function moveDirectory() {
    if (!preview || moveBusy) return;
    if (preview.target || preview.activeRuns > 0) return;
    setMoveBusy(true);
    setMoveError('');
    setMoveNotice('');
    try {
      const updated = await projects.move(projectId, {
        path: preview.to,
        expectedVersion: project.workspaceVersion,
      });
      onProjectUpdate(updated);
      setMoveNotice('工程已迁移到 ' + updated.path + '；源目录的 .weave 已改名为 .weave.bak 保留。');
      setPreview(undefined);
      await Promise.resolve(onReloadResources()).catch(() => undefined);
    } catch (failure) {
      const text = describeProjectError(failure, 'move');
      if (errorCode(failure) === 'VERSION_CONFLICT') {
        setMoveError(text + ' 已重新读取工程，请重新预检后再迁移。');
        setPreview(undefined);
        try {
          await onReloadProject();
        } catch {
          // The migration error is already visible; project refresh can be retried.
        }
      } else {
        setMoveError(text);
      }
    } finally {
      setMoveBusy(false);
    }
  }

  const template = project.template
    ? `${project.template.name}（${project.template.id} · v${project.template.version}）`
    : '未使用模板（空白工程）';

  function describeMissing(item: ProjectInfo['missing'][number]): { label: string; detail: string } {
    const detailId = cleanErrorMessage(item.reason);
    const model =
      item.kind === 'credential'
        ? catalog?.models.find((row) => row.id === detailId)
        : item.kind === 'model'
          ? catalog?.models.find((row) => row.id === item.id)
          : undefined;
    if (item.kind === 'credential') {
      const provider = catalog?.providers.find((row) => row.id === item.id);
      return {
        label: provider?.value.name ?? item.id,
        detail:
          missingDependencyText(item) + (model ? ' · 模型 ' + (model.value.name || model.value.id) : ''),
      };
    }
    if (item.kind === 'model' && model)
      return { label: model.value.name || model.value.id, detail: missingDependencyText(item) };
    return { label: item.id, detail: missingDependencyText(item) };
  }

  return (
    <div className="lib-page">
      <header className="lib-head">
        <div>
          <p className="lib-eyebrow">工程</p>
          <h1>工程设置</h1>
          <p>
            查看工程名称、路径、模板来源与默认模型；检查缺失依赖、调整工具授权、重命名工程或迁移工程目录。
          </p>
        </div>
      </header>

      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2>工程概览</h2>
            <p>工程数据保存在路径下的 .weave/ 目录；本机授权与实时运行不随目录迁移自动恢复。</p>
          </div>
        </header>
        <dl className="lib-kv">
          <div>
            <dt>工程名</dt>
            <dd>{project.name}</dd>
          </div>
          <div>
            <dt>路径</dt>
            <dd>
              <code>{project.path}</code>
            </dd>
          </div>
          <div>
            <dt>保存状态</dt>
            <dd>
              最近更新 {formatDateTime(project.updatedAt)} · 工作区版本 v{project.workspaceVersion}
            </dd>
          </div>
          <div>
            <dt>模板来源</dt>
            <dd>{template}</dd>
          </div>
          <div>
            <dt>创建时间</dt>
            <dd>{formatDateTime(project.createdAt)}</dd>
          </div>
          <div>
            <dt>默认模型</dt>
            <dd>
              {catalog ? (
                <select
                  aria-label="工程默认模型"
                  className="lib-inline-select"
                  value={project.defaultModelId ?? ''}
                  disabled={modelBusy}
                  onChange={(event) => void setDefaultModel(event.target.value)}
                >
                  <option value="">使用默认模型</option>
                  {catalog.models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {modelOptionLabel(model)}
                    </option>
                  ))}
                  {project.defaultModelId &&
                    !catalog.models.some((model) => model.id === project.defaultModelId) && (
                      <option value={project.defaultModelId}>{project.defaultModelId}（模型不存在）</option>
                    )}
                </select>
              ) : (
                (project.defaultModelId ?? '使用默认模型')
              )}
            </dd>
          </div>
        </dl>
        {modelNotice && (
          <p className="proj-notice" role="status">
            <Icon name="check-lg" size={13} /> {modelNotice}
          </p>
        )}
        {modelError && (
          <p className="proj-alert" role="alert">
            {modelError}
          </p>
        )}
      </section>

      <div className="lib-grid-2">
        <section className="lib-card">
          <header className="lib-card-head">
            <div>
              <h2>重命名工程</h2>
              <p>名称会保存在工程清单与本机最近工程中；工作流与运行记录不受影响。</p>
            </div>
          </header>
          <form className="lib-form-row" onSubmit={rename} noValidate>
            <label className="proj-field">
              <span className="proj-label">工程名称</span>
              <input
                value={name}
                disabled={nameBusy}
                autoComplete="off"
                aria-label="工程名称"
                onChange={(event) => {
                  setName(event.target.value);
                  if (nameError) setNameError('');
                }}
              />
            </label>
            <button
              type="submit"
              className="proj-btn primary"
              disabled={nameBusy || name.trim() === project.name}
            >
              {nameBusy ? '正在保存…' : '保存名称'}
            </button>
          </form>
          {nameNotice && (
            <p className="proj-notice" role="status">
              <Icon name="check-lg" size={13} /> {nameNotice}
            </p>
          )}
          {nameError && (
            <p className="proj-alert" role="alert">
              {nameError}
            </p>
          )}
        </section>

        <section className="lib-card">
          <header className="lib-card-head">
            <div>
              <h2>缺失依赖</h2>
              <p>缺失项由工程角色、工作流引用与模型/凭据状态推导；修复后点击重新检查。</p>
            </div>
            <button
              type="button"
              className="proj-btn"
              disabled={recheckBusy}
              onClick={() => void recheck()}
            >
              <Icon name="arrow-clockwise" size={14} /> {recheckBusy ? '检查中…' : '重新检查'}
            </button>
          </header>
          {recheckNotice && (
            <p className="proj-notice" role="status">
              <Icon name="check-lg" size={13} /> {recheckNotice}
            </p>
          )}
          {recheckError && (
            <p className="proj-alert" role="alert">
              {recheckError}
            </p>
          )}
          {project.missing.length ? (
            <ul className="lib-missing-list">
              {project.missing.map((item) => {
                const view = fixView(item.kind);
                const described = describeMissing(item);
                return (
                  <li key={item.kind + ':' + item.id}>
                    <div>
                      <strong>
                        <span className="proj-badge">{missingKindLabel(item.kind)}</span> {described.label}
                      </strong>
                      <small>{described.detail}</small>
                    </div>
                    {view ? (
                      <button type="button" className="proj-btn" onClick={() => onOpenPage(view)}>
                        {fixLabel(item.kind)}
                      </button>
                    ) : (
                      <small className="lib-muted">请在运行前处理该依赖（Git/文件等本机条件）。</small>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="proj-notice" role="status">
              <Icon name="check-lg" size={13} /> 当前没有缺失依赖。
            </p>
          )}
        </section>
      </div>

      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2>工具与授权</h2>
            <p>
              授权保存在本机工作区，按当前工程目录生效；目录迁移后需要重新确认。Shell
              直接在本机运行，自动执行前请评估风险。
            </p>
          </div>
        </header>
        {!workspace ? (
          <p className="lib-hint" role="status">
            正在读取工作区授权…
          </p>
        ) : (
          <form onSubmit={(event) => void saveGrants(event)} noValidate>
            <div className="lib-grant-grid">
              {(tools ?? Object.keys(grants)).map((name) => (
                <label key={name} className="proj-field">
                  <span className="proj-label">{name}</span>
                  <select
                    aria-label={`工具授权：${name}`}
                    className="lib-inline-select"
                    value={grants[name] ?? (name === 'shell' ? 'ask' : 'allow')}
                    disabled={grantsBusy}
                    onChange={(event) => {
                      setGrants((current) => ({ ...current, [name]: event.target.value }));
                      if (grantsError) setGrantsError('');
                    }}
                  >
                    <option value="allow">自动执行</option>
                    <option value="ask">每次询问</option>
                    <option value="deny">禁止</option>
                  </select>
                </label>
              ))}
            </div>
            <label className="choice">
              <input
                type="checkbox"
                checked={workspaceWrite}
                disabled={grantsBusy}
                onChange={(event) => {
                  setWorkspaceWrite(event.target.checked);
                  if (grantsError) setGrantsError('');
                }}
              />
              允许文件写入（关闭后文件写入、补丁与 Shell 请求按只读处理）
            </label>
            <details className="lib-grant-roots">
              <summary>附加目录授权（{Array.isArray(roots) ? roots.length : 0}）</summary>
              <JsonField
                label="附加目录"
                value={roots}
                change={(value) => {
                  setRoots(Array.isArray(value) ? value : []);
                  if (grantsError) setGrantsError('');
                }}
              />
              <small>每项包含目录路径与是否允许写入；目录必须已存在。留空表示只允许工程目录。</small>
            </details>
            {grantsNotice && (
              <p className="proj-notice" role="status">
                <Icon name="check-lg" size={13} /> {grantsNotice}
              </p>
            )}
            {grantsError && (
              <p className="proj-alert" role="alert">
                {grantsError}
              </p>
            )}
            <div className="lib-move-actions">
              <button type="submit" className="proj-btn primary" disabled={grantsBusy}>
                {grantsBusy ? '正在保存…' : '保存授权'}
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2>更改工程目录</h2>
            <p>
              迁移会复制 .weave/ 到新目录、校验后把源目录的 .weave 改名为 .weave.bak
              保留，源目录业务文件保持不动；附加目录与工具授权需要在新目录重新确认。
            </p>
          </div>
          <button
            ref={dirTrigger}
            type="button"
            className="proj-btn"
            disabled={moveBusy}
            onClick={() => {
              setMoveError('');
              setMoveNotice('');
              setPreview(undefined);
              setDirectoryOpen(true);
            }}
          >
            <Icon name="folder2" size={14} /> 选择新目录
          </button>
        </header>
        {moveNotice && (
          <p className="proj-notice" role="status">
            <Icon name="check-lg" size={13} /> {moveNotice}
          </p>
        )}
        {moveError && (
          <p className="proj-alert" role="alert">
            {moveError}
          </p>
        )}
        {!preview && (
          <p className="proj-hint">
            当前路径：<code>{project.path}</code>
            。选择新目录后会先展示迁移预览，确认前不会写入或移动任何文件。
          </p>
        )}
        {preview && (
          <div className="lib-move">
            <dl className="lib-kv">
              <div>
                <dt>原位置</dt>
                <dd>
                  <code>{preview.from}</code>
                </dd>
              </div>
              <div>
                <dt>新位置</dt>
                <dd>
                  <code>{preview.to}</code>
                </dd>
              </div>
              <div>
                <dt>将复制的内容</dt>
                <dd>{preview.contents.join('、') || '（空）'}</dd>
              </div>
              <div>
                <dt>保留内容</dt>
                <dd>
                  <ul className="lib-inline-list">
                    {preview.kept.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div>
                <dt>需要重新授权</dt>
                <dd>{preview.requiresReauth.join('、') || '无'}</dd>
              </div>
            </dl>
            {preview.target && (
              <p className="proj-alert" role="alert">
                目标目录已有工程“{preview.target.name}”（{preview.target.projectId}
                ），不能在此迁移；请选择其他目录。
              </p>
            )}
            {preview.activeRuns > 0 && (
              <p className="proj-alert" role="alert">
                当前还有 {preview.activeRuns} 个运行中的任务，完成或取消后才能迁移。
              </p>
            )}
            <div className="lib-move-actions">
              <button
                type="button"
                className="proj-btn"
                disabled={moveBusy}
                onClick={() => setPreview(undefined)}
              >
                取消
              </button>
              <button
                type="button"
                className="proj-btn primary"
                disabled={moveBusy || !!preview.target || preview.activeRuns > 0}
                onClick={() => void moveDirectory()}
              >
                <Icon name="folder2" size={14} /> {moveBusy ? '正在迁移…' : '确认迁移到新目录'}
              </button>
            </div>
          </div>
        )}
      </section>

      {directoryOpen && (
        <DirectoryDialog
          trigger={dirTrigger}
          title="选择新的工程目录"
          description="浏览并选择目标文件夹。确认后会先展示迁移预览；选择不会立即移动工程。"
          confirmLabel="预检此目录"
          confirmingLabel="正在生成迁移预览…"
          explainError={(error) => describeProjectError(error, 'move')}
          onClose={() => setDirectoryOpen(false)}
          onSelect={async (path, signal) => {
            const result = await projects.movePreview(projectId, path, signal);
            setPreview(result);
            setMoveNotice('');
            setMoveError('');
          }}
        />
      )}
    </div>
  );
}
