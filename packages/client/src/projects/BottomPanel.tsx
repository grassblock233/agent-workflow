import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ProjectInfo, Trace, Values } from '@weave/contracts';
import { request, status, toText, type NodeCatalog } from '../api/index';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import type { RunFocus, RunSnapshot, RunTab } from '../run/types';
import {
  bottomPendingTotal,
  deliveryOf,
  discussionItems,
  issuesFor,
  nodeRefs,
  pendingItems,
  traceLabel,
  traceLevel,
  traceSummary,
  type BottomNodeRef,
  type BottomIssue,
} from './bottomLogic';
import { formatDateTime, formatOpenedAt, type ProjectPageView } from './logic';
import VerticalResize from './VerticalResize';

export type BottomTab = 'logs' | 'pending' | 'agents' | 'delivery' | 'issues';

const bottomTabs: {
  id: BottomTab;
  label: string;
  icon: 'terminal' | 'clock-history' | 'chat-square-text' | 'file-earmark-text' | 'exclamation-triangle';
}[] = [
  { id: 'logs', label: '运行日志', icon: 'terminal' },
  { id: 'pending', label: '待处理', icon: 'clock-history' },
  { id: 'agents', label: 'Agent 对话', icon: 'chat-square-text' },
  { id: 'delivery', label: '输出与交付', icon: 'file-earmark-text' },
  { id: 'issues', label: '问题', icon: 'exclamation-triangle' },
];

type Props = {
  project: ProjectInfo;
  projectId: string;
  nodes?: NodeCatalog;
  tab: BottomTab;
  onTab: (tab: BottomTab) => void;
  onCollapse: () => void;
  onOpenPage: (view: ProjectPageView) => void;
  /** Snapshot of the run currently open in the run view, when any. */
  run?: RunSnapshot;
  validation?: string;
  /** Open a run and focus a node or interaction; used for cross-tab pending jumps. */
  onFocusRun: (runId: string, focus?: RunFocus) => void;
};

function Empty({
  icon,
  title,
  hint,
}: {
  icon: 'terminal' | 'clock-history' | 'chat-square-text' | 'file-earmark-text' | 'exclamation-triangle';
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

const levelIcon = {
  info: 'circle-fill',
  warn: 'exclamation-triangle',
  error: 'exclamation-triangle',
} as const;

const artifactLabels: Record<string, string> = {
  written: '已写入',
  failed: '写入失败',
  copy: '已另存',
  kept: '已保留',
  queued: '等待写入',
  writing: '写入中',
  conflict: '文件已被修改',
  stale: '已有更新版本',
};

export default function BottomPanel({ collapsed, ...props }: Props & { collapsed: boolean }) {
  const slot = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(!collapsed);

  // Keep the content at its measured height until the slide finishes, then stop polling.
  useLayoutEffect(() => {
    if (!collapsed) {
      setMounted(true);
      return;
    }
    const animations = slot.current?.getAnimations?.() ?? [];
    if (!animations.length) {
      setMounted(false);
      return;
    }
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setMounted(false);
    });
    return () => {
      cancelled = true;
    };
  }, [collapsed]);

  return (
    <div className="studio-bottom-slot" ref={slot} data-collapsed={collapsed} inert={collapsed}>
      <div>{(!collapsed || mounted) && <PanelContent {...props} />}</div>
    </div>
  );
}

