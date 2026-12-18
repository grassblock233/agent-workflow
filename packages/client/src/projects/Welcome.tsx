import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ModelResource,
  ProjectInfo,
  ProjectRecoveryPending,
  ProjectTemplateSummary,
  RecentProject,
  Resource,
  Summary,
} from '@weave/contracts';
import { request } from '../api/index';
import { projects } from '../api/projects';
import { desktopBridge, pickDesktopDirectory, type DesktopBridge } from '../desktop/bridge';
import type { DesktopRegisterCommands } from '../desktop/commands';
import Icon from '../primitives/Icon';
import CreateProjectDialog from './CreateProjectDialog';
import DirectoryDialog, { type SelectFailure } from './DirectoryDialog';
import {
  copyConflictMessage,
  describeProjectError,
  entryWorkflowId,
  errorCode,
  formatOpenedAt,
  groupBackgroundRuns,
  recoveryPendingMessage,
  simpleError,
  sortRecent,
  templateSourceLabel,
  type BackgroundRunGroup,
} from './logic';
import { clientSessionId } from './lease';

type Props = {
  onEnter: (projectId: string, workflowId?: string) => Promise<void> | void;
  desktop?: boolean;
  onRegisterCommands?: DesktopRegisterCommands;
};

type FailureAction = { label: string; run: () => Promise<void> };
type RecentProblem = { message: string; action?: FailureAction };
type Chooser =
  | { kind: 'open'; fallback?: boolean }
  | { kind: 'relocate'; record: RecentProject; fallback?: boolean };

