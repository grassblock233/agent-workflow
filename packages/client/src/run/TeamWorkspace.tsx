import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TeamBoardView, TeamTaskView } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import Canvas from '../workflow/Canvas';
import type { CanvasMemory } from '../workflow/viewport';
import { TeamMessageList } from './TeamInspector';
import type { RunSnapshot } from './types';
import {
  TEAM_TABS,
  filterTeamMessages,
  planDecisionLabel,
  resolveTeamSelection,
  selectedTeamEdge,
  selectedTeamNode,
  teamMessageAddresses,
  teamMessages,
  teamPlansForRound,
  teamRoundOptions,
  teamRunReadOnly,
  teamStatusLabel,
  teamTaskBasis,
  teamTaskCreator,
  teamTaskDepends,
  teamTaskOwner,
  teamTaskSourceLabel,
  teamTaskStatus,
  teamTaskTree,
  teamTreeWriterLabel,
  type TeamGraphModel,
  type TeamPlan,
  type TeamSendSource,
  type TeamTab,
  type TeamTaskStatus,
  type TeamViewState,
  type TeamEntry,
} from './teamLogic';

export type TeamCrumb = {
  key: string;
  label: string;
  frameId?: string;
  path?: string[];
  current?: boolean;
};

export type TeamWorkspaceProps = {
  active: boolean;
  projectId: string;
  runId?: string;
  view?: RunSnapshot;
  parentFrame?: import('@weave/contracts').PublicFrame;
  frameId?: string;
  owner: string;
  board?: TeamBoardView;
  plan?: TeamPlan;
  team?: TeamEntry;
  model: TeamGraphModel;
  preview: boolean;
  source: TeamSendSource;
  live: boolean;
  online: boolean;
  runStatus?: string;
  refreshKey: number;
  state: TeamViewState;
  hasRecord: boolean;
  annotation?: string;
  crumbs: TeamCrumb[];
  nodeTypes: NodeCatalog;
  memory: Map<string, CanvasMemory>;
  drafts?: Map<string, { body: string; wake: boolean }>;
  onExit: (crumb: TeamCrumb) => void;
  onChange: (patch: Partial<TeamViewState>) => void;
  onSent?: () => void;
  onOwnerSelect?: (nodeId: string) => void;
  onTaskLocate?: (taskId: string) => void;
  onSelectionClear?: () => void;
};

function TaskStatusBadge({ status }: { status: { state: TeamTaskStatus; label: string } }) {
  return (
    <span className={'team-task-status is-' + status.state} data-state={status.state}>
      {status.label}
    </span>
  );
}

/**
 * Read-only shared task board for the selected plan/team. No reassignment or dependency edit
 * controls are exposed; the owner button returns to the team graph and selects that member.
 */