function PanelContent({
  project,
  projectId,
  nodes,
  tab,
  onTab,
  onCollapse,
  onOpenPage,
  run,
  validation,
  onFocusRun,
}: Props) {
  const [pendingSnapshots, setPendingSnapshots] = useState<Record<string, RunSnapshot>>({});
  const [latest, setLatest] = useState<{ runId: string; snapshot: RunSnapshot }>();
  const [trace, setTrace] = useState<{ runId: string; entries: Trace[]; more: boolean }>();
  const [traceError, setTraceError] = useState('');
  const latestSummary = project.runs[0];
  const focusedRun = run;
  const pendingCounts = project.runs
    .filter((item) => item.pending > 0)
    .map((item) => item.id + ':' + item.pending)
    .join('|');

  // Other runs with pending work are fetched so collapsed/background approvals can be opened directly.
  useEffect(() => {
    const ids = project.runs
      .filter((item) => item.pending > 0 && item.id !== focusedRun?.id)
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
  }, [projectId, focusedRun?.id, pendingCounts]);

  // For tabs that describe a run while editing another workflow, use the latest run of the project.
  const needLatest = tab !== 'pending' && !focusedRun && !!latestSummary;
  useEffect(() => {
    if (!needLatest || !latestSummary) return;
    let cancelled = false;
    const load = async () => {
      try {
        const snapshot = await projects.run(projectId, latestSummary.id);
        if (!cancelled) setLatest({ runId: latestSummary.id, snapshot });
      } catch {
        /* The latest run may have been removed; the empty state covers it. */
      }
    };
    void load();
    const active = ['running', 'waiting', 'pausing', 'paused', 'pending'].includes(latestSummary.status);
    const timer = active ? window.setInterval(() => void load(), 2500) : undefined;
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
    };
  }, [needLatest, projectId, latestSummary?.id, latestSummary?.version, latestSummary?.status]);

  const activeRun: RunSnapshot | undefined =
    focusedRun ??
    (latest && latestSummary && latest.runId === latestSummary.id ? latest.snapshot : undefined);

  useEffect(() => {
    if (tab !== 'logs' || !activeRun) return;
    let cancelled = false;
    const load = async () => {
      try {
        const result = await request<{ entries: Trace[]; more: boolean; next: number }>(
          'projects/' +
            encodeURIComponent(projectId) +
            '/runs/' +
            encodeURIComponent(activeRun.id) +
            '/trace?after=0&limit=500',
          undefined,
          'GET',
        );
        if (!cancelled) {
          setTrace({ runId: activeRun.id, entries: result.entries, more: result.more });
          setTraceError('');
        }
      } catch (error) {
        if (!cancelled) setTraceError((error as Error).message);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [tab, projectId, activeRun?.id, activeRun?.version]);

  const pending = bottomPendingTotal(project.runs, focusedRun);
  const pendingList = useMemo(() => {
    const items = new Map<string, ReturnType<typeof pendingItems>[number]>();
    const add = (snapshot: RunSnapshot) => {
      for (const item of pendingItems(snapshot, nodes))
        if (!items.has(item.interactionId)) items.set(item.interactionId, item);
    };
    if (focusedRun) add(focusedRun);
    for (const snapshot of Object.values(pendingSnapshots)) add(snapshot);
    return [...items.values()];
  }, [focusedRun, pendingSnapshots, nodes]);
  const loadedPendingRuns = new Set<string>([
    ...(focusedRun ? [focusedRun.id] : []),
    ...Object.values(pendingSnapshots).map((snapshot) => snapshot.id),
  ]);
  const pendingRunsNotLoaded = project.runs.filter(
    (item) => item.pending > 0 && !loadedPendingRuns.has(item.id),
  );
  function openTab(runId: string, next: RunTab) {
    onFocusRun(runId, { tab: next });
  }

  const source = activeRun && (
    <small>
      {focusedRun ? '当前运行' : '工程最近运行'} · {activeRun.workflow.name} · {activeRun.id.slice(0, 8)}
    </small>
  );
  const activeRefs: Map<string, BottomNodeRef> = activeRun
    ? nodeRefs(activeRun, nodes)
    : new Map<string, BottomNodeRef>();
  const discussion = activeRun ? discussionItems(activeRun, nodes) : [];
  const delivery = activeRun ? deliveryOf(activeRun) : undefined;
  const issues = issuesFor(project, activeRun, nodes);
  const logs = trace && activeRun && trace.runId === activeRun.id ? trace.entries.slice(-80) : [];

  function issueAction(issue: BottomIssue) {
    if (issue.action === 'settings') {
      onOpenPage('settings');
      return;
    }
    const runId = issue.runId ?? activeRun?.id;
    if (!runId) return;
    if (issue.action === 'delivery') openTab(runId, 'delivery');
    else if (issue.action === 'node')
      onFocusRun(runId, { node: issue.node, slotId: issue.slotId, tab: 'canvas' });
    else onFocusRun(runId);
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
              {item.id === 'pending' && pending > 0 && <span className="studio-count">{pending}</span>}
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
        {tab === 'logs' && (
          <>
            {activeRun ? (
              <>
                <div className="studio-bottom-title">
                  <span>
                    <strong>{activeRun.title}</strong>
                    {source}
                    <small>
                      {status(activeRun.status)} ·{' '}
                      {activeRun.live ? '本机可控制' : '历史只读'}
                    </small>
                  </span>
                  <button type="button" className="proj-btn" onClick={() => openTab(activeRun.id, 'logs')}>
                    打开日志页
                  </button>
                </div>
                {traceError && (
                  <p className="proj-alert" role="alert">
                    {traceError}
                  </p>
                )}
                {logs.length ? (
                  <div className="studio-log-list studio-bottom-logs">
                    {[...logs].reverse().map((entry) => {
                      const level = traceLevel(entry);
                      const ref = activeRefs.get(entry.nodeInvocationId);
                      const summary = traceSummary(entry);
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          className={'studio-run-row bottom-log-row is-' + level}
                          onClick={() =>
                            onFocusRun(activeRun.id, {
                              ...(ref
                                ? { node: ref.node, slotId: ref.slotId }
                                : entry.nodeInvocationId
                                  ? { slotId: entry.nodeInvocationId }
                                  : {}),
                              tab: 'canvas',
                            })
                          }
                        >
                          <span>
                            <strong>
                              <Icon name={levelIcon[level]} size={11} /> {traceLabel(entry)}
                              {ref ? ' · ' + ref.label : ''}
                            </strong>
                            <small>
                              {formatDateTime(entry.time)}
                              {summary ? ' · ' + summary : ''}
                            </small>
                          </span>
                          <Icon name="chevron-right" size={13} />
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <Empty
                    icon="terminal"
                    title={traceError ? '无法读取日志' : '还没有轨迹记录'}
                    hint="节点执行、模型请求和工具结果会出现在这里；点击条目可定位画布。"
                  />
                )}
                {trace?.more && (
                  <small className="studio-bottom-note">
                    仅展示最近 {logs.length} 条；完整分页日志请在日志页查看。
                  </small>
                )}
              </>
            ) : project.runs.length ? (
              <div className="studio-log-list">
                {project.runs.slice(0, 6).map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className="studio-run-row"
                    onClick={() => onFocusRun(item.id, { tab: 'logs' })}
                  >
                    <span>
                      <strong>{item.title}</strong>
                      <small>
                        {formatOpenedAt(item.createdAt)} · {status(item.status)}
                        {item.live ? ' · 可控制' : ' · 历史'}
                        {item.pending ? ' · ' + item.pending + ' 项待处理' : ''}
                      </small>
                    </span>
                    <Icon name="chevron-right" size={13} />
                  </button>
                ))}
              </div>
            ) : (
              <Empty
                icon="terminal"
                title="还没有运行日志"
                hint="启动一次运行后，运行日志与轨迹会显示在这里；点击条目可回到运行画布。"
              />
            )}
          </>
        )}
        {tab === 'pending' &&
          (pendingList.length || pendingRunsNotLoaded.length ? (
            <div className="studio-log-list">
              {pendingList.map((item) => (
                <button
                  type="button"
                  key={item.interactionId}
                  className="studio-run-row"
                  onClick={() =>
                    onFocusRun(item.runId, {
                      interactionId: item.interactionId,
                      ...(item.node ? { node: item.node } : {}),
                      ...(item.slotId ? { slotId: item.slotId } : {}),
                      tab: 'canvas',
                    })
                  }
                >
                  <span>
                    <strong>{item.title}</strong>
                    <small>
                      {item.runTitle} · {item.nodeLabel ?? '运行级待办'} · {item.kind}
                    </small>
                  </span>
                  <Icon name="clock-history" size={13} />
                </button>
              ))}
              {pendingRunsNotLoaded.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className="studio-run-row"
                  onClick={() => onFocusRun(item.id, { tab: 'canvas' })}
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
          ) : (
            <Empty
              icon="clock-history"
              title="当前没有待处理事项"
              hint="需要审批、回答或重试的运行会出现在这里；点击待办会回到运行画布并定位对应节点。"
            />
          ))}
        {tab === 'agents' && (
          <>
            {activeRun ? (
              <>
                <div className="studio-bottom-title">
                  <span>
                    <strong>{activeRun.title}</strong>
                    {source}
                    <small>
                      讨论与审查记录 · {discussion.length} 条 · {status(activeRun.status)}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="proj-btn"
                    onClick={() => onFocusRun(activeRun.id, { tab: 'discussion' })}
                  >
                    打开运行
                  </button>
                </div>
                {discussion.length ? (
                  <div className="studio-log-list">
                    {discussion.map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        className="studio-run-row bottom-log-row"
                        onClick={() =>
                          onFocusRun(activeRun.id, {
                            ...(item.node ? { node: item.node } : {}),
                            ...(item.slotId ? { slotId: item.slotId } : {}),
                            tab: 'canvas',
                          })
                        }
                      >
                        <span>
                          <strong>
                            {item.label}
                            {item.nodeLabel ? ' · ' + item.nodeLabel : ''}
                          </strong>
                          <small>
                            {formatDateTime(item.time)} · {item.text || '（无正文）'}
                          </small>
                        </span>
                        <Icon name="chevron-right" size={13} />
                      </button>
                    ))}
                  </div>
                ) : (
                  <Empty
                    icon="chat-square-text"
                    title="这次运行没有讨论记录"
                    hint="使用主持式讨论、群聊或需求分析模块后，公开发言与汇总结论会出现在这里。"
                  />
                )}
              </>
            ) : (
              <Empty
                icon="chat-square-text"
                title={project.runs.length ? '当前没有打开的运行' : '还没有 Agent 对话'}
                hint={
                  project.runs.length
                    ? '先打开一次运行，或在运行详情中查看讨论；这里会汇总最近运行的讨论与审查记录。'
                    : '运行包含讨论或审查环节后，公开发言与汇总结论会显示在这里。'
                }
              />
            )}
          </>
        )}
        {tab === 'delivery' && (
          <>
            {activeRun && !delivery?.has && <div className="studio-bottom-note">{source}</div>}
            {activeRun && delivery?.has ? (
              <>
                <div className="studio-bottom-title">
                  <span>
                    <strong>{activeRun.title}</strong>
                    {source}
                    <small>
                      {status(activeRun.status)} · 规格 {delivery.specifications} 项 · 导出文件{' '}
                      {delivery.artifacts.length} 项
                      {delivery.unknownOperations.length
                        ? ' · ' + delivery.unknownOperations.length + ' 项待核对'
                        : ''}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="proj-btn primary"
                    onClick={() => openTab(activeRun.id, 'delivery')}
                  >
                    {focusedRun ? '打开完整交付' : '打开“' + activeRun.workflow.name + '”的完整交付'}
                  </button>
                </div>
                {delivery.output !== undefined && (
                  <details className="studio-bottom-detail" open>
                    <summary>运行结果</summary>
                    <pre>{toText(delivery.output)}</pre>
                  </details>
                )}
                {delivery.delivery && (
                  <div className="studio-bottom-meta">
                    {typeof (delivery.delivery as Values).branch === 'string' && (
                      <code>{String((delivery.delivery as Values).branch)}</code>
                    )}
                    {typeof (delivery.delivery as Values).sha === 'string' && (
                      <code>{String((delivery.delivery as Values).sha).slice(0, 16)}</code>
                    )}
                    {typeof (delivery.delivery as Values).summary === 'string' && (
                      <p>{String((delivery.delivery as Values).summary)}</p>
                    )}
                  </div>
                )}
                {delivery.artifacts.length > 0 && (
                  <div className="studio-log-list">
                    {delivery.artifacts.map((artifact) => (
                      <div key={artifact.id} className="studio-bottom-item">
                        <span>
                          <strong>
                            {artifactLabels[artifact.status] ?? artifact.status}
                            {artifact.path ? ' · ' + artifact.path : ''}
                          </strong>
                          {artifact.reason && <small>{artifact.reason}</small>}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {delivery.unknownOperations.length > 0 && (
                  <div className="studio-bottom-callout">
                    <Icon name="exclamation-triangle" size={14} />
                    <span>
                      {delivery.unknownOperations.length} 项外部操作结果未知或仅部分确认，重跑前需要先核对。
                    </span>
                    <button
                      type="button"
                      className="proj-btn"
                      onClick={() => openTab(activeRun.id, 'delivery')}
                    >
                      去核对
                    </button>
                  </div>
                )}
                {delivery.cleanups.length > 0 && (
                  <p className="studio-bottom-note">尚未完成清理：{delivery.cleanups.join('、')}</p>
                )}
              </>
            ) : (
              <Empty
                icon="file-earmark-text"
                title="还没有输出与交付"
                hint={
                  activeRun
                    ? '运行的输出、规格与受审文件尚未产生；可在运行详情中查看进度。'
                    : '运行完成后，输出、规格与受审文件会汇总到这里。'
                }
              />
            )}
          </>
        )}
        {tab === 'issues' && (
          <>
            {validation && <p className="proj-alert">草稿校验 · {validation}</p>}
            {activeRun && (
              <div className="studio-bottom-title">
                <span>
                  <strong>{activeRun.title}</strong>
                  {source}
                  <small>{issues.length ? issues.length + ' 项需要关注' : '本次运行和工程依赖未发现问题'}</small>
                </span>
                {issues.some((issue) => issue.action === 'node') && (
                  <button
                    type="button"
                    className="proj-btn"
                    onClick={() => onFocusRun(activeRun.id, { tab: 'logs' })}
                  >
                    打开日志页
                  </button>
                )}
              </div>
            )}
            {issues.length ? (
              <div className="studio-log-list">
                {issues.map((issue) => (
                  <button
                    type="button"
                    key={issue.id}
                    className={'studio-run-row bottom-issue-row is-' + issue.severity}
                    onClick={() => issueAction(issue)}
                  >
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
                  </button>
                ))}
              </div>
            ) : (
              <Empty
                icon="exclamation-triangle"
                title="暂无运行或工程依赖问题"
                hint={
                  project.missing.length
                    ? `工程当前有 ${project.missing.length} 项依赖缺失，可在工程设置中查看。`
                    : '运行失败、阻塞节点、待核对操作与导出冲突会显示在这里。'
                }
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}
