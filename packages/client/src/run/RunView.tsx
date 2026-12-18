import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { ShellPolicy } from '@weave/contracts';
import { request, status } from '../api/index';
import { projects, type RunStartResult } from '../api/projects';
import { desktopBridge, revealDesktopRun } from '../desktop/bridge';
import { ShellApproval } from '../approval/ShellApproval';
import { Todo } from '../approval/Todo';
import { Discussion } from '../conversation/Discussion';
import { nodeRefs } from '../projects/bottomLogic';
import { simpleError } from '../projects/logic';
import CopyButton from '../primitives/CopyButton';
import Icon from '../primitives/Icon';
import { runFrameTitle } from './frameLogic';
import RerunDialog, { type RerunDialogTarget } from './RerunDialog';
import RunCanvas from './RunCanvas';
import RunDelivery from './RunDelivery';
import RunFrames from './RunFrames';
import RunLogs from './RunLogs';
import RunTraceDialog from './RunTrace';
import { defaultRunTab, findSlot, resolveRunFocus, runFrames, runTabs, shortRunId } from './runLogic';
import type { RunTab, RunViewProps } from './types';
import { useRunSnapshot } from './useRunSnapshot';
import '../approval/queue.css';
import '../conversation/conversation.css';
import './run.css';

const actionLabels: Record<string, string> = {
  pause: '暂停',
  resume: '继续',
  cancel: '取消运行',
  rerun: '重新运行',
  delete: '删除',
};

const tabLabels: Record<RunTab, string> = {
  canvas: '执行画布',
  logs: '日志',
  discussion: '讨论',
  delivery: '交付',
  frames: '子图与模块',
};

type TraceTarget = {
  node?: string;
  invocation?: string;
  evidence?: string;
  title: string;
};

type ControlAction = 'pause' | 'resume' | 'cancel';

async function postControl(runId: string, name: ControlAction, version: number) {
  return request('runs/' + encodeURIComponent(runId) + '/' + name, { expectedVersion: version }, 'POST');
}