export function TeamTaskList({
  tasks,
  board,
  plan,
  team,
  preview,
  taskFocus,
  onOwnerSelect,
}: {
  tasks: readonly TeamTaskView[];
  board?: TeamBoardView;
  plan?: TeamPlan;
  team?: TeamEntry;
  preview: boolean;
  taskFocus?: { id: string; at: number };
  onOwnerSelect?: (nodeId: string) => void;
}) {
  const context = { board, plan, team, preview };
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(taskFocus ? [taskFocus.id] : []),
  );
  const refs = useRef(new Map<string, HTMLDetailsElement>());
  const focusId = taskFocus?.id;
  const focusAt = taskFocus?.at;
  function focusTask(taskId: string) {
    setOpen((previous) => {
      if (previous.has(taskId)) return previous;
      const next = new Set(previous);
      next.add(taskId);
      return next;
    });
    requestAnimationFrame(() => {
      const element = refs.current.get(taskId);
      if (!element) return;
      if (!element.open) element.open = true;
      element.scrollIntoView?.({ block: 'nearest' });
    });
  }
  useEffect(() => {
    if (!focusId) return;
    setOpen((previous) => {
      if (previous.has(focusId)) return previous;
      const next = new Set(previous);
      next.add(focusId);
      return next;
    });
    const frame = requestAnimationFrame(() => {
      const element = refs.current.get(focusId);
      if (!element) return;
      if (!element.open) element.open = true;
      element.scrollIntoView?.({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusId, focusAt]);
  if (!tasks.length) {
    return (
      <section className="team-task-list" aria-label="任务清单">
        <header className="team-panel-head">
          <h3>共享任务板</h3>
        </header>
        <p className="team-empty-note" role="status">
          {preview ? '计划尚未包含任务。' : team ? '当前代次暂无任务。' : '尚未生成团队。'}
        </p>
      </section>
    );
  }
  return (
    <section className="team-task-list" aria-label="任务清单">
      <header className="team-panel-head">
        <h3>共享任务板</h3>
        <small>只读；认领、改派与依赖调整由成员或编排器在运行操作中完成。</small>
        <span className="team-task-count">{tasks.length} 项</span>
      </header>
      <div className="team-task-items">
        {tasks.map((task) => {
          const status = teamTaskStatus(task, preview);
          const owner = teamTaskOwner(task, context);
          const depends = teamTaskDepends(task, tasks);
          const tree = teamTaskTree(task, board, plan?.version, team?.id);
          const writer = teamTreeWriterLabel(tree, team, board);
          const basis = teamTaskBasis(task, tasks);
          const planOrigin =
            task.source === 'plan' || (!task.source && !task.creator);
          const origin = planOrigin
            ? plan
              ? `计划（计划 v${plan.version}）`
              : '计划'
            : `${teamTaskCreator(task, context)} · ${teamTaskSourceLabel(task, preview)}`;
          const focused = taskFocus?.id === task.id;
          const openNow = open.has(task.id);
          return (
            <details
              key={task.id}
              className={'team-task-item' + (focused ? ' is-focused' : '')}
              ref={(element) => {
                if (element) refs.current.set(task.id, element);
                else refs.current.delete(task.id);
              }}
              open={openNow}
              data-task-id={task.id}
              data-task-state={status.state}
              onToggle={(event) => {
                const next = event.currentTarget.open;
                setOpen((previous) => {
                  if (previous.has(task.id) === next) return previous;
                  const updated = new Set(previous);
                  if (next) updated.add(task.id);
                  else updated.delete(task.id);
                  return updated;
                });
              }}
            >
              <summary className="team-task-summary">
                <span className="team-task-heading">
                  <button
                    type="button"
                    className="team-task-title"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      focusTask(task.id);
                    }}
                    title="展开并定位任务"
                  >
                    {task.title}
                  </button>
                  <TaskStatusBadge status={status} />
                  <code className="team-task-id">{task.id}</code>
                </span>
                <span className="team-task-meta">
                  <span className="team-task-owner-line">
                    负责人：
                    {owner.nodeId && !preview ? (
                      <button
                        type="button"
                        className="team-member-link team-task-owner"
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onOwnerSelect?.(owner.nodeId!);
                        }}
                      >
                        {owner.name}
                      </button>
                    ) : (
                      <span className="team-task-owner is-pending">{owner.name}</span>
                    )}
                    {owner.proposed &&
                      (preview && owner.nodeId ? (
                        <small className="team-task-proposed">
                          拟派：
                          <button
                            type="button"
                            className="team-member-link team-task-owner"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              onOwnerSelect?.(owner.nodeId!);
                            }}
                          >
                            {owner.proposed}
                          </button>
                        </small>
                      ) : (
                        <small className="team-task-proposed">拟派：{owner.proposed}</small>
                      ))}
                  </span>
                  {depends.length > 0 && (
                    <span className="team-task-depends-inline">
                      前置：{depends.map((item) => item.title ?? item.id).join('、')}
                    </span>
                  )}
                  {task.blocker && (
                    <span className="team-task-blocker-inline">阻塞：{task.blocker}</span>
                  )}
                  {!task.blocker && task.wait && (
                    <span className="team-task-wait-inline">等待：{task.wait}</span>
                  )}
                </span>
                {focused && <span className="team-task-focus-mark">已定位</span>}
              </summary>
              <div className="team-task-details">
                <p>
                  <small>描述</small>
                  <span>{task.description}</span>
                </p>
                <p>
                  <small>创建者 / 来源</small>
                  <span>{origin}</span>
                </p>
                <p>
                  <small>工作范围</small>
                  <span>{task.target}</span>
                </p>
                <p>
                  <small>工作树</small>
                  <span>
                    {task.tree}
                    {tree ? (
                      <>
                        {' '}
                        <small>
                          {tree.branch ? '分支 ' + tree.branch : ''}
                          {tree.path ? ' · ' + tree.path : ''}
                          {tree.head ? ' · 基线 ' + tree.head : ''}
                        </small>
                      </>
                    ) : null}
                    {writer ? <small> · 写入者 {writer}</small> : null}
                  </span>
                </p>
                <p>
                  <small>修订</small>
                  <span>修订 {task.revision}</span>
                </p>
                <p>
                  <small>核验要求</small>
                  <span>{task.verification}</span>
                </p>
                <p>
                  <small>核验结果</small>
                  <span>{task.sha ? '已核验 · 提交 ' + task.sha : '尚未核验'}</span>
                </p>
                {basis && (
                  <p>
                    <small>依据</small>
                    <span>{basis}</span>
                  </p>
                )}
                {task.role && (
                  <p>
                    <small>角色资格</small>
                    <span>{task.role}</span>
                  </p>
                )}
                {task.assignee && (
                  <p>
                    <small>限定执行者</small>
                    <span>{task.assignee}</span>
                  </p>
                )}
                {task.progress && (
                  <p>
                    <small>进展</small>
                    <span>{task.progress}</span>
                  </p>
                )}
                {task.blocker && (
                  <p>
                    <small>阻塞原因</small>
                    <span>{task.blocker}</span>
                  </p>
                )}
                {task.wait && (
                  <p>
                    <small>等待原因</small>
                    <span>{task.wait}</span>
                  </p>
                )}
                {owner.nodeId && (
                  <div className="team-task-actions">
                    <button
                      type="button"
                      className="proj-btn"
                      onClick={() => onOwnerSelect?.(owner.nodeId!)}
                    >
                      在团队图中查看负责人
                    </button>
                  </div>
                )}
              </div>
            </details>
          );
        })}
      </div>
    </section>
  );
}

