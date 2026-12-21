import { useErrorToast } from '../primitives/SuccessToasts';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { Catalog, ProjectInfo, Values } from '@weave/contracts';
import type { RepairTarget } from './dependencyRepair';
import { ProjectGitTask, type ProjectGitState } from './ProjectGit';
import { status, type NodeCatalog } from '../api/index';
import { projects } from '../api/projects';
import Icon, { type IconName } from '../primitives/Icon';
import type { RunFocus, RunSnapshot } from '../run/types';
import RunDelivery from '../run/RunDelivery';
import {
  bottomPendingTotal,
  deliveryOf,
  issuesFor,
  pendingItems,
  type BottomIssue,
  type BottomPending,
} from './bottomLogic';
import { formatOpenedAt, type ProjectPageView } from './logic';
import VerticalResize from './VerticalResize';
// xterm and its stylesheet are only loaded when the 终端 tab is actually opened; snapshots and
// server-rendered tests never pull in the terminal bundle.
const TerminalPanel = lazy(() => import('./TerminalPanel'));

export type BottomTab = 'pending' | 'issues' | 'delivery' | 'terminal';

const bottomTabs: {
  id: BottomTab;
  label: string;
  icon: IconName;
}[] = [
  { id: 'pending', label: '待处理', icon: 'clock-history' },
  { id: 'issues', label: '问题', icon: 'exclamation-triangle' },
  { id: 'delivery', label: '输出与交付', icon: 'file-earmark-text' },
  { id: 'terminal', label: '终端', icon: 'terminal' },
];

/** Snapshot reading keeps 待处理/问题/输出与交付; the live terminal is hidden. */
export function visibleBottomTabs(snapshot: boolean): BottomTab[] {
  return snapshot ? ['pending', 'issues', 'delivery'] : ['pending', 'issues', 'delivery', 'terminal'];
}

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
  /** Local live subscription for the bound run; false for ended runs and snapshots. */
  live?: boolean;
  online?: boolean;
  deliveryRevision?: number;
  validation?: string;
  /** Re-read the bound run snapshot (delivery retry/reconcile refresh). */
  onRefreshRun?: () => void;
  /** Open a project-wide pending item: switch workflow, locate frame/node, reopen question/approval. */
  onOpenPending?: (item: BottomPending) => void;
  /** Focus a node inside a run (current or another workflow). */
  onFocusRun?: (runId: string, focus?: RunFocus) => void;
  /** Show a trace/evidence dialog for a delivery/trace reference. */
  onInspectEvidence?: (evidence: string) => void;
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
  const slot = useRef<HTMLDivElement>(null);
  // Content stays mounted while collapsed: the terminal session/stream and unsent terminal
  // input survive panel collapse and tab switches. The slot clips content through CSS.
  return (
    <div className="studio-bottom-slot" ref={slot} data-collapsed={collapsed} inert={collapsed}>
      <div>
        <PanelContent {...props} collapsed={collapsed} />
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
  tab: requestedTab,
  onTab,
  onCollapse,
  onOpenPage,
  run,
  snapshot = false,
  live = false,
  online = false,
  deliveryRevision = 0,
  validation,
  onRefreshRun,
  onOpenPending,
  onFocusRun,
  onInspectEvidence,
  collapsed,
}: Props & { collapsed: boolean }) {
  const tabs = useMemo(
    () => bottomTabs.filter((item) => visibleBottomTabs(snapshot).includes(item.id)),
    [snapshot],
  );
  const tab: BottomTab = tabs.some((item) => item.id === requestedTab)
    ? requestedTab
    : snapshot && requestedTab === 'terminal'
      ? 'pending'
      : requestedTab;
  const [pendingSnapshots, setPendingSnapshots] = useState<Record<string, RunSnapshot>>({});
  // The terminal is mounted lazily on first open, then kept mounted (hidden) across tab
  // switches and snapshots so sessions and pending input are not lost.
  const [terminalOpened, setTerminalOpened] = useState(
    () => !snapshot && requestedTab === 'terminal',
  );
  useEffect(() => {
    if (!snapshot && tab === 'terminal') setTerminalOpened(true);
  }, [snapshot, tab]);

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

  const delivery = tab === 'delivery' && run ? deliveryOf(run) : undefined;
  const issues = issuesFor(project, run, nodes, catalog);
  const report = useErrorToast();

  function issueAction(issue: BottomIssue) {
    if (issue.repair) {
      if (!snapshot) onOpenPage(issue.repair.page, issue.repair.target);
      return;
    }
    const runId = issue.runId ?? run?.id;
    if (!runId) return;
    if (issue.action === 'delivery') {
      if (runId === run?.id) onTab('delivery');
      else onFocusRun?.(runId, { tab: 'canvas' });
      return;
    }
    if (issue.action === 'run') {
      onFocusRun?.(runId, { tab: 'run' });
      return;
    }
    if (issue.action === 'node') {
      if (runId === run?.id)
        onFocusRun?.(runId, {
          ...(issue.node ? { node: issue.node } : {}),
          ...(issue.slotId ? { slotId: issue.slotId } : {}),
          tab: 'run',
        });
      else
        onFocusRun?.(runId, {
          ...(issue.node ? { node: issue.node } : {}),
          ...(issue.slotId ? { slotId: issue.slotId } : {}),
          tab: 'run',
        });
      return;
    }
    onFocusRun?.(runId, { tab: 'run' });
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
          {tabs.map((item) => (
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
                      <Icon name="chevron-right" size={13} />
                    </>
                  );
                  return (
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
                    ? `工程当前有 ${project.missing.length} 项依赖缺失，可在工程设置中查看。`
                    : '运行失败、阻塞节点、系统暂停、待核对操作与导出冲突会显示在这里。'
                }
              />
            )}
          </>
        )}
        {tab === 'delivery' && (
          <>
            {run ? (
              <>
                <div className="studio-bottom-title">
                  <span>
                    <strong>{run.title || run.workflow.name}</strong>
                    <small>
                      {run.workflow.name} · 运行 {run.id.slice(0, 8)} · {status(run.status)}
                      {snapshot ? ' · 只读快照' : ''}
                      {delivery?.has ? '' : ' · 暂无输出与交付'}
                    </small>
                  </span>
                </div>
                {delivery?.has ? (
                  <RunDelivery
                    runId={run.id}
                    view={run}
                    live={live && !snapshot}
                    online={online && !snapshot}
                    snapshot={snapshot}
                    deliveryRevision={deliveryRevision}
                    refresh={() => onRefreshRun?.()}
                    inspect={(evidence) => onInspectEvidence?.(evidence)}
                  />
                ) : (
                  <Empty
                    icon="file-earmark-text"
                    title="这次运行还没有输出与交付"
                    hint="运行完成后，出口数据、规格、受审文件与待核对操作会汇总到这里。"
                  />
                )}
              </>
            ) : (
              <Empty
                icon="file-earmark-text"
                title="当前工作流还没有运行"
                hint="启动一次运行后，这里只显示该工作流绑定运行的结果、产物与交付，不会混入其他工作流的输出。"
              />
            )}
          </>
        )}
        {terminalOpened && (
          <div className="studio-bottom-terminal" hidden={snapshot || tab !== 'terminal'}>
            <Suspense fallback={<p className="proj-hint" role="status">正在打开终端…</p>}>
              <TerminalPanel
                projectId={projectId}
                active={!snapshot && tab === 'terminal' && !collapsed}
              />
            </Suspense>
          </div>
        )}
      </div>
    </section>
  );
}

/** Formatting helper kept for bottom rows that show when a background run last opened. */
export { formatOpenedAt };
export type { BottomPending, Values };
