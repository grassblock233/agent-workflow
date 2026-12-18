import { useEffect, useMemo, useState } from 'react';
import type { NodeCatalog } from '../api/index';
import { projects } from '../api/projects';
import { status } from '../api/index';
import type { Live } from '../conversation/discussionRows';
import { nodeRefs } from '../projects/bottomLogic';
import { shortRunId, traceFooterText, traceLevel, type TraceLevel } from './runLogic';
import { TraceEntry } from './RunTrace';
import type { ProjectRun } from '@weave/contracts';
import type { RunSnapshot } from './types';
import { useRunTrace } from './useRunTrace';

type LevelFilter = 'all' | TraceLevel;

export default function RunLogs({
  projectId,
  runId,
  view,
  nodes,
  selectedSlotId,
  selectedLabel,
  fragments,
  refreshKey,
  onLocate,
  onOpenRun,
}: {
  projectId: string;
  runId: string;
  view: RunSnapshot;
  nodes?: NodeCatalog;
  selectedSlotId?: string;
  selectedLabel?: string;
  fragments: Live;
  refreshKey: number;
  onLocate: (slotId: string) => void;
  onOpenRun?: (runId: string) => void;
}) {
  const [node, setNode] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [runs, setRuns] = useState<ProjectRun[]>();
  const { entries, more, loading, loadingMore, error, loadMore, reload } = useRunTrace(
    projectId,
    runId,
    { node: node || undefined },
    refreshKey,
  );

  useEffect(() => {
    let active = true;
    setRuns(undefined);
    projects
      .runs(projectId)
      .then((rows) => {
        if (active) setRuns(rows as ProjectRun[]);
      })
      .catch(() => {
        // The current run stays selectable even when the recent-run list cannot be read.
      });
    return () => {
      active = false;
    };
  }, [projectId, runId]);

  const refs = useMemo(() => nodeRefs(view, nodes), [view, nodes]);
  const nodeOptions = useMemo(() => {
    const options = [...refs.values()].map((ref) => ({
      value: ref.slotId,
      label: ref.label + (ref.round ? ' · 第 ' + ref.round + ' 轮' : '') + ' · ' + shortRunId(ref.slotId),
    }));
    const seen = new Set(options.map((option) => option.value));
    for (const row of entries) {
      if (seen.has(row.nodeInvocationId)) continue;
      seen.add(row.nodeInvocationId);
      options.push({
        value: row.nodeInvocationId,
        label: '其他节点 · ' + shortRunId(row.nodeInvocationId),
      });
    }
    if (node && !seen.has(node)) {
      seen.add(node);
      options.push({ value: node, label: selectedLabel ?? '当前节点 · ' + shortRunId(node) });
    }
    return options;
  }, [refs, entries, node, selectedLabel]);

  const runOptions = useMemo(() => {
    const current = {
      id: view.id,
      title: view.title || view.id,
      status: view.status,
      live: view.live === true,
    };
    return [
      current,
      ...(runs ?? [])
        .filter((item) => item.id !== view.id)
        .map((item) => ({
          id: item.id,
          title: item.title || item.id,
          status: item.status,
          live: item.live === true,
        })),
    ];
  }, [runs, view.id, view.title, view.status, view.live]);

  const labelFor = (slotId: string) => refs.get(slotId)?.label ?? shortRunId(slotId);
  const rows = entries.filter((row) => level === 'all' || traceLevel(row) === level);
  const liveFragments = view.status === 'running' ? Object.entries(fragments) : [];

  return (
    <div className="run-panel">
      <div className="run-panel-inner run-logs">
        <header className="run-logs-head">
          <div>
            <h3>日志与轨迹</h3>
            <p className="run-hint">来自项目运行 trace；可按节点与级别筛选，点击“定位节点”回到画布。</p>
          </div>
          <button type="button" className="proj-btn" disabled={loading || loadingMore} onClick={reload}>
            刷新
          </button>
        </header>
        <div className="run-log-filters">
          <label className="run-log-filter">
            <span>运行</span>
            <select
              aria-label="选择运行"
              value={view.id}
              disabled={!onOpenRun}
              title={onOpenRun ? '切换到其他运行' : '当前只查看这次运行'}
              onChange={(event) => {
                const next = event.target.value;
                if (next !== view.id) onOpenRun?.(next);
              }}
            >
              {runOptions.map((run) => (
                <option key={run.id} value={run.id}>
                  {run.title} · {status(run.status)}
                  {run.live ? ' · 实时' : ' · 历史'} · {shortRunId(run.id)}
                </option>
              ))}
            </select>
          </label>
          <label className="run-log-filter">
            <span>节点</span>
            <select aria-label="按节点过滤" value={node} onChange={(event) => setNode(event.target.value)}>
              <option value="">全部节点</option>
              {nodeOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="run-log-filter">
            <span>级别</span>
            <select
              aria-label="按级别过滤"
              value={level}
              onChange={(event) => setLevel(event.target.value as LevelFilter)}
            >
              <option value="all">全部级别</option>
              <option value="info">信息</option>
              <option value="warn">警告</option>
              <option value="error">错误</option>
            </select>
          </label>
          {selectedSlotId && (
            <button
              type="button"
              className="proj-btn"
              aria-pressed={node === selectedSlotId}
              onClick={() => setNode(node === selectedSlotId ? '' : selectedSlotId)}
            >
              {node === selectedSlotId
                ? '取消选中节点筛选'
                : '只看选中节点' + (selectedLabel ? '：' + selectedLabel : '')}
            </button>
          )}
        </div>
        {error && (
          <p role="alert" className="proj-alert">
            {error}
          </p>
        )}
        {liveFragments.length > 0 && (
          <section className="run-live-fragments" aria-label="实时片段">
            <h4>实时片段</h4>
            {liveFragments.map(([invocation, part]) => (
              <details key={invocation} open>
                <summary>
                  {labelFor(invocation)}
                  {part.publicSpeaker ? ' · ' + part.publicSpeaker.role : ''} · 实时正文
                </summary>
                <pre>{part.text}</pre>
              </details>
            ))}
          </section>
        )}
        {loading && !entries.length && <p role="status">正在读取调用记录…</p>}
        {error && !entries.length && (
          <button type="button" className="proj-btn" onClick={reload}>
            重试读取
          </button>
        )}
        {!loading && !error && !entries.length && <p className="run-hint">这次运行还没有调用记录。</p>}
        {entries.length > 0 && !rows.length && (
          <p className="run-hint">当前筛选下没有记录，可切换节点或级别，或加载更多。</p>
        )}
        {!!rows.length && (
          <ul className="run-log-rows">
            {rows.map((row) => (
              <TraceEntry
                key={row.id}
                row={row}
                nodeLabel={labelFor(row.nodeInvocationId)}
                onLocate={() => onLocate(row.nodeInvocationId)}
              />
            ))}
          </ul>
        )}
        {(entries.length > 0 || more || loadingMore) && (
          <div className="run-log-foot">
            <small role="status">
              {loadingMore
                ? '正在读取更多记录…'
                : loading
                  ? '正在刷新记录…'
                  : traceFooterText(entries.length, more, rows.length, level !== 'all')}
            </small>
            {more && (
              <button
                type="button"
                className="proj-btn"
                disabled={loading || loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? '正在读取…' : '加载更多'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
