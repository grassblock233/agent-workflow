import Select from '../primitives/Select';
import { searchRunHistory } from './logic';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectRun } from '@weave/contracts';
import { status } from '../api/index';
import { projects } from '../api/projects';
import Icon from '../primitives/Icon';
import CopyButton from '../primitives/CopyButton';
import { formatDateTime, formatOpenedAt, simpleError } from '../projects/logic';
import { isActiveRunStatus, isLiveRootRun } from '../projects/runBinding';
import { filterRuns, filterRunsByWorkflow, historyWorkflowOptions, pendingTotal, runStatusGroup, type RunFilter } from './logic';

const runIcons = {
  active: 'clock-history',
  completed: 'check2-circle',
  failed: 'exclamation-triangle',
  cancelled: 'stop-fill',
} as const;

const filters: { id: RunFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '记录时未结束' },
  { id: 'completed', label: '已完成' },
  { id: 'failed', label: '失败或阻塞' },
  { id: 'cancelled', label: '已取消' },
];

/**
 * Ended local runs and project mirrors. Active local runs stay on their workflow tab; opening a
 * history entry always enters the read-only snapshot in the same canvas.
 */
export default function RunHistory({
  projectId,
  workflowNames,
  onOpenRun,
  onOpenWorkflow,
}: {
  projectId: string;
  workflowNames: ReadonlyMap<string, string>;
  onOpenRun: (runId: string) => void;
  onOpenWorkflow?: () => void;
}) {
  const [runs, setRuns] = useState<ProjectRun[]>();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<RunFilter>('all');
  const [workflow, setWorkflow] = useState('');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);

  const pendingLoad = useRef<AbortController | null>(null);
  const load = useCallback(async (background = false) => {
    if (background && pendingLoad.current) return;
    pendingLoad.current?.abort();
    const controller = new AbortController();
    pendingLoad.current = controller;
    if (!background) setLoading(true);
    try {
      const list = await projects.runs(projectId, controller.signal);
      if (controller.signal.aborted) return;
      setRuns(list);
      setError('');
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(simpleError(failure, '无法读取运行历史，请重试。'));
    } finally {
      if (pendingLoad.current === controller) {
        pendingLoad.current = null;
        setLoading(false);
      }
    }
  }, [projectId]);

  useEffect(() => {
    setRuns(undefined);
    setQuery('');
    setError('');
    setWorkflow('');
    setFilter('all');
    void load();
    return () => {
      pendingLoad.current?.abort();
      pendingLoad.current = null;
    };
  }, [load]);

  // Mirrors can still record a non-terminal status; poll while any listed run may still change.
  const hasRecordedActive = !!runs?.some(
    (run) => isActiveRunStatus(run.status),
  );
  useEffect(() => {
    if (!hasRecordedActive) return;
    const timer = window.setInterval(() => void load(true), 5000);
    return () => window.clearInterval(timer);
  }, [hasRecordedActive, load]);

  const history = (runs ?? []).filter((run) => !isLiveRootRun(run));
  const options = historyWorkflowOptions(workflowNames, history);
  const selectedWorkflow = options.has(workflow) ? workflow : '';
  const scoped = searchRunHistory(filterRunsByWorkflow(history, selectedWorkflow), workflowNames, query);
  const visible = filterRuns(scoped, filter);
  const pending = pendingTotal(visible);
  const count = (id: RunFilter) =>
    id === 'all' ? scoped.length : scoped.filter((run) => runStatusGroup(run.status) === id).length;
  const activeHidden = (runs ?? []).filter((run) => isLiveRootRun(run)).length;

  return (
    <div className="lib-page">
      <header className="lib-head">
        <div>
          <h1>运行历史</h1>
          <p>
            打开已结束的本机运行或工程镜像记录，在运行历史中查看当时的只读快照（节点状态、过程、交付与问题）。进行中的运行从左侧工作流标签进入。
          </p>
        </div>
      </header>
      {error && (
        <div className="proj-alert" role="alert">
          <span>{error}</span>
          <button type="button" className="proj-btn" onClick={() => void load()}>
            重试
          </button>
        </div>
      )}
      <div className="lib-tabs lib-filters" role="group" aria-label="按状态过滤运行">
        {filters.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={filter === item.id}
            onClick={() => setFilter(item.id)}
          >
            {item.label}
            <span>{count(item.id)}</span>
          </button>
        ))}
      </div>
      <div className="lib-toolbar lib-run-toolbar">
        <label className="proj-search">
          <Icon name="search" size={14} />
          <input type="search" aria-label="搜索运行历史" placeholder="工作流名称、标题或 ID"
            value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        {options.size > 0 && (
          <label className="lib-workflow-filter">
            <span>工作流</span>
            <Select value={selectedWorkflow} onChange={(event) => setWorkflow(event.target.value)}>
              <option value="">全部工作流</option>
              {Array.from(options, ([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </Select>
          </label>
        )}
        {pending > 0 && (
          <span className="proj-badge warn">
            <Icon name="clock-history" size={11} /> 记录时有 {pending} 项待处理
          </span>
        )}
        {activeHidden > 0 && (
          <span className="proj-hint">另有 {activeHidden} 条进行中的运行，可从工作流标签查看。</span>
        )}
        <div className="lib-head-actions">
          <button
            type="button"
            className="proj-btn"
            disabled={loading}
            onClick={() => void load()}
          >
            <Icon name="arrow-clockwise" size={14} /> 刷新
          </button>
        </div>
      </div>
      {loading && !runs && !error && (
        <p className="proj-hint" role="status">
          正在读取运行历史…
        </p>
      )}
      {runs && visible.length ? (
        <ul className="lib-run-list">
          {visible.map((run) => (
            <li className="lib-row" key={run.id}>
              <button type="button" className="lib-run-open" onClick={() => onOpenRun(run.id)}>
                <span className={'lib-run-dot is-' + runStatusGroup(run.status)} aria-hidden="true">
                  <Icon name={runIcons[runStatusGroup(run.status)]} size={16} />
                </span>
                <span className="lib-row-main">
                  <span className="lib-row-title">
                    <strong>{workflowNames.get(run.workflowId) ?? run.title}</strong>
                    <span
                      className={
                        'proj-badge ' +
                        (run.status === 'failed' || run.status === 'blocked' || run.status === 'cancelled'
                          ? 'warn'
                          : '')
                      }
                    >
                      记录时 {status(run.status)}
                    </span>
                    {run.pending > 0 && <span className="proj-badge warn">记录时待处理 {run.pending}</span>}
                  </span>
                  <small>
                    创建 {formatDateTime(run.createdAt)} · 更新 {formatOpenedAt(run.updatedAt)}
                    {workflowNames.has(run.workflowId)
                      ? run.title !== workflowNames.get(run.workflowId) && ` · 运行时标题 ${run.title}`
                      : ` · 工作流 ${run.workflowId}`}
                  </small>
                </span>
                <Icon name="chevron-right" size={14} />
              </button>
              <div className="lib-run-id">
                <small title={run.id}>{run.id}</small>
                <CopyButton label="复制运行 ID" value={run.id} />
              </div>
            </li>
          ))}
        </ul>
      ) : runs && !visible.length ? (
        <div className="lib-empty">
          <Icon name="clock-history" size={24} />
          <strong>{history.length ? '当前过滤条件下没有运行' : activeHidden ? '运行结束后会显示在这里' : '还没有运行记录'}</strong>
          {history.length ? (
            <button type="button" className="proj-btn" onClick={() => {
              setFilter('all');
              setWorkflow('');
              setQuery('');
            }}>
              查看全部
            </button>
          ) : (
            onOpenWorkflow && (
              <button type="button" className="proj-btn primary" onClick={onOpenWorkflow}>
                返回工作流
              </button>
            )
          )}
        </div>
      ) : null}
    </div>
  );
}
