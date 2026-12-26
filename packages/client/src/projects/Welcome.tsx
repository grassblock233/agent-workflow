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
import {
  ChevronRightIcon,
  CirclePlayIcon,
  ClockIcon,
  FolderIcon,
  FolderOpenIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  TriangleAlertIcon,
  WorkflowIcon,
} from 'lucide-react';
import { request } from '../api/index';
import { projects } from '../api/projects';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { cn } from 'cn';
import { InlineAlert } from '@/components/patterns/inline-alert';
import { desktopBridge, pickDesktopDirectory, type DesktopBridge } from '../desktop/bridge';
import type { DesktopRegisterCommands } from '../desktop/commands';
import { notifySuccess } from '../lib/notify';
import CreateProjectDialog from './CreateProjectDialog';
import DirectoryDialog, { type SelectFailure } from './DirectoryDialog';
import {
  copyConflictMessage,
  describeProjectError,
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
      await onEnter(project.id);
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
    setForgettingId(record.projectId);
    try {
      await projects.forgetRecent(record.projectId);
      setRecent((list) => list?.filter((item) => item.projectId !== record.projectId));
      notifySuccess(`已从最近记录移除“${record.name}”；目录内容保持不变。`);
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

  async function startRelocate(record: RecentProject): Promise<void> {
    setRecentProblem(undefined);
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

  function closeChooser(fallback?: boolean) {
    setChooser(undefined);
    if (fallback) void bridge?.cancelOpenProject().catch(() => undefined);
  }

  const recentRows = recent ? sortRecent(recent) : [];
  return (
    <div className="flex h-full min-h-0 flex-col overflow-x-hidden overflow-y-auto bg-background text-foreground bg-[radial-gradient(1000px_420px_at_50%_-12%,var(--brand-soft)_0%,transparent_70%)]">
      <header className="flex items-center gap-3 px-[clamp(16px,4vw,48px)] pt-[18px]">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 place-items-center rounded-[10px] bg-primary/10 text-primary ring-1 ring-primary/20">
            <WorkflowIcon className="size-4" aria-hidden="true" />
          </span>
          <span className="flex items-baseline gap-1.5 text-[15px] leading-tight font-semibold tracking-[0.01em] whitespace-nowrap">
            织序
            <small className="text-[9px] font-bold tracking-[0.16em] text-muted-foreground">
              WEAVE
            </small>
          </span>
        </div>
      </header>
      <main className="mx-auto flex w-[min(1120px,calc(100%-clamp(32px,8vw,96px)))] flex-1 flex-col gap-[clamp(22px,3.6vh,36px)] py-[clamp(30px,5vh,58px)] pb-14">
        <section aria-labelledby="welcome-title" className="flex max-w-[720px] flex-col gap-2.5">
          <p className="text-[11.5px] font-semibold tracking-[0.1em] text-primary">
            可视化工作流工作台
          </p>
          <h1
            id="welcome-title"
            className="text-[clamp(34px,4.4vw,52px)] leading-[1.12] font-semibold tracking-[-0.02em]"
          >
            织序 <span className="text-primary">Weave</span>
          </h1>
          <div className="mt-2 flex flex-wrap gap-2.5">
            <Button
              type="button"
              size="lg"
              className="h-10 rounded-[10px] px-4 text-sm"
              onClick={() => setCreateOpen(true)}
            >
              <PlusIcon data-icon="inline-start" />
              新建工程
            </Button>
            <Button
              type="button"
              size="lg"
              variant="outline"
              className="h-10 rounded-[10px] px-4 text-sm"
              onClick={() => void startOpenFlow()}
            >
              <FolderOpenIcon data-icon="inline-start" />
              打开已有工程
            </Button>
          </div>
          {openProblem && (
            <InlineAlert
              action={
                openProblem.action
                  ? {
                      label: openProblem.action.label,
                      onClick: () => {
                        setOpenProblem(undefined);
                        void openProblem.action!.run();
                      },
                    }
                  : undefined
              }
              onDismiss={() => setOpenProblem(undefined)}
            >
              {openProblem.message}
            </InlineAlert>
          )}
        </section>

        <Card className="gap-3 rounded-2xl py-4 shadow-sm ring-foreground/8">
          <CardHeader className="flex flex-row items-baseline justify-between gap-2.5 px-4">
            <CardTitle>
              <h2
                id="welcome-recent-title"
                ref={recentHeading}
                tabIndex={-1}
                className="text-[15px] font-semibold tracking-[0.003em] outline-none"
              >
                最近工程
              </h2>
            </CardTitle>
            {!!recent?.length && (
              <small className="flex-none text-xs text-muted-foreground">{recent.length} 个</small>
            )}
          </CardHeader>
          <CardContent className="flex flex-col gap-2 px-4">
            {recentProblem && (
              <InlineAlert
                action={
                  recentProblem.action
                    ? {
                        label: recentProblem.action.label,
                        onClick: () => runRecentAction(recentProblem.action!),
                      }
                    : undefined
                }
                onDismiss={() => setRecentProblem(undefined)}
              >
                {recentProblem.message}
              </InlineAlert>
            )}
            {recentError && !recent ? (
              <InlineAlert
                action={{
                  label: '重试',
                  onClick: () => {
                    setRecentError('');
                    void loadRecent();
                  },
                }}
              >
                无法读取最近工程：{recentError}
              </InlineAlert>
            ) : !recent ? (
              <p
                className="flex items-center gap-2 text-xs text-muted-foreground"
                role="status"
              >
                <Spinner aria-hidden="true" className="size-3.5" />
                正在读取最近工程…
              </p>
            ) : recentRows.length === 0 ? (
              <Empty className="flex-row items-center justify-start gap-3 border-0 p-2 text-left">
                <EmptyMedia variant="icon" className="mb-0 size-11 rounded-xl bg-muted text-primary">
                  <FolderOpenIcon aria-hidden="true" />
                </EmptyMedia>
                <EmptyHeader className="max-w-none items-start gap-0.5">
                  <EmptyTitle>还没有最近工程</EmptyTitle>
                  <EmptyDescription>
                    点击“新建工程”从空白或模板开始，或打开已有工程目录。
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                {recentError && (
                  <InlineAlert
                    action={{
                      label: '重试',
                      onClick: () => {
                        setRecentError('');
                        void loadRecent();
                      },
                    }}
                  >
                    重新读取最近工程失败：{recentError}
                  </InlineAlert>
                )}
                <ItemGroup aria-label="最近工程" className="gap-1">
                  {recentRows.map((record) => {
                    const source = templateSourceLabel(record.templateId, templates);
                    const opening = openingId === record.projectId;
                    const forgetting = forgettingId === record.projectId;
                    return (
                      <li
                        key={record.projectId}
                        role="listitem"
                        className="flex min-w-0 flex-wrap items-center gap-1 rounded-xl p-1 transition-colors hover:bg-muted/50"
                      >
                        <Item
                          render={
                            <button
                              type="button"
                              disabled={!record.exists || opening || forgetting}
                            />
                          }
                          variant="interactive"
                          className="min-h-13 flex-1 basis-80 flex-nowrap gap-2.5 rounded-[10px] px-2 py-2 text-left whitespace-normal"
                          aria-busy={opening || undefined}
                          aria-label={`打开工程：${record.name}`}
                          title={
                            record.exists
                              ? '打开工程'
                              : '目录不可用，请重新定位或移除最近记录'
                          }
                          onClick={() => void openRecent(record)}
                        >
                          <ItemMedia
                            variant="icon"
                            className={cn(
                              'grid size-9 place-items-center rounded-[10px]',
                              record.exists
                                ? 'bg-muted text-primary'
                                : 'bg-warning/10 text-warning',
                            )}
                          >
                            {record.exists ? (
                              <FolderIcon aria-hidden="true" />
                            ) : (
                              <FolderOpenIcon aria-hidden="true" />
                            )}
                          </ItemMedia>
                          <ItemContent className="min-w-0 gap-0.5">
                            <ItemTitle className="line-clamp-none flex-wrap gap-x-1.5 gap-y-0.5 text-[13.5px] leading-snug text-foreground wrap-anywhere">
                              <span>{record.name}</span>
                              {record.templateId && source && (
                                <Badge variant="secondary">模板 · {source}</Badge>
                              )}
                              {!record.exists && (
                                <Badge variant="warning">
                                  <TriangleAlertIcon aria-hidden="true" />
                                  目录不可用
                                </Badge>
                              )}
                            </ItemTitle>
                            <code
                              className="font-mono text-[11.5px] leading-normal text-muted-foreground wrap-anywhere"
                              title={record.path}
                            >
                              {record.path}
                            </code>
                            <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] leading-normal text-muted-foreground">
                              <span className="inline-flex items-center gap-1">
                                <ClockIcon className="size-3" aria-hidden="true" />
                                {formatOpenedAt(record.lastOpenedAt)}
                              </span>
                              {opening && <span role="status">正在打开…</span>}
                            </span>
                          </ItemContent>
                          {record.exists && (
                            <ChevronRightIcon
                              className="ml-auto size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </Item>
                        <div className="ml-auto flex shrink-0 items-center gap-1 pr-0.5">
                          {!record.exists && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              aria-label={`重新定位工程：${record.name}`}
                              onClick={() => void startRelocate(record)}
                            >
                              <SearchIcon data-icon="inline-start" />
                              重新定位
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            disabled={forgetting || opening}
                            aria-label={`移除最近记录：${record.name}`}
                            title="只移除最近记录，不删除目录内容"
                            onClick={() => void forget(record)}
                          >
                            <Trash2Icon data-icon="inline-start" />
                            {forgetting ? '移除中…' : '移除'}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ItemGroup>
              </>
            )}
          </CardContent>
        </Card>

        {(recovery.length > 0 || recoveryError) && (
          <Card className="gap-3 rounded-2xl py-4 shadow-sm ring-foreground/8">
            <CardHeader className="flex flex-row items-baseline justify-between gap-2.5 px-4">
              <CardTitle>
                <h2 className="text-[15px] font-semibold tracking-[0.003em] outline-none">
                  待处理的工程恢复
                </h2>
              </CardTitle>
              {recovery.length > 0 && (
                <small className="flex-none text-xs text-muted-foreground">
                  {recovery.length} 个
                </small>
              )}
            </CardHeader>
            <CardContent className="flex flex-col gap-2 px-4">
              {recoveryError && (
                <InlineAlert
                  action={{ label: '重试', onClick: () => void loadRecovery() }}
                >
                  {recoveryError}
                </InlineAlert>
              )}
              {recovery.length > 0 && (
                <ItemGroup aria-label="待处理的工程恢复" className="gap-1">
                  {recovery.map((record) => {
                    const retrying = retryingRecovery === record.projectId;
                    return (
                      <li key={record.projectId} role="listitem">
                        <Item variant="muted" className="items-start gap-2.5">
                          <ItemMedia
                            variant="icon"
                            className="mt-0.5 grid size-9 place-items-center rounded-[10px] bg-warning/10 text-warning"
                          >
                            <TriangleAlertIcon aria-hidden="true" />
                          </ItemMedia>
                          <ItemContent className="min-w-0 gap-0.5">
                            <ItemTitle className="line-clamp-none flex-wrap gap-x-1.5 gap-y-0.5 text-[13.5px] leading-snug text-foreground wrap-anywhere">
                              <span>{record.name ?? record.projectId}</span>
                              <Badge variant="warning">{record.code}</Badge>
                            </ItemTitle>
                            {record.path && (
                              <code
                                className="font-mono text-[11.5px] leading-normal text-muted-foreground wrap-anywhere"
                                title={record.path}
                              >
                                {record.path}
                              </code>
                            )}
                            <ItemDescription className="line-clamp-none text-xs leading-normal wrap-anywhere">
                              {recoveryPendingMessage(record)}
                            </ItemDescription>
                          </ItemContent>
                          <ItemActions className="shrink-0">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={retrying}
                              onClick={() => void retryRecovery(record)}
                            >
                              {retrying && (
                                <Spinner data-icon="inline-start" aria-hidden="true" />
                              )}
                              {retrying ? '重试中…' : '重试恢复'}
                            </Button>
                          </ItemActions>
                        </Item>
                      </li>
                    );
                  })}
                </ItemGroup>
              )}
            </CardContent>
          </Card>
        )}

        {(background.length > 0 || backgroundProblem) && (
          <Card className="gap-3 rounded-2xl py-4 shadow-sm ring-foreground/8">
            <CardHeader className="flex flex-row items-baseline justify-between gap-2.5 px-4">
              <CardTitle>
                <h2 className="text-[15px] font-semibold tracking-[0.003em] outline-none">
                  后台任务
                </h2>
              </CardTitle>
              {background.length > 0 && (
                <small className="flex-none text-xs text-muted-foreground">
                  {background.length} 个工程
                </small>
              )}
            </CardHeader>
            <CardContent className="flex flex-col gap-2 px-4">
              {backgroundProblem && (
                <InlineAlert
                  action={
                    backgroundProblem.action
                      ? {
                          label: backgroundProblem.action.label,
                          onClick: () => {
                            setBackgroundProblem(undefined);
                            void backgroundProblem.action!.run();
                          },
                        }
                      : undefined
                  }
                >
                  {backgroundProblem.message}
                </InlineAlert>
              )}
              {background.length > 0 && (
                <ItemGroup aria-label="后台任务" className="gap-1">
                  {background.map((group) => {
                    const retrying = retryingBackground === group.projectId;
                    return (
                      <li key={group.projectId} role="listitem">
                        <Item variant="muted" className="gap-2.5">
                          <ItemMedia
                            variant="icon"
                            className="grid size-9 place-items-center rounded-[10px] bg-muted text-primary"
                          >
                            <CirclePlayIcon aria-hidden="true" />
                          </ItemMedia>
                          <ItemContent className="min-w-0 gap-0.5">
                            <ItemTitle className="line-clamp-none flex-wrap gap-x-1.5 gap-y-0.5 text-[13.5px] leading-snug text-foreground wrap-anywhere">
                              <span>{group.name}</span>
                              <Badge variant="secondary">
                                <CirclePlayIcon aria-hidden="true" />
                                {group.runs.length} 个任务继续运行
                              </Badge>
                            </ItemTitle>
                            <ItemDescription className="line-clamp-none text-xs leading-normal wrap-anywhere">
                              {group.runs[0]?.title ?? '运行中的任务'}
                              {' · 关闭窗口后任务仍在桌面版继续'}
                            </ItemDescription>
                          </ItemContent>
                          <ItemActions className="shrink-0">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={retrying}
                              onClick={() => void openBackground(group)}
                            >
                              {retrying && (
                                <Spinner data-icon="inline-start" aria-hidden="true" />
                              )}
                              {retrying ? '正在进入…' : '返回工程'}
                            </Button>
                          </ItemActions>
                        </Item>
                      </li>
                    );
                  })}
                </ItemGroup>
              )}
            </CardContent>
          </Card>
        )}
      </main>

      {chooser?.kind === 'open' && (
        <DirectoryDialog
          title="打开已有工程"
          description={
            (chooser.fallback
              ? '系统目录选择器不可用，已切换到页面内目录选择并保留原流程。'
              : '') + '选择包含 Weave 工程的文件夹。工程数据位于目录下的 .weave/。'
          }
          confirmLabel="打开此工程"
          confirmingLabel="正在打开工程…"
          explainError={(error) => describeProjectError(error, 'open')}
          onClose={() => closeChooser(chooser.fallback)}
          onSelect={(path, signal) => openAt(path, false, signal)}
        />
      )}
      {chooser?.kind === 'relocate' && (
        <DirectoryDialog
          title="重新定位工程"
          description={
            (chooser.fallback
              ? '系统目录选择器不可用，已切换到页面内目录选择并保留原流程。'
              : '') + `选择“${chooser.record.name}”当前所在的文件夹。`
          }
          confirmLabel="打开此工程"
          confirmingLabel="正在打开工程…"
          explainError={(error) => describeProjectError(error, 'open')}
          onClose={() => closeChooser(chooser.fallback)}
          onSelect={(path, signal) => relocateAt(chooser.record, path, false, signal)}
        />
      )}
      {createOpen && (
        <CreateProjectDialog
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