export default function RunView({
  projectId,
  runId,
  nodes,
  focus,
  onEdit,
  onOpenHistory,
  onOpenRun,
  onSavedModule,
  onSnapshot,
  onRunChanged,
}: RunViewProps) {
  const {
    view: loaded,
    online,
    notice,
    notify,
    loadingError,
    fragments,
    deliveryRevision,
    refresh,
  } = useRunSnapshot(projectId, runId);
  // Ignore a snapshot loaded for a previous run id for the single render before effects reset state.
  const view = loaded && loaded.id === runId ? loaded : undefined;
  const live = view?.live === true;

  const [tabChoice, setTabChoice] = useState<RunTab>('canvas');
  const [manualTab, setManualTab] = useState(false);
  const [frameId, setFrameId] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [edge, setEdge] = useState<number>();
  const [currentTodo, setCurrentTodo] = useState<string>();
  const [dismissedShell, setDismissedShell] = useState<string>();
  const [rerunTarget, setRerunTarget] = useState<RerunDialogTarget>();
  const [traceTarget, setTraceTarget] = useState<TraceTarget>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pendingRef = useRef<HTMLDivElement>(null);
  const appliedFocus = useRef<string | undefined>(undefined);
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;

  // Reset run-specific view state when the route switches to another run.
  useEffect(() => {
    setTabChoice('canvas');
    setManualTab(false);
    setFrameId(undefined);
    setSelected(undefined);
    setEdge(undefined);
    setCurrentTodo(undefined);
    setDismissedShell(undefined);
    setRerunTarget(undefined);
    setTraceTarget(undefined);
    setBusy(false);
    setError('');
    appliedFocus.current = undefined;
  }, [projectId, runId]);

  useEffect(() => {
    if (view) onSnapshotRef.current?.(view);
  }, [view]);

  const focusKey = focus ? (focus.at != null ? String(focus.at) : JSON.stringify(focus)) : '';
  useEffect(() => {
    if (!view || !focus) return;
    const token = runId + ':' + focusKey;
    if (appliedFocus.current === token) return;
    appliedFocus.current = token;
    const target = resolveRunFocus(view.graph, focus, view.interactions);
    if (target.tab) {
      setTabChoice(target.tab);
      setManualTab(true);
    }
    if (target.frameId !== undefined) setFrameId(target.frameId);
    if (target.node !== undefined) {
      setSelected(target.node);
      setEdge(undefined);
    } else if (target.frameId !== undefined) {
      setSelected(undefined);
      setEdge(undefined);
    }
    if (target.interactionId) {
      setCurrentTodo(target.interactionId);
      const item = view.interactions.find((row) => row.id === target.interactionId);
      if (item?.kind === 'shell_approval') setDismissedShell(undefined);
      requestAnimationFrame(() => pendingRef.current?.scrollIntoView({ block: 'nearest' }));
    }
    if (target.missing) {
      notify(target.missing === 'interaction' ? '待处理事项已不存在或已处理。' : '找不到要定位的节点。');
    }
  }, [view, focus, runId, focusKey, notify]);

  const frames = useMemo(() => (view ? runFrames(view.graph) : []), [view]);
  const frame = view ? (frames.find((item) => item.id === frameId) ?? view.graph) : undefined;
  const tabs = useMemo(() => (view ? runTabs(view, nodes) : []), [view, nodes]);
  const autoTab = view ? defaultRunTab(view, tabs) : ('canvas' as RunTab);
  const activeTab: RunTab = manualTab ? (tabs.includes(tabChoice) ? tabChoice : autoTab) : autoTab;
  const refs = useMemo(() => (view ? nodeRefs(view, nodes) : undefined), [view, nodes]);
  const labelFor = useCallback((slotId: string) => refs?.get(slotId)?.label ?? shortRunId(slotId), [refs]);
  const selectedSlot = frame && selected ? frame.slots.find((item) => item.node === selected) : undefined;
  const selectedSlotId = selectedSlot?.id;
  const selectedLabel = selectedSlotId ? (refs?.get(selectedSlotId)?.label ?? selected) : undefined;
  const waiting = view ? view.interactions.filter((item) => item.status === 'Pending') : [];
  const shellQueue = live ? waiting.filter((item) => item.kind === 'shell_approval') : [];
  const todoItems = waiting.filter((item) => item.kind !== 'shell_approval');
  // A focus request may target a queued shell approval that is not first in line.
  const shellRequest = shellQueue.find((item) => item.id === currentTodo) ?? shellQueue[0];
  const showPendingBar = live ? todoItems.length > 0 || shellQueue.length > 0 : waiting.length > 0;
  const canControl = live && online && !busy;
  const activeLabels = frames.flatMap((item) =>
    item.slots
      .filter((slot) => ['running', 'waiting'].includes(slot.status))
      .map((slot) =>
        runFrameTitle(
          item.graph.nodes.find((node) => node.id === slot.node),
          slot.node,
          nodes,
        ),
      ),
  );
  const phase = activeLabels.length ? activeLabels.join('、') : (view?.workflow.name ?? '');
  const refreshAfterChange = useCallback(() => {
    refresh();
    onRunChanged?.();
  }, [refresh, onRunChanged]);
  const fetchDiscussionTrace = useCallback(
    (node: string, invocation: string) => projects.trace(projectId, runId, { node, invocation }),
    [projectId, runId],
  );

  function selectTab(next: RunTab) {
    setTabChoice(next);
    setManualTab(true);
  }

  function enterFrame(id: string) {
    setFrameId(id);
    setSelected(undefined);
    setEdge(undefined);
  }

  function selectNode(node?: string) {
    setSelected(node);
    setEdge(undefined);
  }

  function selectEdge(index?: number) {
    setEdge(index);
    setSelected(undefined);
  }

  function locateSlot(slotId: string) {
    if (!view) return;
    const found = findSlot(view.graph, slotId);
    if (!found) {
      notify('原节点调用已不在当前运行快照中，可在日志中查看完整记录。');
      return;
    }
    if (!found.frame.graph.nodes.some((node) => node.id === found.slot.node)) {
      notify('原节点已不在当前子图中，可在日志中查看完整记录。');
      return;
    }
    setFrameId(found.frame.id);
    setSelected(found.slot.node);
    setEdge(undefined);
    setTabChoice('canvas');
    setManualTab(true);
  }

  function openRerun(target: RerunDialogTarget) {
    if (!live || !online) return;
    setRerunTarget(target);
  }

  async function runAction(name: 'pause' | 'resume' | 'cancel' | 'rerun' | 'delete') {
    if (!view || busy || !live || !online) return;
    if (!view.actions.includes(name)) return;
    const label = actionLabels[name] ?? name;
    if (
      (name === 'delete' || name === 'cancel') &&
      !window.confirm('确定' + label + '？本地文件和已有提交会保留。')
    )
      return;
    if (name === 'rerun' && !window.confirm('使用当前工作流和资源创建新运行？新运行可能重新执行工具。'))
      return;
    setBusy(true);
    setError('');
    try {
      if (name === 'delete') {
        await request(
          'runs/' +
            encodeURIComponent(runId) +
            '?expectedVersion=' +
            encodeURIComponent(String(view.version)),
          undefined,
          'DELETE',
        );
        onRunChanged?.();
        if (onOpenHistory) onOpenHistory();
        else if (onEdit) onEdit();
        else refresh();
        return;
      }
      if (name === 'rerun') {
        const result = await request<RunStartResult>(
          'runs/' + encodeURIComponent(runId) + '/rerun',
          { expectedVersion: view.version },
          'POST',
        );
        onRunChanged?.();
        if (onOpenRun) onOpenRun(result.runId);
        else {
          notify('已创建新运行 ' + shortRunId(result.runId));
          refresh();
        }
        return;
      }
      await postControl(runId, name, view.version);
      refresh();
      onRunChanged?.();
    } catch (failure) {
      setError(simpleError(failure, '运行操作失败，请重试。'));
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function setShellPolicy(mode: ShellPolicy) {
    if (!view || busy || !live || !online || mode === view.shell?.override) return;
    if (mode === 'allow' && !window.confirm('允许本次运行后续命令直接在本机执行？此模式无系统级隔离。'))
      return;
    setBusy(true);
    setError('');
    try {
      await request(
        'runs/' + encodeURIComponent(runId) + '/shell-policy',
        { mode, expectedVersion: view.version },
        'PUT',
      );
      refresh();
      onRunChanged?.();
    } catch (failure) {
      setError(simpleError(failure, 'Shell 策略更新失败，请重试。'));
      refresh();
    } finally {
      setBusy(false);
    }
  }

  function onTabKeys(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const list = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    if (!list.length) return;
    event.preventDefault();
    const current = list.indexOf(document.activeElement as HTMLButtonElement);
    let next = current < 0 ? 0 : current;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    else next = (next + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
    list[next].focus();
    const tab = tabs[next];
    if (tab) selectTab(tab);
  }

  if (!view) {
    return (
      <div className="run-view">
        <div className="run-view-loading">
          <h2>运行详情</h2>
          {loadingError ? (
            <>
              <p className="proj-alert" role="alert">
                {loadingError}
              </p>
              <button type="button" className="proj-btn" onClick={refresh}>
                重试
              </button>
            </>
          ) : (
            <p role="status">正在读取运行快照…</p>
          )}
        </div>
      </div>
    );
  }

  const sessionState = !live ? status(view.status) : online ? status(view.status) : '正在重新连接';
  const stateIcon =
    view.status === 'completed'
      ? 'check-lg'
      : ['failed', 'blocked', 'cancelled'].includes(view.status)
        ? 'exclamation-triangle'
        : 'circle-fill';
  const controlActions = view.actions.filter((name): name is ControlAction =>
    ['pause', 'resume', 'cancel'].includes(name),
  );
  const showShell = !!view.shell && view.actions.some((name) => !['delete', 'rerun'].includes(name));
  const shellEffect = view.shell
    ? (({ ask: '每次询问', allow: '免审批', deny: '禁止执行' } as Record<string, string>)[
        view.shell.effective
      ] ?? view.shell.effective)
    : '';
  const rerunOf = view.rerunOf;
  const openTodo = todoItems.find((item) => item.id === currentTodo);

  async function revealRunFile() {
    setError('');
    const result = await revealDesktopRun(projectId, runId);
    if (!result.ok) setError(result.message);
  }

  return (
    <div className="run-view">
      <header className="run-head">
        <div className="run-head-main">
          <div className="run-title-row">
            <span
              className={
                'run-state is-' +
                view.status +
                (live ? (online ? ' is-online' : ' is-reconnecting') : ' is-history')
              }
              role="status"
            >
              <Icon name={stateIcon} size={9} /> {sessionState}
            </span>
            <h2>{view.title || '运行详情'}</h2>
            <span className="proj-badge">{live ? (online ? '实时' : '实时 · 重连中') : '历史只读'}</span>
          </div>
          <div className="run-meta">
            <span>
              {view.workflow.name}
            </span>
            <span>
              运行 <code title={view.id}>{shortRunId(view.id)}</code>
            </span>
            <span className="run-id-copy">
              <CopyButton label="复制 ID" value={view.id} />
            </span>
            {rerunOf && (
              <span className="run-origin">
                重跑自{' '}
                {onOpenRun ? (
                  <button
                    type="button"
                    className="run-origin-link"
                    title={rerunOf.runId + (rerunOf.label ? ' · ' + rerunOf.label : '')}
                    onClick={() => onOpenRun(rerunOf.runId)}
                  >
                    {shortRunId(rerunOf.runId)}
                    {rerunOf.label ? ' · ' + rerunOf.label : ''}
                  </button>
                ) : (
                  <>
                    {shortRunId(rerunOf.runId)}
                    {rerunOf.label ? ' · ' + rerunOf.label : ''}
                  </>
                )}
                {rerunOf.only ? '（单节点试跑）' : ''}
              </span>
            )}
          </div>
          {!live && (
            <p className="run-readonly-note">
              历史运行只读：仅可查看画布、日志、讨论与交付，不能控制、审批或局部重跑。
            </p>
          )}
        </div>
        <div className="run-actions">
          {controlActions.map((name) => (
            <button
              key={name}
              type="button"
              className="proj-btn"
              disabled={!canControl}
              onClick={() => void runAction(name)}
            >
              {actionLabels[name] ?? name}
            </button>
          ))}
          {view.actions.includes('rerun') && (
            <button
              type="button"
              className="proj-btn"
              disabled={!canControl}
              onClick={() => void runAction('rerun')}
            >
              重新运行
            </button>
          )}
          {showShell && view.shell && (
            <label className="run-policy">
              <span>Shell · {shellEffect}</span>
              <select
                aria-label="本次运行 Shell 权限"
                value={view.shell.override}
                disabled={!canControl}
                onChange={(event) => void setShellPolicy(event.target.value as ShellPolicy)}
              >
                <option value="workspace">沿用工作区设置</option>
                <option value="ask">每次询问</option>
                <option value="allow" disabled={view.shell.effective === 'deny'}>
                  本次运行免审批
                </option>
              </select>
            </label>
          )}
          <button type="button" className="proj-btn" disabled={busy} onClick={refresh}>
            刷新
          </button>
          {desktopBridge() && (
            <button
              type="button"
              className="proj-btn"
              title="在系统文件管理器中显示已核对的本机运行镜像文件"
              onClick={() => void revealRunFile()}
            >
              在文件管理器中显示
            </button>
          )}
          {onEdit && (
            <button type="button" className="proj-btn" onClick={onEdit}>
              返回编辑
            </button>
          )}
          {onOpenHistory && (
            <button type="button" className="proj-btn" onClick={onOpenHistory}>
              运行历史
            </button>
          )}
          {view.actions.includes('delete') && (
            <button
              type="button"
              className="proj-btn danger"
              disabled={!canControl}
              onClick={() => void runAction('delete')}
            >
              删除
            </button>
          )}
        </div>
      </header>
      {(error || view.reason || loadingError || notice) && (
        <div className="run-alerts">
          {error && (
            <p className="proj-alert" role="alert">
              <span>{error}</span>
              <button type="button" className="proj-btn quiet" onClick={() => setError('')}>
                关闭
              </button>
            </p>
          )}
          {view.reason && (
            <p className="proj-alert" role="alert">
              <span>{view.reason}</span>
            </p>
          )}
          {loadingError && (
            <p className="proj-alert" role="alert">
              <span>{loadingError}</span>
              <button type="button" className="proj-btn quiet" onClick={refresh}>
                重试
              </button>
            </p>
          )}
          {notice && (
            <p className="run-notice" role="status">
              <span>{notice}</span>
              <button type="button" className="proj-btn quiet" onClick={() => notify('')}>
                关闭
              </button>
            </p>
          )}
        </div>
      )}
      <div className="run-tabs" role="tablist" aria-label="运行视图" onKeyDown={onTabKeys}>
        {tabs.map((name) => (
          <button
            key={name}
            id={'run-tab-' + name}
            type="button"
            role="tab"
            aria-selected={activeTab === name}
            aria-controls="run-tab-panel"
            tabIndex={activeTab === name ? 0 : -1}
            className={'run-tab' + (activeTab === name ? ' is-active' : '')}
            onClick={() => selectTab(name)}
          >
            {tabLabels[name]}
          </button>
        ))}
      </div>
      {showPendingBar && (
        <section className="run-pending" ref={pendingRef} aria-label="待处理请求">
          <div className="run-pending-head">
            <strong>待处理（{live ? todoItems.length + shellQueue.length : waiting.length}）</strong>
            {live && shellQueue.length > 0 && (
              <button
                type="button"
                className="run-pending-chip is-shell"
                onClick={() => setDismissedShell(undefined)}
              >
                <Icon name="terminal" size={12} /> Shell 审批 {shellQueue.length} 条
              </button>
            )}
            {live &&
              todoItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="run-pending-chip"
                  aria-expanded={currentTodo === item.id}
                  onClick={() => setCurrentTodo(currentTodo === item.id ? undefined : item.id)}
                >
                  {item.title}
                  <small>{labelFor(item.source)}</small>
                </button>
              ))}
            {!live &&
              waiting.map((item) => (
                <span
                  key={item.id}
                  className={'run-pending-chip is-readonly' + (currentTodo === item.id ? ' is-active' : '')}
                >
                  {item.title}
                  <small>{labelFor(item.source)}</small>
                </span>
              ))}
            {live && openTodo && (
              <button type="button" className="proj-btn quiet" onClick={() => setCurrentTodo(undefined)}>
                收起
              </button>
            )}
          </div>
          {!live && <p className="run-hint">历史运行只读，不能继续回答或审批。</p>}
          {live && !online && (
            <p className="run-hint">正在重新连接，恢复后可提交回答；已填写草稿保存在本窗口。</p>
          )}
          {live &&
            todoItems.map((item) => (
              <Todo
                key={item.id}
                item={item}
                visible={currentTodo === item.id}
                online={online}
                refresh={refreshAfterChange}
                onEdit={() => {}}
              />
            ))}
        </section>
      )}
      <div className="run-body" id="run-tab-panel" role="tabpanel" aria-labelledby={'run-tab-' + activeTab}>
        {activeTab === 'canvas' && frame && (
          <RunCanvas
            projectId={projectId}
            runId={runId}
            view={view}
            nodes={nodes}
            frames={frames}
            frame={frame}
            selected={selected}
            edge={edge}
            refreshKey={view.version}
            live={live}
            online={online}
            onFrame={enterFrame}
            onSelect={selectNode}
            onEdge={selectEdge}
            onRerun={openRerun}
            onNotice={notify}
          />
        )}
        {activeTab === 'logs' && (
          <RunLogs
            key={runId}
            projectId={projectId}
            runId={runId}
            view={view}
            nodes={nodes}
            selectedSlotId={selectedSlotId}
            selectedLabel={selectedLabel}
            fragments={fragments}
            refreshKey={view.version}
            onLocate={locateSlot}
            onOpenRun={onOpenRun}
          />
        )}
        {activeTab === 'discussion' && (
          <div className="run-tab-pane">
            <Discussion
              id={view.id}
              entries={view.discussion}
              open={(node, invocation) => setTraceTarget({ node, invocation, title: '调用详情' })}
              locate={locateSlot}
              live={fragments}
              phase={phase}
              running={view.status === 'running' && online}
              fetchTrace={fetchDiscussionTrace}
            />
          </div>
        )}
        {activeTab === 'delivery' && (
          <RunDelivery
            runId={runId}
            view={view}
            live={live}
            online={online}
            deliveryRevision={deliveryRevision}
            refresh={refreshAfterChange}
            onOpenRun={onOpenRun}
            inspect={(evidence) => setTraceTarget({ evidence, title: '证据详情' })}
          />
        )}
        {activeTab === 'frames' && (
          <RunFrames
            projectId={projectId}
            runId={runId}
            view={view}
            nodes={nodes}
            onSavedModule={onSavedModule}
          />
        )}
      </div>
      {live && shellRequest && shellRequest.id !== dismissedShell && (
        <ShellApproval
          key={shellRequest.id}
          item={shellRequest}
          queued={shellQueue.length}
          online={online}
          forbidden={view.shell?.effective === 'deny'}
          dismiss={() => setDismissedShell(shellRequest.id)}
          refresh={refreshAfterChange}
        />
      )}
      {rerunTarget && (
        <RerunDialog
          key={runId + ':' + rerunTarget.slotId + ':' + rerunTarget.only}
          projectId={projectId}
          runId={runId}
          snapshot={view}
          target={rerunTarget}
          nodes={nodes}
          onClose={() => setRerunTarget(undefined)}
          onStarted={(nextRunId) => {
            setRerunTarget(undefined);
            onRunChanged?.();
            if (onOpenRun) onOpenRun(nextRunId);
            else {
              notify('已创建新运行 ' + shortRunId(nextRunId));
              refresh();
            }
          }}
        />
      )}
      {traceTarget && (
        <RunTraceDialog
          projectId={projectId}
          runId={runId}
          title={traceTarget.title}
          filter={{
            ...(traceTarget.node ? { node: traceTarget.node } : {}),
            ...(traceTarget.invocation ? { invocation: traceTarget.invocation } : {}),
            ...(traceTarget.evidence ? { evidence: traceTarget.evidence } : {}),
          }}
          refreshKey={view.version}
          nodeLabel={labelFor}
          onLocate={locateSlot}
          onClose={() => setTraceTarget(undefined)}
        />
      )}
    </div>
  );
}
