import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Catalog, MovePreview, ProjectInfo } from '@weave/contracts';
import { request } from '../api/index';
import { projects } from '../api/projects';
import {
  desktopBridge,
  pickDesktopDirectory,
  revealDesktopProject,
  revealError,
} from '../desktop/bridge';
import Icon from '../primitives/Icon';
import DirectoryDialog from '../projects/DirectoryDialog';
import {
  cleanErrorMessage,
  describeProjectError,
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
  const workspace = catalog?.workspaces.find((row) => row.id === projectId);
  const [grants, setGrants] = useState<Record<string, string>>(() => ({
    ...(workspace?.value.grants ?? {}),
  }));
  const [workspaceWrite, setWorkspaceWrite] = useState(() => workspace?.value.write !== false);
  const [grantsBusy, setGrantsBusy] = useState(false);
  const [grantsNotice, setGrantsNotice] = useState('');
  const [grantsError, setGrantsError] = useState('');
  const [revealNotice, setRevealNotice] = useState('');
  const [revealProblem, setRevealProblem] = useState('');
  const [movePreview, setMovePreview] = useState<MovePreview>();
  const [moveChooser, setMoveChooser] = useState(false);
  const [moveFallback, setMoveFallback] = useState(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveNotice, setMoveNotice] = useState('');
  const [moveError, setMoveError] = useState('');
  const moveTrigger = useRef<HTMLButtonElement>(null);
  const desktop = desktopBridge() !== undefined;

  useEffect(() => {
    setName(project.name);
  }, [project.name]);

  useEffect(() => {
    if (!workspace) return;
    setGrants({ ...(workspace.value.grants ?? {}) });
    setWorkspaceWrite(workspace.value.write !== false);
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

  async function revealProject() {
    setRevealNotice('');
    setRevealProblem('');
    const result = await revealDesktopProject(projectId);
    if (result.ok) setRevealNotice('已在文件管理器中显示工程目录。');
    else setRevealProblem(result.code === 'UNAVAILABLE' ? result.message : revealError(result.code));
  }

  async function loadMovePreview(target: string): Promise<void> {
    setMoveError('');
    setMoveNotice('');
    const preview = await projects.movePreview(projectId, target);
    setMovePreview(preview);
  }

  async function startMove(): Promise<void> {
    setMoveError('');
    setMoveNotice('');
    setMovePreview(undefined);
    const bridge = desktopBridge();
    if (!bridge) {
      setMoveFallback(false);
      setMoveChooser(true);
      return;
    }
    const choice = await pickDesktopDirectory('move-project', project.path, bridge);
    if (choice.status === 'cancelled') return;
    if (choice.status === 'selected') {
      try {
        await loadMovePreview(choice.path);
      } catch (error) {
        setMoveError(describeProjectError(error, 'move'));
      }
      return;
    }
    // 原生选择器不可用时回退页面内目录选择，并提示当前选择方式。
    setMoveFallback(true);
    setMoveChooser(true);
  }

  async function confirmMove(): Promise<void> {
    if (!movePreview || moveBusy) return;
    setMoveBusy(true);
    setMoveError('');
    try {
      const updated = await projects.move(projectId, {
        path: movePreview.to,
        expectedVersion: project.workspaceVersion,
      });
      setMovePreview(undefined);
      setMoveNotice(`工程已迁移到 ${updated.path}；原目录保留 .weave.bak 备份。`);
      onProjectUpdate(updated);
      await onReloadProject().catch(() => undefined);
    } catch (error) {
      setMoveError(describeProjectError(error, 'move'));
    } finally {
      setMoveBusy(false);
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
        value: {
          name: workspace.value.name,
          path: workspace.value.path,
          grants,
          write: workspaceWrite,
        },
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
            查看工程路径、保存状态和模板来源，设置默认模型，重命名工程，检查缺失依赖或调整工具授权。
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
              {desktop && (
                <button
                  type="button"
                  className="proj-btn"
                  title="在系统文件管理器中打开已核验的工程目录"
                  onClick={() => void revealProject()}
                >
                  <Icon name="folder2" size={13} /> 在文件管理器中显示
                </button>
              )}
              <button
                ref={moveTrigger}
                type="button"
                className="proj-btn"
                title="选择新的工程目录；迁移前会列出保留内容与需重新授权的项"
                disabled={moveBusy}
                onClick={() => void startMove()}
              >
                <Icon name="folder2" size={13} /> 迁移工程目录…
              </button>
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
        {movePreview && (
          <div className="proj-field" role="group" aria-label="迁移工程预览">
            <p className="proj-label">迁移预览</p>
            <p className="proj-hint">
              从 <code>{movePreview.from}</code> 迁移到 <code>{movePreview.to}</code>
            </p>
            <p className="proj-hint">保留内容：{movePreview.kept.join('；')}</p>
            <p className="proj-hint">需重新确认：{movePreview.requiresReauth.join('、')}</p>
            {movePreview.activeRuns > 0 && (
              <p className="proj-alert" role="alert">
                仍有 {movePreview.activeRuns} 个运行中的任务，暂不能迁移；请等待任务结束或取消后再试。
              </p>
            )}
            {movePreview.target && (
              <p className="proj-alert" role="alert">
                目标目录已有工程“{movePreview.target.name}”（{movePreview.target.projectId}），请选择其他目录。
              </p>
            )}
            <div className="lib-move-actions">
              <button
                type="button"
                className="proj-btn primary"
                disabled={moveBusy || !!movePreview.target || movePreview.activeRuns > 0}
                onClick={() => void confirmMove()}
              >
                {moveBusy ? '正在迁移…' : '确认迁移'}
              </button>
              <button
                type="button"
                className="proj-btn"
                disabled={moveBusy}
                onClick={() => {
                  setMovePreview(undefined);
                  setMoveError('');
                }}
              >
                取消
              </button>
            </div>
          </div>
        )}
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
        {revealNotice && (
          <p className="proj-notice" role="status">
            <Icon name="check-lg" size={13} /> {revealNotice}
          </p>
        )}
        {revealProblem && (
          <p className="proj-alert" role="alert">
            {revealProblem}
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
      {moveChooser && (
        <DirectoryDialog
          trigger={moveTrigger}
          title="迁移工程目录"
          description={
            (moveFallback
              ? '系统目录选择器不可用，已切换到页面内目录选择并保留原流程。'
              : '') + '选择新的工程目录。迁移会复制 .weave 数据、核对清单并保留源目录备份。'
          }
          confirmLabel="选择此目录"
          confirmingLabel="正在读取迁移预览…"
          explainError={(error) => describeProjectError(error, 'move')}
          onClose={() => {
            setMoveChooser(false);
            setMoveFallback(false);
          }}
          onSelect={(path) => loadMovePreview(path)}
        />
      )}
    </div>
  );
}
