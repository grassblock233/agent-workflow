import { useErrorToast } from '../primitives/SuccessToasts';
import { useEffect, useMemo, useState } from 'react';
import type { Catalog, ProjectInfo } from '@weave/contracts';
import type { RepairTarget } from './dependencyRepair';
import { ProjectGitTask, type ProjectGitState } from './ProjectGit';
import { status, type NodeCatalog } from '../api/index';
import { projects } from '../api/projects';
import Icon, { type IconName } from '../primitives/Icon';
import type { RunFocus, RunSnapshot } from '../run/types';
import {
  bottomPendingTotal,
  issuesFor,
  pendingItems,
  type BottomIssue,
  type BottomPending,
} from './bottomLogic';
import type { ProjectPageView } from './logic';
import VerticalResize from './VerticalResize';
import TeamTimeline from './TeamTimeline';
export type BottomTab = 'pending' | 'issues' | 'timeline';

const bottomTabs: {
  id: BottomTab;
  label: string;
  icon: IconName;
}[] = [
  { id: 'pending', label: '待处理', icon: 'clock-history' },
  { id: 'issues', label: '问题', icon: 'exclamation-triangle' },
  { id: 'timeline', label: '执行时间线', icon: 'clock-history' },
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

function Empty({
  icon,
  title,
  hint,
}: {
  icon: IconName;
  title: string;
  hint: string;
}) {
  return (
    <div className="studio-bottom-empty">
      <Icon name={icon} size={18} />
      <div>
        <strong>{title}</strong>
        <p>{hint}</p>
      </div>
    </div>
  );
}

export default function BottomPanel({ collapsed, ...props }: Props & { collapsed: boolean }) {
  return (
    <div className="studio-bottom-slot" data-collapsed={collapsed} inert={collapsed}>
      <div>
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
  const report = useErrorToast();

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

  return (
    <section className="studio-bottom" aria-label="底部面板">
      <VerticalResize
        storageKey="weave.studio.bottomHeight"
        minHeight={120}
        maxHeight={(panel) =>
          Math.max(160, Math.round((panel.closest('.studio-workspace')?.clientHeight ?? 700) * 0.65))
        }
        label="调整底部面板高度"
        controls="studio-bottom-panel"
      />
      <header className="studio-bottom-head">
        <div className="studio-bottom-tabs" role="tablist" aria-label="底部面板页签">
          {bottomTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? 'is-active' : ''}
              onClick={() => onTab(item.id)}
            >
              <Icon name={item.icon} size={13} />
              {item.label}
              {item.id === 'pending' && pendingTotal > 0 && (
                <span className="studio-count">{pendingTotal}</span>
              )}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="studio-icon-btn"
          aria-label="收起底部面板"
          title="收起底部面板"
          onClick={onCollapse}
        >
          <Icon name="x-lg" size={14} />
        </button>
      </header>
      <div className="studio-bottom-body" id="studio-bottom-panel" role="tabpanel">
        {tab === 'pending' &&
          (gitTask || pendingList.length || pendingRunsNotLoaded.length ? (
            <>
              {snapshot && (
                <p className="studio-bottom-note">只读快照仅显示记录时的待处理事项，不能在此回答或审批。</p>
              )}
              {!snapshot && (
                <p className="studio-bottom-note">
                  当前工程待处理 {pendingTotal} 项。点击运行条目可定位到所属节点或问题。
                </p>
              )}
              {gitTask && <ProjectGitTask state={gitTask} />}
              <div className="studio-log-list">
                {pendingList.map((item) => {
                  const content = (
                    <>
                      <span>
                        <strong>{item.title}</strong>
                        <small>
                          {item.workflowName ?? item.workflowId} · {item.runTitle} ·{' '}
                          {item.nodeLabel ?? '运行级待办'} · {item.kind}
                        </small>
                      </span>
                      <Icon name="clock-history" size={13} />
                    </>
                  );
                  return snapshot ? (
                    <div key={item.interactionId} className="studio-run-row is-readonly">
                      {content}
                    </div>
                  ) : (
                    <button
                      type="button"
                      key={item.interactionId}
                      className="studio-run-row"
                      onClick={() => openPending(item)}
                    >
                      {content}
                    </button>
                  );
                })}
                {pendingRunsNotLoaded.map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className="studio-run-row"
                    onClick={() => onFocusRun?.(item.id, { tab: 'run' })}
                  >
                    <span>
                      <strong>{item.title}</strong>
                      <small>
                        {item.pending} 项待处理 · {status(item.status)}（正在读取待办详情）
                      </small>
                    </span>
                    <Icon name="chevron-right" size={13} />
                  </button>
                ))}
              </div>
            </>
          ) : (
            <Empty
              icon="clock-history"
              title="当前没有待处理事项"
              hint="需要回答、审批、核对或确认的运行会出现在这里；点击待办会切换工作流并定位对应节点。"
            />
          ))}
        {tab === 'timeline' && <TeamTimeline key={run?.id} projectId={projectId} run={run} />}
        {tab === 'issues' && (
          <>
            {validation && <p className="proj-alert">草稿校验 · {validation}</p>}
            {!snapshot && run?.status === 'paused' && run.reason === 'GIT_BASE_UNAVAILABLE' && (
              <div>
                <button className="proj-btn" type="button" onClick={async () => {
                  try {
                    await projects.retryRecovery(projectId);
                    onRefreshRun?.();
                  } catch (error) {
                    report((error as Error).message);
                  }
                }}>重新核对工程 Git</button>
              </div>
            )}
            {run && (
              <div className="studio-bottom-title">
                <span>
                  <strong>{run.title || run.workflow.name}</strong>
                  <small>
                    {run.workflow.name} · 运行 {run.id.slice(0, 8)} · {status(run.status)}
                    {issues.length ? ' · ' + issues.length + ' 项需要关注' : ' · 未发现问题'}
                  </small>
                </span>
              </div>
            )}
            {issues.length ? (
              <div className="studio-log-list">
                {issues.map((issue) => {
                  if (issue.repair) {
                    const { title, detail, label } = issue.repair;
                    return (
                      <div key={issue.id} className="dependency-issue">
                        <div>
                          <strong><Icon name="exclamation-triangle" size={13} /> {title}</strong>
                          <p>{detail}</p>
                          <details>
                            <summary>技术详情</summary>
                            <code>{issue.code} · {issue.detail}</code>
                          </details>
                        </div>
                        {!snapshot && (
                          <button type="button" className="proj-btn" onClick={() => issueAction(issue)}>
                            {label} <Icon name="chevron-right" size={11} />
                          </button>
                        )}
                      </div>
                    );
                  }
                  const disabled = !issue.action;
                  const content = (
                    <>
                      <span>
                        <strong>
                          <Icon name="exclamation-triangle" size={11} /> {issue.title}
                        </strong>
                        <small>
                          {issue.code}
                          {issue.detail ? ' · ' + issue.detail : ''}
                        </small>
                      </span>
                      {!disabled && <Icon name="chevron-right" size={13} />}
                    </>
                  );
                  return disabled ? (
                    <div key={issue.id} className={'studio-run-row bottom-issue-row is-readonly is-' + issue.severity}>
                      {content}
                    </div>
                  ) : (
                    <button
                      type="button"
                      key={issue.id}
                      className={'studio-run-row bottom-issue-row is-' + issue.severity}
                      onClick={() => issueAction(issue)}
                    >
                      {content}
                    </button>
                  );
                })}
              </div>
            ) : (
              <Empty
                icon="exclamation-triangle"
                title="暂无运行或工程依赖问题"
                hint={
                  project.missing.length
                    ? `工程当前有 ${project.missing.length} 项依赖缺失，可在问题面板中查看。`
                    : '运行失败、阻塞节点、系统暂停、待核对操作与导出冲突会显示在这里。'
                }
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}