export default function Welcome({ onEnter, desktop = false, onRegisterCommands }: Props) {
  const [templates, setTemplates] = useState<ProjectTemplateSummary[]>();
  const [templatesError, setTemplatesError] = useState('');
  const [recent, setRecent] = useState<RecentProject[]>();
  const [recentError, setRecentError] = useState('');
  const [recentProblem, setRecentProblem] = useState<RecentProblem>();
  const [recentNotice, setRecentNotice] = useState('');
  const [recovery, setRecovery] = useState<ProjectRecoveryPending[]>([]);
  const [recoveryError, setRecoveryError] = useState('');
  const [retryingRecovery, setRetryingRecovery] = useState<string>();
  const [models, setModels] = useState<Resource<ModelResource>[]>();
  const [modelsError, setModelsError] = useState('');
  const [chooser, setChooser] = useState<Chooser>();
  const [openProblem, setOpenProblem] = useState<RecentProblem>();
  const [background, setBackground] = useState<BackgroundRunGroup[]>([]);
  const [backgroundProblem, setBackgroundProblem] = useState<RecentProblem>();
  const [retryingBackground, setRetryingBackground] = useState<string>();
  const [createOpen, setCreateOpen] = useState(false);
  const [openingId, setOpeningId] = useState<string>();
  const [forgettingId, setForgettingId] = useState<string>();
  const bridge = useMemo<DesktopBridge | undefined>(() => desktopBridge(), []);
  const openTrigger = useRef<HTMLButtonElement>(null);
  const relocateTrigger = useRef<HTMLButtonElement>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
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

  const loadRecovery = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await projects.recovery(signal);
      if (!signal?.aborted) {
        setRecovery(list);
        setRecoveryError('');
      }
    } catch (error) {
      if (!signal?.aborted) setRecoveryError(simpleError(error, '无法读取待处理的工程恢复，请重试。'));
    }
  }, []);

  const loadBackground = useCallback(async (signal?: AbortSignal) => {
    try {
      const runs = await request<Summary[]>('runs', undefined, 'GET', signal);
      if (!signal?.aborted) {
        setBackground(groupBackgroundRuns(runs, recent ?? []));
        setBackgroundProblem(undefined);
      }
    } catch (error) {
      if (!signal?.aborted)
        setBackgroundProblem({ message: simpleError(error, '无法读取后台任务，请稍后重试。') });
    }
  }, [recent]);

  useEffect(() => {
    const controller = new AbortController();
    void loadTemplates(controller.signal);
    void loadRecent(controller.signal);
    void loadModels(controller.signal);
    void loadRecovery(controller.signal);
    return () => controller.abort();
  }, [loadTemplates, loadRecent, loadModels, loadRecovery]);

  useEffect(() => {
    void loadBackground();
  }, [loadBackground]);

  useEffect(() => {
    if (!background.length) return;
    const timer = window.setInterval(() => void loadBackground(), 3000);
    return () => window.clearInterval(timer);
  }, [background.length, loadBackground]);

  useEffect(() => {
    const reload = () => {
      void loadRecent();
      void loadRecovery();
      void loadBackground();
    };
    const visibility = () => {
      if (document.visibilityState === 'visible') reload();
    };
    window.addEventListener('focus', reload);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('focus', reload);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [loadRecent, loadRecovery, loadBackground]);

  async function enter(project: ProjectInfo) {
    let activated = false;
    try {
      await onEnter(project.id, entryWorkflowId(project, templates));
      activated = true;
    } finally {
      // 桌面欢迎页与工程窗口各自持有页面会话；进入成功后回收欢迎页的临时编辑引用，
      // 失败时同样回收，避免无窗口接管的引用继续占用工程锁。
      if (desktop && project.leaseId) {
        if (activated) await new Promise((resolve) => setTimeout(resolve, 250));
        void projects.close(project.id, project.leaseId).catch(() => undefined);
      }
    }
  }

  async function openAt(path: string, saveAs = false, signal?: AbortSignal): Promise<void> {
    try {
      const project = await projects.open({ path, saveAs, session: clientSessionId() }, signal);
      await enter(project);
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
      const project = await projects.open({ path, saveAs, session: clientSessionId() }, signal);
      if (project.id !== record.projectId)
        await projects.forgetRecent(record.projectId).catch(() => undefined);
      await enter(project);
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
      const project = await projects.open({ path: record.path, saveAs, session: clientSessionId() });
      await enter(project);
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

  async function retryRecovery(record: ProjectRecoveryPending): Promise<void> {
    setRecoveryError('');
    setRetryingRecovery(record.projectId);
    try {
      const pending = await projects.retryRecovery(record.projectId);
      setRecovery(pending);
      await loadRecent();
    } catch (error) {
      setRecoveryError(simpleError(error, '重试恢复失败，请稍后再试。'));
    } finally {
      setRetryingRecovery((current) => (current === record.projectId ? undefined : current));
    }
  }

  async function openNativePath(path: string, saveAs = false): Promise<void> {
    setOpenProblem(undefined);
    try {
      await openAt(path, saveAs);
    } catch (error) {
      if (!saveAs && errorCode(error) === 'PROJECT_COPY_DETECTED') {
        setOpenProblem({
          message: copyConflictMessage(error),
          action: { label: '另存为独立工程', run: () => openNativePath(path, true) },
        });
      } else {
        setOpenProblem({
          message: describeProjectError(error, 'open'),
          action: { label: '重试', run: () => openNativePath(path, saveAs) },
        });
      }
    }
  }

  /** 桌面“打开已有工程”：先调原生目录选择器；不可用时回退页面内目录选择并提示。 */
  async function startOpenFlow(): Promise<void> {
    setOpenProblem(undefined);
    if (!desktop || !bridge) {
      setChooser({ kind: 'open' });
      return;
    }
    const choice = await pickDesktopDirectory('open-project', undefined, bridge);
    if (choice.status === 'cancelled') {
      await bridge.cancelOpenProject().catch(() => undefined);
      return;
    }
    if (choice.status === 'selected') {
      await openNativePath(choice.path);
      return;
    }
    setChooser({ kind: 'open', fallback: true });
  }

  async function relocateNativePath(
    record: RecentProject,
    path: string,
    saveAs = false,
  ): Promise<void> {
    try {
      await relocateAt(record, path, saveAs);
    } catch (error) {
      if (!saveAs && errorCode(error) === 'PROJECT_COPY_DETECTED') {
        setRecentProblem({
          message: copyConflictMessage(error),
          action: { label: '另存为独立工程', run: () => relocateNativePath(record, path, true) },
        });
      } else {
        setRecentProblem({
          message: describeProjectError(error, 'open'),
          action: { label: '重试', run: () => relocateNativePath(record, path, saveAs) },
        });
      }
    }
  }

  async function startRelocate(record: RecentProject, trigger: HTMLElement | null): Promise<void> {
    setRecentProblem(undefined);
    setRecentNotice('');
    if (trigger) relocateTrigger.current = trigger as HTMLButtonElement;
    if (!desktop || !bridge) {
      setChooser({ kind: 'relocate', record });
      return;
    }
    const choice = await pickDesktopDirectory('open-project', record.path, bridge);
    if (choice.status === 'cancelled') {
      await bridge.cancelOpenProject().catch(() => undefined);
      return;
    }
    if (choice.status === 'selected') {
      await relocateNativePath(record, choice.path);
      return;
    }
    setChooser({ kind: 'relocate', record, fallback: true });
  }

  async function openBackground(group: BackgroundRunGroup): Promise<void> {
    setBackgroundProblem(undefined);
    setRetryingBackground(group.projectId);
    try {
      const project = await projects.get(group.projectId);
      await enter(project);
    } catch (error) {
      setBackgroundProblem({
        message: describeProjectError(error, 'open'),
        action: { label: '重试', run: () => openBackground(group) },
      });
    } finally {
      setRetryingBackground((current) => (current === group.projectId ? undefined : current));
    }
  }

  useEffect(() => {
    if (!onRegisterCommands) return;
    return onRegisterCommands((command) => {
      if (command.type !== 'menu') return false;
      if (command.action === 'new-project') {
        setCreateOpen(true);
        return true;
      }
      if (command.action === 'open-project') {
        void startOpenFlow();
        return true;
      }
      if (command.action === 'recent') {
        void loadRecent();
        void loadBackground();
        return true;
      }
      return false;
    });
    // startOpenFlow reads the latest templates/desktop/bridge; re-register when those change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterCommands, loadRecent, loadBackground, desktop, bridge, templates]);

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
          <div className="welcome-actions">
            <button
              type="button"
              ref={createTrigger}
              className="proj-btn primary welcome-primary"
              onClick={() => setCreateOpen(true)}
            >
              <Icon name="plus-lg" size={15} />
              新建工程
            </button>
            <button
              ref={openTrigger}
              type="button"
              className="proj-btn welcome-secondary"
              onClick={() => void startOpenFlow()}
            >
              <Icon name="folder2" size={15} />
              打开已有工程
            </button>
          </div>
          {openProblem && (
            <div className="proj-alert proj-inline-alert" role="alert">
              <span>{openProblem.message}</span>
              {openProblem.action && (
                <button
                  type="button"
                  className="proj-btn"
                  onClick={() => {
                    setOpenProblem(undefined);
                    void openProblem.action!.run();
                  }}
                >
                  {openProblem.action.label}
                </button>
              )}
              <button
                type="button"
                className="proj-btn quiet"
                onClick={() => setOpenProblem(undefined)}
              >
                关闭
              </button>
            </div>
          )}
        </section>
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
                              void startRelocate(record, event.currentTarget);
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
        {(recovery.length > 0 || recoveryError) && (
          <section className="welcome-panel" aria-labelledby="welcome-recovery-title">
            <div className="welcome-panel-head">
              <h2 id="welcome-recovery-title">待处理的工程恢复</h2>
              {recovery.length > 0 && <small>{recovery.length} 个</small>}
            </div>
            {recoveryError && (
              <p className="proj-alert proj-inline-alert" role="alert">
                <span>{recoveryError}</span>
                <button type="button" className="proj-btn" onClick={() => void loadRecovery()}>
                  重试
                </button>
              </p>
            )}
            {recovery.length > 0 && (
              <ul className="recent-list" aria-label="待处理的工程恢复">
                {recovery.map((record) => {
                  const retrying = retryingRecovery === record.projectId;
                  return (
                    <li key={record.projectId} className="recent-row is-missing">
                      <div className="recent-main">
                        <span className="recent-name-row">
                          <strong>{record.name ?? record.projectId}</strong>
                          <span className="proj-badge warn">
                            <Icon name="exclamation-triangle" size={11} /> {record.code}
                          </span>
                        </span>
                        {record.path && (
                          <code className="recent-path" title={record.path}>
                            {record.path}
                          </code>
                        )}
                        <span className="recent-meta">{recoveryPendingMessage(record)}</span>
                      </div>
                      <div className="recent-actions">
                        <button
                          type="button"
                          className="proj-btn"
                          disabled={retrying}
                          onClick={() => void retryRecovery(record)}
                        >
                          {retrying ? '重试中…' : '重试恢复'}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
        {(background.length > 0 || backgroundProblem) && (
          <section className="welcome-panel" aria-labelledby="welcome-background-title">
            <div className="welcome-panel-head">
              <h2 id="welcome-background-title">后台任务</h2>
              {background.length > 0 && <small>{background.length} 个工程</small>}
            </div>
            {backgroundProblem && (
              <div className="proj-alert proj-inline-alert" role="alert">
                <span>{backgroundProblem.message}</span>
                {backgroundProblem.action && (
                  <button
                    type="button"
                    className="proj-btn"
                    onClick={() => {
                      setBackgroundProblem(undefined);
                      void backgroundProblem.action!.run();
                    }}
                  >
                    {backgroundProblem.action.label}
                  </button>
                )}
              </div>
            )}
            {background.length > 0 && (
              <ul className="recent-list" aria-label="后台任务">
                {background.map((group) => {
                  const retrying = retryingBackground === group.projectId;
                  return (
                    <li key={group.projectId} className="recent-row">
                      <div className="recent-main">
                        <span className="recent-name-row">
                          <strong>{group.name}</strong>
                          <span className="proj-badge">
                            <Icon name="circle-fill" size={9} /> {group.runs.length} 个任务继续运行
                          </span>
                        </span>
                        <span className="recent-meta">
                          {group.runs[0]?.title ?? '运行中的任务'} · 关闭窗口后任务仍在桌面版继续
                        </span>
                      </div>
                      <div className="recent-actions">
                        <button
                          type="button"
                          className="proj-btn"
                          disabled={retrying}
                          onClick={() => void openBackground(group)}
                        >
                          {retrying ? '正在进入…' : '返回工程'}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </main>
      {chooser?.kind === 'open' && (
        <DirectoryDialog
          trigger={openTrigger}
          title="打开已有工程"
          description={
            (chooser.fallback ? '系统目录选择器不可用，已切换到页面内目录选择并保留原流程。' : '') +
            '选择包含 Weave 工程的文件夹。工程数据位于目录下的 .weave/。'
          }
          confirmLabel="打开此工程"
          confirmingLabel="正在打开工程…"
          explainError={(error) => describeProjectError(error, 'open')}
          onClose={() => {
            setChooser(undefined);
            if (chooser.fallback) void bridge?.cancelOpenProject().catch(() => undefined);
          }}
          onSelect={(path, signal) => openAt(path, false, signal)}
        />
      )}
      {chooser?.kind === 'relocate' && (
        <DirectoryDialog
          trigger={relocateTrigger}
          title="重新定位工程"
          description={
            (chooser.fallback ? '系统目录选择器不可用，已切换到页面内目录选择并保留原流程。' : '') +
            `选择“${chooser.record.name}”当前所在的文件夹。`
          }
          confirmLabel="打开此工程"
          confirmingLabel="正在打开工程…"
          explainError={(error) => describeProjectError(error, 'open')}
          onClose={() => {
            setChooser(undefined);
            if (chooser.fallback) void bridge?.cancelOpenProject().catch(() => undefined);
          }}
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
          onClose={() => setCreateOpen(false)}
          onCreated={async (project) => {
            await enter(project);
          }}
        />
      )}
    </div>
  );
}