/** Current-generation message log with sender/recipient filters. Reading never claims messages. */
export function TeamMessages({
  team,
  board,
  preview,
}: {
  team?: TeamEntry;
  board?: TeamBoardView;
  preview: boolean;
}) {
  const all = teamMessages(team, { board });
  const senders = teamMessageAddresses(team, { board }, 'from');
  const recipients = teamMessageAddresses(team, { board }, 'to');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  useEffect(() => {
    if (from && !senders.some((item) => item.id === from)) setFrom('');
  }, [from, senders]);
  useEffect(() => {
    if (to && !recipients.some((item) => item.id === to)) setTo('');
  }, [to, recipients]);
  const filtered = filterTeamMessages(all, { from: from || undefined, to: to || undefined });
  return (
    <section className="team-messages" aria-label="消息">
      <header className="team-panel-head">
        <h3>消息</h3>
        <small>集中展示当前代次往来。查看消息不会触发领取，也不会改变成员状态。</small>
      </header>
      {!team ? (
        <p className="team-empty-note" role="status">
          {preview ? '计划预览没有消息记录；批准并生成团队后才能发送消息。' : '尚未生成团队。'}
        </p>
      ) : (
        <>
          <div className="team-message-filters" aria-label="消息筛选">
            <label>
              <span>发送者</span>
              <select
                aria-label="按发送者筛选"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              >
                <option value="">全部发送者</option>
                {senders.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>接收者</span>
              <select
                aria-label="按接收者筛选"
                value={to}
                onChange={(event) => setTo(event.target.value)}
              >
                <option value="">全部接收者</option>
                {recipients.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <small>
              {filtered.length} / {all.length} 条
            </small>
          </div>
          {all.length === 0 ? (
            <p className="team-empty-note" role="status">
              当前代次暂无消息。
            </p>
          ) : filtered.length === 0 ? (
            <p className="team-empty-note" role="status">
              没有符合筛选条件的消息。
            </p>
          ) : (
            <TeamMessageList messages={filtered} ariaLabel="消息" />
          )}
        </>
      )}
    </section>
  );
}

/**
 * Main-canvas team subgraph panel. Rendered as a sibling of the retained editor/snapshot canvas;
 * while open it hides the parent canvas but never overwrites draft, undo stack, dirty state,
 * parent selection or parent viewport.
 */
export default function TeamWorkspace(props: TeamWorkspaceProps) {
  const {
    active,
    owner,
    board,
    plan,
    team,
    model,
    preview,
    source,
    live,
    online,
    runStatus,
    state,
    hasRecord,
    annotation,
    crumbs,
    nodeTypes,
    memory,
    onExit,
    onChange,
    onOwnerSelect,
  } = props;
  const tab: TeamTab = state.tab ?? 'graph';
  const follow = state.follow !== false;
  const selection = resolveTeamSelection(board, state);
  const selected = selectedTeamNode(model, state.member);
  const selectedEdge = selectedTeamEdge(model, state.edgeKey);
  const selectedNodeId = selected?.id;
  const selectedEdgeIndex = selectedEdge?.index;
  const roundOptions = teamRoundOptions(board, props.parentFrame);
  const selectedSlotKey =
    !follow && state.pin?.slotId !== undefined
      ? state.pin.slotId
      : (selection.plan?.slot ?? '');
  const planOptions = (() => {
    const byRound = teamPlansForRound(board, selectedSlotKey);
    if (byRound.length) return byRound;
    return [...(board?.plans ?? [])].sort((a, b) => a.version - b.version);
  })();
  // Team generations are selectable across plan versions; choosing one also selects its plan.
  const teamOptions = [...(board?.teams ?? [])].sort((a, b) => a.generation - b.generation);
  const readOnlyView =
    source !== 'live' ||
    !live ||
    teamRunReadOnly(runStatus);
  const layerKey = [
    props.runId ?? 'no-run',
    board?.frame ?? props.frameId ?? '',
    owner,
    plan ? 'plan:' + plan.version : 'no-plan',
    team ? team.id : 'no-team',
  ].join('|');
  const previousLayer = useRef(layerKey);
  const previousFollow = useRef(follow);
  // Follow-mode switches preserve the reader's current viewport instead of forcing a new fit.
  if (previousLayer.current !== layerKey) {
    // Only an event-driven switch while already following carries the previous viewport. A manual
    // return from an old layer to "follow latest" must use the target layer's own view or fit.
    if (follow && previousFollow.current) {
      const previous = memory.get(previousLayer.current);
      if (previous?.viewport && !memory.get(layerKey)?.viewport)
        memory.set(layerKey, { viewport: previous.viewport });
    }
    previousLayer.current = layerKey;
  }
  previousFollow.current = follow;
  // Remember the selected node/edge per team layer. Returning to an earlier generation restores
  // its selection, and a preview member maps to the matching real member by plan position.
  const selectionByLayer = useRef(new Map<string, { member?: string; edgeKey?: string }>());
  const previousSelectionLayer = useRef(layerKey);
  useLayoutEffect(() => {
    const saved = selectionByLayer.current.get(layerKey);
    if (previousSelectionLayer.current !== layerKey) {
      const previous =
        selectionByLayer.current.get(previousSelectionLayer.current) ?? {
          member: state.member,
          edgeKey: state.edgeKey,
        };
      const next =
        saved ??
        (() => {
          let member = previous.member;
          let edgeKey = previous.edgeKey;
          if (member && !model.nodes.some((node) => node.id === member)) {
            const preview = /^preview:\d+:(\d+)$/.exec(member);
            member = preview ? model.members[Number(preview[1])]?.id : undefined;
          }
          if (member && !model.nodes.some((node) => node.id === member)) member = undefined;
          if (edgeKey && !model.edges.some((edge) => edge.key === edgeKey)) edgeKey = undefined;
          return { member, edgeKey };
        })();
      previousSelectionLayer.current = layerKey;
      if (next.member !== state.member || next.edgeKey !== state.edgeKey) {
        onChange({ member: next.member, edgeKey: next.edgeKey });
        return;
      }
      selectionByLayer.current.set(layerKey, next);
      return;
    }
    selectionByLayer.current.set(layerKey, { member: state.member, edgeKey: state.edgeKey });
  }, [layerKey, state.member, state.edgeKey]);
  const hasEmptyGraph = !model.members.length;
  const emptyGraphText = !hasRecord
    ? '尚未生成团队。运行工作流后，这里会显示本轮团队与任务依赖。'
    : !board
      ? live
        ? '正在规划：尚未生成团队记录。'
        : source === 'last'
          ? '上次运行中没有找到该编排器的团队记录。'
          : '没有找到该编排器的团队记录。'
      : !plan && !team
        ? live
          ? '正在规划：编排器正在生成团队计划。'
          : '尚未生成团队。'
        : !model.members.length
          ? '当前记录中没有团队成员。'
          : '';
  const updateParts: string[] = [];
  if (!follow && selection.hasUpdate) {
    if (
      selection.latest.planVersion !== undefined &&
      selection.latest.planVersion !== selection.planVersion
    )
      updateParts.push('计划 v' + selection.latest.planVersion);
    if (
      selection.latest.teamId !== selection.teamId &&
      selection.latest.generation !== undefined
    )
      updateParts.push('第 ' + selection.latest.generation + ' 代团队');
  }
  const tabs = TEAM_TABS;
  function selectOwner(nodeId: string) {
    onChange({ tab: 'graph', member: nodeId, edgeKey: undefined });
    onOwnerSelect?.(nodeId);
  }
  function locateTask(taskId: string) {
    onChange({
      tab: 'tasks',
      taskFocus: {
        id: taskId,
        at: Math.max(Date.now(), (state.taskFocus?.at ?? 0) + 1),
      },
    });
    props.onTaskLocate?.(taskId);
  }
  function selectNode(id?: string) {
    onChange({ member: id, edgeKey: undefined });
  }
  function selectEdge(index?: number) {
    if (index === undefined) {
      onChange({ edgeKey: undefined });
      return;
    }
    const edge = model.edges[index];
    onChange({ edgeKey: edge?.key, member: undefined });
  }
  function changePin(pin: NonNullable<TeamViewState['pin']>) {
    onChange({ follow: false, pin });
  }
  return (
    <section className="team-workspace" hidden={!active} aria-label="团队视图">
      <header className="team-bar">
        <nav className="team-breadcrumb" aria-label="团队路径">
          {crumbs.map((crumb, index) => (
            <span key={crumb.key}>
              {index > 0 && <span aria-hidden="true"> / </span>}
              {crumb.current ? (
                <span aria-current="page" title={crumb.label}>
                  {crumb.label}
                </span>
              ) : (
                <button type="button" title={crumb.label} onClick={() => onExit(crumb)}>
                  {crumb.label}
                </button>
              )}
            </span>
          ))}
        </nav>
        <div className="team-selectors">
          {roundOptions.length > 1 && (
            <label className="team-select">
              <span>轮次</span>
              <select
                aria-label="轮次"
                value={selectedSlotKey}
                onChange={(event) => changePin({ slotId: event.target.value })}
              >
                {roundOptions.map((option) => (
                  <option key={option.slotId ?? ''} value={option.slotId ?? ''}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="team-select">
            <span>计划版本</span>
            <select
              aria-label="计划版本"
              value={selection.plan?.version ?? ''}
              disabled={!planOptions.length}
              onChange={(event) => {
                const version = Number(event.target.value);
                if (!Number.isFinite(version)) return;
                const chosen = board?.plans.find((entry) => entry.version === version);
                changePin({
                  ...(chosen?.slot !== undefined ? { slotId: chosen.slot } : {}),
                  planVersion: version,
                });
              }}
            >
              {!planOptions.length && <option value="">尚未生成计划</option>}
              {planOptions.map((entry) => (
                <option key={entry.version} value={entry.version}>
                  计划 v{entry.version} · {planDecisionLabel(entry)}
                </option>
              ))}
            </select>
          </label>
          <label className="team-select">
            <span>团队代次</span>
            <select
              aria-label="团队代次"
              value={selection.team?.id ?? ''}
              disabled={!teamOptions.length}
              onChange={(event) => {
                const id = event.target.value;
                const chosen = board?.teams.find((entry) => entry.id === id);
                if (!chosen) return;
                const chosenPlan = board?.plans.find((entry) => entry.version === chosen.version);
                changePin({
                  ...(chosenPlan?.slot !== undefined ? { slotId: chosenPlan.slot } : {}),
                  planVersion: chosen.version,
                  teamId: chosen.id,
                });
              }}
            >
              {!teamOptions.length && (
                <option value="">{preview ? '计划预览（尚未生成团队）' : '尚未生成团队'}</option>
              )}
              {teamOptions.length > 0 && !selection.team && (
                <option value="">{preview ? '计划预览（尚未生成团队）' : '尚未生成团队'}</option>
              )}
              {teamOptions.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  第 {entry.generation} 代 · 计划 v{entry.version} · {teamStatusLabel(entry.status)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="proj-btn team-follow"
            aria-pressed={follow}
            title="跟随最新计划与团队；手动查看旧版本时不会自动跳转"
            onClick={() => {
              if (follow) return;
              onChange({ follow: true, pin: undefined });
            }}
          >
            跟随最新
          </button>
          {updateParts.length > 0 && (
            <span
              className="team-update-notice"
              role="status"
            >
              有更新：{updateParts.join(' / ')}（点击“跟随最新”查看）
            </span>
          )}
        </div>
        <div className="team-summary-line">
          <span className="team-summary">
            {plan
              ? `第 ${roundOptions.find((option) => (option.slotId ?? '') === (plan.slot ?? ''))?.round ?? '—'} 轮 · 计划 v${plan.version}`
              : '尚未生成计划'}
            {team ? ` · 第 ${team.generation} 代 · ${teamStatusLabel(team.status)}` : preview ? ' · 计划预览' : ''}
          </span>
          {preview && <span className="team-badge is-preview">计划预览</span>}
          {annotation && <span className="team-badge is-readonly">{annotation}</span>}
          {readOnlyView && <span className="team-badge is-readonly">只读记录</span>}
          {source === 'live' && !online && (
            <span className="team-badge is-offline">实时连接已断开</span>
          )}
        </div>
        <div className="team-tabs" role="tablist" aria-label="团队视图页签">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={'team-tab-' + item.id}
              aria-controls={'team-panel-' + item.id}
              aria-selected={tab === item.id}
              className={'team-tab' + (tab === item.id ? ' is-active' : '')}
              onClick={() => onChange({ tab: item.id })}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>
      <div className="team-body">
        <div
          className="team-graph"
          role="tabpanel"
          aria-label="团队图"
          id="team-panel-graph"
          aria-labelledby="team-tab-graph"
          hidden={tab !== 'graph'}
        >
          <Canvas
            key={layerKey}
            graph={model.graph}
            layout={model.layout}
            types={nodeTypes}
            readOnly
            visible={active && tab === 'graph'}
            selected={selectedNodeId}
            edge={selectedEdgeIndex}
            onSelect={selectNode}
            onEdge={selectEdge}
            statusByNode={model.overlays}
            memory={memory}
            layer={layerKey}
          />
          {hasEmptyGraph && emptyGraphText && (
            <p className="team-graph-empty" role="status">
              {emptyGraphText}
            </p>
          )}
        </div>
        <div
          className="team-panel team-task-panel"
          role="tabpanel"
          aria-label="任务清单"
          id="team-panel-tasks"
          aria-labelledby="team-tab-tasks"
          hidden={tab !== 'tasks'}
        >
          <TeamTaskList
            key={layerKey}
            tasks={model.tasks}
            board={board}
            plan={plan}
            team={team}
            preview={preview}
            taskFocus={state.taskFocus}
            onOwnerSelect={selectOwner}
          />
        </div>
        <div
          className="team-panel team-message-panel"
          role="tabpanel"
          aria-label="消息"
          id="team-panel-messages"
          aria-labelledby="team-tab-messages"
          hidden={tab !== 'messages'}
        >
          <TeamMessages team={team} board={board} preview={preview} />
        </div>
      </div>
    </section>
  );
}

/** Exposed for side-card / test callers that need the resolved team name without extra props. */
export function teamGraphMemberLabel(model: TeamGraphModel, nodeId: string | undefined): string | undefined {
  return nodeId ? model.nodes.find((node) => node.id === nodeId)?.name : undefined;
}
