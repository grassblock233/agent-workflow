import { notifyError } from '../lib/notify';
import { useEffect, useMemo, useState } from 'react';
import type { Catalog, ProjectInfo } from '@weave/contracts';
import type { RepairTarget } from './dependencyRepair';
import { ProjectGitTask, type ProjectGitState } from './ProjectGit';
import { status, type NodeCatalog } from '../api/index';
import { projects } from '../api/projects';
import {
  ChevronRightIcon,
  HistoryIcon,
  TriangleAlertIcon,
  XIcon,
  type LucideIcon,
} from 'lucide-react';
import type { RunFocus, RunSnapshot } from '../run/types';
import {
  bottomPendingTotal,
  issuesFor,
  pendingItems,
  type BottomIssue,
  type BottomPending,
} from './bottomLogic';
import type { ProjectPageView } from './logic';
import PanelSeparator from '../layout/PanelSeparator';
import { usePanelResize } from '../layout/usePanelResize';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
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
  ItemTitle,
} from '@/components/ui/item';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from 'cn';
import { InlineAlert } from '@/components/patterns/inline-alert';
export type BottomTab = 'pending' | 'issues';

const bottomTabs: {
  id: BottomTab;
  label: string;
  icon: LucideIcon;
}[] = [
  { id: 'pending', label: '待处理', icon: HistoryIcon },
  { id: 'issues', label: '问题', icon: TriangleAlertIcon },
];

type Props = {
  project: ProjectInfo;
  catalog?: Catalog;
  git?: ProjectGitState;
  projectId: string;
  nodes?: NodeCatalog;
  tab: BottomTab;
  onTab: (tab: BottomTab) => void;
  onCollapse: () => void;
  onOpenPage: (view: ProjectPageView, repair?: RepairTarget) => void;
  /** The active workflow's bound run (last or live), or the snapshot run while reading history. */
  run?: RunSnapshot;
  snapshot?: boolean;
  validation?: string;
  /** Re-read the bound run snapshot. */
  onRefreshRun?: () => void;
  /** Open a project-wide pending item: switch workflow, locate frame/node, reopen question/approval. */
  onOpenPending?: (item: BottomPending) => void;
  /** Focus a node inside a run (current or another workflow). */
  onFocusRun?: (runId: string, focus?: RunFocus) => void;
};

