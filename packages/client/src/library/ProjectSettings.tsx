import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  Catalog,
  MovePreview,
  ProjectInfo,
  TemplateUpgradePreview,
  TemplateUpgradeResult,
} from '@weave/contracts';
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

const upgradeKindLabel = { agent: '角色', workflow: '工作流' } as const;

function upgradeFailureText(error: unknown): string {
  const code = errorCode(error);
  if (code === 'TEMPLATE_UPGRADE_UNAVAILABLE')
    return '模板升级不可用：工程未使用模板、模板版本高于当前可用版本，或缺少旧模板快照，无法安全合并。未写入任何内容。';
  if (code === 'TEMPLATE_NOT_FOUND')
    return '工程引用的模板不存在，可能模板已被移除或改名；未写入任何内容。';
  if (code === 'VERSION_CONFLICT') return '工程模板版本已发生变化，请重新检查升级后再应用。';
  return describeProjectError(error, 'library');
}

function upgradeValue(value: unknown): string {
  if (value === undefined) return '（未设置）';
  if (typeof value === 'string') return value || '（空字符串）';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function upgradeResultNotice(result: TemplateUpgradeResult): string {
  if (result.noop) return '模板已是最新，没有需要应用的升级。';
  const parts: string[] = [];
  if (result.changes.length)
    parts.push(
      `已升级 ${result.changes.length} 个资源（${result.changes.map((change) => change.id).join('、')}），均生成新版本`,
    );
  if (result.manifestUpdated) parts.push(`模板版本已更新为 v${result.toVersion}`);
  if (result.preserved.length) {
    const fields = result.preserved.reduce((count, entry) => count + entry.fields.length, 0);
    parts.push(`${result.preserved.length} 个资源的 ${fields} 个自定义字段已原样保留`);
  }
  return parts.join('；') + '。';
}

type UpgradeReportProps = {
  preview: TemplateUpgradePreview;
  applying: boolean;
  onApply: () => void;
};

/**
 * 模板升级预览的展示部分。拆成独立组件，便于只渲染服务端返回的差异而无需触发请求。
 */
export function TemplateUpgradeReport({ preview, applying, onApply }: UpgradeReportProps) {
  if (preview.state === 'no-template')
    return (
      <p className="proj-hint" role="status">
        {preview.message ?? '工程未使用模板，无法进行模板升级。'}
      </p>
    );
  if (preview.state === 'template-missing')
    return (
      <p className="proj-alert" role="alert">
        {preview.message ?? '找不到工程引用的模板，模板可能已被移除或改名。'}
      </p>
    );
  if (preview.state === 'current')
    return (
      <p className="proj-notice" role="status">
        <Icon name="check-lg" size={13} /> {preview.message ?? '工程模板已是最新版本。'}
      </p>
    );

  const missing = preview.skipped.filter((entry) => entry.reason === 'missing');
  const extra = preview.skipped.filter((entry) => entry.reason === 'extra');
  const customResources = preview.resources.filter((resource) => resource.customFields.length > 0);
  const upgradeableFields = preview.resources.reduce(
    (count, resource) => count + resource.upgradeableFields.length,
    0,
  );
  const customFields = customResources.reduce(
    (count, resource) => count + resource.customFields.length,
    0,
  );
  const skippedHints = (
    <>
      {missing.length > 0 && (
        <p className="proj-hint">
          工程里已删除的模板资源不会被恢复：
          {missing
            .map((entry) => `${upgradeKindLabel[entry.kind]} ${entry.id}`)
            .join('、')}
          。
        </p>
      )}
      {extra.length > 0 && (
        <p className="proj-hint">
          工程额外资源不会被改动或删除：
          {extra
            .map((entry) => `${upgradeKindLabel[entry.kind]} ${entry.id}`)
            .join('、')}
          。
        </p>
      )}
    </>
  );
  if (preview.state === 'unavailable')
    return (
      <>
        <p className="proj-alert" role="alert">
          {preview.message ?? '当前工程模板无法安全升级。'}
        </p>
        {customResources.length > 0 && (
          <p className="proj-hint">
            自定义内容将保留：
            {customResources
              .map((resource) => `${resource.name}（${resource.customFields.join('、')}）`)
              .join('；')}
            。缺少旧模板快照，无法确认这些字段是否来自旧模板。
          </p>
        )}
        {skippedHints}
      </>
    );

  const summary = preview.summary;
  return (
    <>
      <p className="proj-hint">
        {upgradeableFields > 0
          ? `可升级 ${summary.upgradeable} 个资源的 ${upgradeableFields} 个字段；`
          : '没有可升级字段；'}
        {customResources.length > 0
          ? `${summary.custom} 个资源的 ${customFields} 个自定义字段将原样保留。`
          : '未发现自定义内容。'}
      </p>
      {customResources.length > 0 && (
        <p className="proj-notice" role="status">
          <Icon name="shield-check" size={13} /> 自定义内容将保留：
          {customResources
            .map((resource) => `${resource.name}（${resource.customFields.join('、')}）`)
            .join('；')}
          。
        </p>
      )}
      {preview.resources.length > 0 && (
        <ul className="lib-missing-list" aria-label="模板升级差异">
          {preview.resources.map((resource) => (
            <li key={resource.kind + ':' + resource.id}>
              <div>
                <strong>
                  <span className="proj-badge">{upgradeKindLabel[resource.kind]}</span>
                  {resource.name}
                  <code>{resource.id}</code>
                  <span className={'proj-badge' + (resource.status === 'custom' ? ' warn' : '')}>
                    {resource.status === 'upgradeable'
                      ? '可升级'
                      : resource.status === 'custom'
                        ? '仅自定义保留'
                        : '已是最新'}
                  </span>
                </strong>
                <small>
                  {resource.fields.length
                    ? `字段差异 ${resource.fields.length} 处 · 工程版本 v${resource.currentVersion}`
                    : `与当前模板一致 · 工程版本 v${resource.currentVersion}`}
                </small>
                {resource.fields.length > 0 && (
                  <ul className="template-upgrade-fields">
                    {resource.fields.map((field) => (
                      <li key={field.field} className="template-upgrade-field">
                        <div className="template-upgrade-field-head">
                          <code>{field.field}</code>
                          <span
                            className={'proj-badge' + (field.status === 'custom' ? ' warn' : '')}
                          >
                            {field.status === 'upgradeable' ? '可升级' : '自定义保留'}
                          </span>
                        </div>
                        <details>
                          <summary>
                            {field.status === 'upgradeable'
                              ? '查看原值与当前模板值'
                              : '查看自定义值与当前模板值（升级时保留）'}
                          </summary>
                          <p className="proj-hint">
                            {field.status === 'upgradeable'
                              ? '原值（旧模板 / 当前工程）'
                              : '当前工程值（自定义，将保留）'}
                          </p>
                          <pre>{upgradeValue(field.before)}</pre>
                          <p className="proj-hint">
                            当前模板值{field.status === 'custom' ? '（不会覆盖自定义值）' : ''}
                          </p>
                          <pre>{upgradeValue(field.after)}</pre>
                        </details>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {skippedHints}
      {preview.canApply ? (
        <div className="lib-move-actions">
          <button
            type="button"
            className="proj-btn primary"
            disabled={applying}
            onClick={onApply}
          >
            {applying ? '正在应用升级…' : upgradeableFields > 0 ? '确认应用升级' : '更新模板版本'}
          </button>
        </div>
      ) : (
        <p className="proj-alert" role="alert">
          缺少旧模板快照，无法安全应用升级；请保留当前工程内容。
        </p>
      )}
    </>
  );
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
  const [upgradePreview, setUpgradePreview] = useState<TemplateUpgradePreview>();
  const [upgradeChecking, setUpgradeChecking] = useState(false);
  const [upgradeApplying, setUpgradeApplying] = useState(false);
  const [upgradeNotice, setUpgradeNotice] = useState('');
  const [upgradeError, setUpgradeError] = useState('');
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
    setUpgradePreview(undefined);
    setUpgradeChecking(false);
    setUpgradeApplying(false);
    setUpgradeNotice('');
    setUpgradeError('');
  }, [projectId]);

  useEffect(() => {
    if (!project.template) return;
    let cancelled = false;
    setUpgradeChecking(true);
    setUpgradeError('');
    projects
      .upgradePreview(projectId)
      .then((preview) => {
        if (!cancelled) setUpgradePreview(preview);
      })
      .catch((failure) => {
        if (!cancelled) setUpgradeError(upgradeFailureText(failure));
      })
      .finally(() => {
        if (!cancelled) setUpgradeChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, project.template?.id]);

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

  async function checkUpgrade() {
    if (upgradeChecking || upgradeApplying) return;
    setUpgradeChecking(true);
    setUpgradeError('');
    setUpgradeNotice('');
    try {
      const preview = await projects.upgradePreview(projectId);
      setUpgradePreview(preview);
    } catch (failure) {
      setUpgradePreview(undefined);
      setUpgradeError(upgradeFailureText(failure));
    } finally {
      setUpgradeChecking(false);
    }
  }

  async function applyUpgrade() {
    if (!upgradePreview || upgradeApplying) return;
    setUpgradeApplying(true);
    setUpgradeError('');
    setUpgradeNotice('');
    let result: TemplateUpgradeResult;
    try {
      result = await projects.applyUpgrade(projectId, {
        ...(upgradePreview.fromVersion !== undefined
          ? { expectedVersion: upgradePreview.fromVersion }
          : {}),
      });
    } catch (failure) {
      setUpgradeError(upgradeFailureText(failure));
      setUpgradeApplying(false);
      return;
    }
    setUpgradeNotice(upgradeResultNotice(result));
    try {
      await onReloadProject();
    } catch (failure) {
      setUpgradeError('升级已写入，但刷新工程失败：' + upgradeFailureText(failure));
    }
    try {
      setUpgradePreview(await projects.upgradePreview(projectId));
    } catch {
      // 升级结果已写入；预览刷新失败时保留结果提示并允许再次检查。
      setUpgradePreview(undefined);
    }
    setUpgradeApplying(false);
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
          <h1>工程设置</h1>
          <p>
            查看工程路径、保存状态和模板来源，设置默认模型，重命名工程，升级工程模板，检查缺失依赖或调整工具授权。
          </p>
        </div>
      </header>

      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2><Icon name="folder2" size={17} /> 工程概览</h2>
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
            <dd className="lib-path-actions">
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

      <section className="lib-card">
        <header className="lib-card-head">
          <div>
            <h2><Icon name="arrow-up" size={17} /> 模板升级</h2>
            <p>
              比较工程副本、当前模板与旧模板快照，只升级仍等于旧模板的字段；自定义提示词、工具和输入输出保持不变。
            </p>
          </div>
          {project.template && (
            <button
              type="button"
              className="proj-btn"
              disabled={upgradeChecking || upgradeApplying}
              onClick={() => void checkUpgrade()}
            >
              <Icon name="arrow-clockwise" size={14} /> {upgradeChecking ? '检查中…' : '检查升级'}
            </button>
          )}
        </header>
        {project.template ? (
          <dl className="lib-kv">
            <div>
              <dt>模板</dt>
              <dd>
                {project.template.name}（<code>{project.template.id}</code>）
              </dd>
            </div>
            <div>
              <dt>当前版本</dt>
              <dd>v{upgradePreview?.fromVersion ?? project.template.version}</dd>
            </div>
            <div>
              <dt>目标版本</dt>
              <dd>
                {upgradePreview?.toVersion !== undefined
                  ? 'v' + upgradePreview.toVersion
                  : upgradeChecking
                    ? '读取中…'
                    : '点击“检查升级”获取'}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="proj-hint" role="status">
            该工程未使用模板，没有可升级的模板内容。
          </p>
        )}
        {upgradeError && (
          <p className="proj-alert" role="alert">
            {upgradeError}
          </p>
        )}
        {upgradeNotice && (
          <p className="proj-notice" role="status">
            <Icon name="check-lg" size={13} /> {upgradeNotice}
          </p>
        )}
        {project.template && upgradePreview && (
          <TemplateUpgradeReport
            preview={upgradePreview}
            applying={upgradeApplying}
            onApply={() => void applyUpgrade()}
          />
        )}
      </section>

      <div className="lib-grid-2">
        <section className="lib-card">
          <header className="lib-card-head">
            <div>
              <h2><Icon name="pencil-square" size={17} /> 重命名工程</h2>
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
              <h2><Icon name="boxes" size={17} /> 缺失依赖</h2>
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
            <h2><Icon name="shield-check" size={17} /> 工具与授权</h2>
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
