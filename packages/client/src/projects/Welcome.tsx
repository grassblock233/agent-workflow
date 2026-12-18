import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ModelResource,
  ProjectInfo,
  ProjectTemplateSummary,
  RecentProject,
  Resource,
} from '@weave/core/public';
import { request } from '../api/index';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import CreateProjectDialog from './CreateProjectDialog';
import DirectoryDialog, { type SelectFailure } from './DirectoryDialog';
import {
  copyConflictMessage,
  describeProjectError,
  entryWorkflowId,
  errorCode,
  formatOpenedAt,
  prerequisiteLabel,
  simpleError,
  sortRecent,
  templateSourceLabel,
} from './logic';

type Props = {
  onEnter: (projectId: string, workflowId?: string) => void;
};

type FailureAction = { label: string; run: () => Promise<void> };
type RecentProblem = { message: string; action?: FailureAction };
type Chooser = { kind: 'open' } | { kind: 'relocate'; record: RecentProject };

export default function Welcome({ onEnter }: Props) {
  const [templates, setTemplates] = useState<ProjectTemplateSummary[]>();
  const [templatesError, setTemplatesError] = useState('');
  const [recent, setRecent] = useState<RecentProject[]>();
  const [recentError, setRecentError] = useState('');
  const [recentProblem, setRecentProblem] = useState<RecentProblem>();
  const [recentNotice, setRecentNotice] = useState('');
  const [models, setModels] = useState<Resource<ModelResource>[]>();
  const [modelsError, setModelsError] = useState('');
  const [chooser, setChooser] = useState<Chooser>();
  const [createOpen, setCreateOpen] = useState(false);
  const [createTemplateId, setCreateTemplateId] = useState<string>();
  const [openingId, setOpeningId] = useState<string>();
  const [forgettingId, setForgettingId] = useState<string>();
  const openTrigger = useRef<HTMLButtonElement>(null);
  const relocateTrigger = useRef<HTMLButtonElement>(null);
  const createTrigger = useRef<HTMLElement>(null);
  const recentHeading = useRef<HTMLHeadingElement>(null);

  const loadTemplates = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await projects.templates(signal);
      if (!signal?.aborted) {
        setTemplates(list);
        setTemplatesError('');
      }
    } catch (error) {
      if (!signal?.aborted) setTemplatesError(simpleError(error, '无法读取工程模板，请重试。'));
    }
  }, []);

  const loadRecent = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await projects.recent(signal);
      if (!signal?.aborted) {
        setRecent(list);
        setRecentError('');
      }
    } catch (error) {
      if (!signal?.aborted) setRecentError(simpleError(error, '无法读取最近工程，请重试。'));
    }
  }, []);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await request<Resource<ModelResource>[]>('models', undefined, 'GET', signal);
      if (!signal?.aborted) {
        setModels(list);
        setModelsError('');
      }
    } catch (error) {
      if (!signal?.aborted) setModelsError(simpleError(error, '无法读取本机模型，请重试。'));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadTemplates(controller.signal);
    void loadRecent(controller.signal);
    void loadModels(controller.signal);
    return () => controller.abort();
  }, [loadTemplates, loadRecent, loadModels]);

  function enter(project: ProjectInfo) {
    onEnter(project.id, entryWorkflowId(project, templates));
  }

  function openCreate(templateId?: string, trigger?: HTMLElement | null) {
    createTrigger.current = trigger ?? null;
    setCreateTemplateId(templateId);
    setCreateOpen(true);
  }

  async function openAt(path: string, saveAs = false, signal?: AbortSignal): Promise<void> {
    try {
      const project = await projects.open({ path, saveAs }, signal);
      enter(project);
    } catch (error) {
      if (!saveAs && errorCode(error) === 'PROJECT_COPY_DETECTED') {
        const failure = new Error(copyConflictMessage(error)) as SelectFailure;
        failure.action = {
          label: '另存为独立工程',
          run: (retrySignal) => openAt(path, true, retrySignal ?? signal),
        };
        throw failure;
      }
      throw error;
    }
  }

  async function relocateAt(
    record: RecentProject,
    path: string,
    saveAs = false,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const project = await projects.open({ path, saveAs }, signal);
      if (project.id !== record.projectId)
        await projects.forgetRecent(record.projectId).catch(() => undefined);
      enter(project);
    } catch (error) {
      if (!saveAs && errorCode(error) === 'PROJECT_COPY_DETECTED') {
        const failure = new Error(copyConflictMessage(error)) as SelectFailure;
        failure.action = {
          label: '另存为独立工程',
          run: (retrySignal) => relocateAt(record, path, true, retrySignal ?? signal),
        };
        throw failure;
      }
      throw error;
    }
  }

  async function openRecent(record: RecentProject, saveAs = false): Promise<void> {
    setRecentProblem(undefined);
    setRecentNotice('');
    setOpeningId(record.projectId);
    try {
      const project = await projects.open({ path: record.path, saveAs });
      enter(project);
    } catch (error) {
      if (!saveAs && errorCode(error) === 'PROJECT_COPY_DETECTED') {
        setRecentProblem({
          message: copyConflictMessage(error),
          action: { label: '另存为独立工程', run: () => openRecent(record, true) },
        });
      } else {
        setRecentProblem({
          message: describeProjectError(error, 'recent'),
          action: { label: '重试', run: () => openRecent(record) },
        });
      }
    } finally {
      setOpeningId((current) => (current === record.projectId ? undefined : current));
    }
  }

  async function forget(record: RecentProject): Promise<void> {
    setRecentProblem(undefined);
    setRecentNotice('');
    setForgettingId(record.projectId);
    try {
      await projects.forgetRecent(record.projectId);
      setRecent((list) => list?.filter((item) => item.projectId !== record.projectId));
      setRecentNotice(`已从最近记录移除“${record.name}”；目录内容保持不变。`);
      requestAnimationFrame(() => recentHeading.current?.focus());
    } catch (error) {
      setRecentProblem({
        message: simpleError(error, '移除最近记录失败，请重试。'),
        action: { label: '重试', run: () => forget(record) },
      });
    } finally {
      setForgettingId((current) => (current === record.projectId ? undefined : current));
    }
  }

  function runRecentAction(action: FailureAction) {
    setRecentProblem(undefined);
    void action.run();
  }

  const recentRows = recent ? sortRecent(recent) : [];
  return (
    <div className="welcome">
      <header className="welcome-top">
        <div className="welcome-brand">
          <span className="proj-brand-mark">
            <Icon name="diagram-3-fill" size={17} />
          </span>
          <span className="welcome-wordmark">
            织序 <small>WEAVE</small>
          </span>
        </div>
      </header>
      <main className="welcome-shell">
        <section className="welcome-hero" aria-labelledby="welcome-title">
          <p className="welcome-eyebrow">可视化工作流工作台</p>
          <h1 id="welcome-title">
            织序 <span>Weave</span>
          </h1>
          <p className="welcome-lede">
            每个工程对应一个本地目录，工作流、角色与运行记录随目录保存。从空白或模板开始，也可以打开已有工程继续。
          </p>
          <div className="welcome-actions">
            <button
              type="button"
              className="proj-btn primary welcome-primary"
              onClick={(event) => openCreate(undefined, event.currentTarget)}
            >
              <Icon name="plus-lg" size={15} />
              新建工程
            </button>
            <button
              ref={openTrigger}
              type="button"
              className="proj-btn welcome-secondary"
              onClick={() => setChooser({ kind: 'open' })}
            >
              <Icon name="folder2" size={15} />
              打开已有工程
            </button>
          </div>
        </section>
        <div className="welcome-grid">
          <section className="welcome-panel" aria-labelledby="welcome-recent-title">
            <div className="welcome-panel-head">
              <h2 id="welcome-recent-title" ref={recentHeading} tabIndex={-1}>
                最近工程
              </h2>
              {!!recent?.length && <small>{recent.length} 个</small>}
            </div>
            {recentNotice && (
              <p className="proj-notice" role="status">
                <Icon name="check-lg" size={13} /> {recentNotice}
              </p>
            )}
            {recentProblem && (
              <div className="proj-alert proj-inline-alert" role="alert">
                <span>{recentProblem.message}</span>
                {recentProblem.action && (
                  <button
                    type="button"
                    className="proj-btn"
                    onClick={() => runRecentAction(recentProblem.action!)}
                  >
                    {recentProblem.action.label}
                  </button>
                )}
                <button
                  type="button"
                  className="proj-btn quiet"
                  onClick={() => setRecentProblem(undefined)}
                >
                  关闭
                </button>
              </div>
            )}
            {recentError && !recent ? (
              <div className="proj-alert proj-inline-alert" role="alert">
                <span>无法读取最近工程：{recentError}</span>
                <button
                  type="button"
                  className="proj-btn"
                  onClick={() => {
                    setRecentError('');
                    void loadRecent();
                  }}
                >
                  重试
                </button>
              </div>
            ) : !recent ? (
              <p className="proj-hint" role="status">
                正在读取最近工程…
              </p>
            ) : recentRows.length === 0 ? (
              <div className="welcome-empty">
                <span className="welcome-empty-icon">
                  <Icon name="folder2" size={22} />
                </span>
                <div>
                  <strong>还没有最近工程</strong>
                  <p>点击“新建工程”从空白或模板开始，或打开已有工程目录。</p>
                </div>
              </div>
            ) : (
              <>
                {recentError && (
                  <div className="proj-alert proj-inline-alert" role="alert">
                    <span>重新读取最近工程失败：{recentError}</span>
                    <button
                      type="button"
                      className="proj-btn"
                      onClick={() => {
                        setRecentError('');
                        void loadRecent();
                      }}
                    >
                      重试
                    </button>
                  </div>
                )}
                <ul className="recent-list" aria-label="最近工程">
                  {recentRows.map((record) => {
                    const source = templateSourceLabel(record.templateId, templates);
                    const opening = openingId === record.projectId;
                    const forgetting = forgettingId === record.projectId;
                    return (
                      <li
                        key={record.projectId}
                        className={'recent-row' + (record.exists ? '' : ' is-missing')}
                      >
                        <button
                          type="button"
                          className="recent-open"
                          disabled={!record.exists || opening || forgetting}
                          aria-busy={opening || undefined}
                          title={record.exists ? '打开工程' : '目录不可用，请重新定位或移除最近记录'}
                          onClick={() => void openRecent(record)}
                        >
                          <span className="recent-icon" aria-hidden="true">
                            <Icon name={record.exists ? 'folder-fill' : 'folder2'} size={20} />
                          </span>
                          <span className="recent-main">
                            <span className="recent-name-row">
                              <strong>{record.name}</strong>
                              {record.templateId && source && (
                                <span className="proj-badge">模板 · {source}</span>
                              )}
                              {!record.exists && (
                                <span className="proj-badge warn">
                                  <Icon name="exclamation-triangle" size={11} /> 目录不可用
                                </span>
                              )}
                            </span>
                            <code className="recent-path" title={record.path}>
                              {record.path}
                            </code>
                            <span className="recent-meta">
                              <span>
                                <Icon name="clock-history" size={12} />{' '}
                                {formatOpenedAt(record.lastOpenedAt)}
                              </span>
                              {opening && <span role="status">正在打开…</span>}
                            </span>
                          </span>
                          {record.exists && (
                            <span className="recent-arrow" aria-hidden="true">
                              <Icon name="chevron-right" size={14} />
                            </span>
                          )}
                        </button>
                        <div className="recent-actions">
                          {!record.exists && (
                            <button
                              type="button"
                              className="proj-btn"
                              aria-label={`重新定位工程：${record.name}`}
                              onClick={(event) => {
                                relocateTrigger.current = event.currentTarget;
                                setChooser({ kind: 'relocate', record });
                              }}
                            >
                              <Icon name="search" size={14} /> 重新定位
                            </button>
                          )}
                          <button
                            type="button"
                            className="proj-btn danger"
                            disabled={forgetting || opening}
                            aria-label={`移除最近记录：${record.name}`}
                            title="只移除最近记录，不删除目录内容"
                            onClick={() => void forget(record)}
                          >
                            <Icon name="trash3" size={14} /> {forgetting ? '移除中…' : '移除'}
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </section>
          <section className="welcome-panel" aria-labelledby="welcome-templates-title">
            <div className="welcome-panel-head">
              <h2 id="welcome-templates-title">从模板开始</h2>
              <small>模板内容会复制到新工程</small>
            </div>
            {templatesError && !templates ? (
              <div className="proj-alert proj-inline-alert" role="alert">
                <span>无法读取工程模板：{templatesError}</span>
                <button
                  type="button"
                  className="proj-btn"
                  onClick={() => {
                    setTemplatesError('');
                    void loadTemplates();
                  }}
                >
                  重试
                </button>
              </div>
            ) : !templates ? (
              <p className="proj-hint" role="status">
                正在读取工程模板…
              </p>
            ) : templates.length === 0 ? (
              <div className="welcome-empty">
                <span className="welcome-empty-icon">
                  <Icon name="diagram-3" size={22} />
                </span>
                <div>
                  <strong>暂无可用模板</strong>
                  <p>你仍然可以新建空白工程，再在工程内添加工作流。</p>
                </div>
              </div>
            ) : (
              <div className="welcome-templates">
                {templates.map((template) => (
                  <article className="welcome-template" key={template.id}>
                    <header>
                      <h3>{template.name}</h3>
                      <p>{template.description}</p>
                    </header>
                    <dl>
                      <div>
                        <dt>工作流</dt>
                        <dd>
                          {template.workflows.length
                            ? template.workflows.map((workflow) => workflow.name).join('、')
                            : '无'}
                        </dd>
                      </div>
                      <div>
                        <dt>角色</dt>
                        <dd>
                          {template.agents.length
                            ? template.agents.map((agent) => agent.name).join('、')
                            : '无'}
                        </dd>
                      </div>
                      <div>
                        <dt>运行前提</dt>
                        <dd>
                          {template.prerequisites.length
                            ? template.prerequisites.map(prerequisiteLabel).join('；')
                            : '无额外前提'}
                        </dd>
                      </div>
                    </dl>
                    <button
                      type="button"
                      className="proj-btn"
                      onClick={(event) => openCreate(template.id, event.currentTarget)}
                    >
                      <Icon name="diagram-3" size={14} /> 使用此模板
                    </button>
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      </main>
      {chooser?.kind === 'open' && (
        <DirectoryDialog
          trigger={openTrigger}
          title="打开已有工程"
          description="选择包含 Weave 工程的文件夹。工程数据位于目录下的 .weave/。"
          confirmLabel="打开此工程"
          confirmingLabel="正在打开工程…"
          explainError={(error) => describeProjectError(error, 'open')}
          onClose={() => setChooser(undefined)}
          onSelect={(path, signal) => openAt(path, false, signal)}
        />
      )}
      {chooser?.kind === 'relocate' && (
        <DirectoryDialog
          trigger={relocateTrigger}
          title="重新定位工程"
          description={`选择“${chooser.record.name}”当前所在的文件夹。`}
          confirmLabel="打开此工程"
          confirmingLabel="正在打开工程…"
          explainError={(error) => describeProjectError(error, 'open')}
          onClose={() => setChooser(undefined)}
          onSelect={(path, signal) => relocateAt(chooser.record, path, false, signal)}
        />
      )}
      {createOpen && (
        <CreateProjectDialog
          trigger={createTrigger}
          templates={templates}
          templatesError={templatesError}
          reloadTemplates={() => {
            setTemplatesError('');
            void loadTemplates();
          }}
          models={models}
          modelsError={modelsError}
          reloadModels={() => {
            setModelsError('');
            void loadModels();
          }}
          initialTemplateId={createTemplateId}
          onClose={() => setCreateOpen(false)}
          onCreated={(project) => {
            setCreateOpen(false);
            enter(project);
          }}
        />
      )}
    </div>
  );
}