function BottomEmpty({
  icon: Icon,
  title,
  hint,
}: {
  icon: LucideIcon;
  title: string;
  hint: string;
}) {
  return (
    <Empty className="studio-bottom-empty">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{hint}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

export default function BottomPanel({ collapsed, ...props }: Props & { collapsed: boolean }) {
  return (
    <div
      className="studio-bottom-slot group grid flex-none grid-rows-[1fr] transition-[grid-template-rows] duration-[var(--studio-panel-duration,180ms)] ease-[cubic-bezier(0.22,0.61,0.36,1)] data-[collapsed=true]:grid-rows-[0fr] motion-reduce:transition-none"
      data-collapsed={collapsed}
      inert={collapsed}
    >
      <div className="min-h-0 min-w-0 group-data-[collapsed=true]:invisible group-data-[collapsed=true]:overflow-hidden">
        <PanelContent {...props} />
      </div>
    </div>
  );
}

function PanelContent({
  git,
  project,
  catalog,
  projectId,
  nodes,
  tab,
  onTab,
  onCollapse,
  onOpenPage,
  run,
  snapshot = false,
  validation,
  onRefreshRun,
  onOpenPending,
  onFocusRun,
}: Props) {
  const [pendingSnapshots, setPendingSnapshots] = useState<Record<string, RunSnapshot>>({});
  const pendingCounts = project.runs
    .filter((item) => item.pending > 0)
    .map((item) => item.id + ':' + item.pending)
    .join('|');
  const resize = usePanelResize({
    axis: 'vertical',
    storageKey: 'weave.studio.bottomHeight',
    min: 120,
    max: (panel) =>
      Math.max(160, Math.round((panel.closest('.studio-workspace')?.clientHeight ?? 700) * 0.65)),
  });

  // Project-wide pending: fetch snapshots of other runs that report pending interactions.
  // In a read-only snapshot only the snapshot's own recorded pending items are listed.
  useEffect(() => {
    if (snapshot) {
      setPendingSnapshots({});
      return;
    }
    const ids = project.runs
      .filter((item) => item.pending > 0 && item.id !== run?.id)
      .map((item) => item.id);
    if (!ids.length) {
      setPendingSnapshots({});
      return;
    }
    let cancelled = false;
    const load = async () => {
      const rows = await Promise.all(
        ids.map(async (id) => {
          try {
            return [id, await projects.run(projectId, id)] as const;
          } catch {
            return undefined;
          }
        }),
      );
      if (cancelled) return;
      setPendingSnapshots(Object.fromEntries(rows.flatMap((row) => (row ? [row] : []))));
    };
    void load();
    const timer = window.setInterval(() => void load(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId, run?.id, pendingCounts, snapshot]);

  const gitTask = !snapshot && git?.reason ? git : undefined;
  const pendingTotal = bottomPendingTotal(project.runs, run) + (gitTask ? 1 : 0);
  const pendingList = useMemo(() => {
    const items = new Map<string, BottomPending>();
    const add = (snapshotRow: RunSnapshot) => {
      for (const item of pendingItems(snapshotRow, nodes))
        if (!items.has(item.interactionId)) items.set(item.interactionId, item);
    };
    if (run) add(run);
    if (!snapshot) for (const row of Object.values(pendingSnapshots)) add(row);
    return [...items.values()];
  }, [run, pendingSnapshots, nodes, snapshot]);
  const loadedPendingRuns = new Set<string>([
    ...(run ? [run.id] : []),
    ...Object.values(pendingSnapshots).map((row) => row.id),
  ]);
  const pendingRunsNotLoaded = snapshot
    ? []
    : project.runs.filter((item) => item.pending > 0 && !loadedPendingRuns.has(item.id));

  const issues = issuesFor(project, run, nodes, catalog);
  const report = notifyError;

  function issueAction(issue: BottomIssue) {
    if (issue.repair) {
      if (!snapshot) onOpenPage(issue.repair.page, issue.repair.target);
      return;
    }
    if (!issue.runId || !issue.action) return;
    onFocusRun?.(issue.runId, {
      ...(issue.node ? { node: issue.node } : {}),
      ...(issue.slotId ? { slotId: issue.slotId } : {}),
      tab: 'run',
    });
  }

  function openPending(item: BottomPending) {
    if (snapshot) return;
    onOpenPending?.(item);
  }

  // The active panel keeps the historical `#studio-bottom-panel` anchor and the
  // `.studio-bottom-body` hook; the hidden kept-mounted panel uses a stable unique anchor.
  const bodyId = (value: BottomTab) =>
    value === tab ? 'studio-bottom-panel' : 'studio-bottom-panel-' + value;

  return (
    <section
      className="studio-bottom relative z-[12] flex h-[220px] min-h-0 flex-none flex-col overflow-visible border-t border-border bg-card max-[720px]:h-[200px] [@media(max-height:560px)]:h-[160px]"
      aria-label="底部面板"
    >
      <PanelSeparator
        axis="vertical"
        label="调整底部面板高度"
        controls="studio-bottom-panel"
        handleRef={resize.handleRef}
        {...resize.handleProps}
      />
      <Tabs
        value={tab}
        onValueChange={(value) => {
          if (value !== tab) onTab(value as BottomTab);
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-0"
      >
        <header className="studio-bottom-head flex h-9 flex-none items-center justify-between gap-1.5 border-b border-border bg-background py-[3px] pr-2 pl-3.5">
          <TabsList
            className="studio-bottom-tabs min-w-0 flex-none justify-start"
            aria-label="底部面板页签"
          >
            {bottomTabs.map((item) => {
              const Icon = item.icon;
              return (
                <TabsTrigger
                  key={item.id}
                  value={item.id}
                  aria-controls={bodyId(item.id)}
                  className="flex-none"
                >
                  <Icon aria-hidden="true" data-icon="inline-start" />
                  {item.label}
                  {item.id === 'pending' && pendingTotal > 0 && (
                    <Badge
                      variant="secondary"
                      className="studio-count h-[17px] min-w-[18px] rounded-full bg-accent px-1.5 text-[10.5px] font-semibold tabular-nums text-muted-foreground"
                    >
                      {pendingTotal}
                    </Badge>
                  )}
                </TabsTrigger>
              );
            })}
          </TabsList>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="studio-icon-btn grid size-7 flex-none place-items-center rounded-[7px] bg-transparent p-0 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  aria-label="收起底部面板"
                  onClick={onCollapse}
                />
              }
            >
              <XIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>收起底部面板</TooltipContent>
          </Tooltip>
        </header>
        <TabsContent
          value="pending"
          keepMounted
          id={bodyId('pending')}
          className={cn(
            'flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain px-3.5 pt-2 pb-3',
            tab === 'pending' && 'studio-bottom-body',
          )}
        >
          {gitTask || pendingList.length || pendingRunsNotLoaded.length ? (
            <>
              {snapshot && (
                <p className="studio-bottom-note m-0 mb-1.5 text-xs text-muted-foreground">
                  只读快照仅显示记录时的待处理事项，不能在此回答或审批。
                </p>
              )}
              {!snapshot && (
                <p className="studio-bottom-note m-0 mb-1.5 text-xs text-muted-foreground">
                  当前工程待处理 {pendingTotal} 项。点击运行条目可定位到所属节点或问题。
                </p>
              )}
              {gitTask && <ProjectGitTask state={gitTask} />}
              <ItemGroup className="studio-log-list flex flex-col gap-0.5">
                {pendingList.map((item) => {
                  const content = (
                    <>
                      <ItemContent className="min-w-0 gap-0.5">
                        <ItemTitle className="line-clamp-none flex-wrap gap-x-1.5 whitespace-normal">
                          {item.title}
                        </ItemTitle>
                        <ItemDescription className="text-xs">
                          {item.workflowName ?? item.workflowId} · {item.runTitle} ·{' '}
                          {item.nodeLabel ?? '运行级待办'} · {item.kind}
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <HistoryIcon
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </ItemActions>
                    </>
                  );
                  return (
                    <li key={item.interactionId} role="listitem" className="flex min-w-0">
                      {snapshot ? (
                        <Item className="studio-run-row is-readonly min-w-0 flex-nowrap px-2 py-1.5 text-left">
                          {content}
                        </Item>
                      ) : (
                        <Item
                          render={
                            <button type="button" onClick={() => openPending(item)} />
                          }
                          variant="interactive"
                          className="studio-run-row min-w-0 flex-nowrap px-2 py-1.5 text-left"
                        >
                          {content}
                        </Item>
                      )}
                    </li>
                  );
                })}
                {pendingRunsNotLoaded.map((item) => (
                  <li key={item.id} role="listitem" className="flex min-w-0">
                    <Item
                      render={
                        <button
                          type="button"
                          onClick={() => onFocusRun?.(item.id, { tab: 'run' })}
                        />
                      }
                      variant="interactive"
                      className="studio-run-row min-w-0 flex-nowrap px-2 py-1.5 text-left"
                    >
                      <ItemContent className="min-w-0 gap-0.5">
                        <ItemTitle className="line-clamp-none flex-wrap whitespace-normal">
                          {item.title}
                        </ItemTitle>
                        <ItemDescription className="text-xs">
                          {item.pending} 项待处理 · {status(item.status)}（正在读取待办详情）
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <ChevronRightIcon
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </ItemActions>
                    </Item>
                  </li>
                ))}
              </ItemGroup>
            </>
          ) : (
            <BottomEmpty
              icon={HistoryIcon}
              title="当前没有待处理事项"
              hint="需要回答、审批、核对或确认的运行会出现在这里；点击待办会切换工作流并定位对应节点。"
            />
          )}
        </TabsContent>
        <TabsContent
          value="issues"
          keepMounted
          id={bodyId('issues')}
          className={cn(
            'flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain px-3.5 pt-2 pb-3',
            tab === 'issues' && 'studio-bottom-body',
          )}
        >
          {validation && <InlineAlert tone="warning">草稿校验 · {validation}</InlineAlert>}
          {!snapshot && run?.status === 'paused' && run.reason === 'GIT_BASE_UNAVAILABLE' && (
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={async () => {
                  try {
                    await projects.retryRecovery(projectId);
                    onRefreshRun?.();
                  } catch (error) {
                    report((error as Error).message);
                  }
                }}
              >
                重新核对工程 Git
              </Button>
            </div>
          )}
          {run && (
            <div className="studio-bottom-title flex flex-wrap items-start justify-between gap-2.5">
              <span className="flex min-w-0 flex-col gap-0.5">
                <strong className="text-sm font-semibold text-foreground">
                  {run.title || run.workflow.name}
                </strong>
                <small className="text-xs text-muted-foreground">
                  {run.workflow.name} · 运行 {run.id.slice(0, 8)} · {status(run.status)}
                  {issues.length ? ' · ' + issues.length + ' 项需要关注' : ' · 未发现问题'}
                </small>
              </span>
            </div>
          )}
          {issues.length ? (
            <ItemGroup className="studio-log-list flex flex-col gap-0.5">
              {issues.map((issue) => {
                if (issue.repair) {
                  const { title, detail, label } = issue.repair;
                  return (
                    <li key={issue.id} role="listitem" className="flex min-w-0">
                      <Item
                        variant="outline"
                        className="dependency-issue w-full flex-wrap items-start gap-x-4 gap-y-2 px-3 py-2.5"
                      >
                        <ItemContent className="min-w-0 flex-1 basis-60 gap-1">
                          <ItemTitle className="line-clamp-none flex-wrap items-start gap-1.5 whitespace-normal">
                            <TriangleAlertIcon
                              className="mt-0.5 size-3.5 shrink-0 text-warning"
                              aria-hidden="true"
                            />
                            <span>{title}</span>
                          </ItemTitle>
                          <ItemDescription className="wrap-anywhere">{detail}</ItemDescription>
                          <Collapsible>
                            <CollapsibleTrigger className="flex w-fit cursor-pointer items-center gap-1 py-0.5 text-xs text-muted-foreground">
                              技术详情
                              <ChevronRightIcon className="size-3" aria-hidden="true" />
                            </CollapsibleTrigger>
                            <CollapsibleContent keepMounted>
                              <code className="block whitespace-pre-wrap text-xs text-muted-foreground">
                                {issue.code} · {issue.detail}
                              </code>
                            </CollapsibleContent>
                          </Collapsible>
                        </ItemContent>
                        {!snapshot && (
                          <ItemActions className="flex-none">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => issueAction(issue)}
                            >
                              {label}
                              <ChevronRightIcon data-icon="inline-end" aria-hidden="true" />
                            </Button>
                          </ItemActions>
                        )}
                      </Item>
                    </li>
                  );
                }
                const disabled = !issue.action;
                const content = (
                  <>
                    <ItemContent className="min-w-0 gap-0.5">
                      <ItemTitle className="line-clamp-none flex-wrap gap-x-1.5 whitespace-normal">
                        <TriangleAlertIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span>{issue.title}</span>
                      </ItemTitle>
                      <ItemDescription className="text-xs wrap-anywhere">
                        {issue.code}
                        {issue.detail ? ' · ' + issue.detail : ''}
                      </ItemDescription>
                    </ItemContent>
                    {!disabled && (
                      <ItemActions>
                        <ChevronRightIcon
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </ItemActions>
                    )}
                  </>
                );
                const severity = 'is-' + issue.severity;
                return (
                  <li key={issue.id} role="listitem" className="flex min-w-0">
                    {disabled ? (
                      <Item
                        className={cn(
                          'studio-run-row bottom-issue-row is-readonly',
                          severity,
                          'min-w-0 flex-nowrap items-start px-2 py-1.5 text-left',
                        )}
                      >
                        {content}
                      </Item>
                    ) : (
                      <Item
                        render={
                          <button type="button" onClick={() => issueAction(issue)} />
                        }
                        variant="interactive"
                        className={cn(
                          'studio-run-row bottom-issue-row',
                          severity,
                          'min-w-0 flex-nowrap items-start px-2 py-1.5 text-left',
                        )}
                      >
                        {content}
                      </Item>
                    )}
                  </li>
                );
              })}
            </ItemGroup>
          ) : (
            <BottomEmpty
              icon={TriangleAlertIcon}
              title="暂无运行或工程依赖问题"
              hint={
                project.missing.length
                  ? `工程当前有 ${project.missing.length} 项依赖缺失，可在问题面板中查看。`
                  : '运行失败、阻塞节点、系统暂停、待核对操作与导出冲突会显示在这里。'
              }
            />
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}
