import Select from '../primitives/Select';
import NodeStatusBadge from '../workflow/NodeStatusBadge';
import { TeamText } from './CollapsibleText';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TeamBoardView, TeamTaskView } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import Canvas from '../workflow/Canvas';
import type { CanvasMemory } from '../workflow/viewport';
import Icon from '../primitives/Icon';
import { TeamMessageList, type TeamSideContext } from './TeamInspector';
import {
  filterTeamMessages,
  resolveTeamSelection,
  selectedTeamEdge,
  selectedTeamNode,
  teamMessageAddresses,
  teamMessages,
  teamRoundOptions,
  teamRunReadOnly,
  teamStatusLabel,
  teamTaskBasis,
  teamTaskDepends,
  teamTaskOwner,
  teamTaskStatus,
  teamTaskTree,
  teamTreeWriterLabel,
  type TeamGraphModel,
  type TeamPlan,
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
  runId?: string;
  frameId?: string;
  owner: string;
  board?: TeamBoardView;
  plan?: TeamPlan;
  team?: TeamEntry;
  model: TeamGraphModel;
  state: TeamViewState;
  crumbs: TeamCrumb[];
  nodeTypes: NodeCatalog;
  memory: Map<string, CanvasMemory>;
  onExit: (crumb: TeamCrumb) => void;
  onChange: (patch: Partial<TeamViewState>) => void;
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
  const [open, setOpen] = useState<Set<string>>(() => new Set(taskFocus ? [taskFocus.id] : []));
  const refs = useRef(new Map<string, HTMLButtonElement>());
  useLayoutEffect(() => {
    if (!taskFocus) return;
    setOpen((previous) => new Set(previous).add(taskFocus.id));
    const button = refs.current.get(taskFocus.id);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'start' });
  }, [taskFocus]);
  if (!tasks.length) {
    return (
      <section className="team-task-list" aria-label="任务">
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
    <section className="team-task-list" aria-label="任务">
      <header className="team-panel-head">
        <h3>共享任务板</h3>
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
          const focused = taskFocus?.id === task.id;
          const openNow = open.has(task.id);
          return (
            <article
              key={task.id}
              className={'team-task-item' + (focused ? ' is-focused' : '')}
              data-task-id={task.id}
              data-task-state={status.state}
            >
              <div className="team-task-summary">
                <button
                  type="button"
                  className="team-task-heading"
                  aria-expanded={openNow}
                  ref={(element) => {
                    if (element) refs.current.set(task.id, element);
                    else refs.current.delete(task.id);
                  }}
                  onClick={() =>
                    setOpen((previous) => {
                      const next = new Set(previous);
                      if (next.has(task.id)) next.delete(task.id);
                      else next.add(task.id);
                      return next;
                    })
                  }
                >
                  <span className="team-task-title">{task.title}</span>
                  <TaskStatusBadge status={status} />
                  <code className="team-task-id">{task.id}</code>
                  <Icon name="chevron-right" size={14} />
                </button>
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
                </span>
                {focused && <span className="team-task-focus-mark">已定位</span>}
              </div>
              <div className="team-task-fold" inert={!openNow}>
                <div>
                  <div className="team-task-details">
                    <div className="team-field">
                      <small>描述</small>
                      <TeamText>{task.description}</TeamText>
                    </div>
                    <div className="team-field">
                      <small>工作范围</small>
                      <TeamText>{task.target}</TeamText>
                    </div>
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
                    <div className="team-field">
                      <small>核验要求</small>
                      <TeamText>{task.verification}</TeamText>
                    </div>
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
                      <div className="team-field">
                        <small>进展</small>
                        <TeamText>{task.progress}</TeamText>
                      </div>
                    )}
                    {task.blocker && (
                      <div className="team-field">
                        <small>阻塞原因</small>
                        <TeamText>{task.blocker}</TeamText>
                      </div>
                    )}
                    {task.wait && (
                      <div className="team-field">
                        <small>等待原因</small>
                        <TeamText>{task.wait}</TeamText>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </article>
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
      {!team ? (
        <p className="team-empty-note" role="status">
          {preview ? '计划预览没有消息记录。' : '尚未生成团队。'}
        </p>
      ) : (
        <>
          <div className="team-message-filters" role="group" aria-label="消息筛选">
            <Select aria-label="按发送者筛选" value={from} onChange={event => setFrom(event.target.value)}>
              <option value="">全部发送者</option>
              {senders.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </Select>
            <Icon name="arrow-right" size={14} />
            <Select aria-label="按接收者筛选" value={to} onChange={event => setTo(event.target.value)}>
              <option value="">全部接收者</option>
              {recipients.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </Select>
            <small role="status">{filtered.length} / {all.length} 条</small>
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

export function TeamDetails({
  context,
  state,
  annotation,
  onChange,
}: {
  context: TeamSideContext;
  state: TeamViewState;
  annotation?: string;
  onChange: (patch: Partial<TeamViewState>) => void;
}) {
  const { board, plan, team, model, preview, source, live, online, runStatus, runId } = context;
  const follow = state.follow !== false;
  const selection = resolveTeamSelection(board, state);
  const roundOptions = teamRoundOptions(board, context.parentFrame);
  const selectedSlotKey =
    !follow && state.pin?.slotId !== undefined ? state.pin.slotId : (selection.plan?.slot ?? '');
  // Team generations are selectable across plan versions; choosing one also selects its plan.
  const teamOptions = [...(board?.teams ?? [])].sort((a, b) => a.generation - b.generation);
  const readOnlyView = source !== 'live' || !live || teamRunReadOnly(runStatus);
  const hasEmptyGraph = !model.members.length;
  const emptyGraphText = !runId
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
    if (selection.latest.planVersion !== undefined && selection.latest.planVersion !== selection.planVersion)
      updateParts.push('新计划');
    if (selection.latest.teamId !== selection.teamId && selection.latest.generation !== undefined)
      updateParts.push('第 ' + selection.latest.generation + ' 代团队');
  }
  function changePin(pin: NonNullable<TeamViewState['pin']>) {
    const latest = pin.teamId
      ? pin.teamId === selection.latest.teamId
      : pin.slotId === selection.latest.slotId;
    onChange({ follow: latest, pin: latest ? undefined : pin, taskFocus: undefined });
  }
  if (!board && !runId) return <p className="run-hint">{emptyGraphText}</p>;
  return (
    <section className="team-details" aria-label="团队成员">
      <div className="team-selectors">
        {roundOptions.length > 1 && (
          <label className="team-select">
            <span>轮次</span>
            <Select
              aria-label="轮次"
              value={selectedSlotKey}
              onChange={(event) => changePin({ slotId: event.target.value })}
            >
              {roundOptions.map((option) => (
                <option key={option.slotId ?? ''} value={option.slotId ?? ''}>
                  {option.label}
                </option>
              ))}
            </Select>
          </label>
        )}
        <label className="team-select">
          <span>团队代次</span>
          <Select
            aria-label="团队代次"
            value={selection.team?.id ?? ''}
            disabled={!teamOptions.length}
            onChange={(event) => {
              const id = event.target.value;
              if (!id) return onChange({ follow: true, pin: undefined, taskFocus: undefined });
              const chosen = board?.teams.find((entry) => entry.id === id);
              if (!chosen) return;
              const chosenPlan = board?.plans.find((entry) => entry.version === chosen.version);
              changePin({
                ...(chosenPlan?.slot !== undefined ? { slotId: chosenPlan.slot } : {}),
                teamId: chosen.id,
              });
            }}
          >
            {!selection.team && (
              <option value="">{preview ? '计划预览（尚未生成团队）' : '尚未生成团队'}</option>
            )}
            {selection.team && !selection.latest.teamId && <option value="">最新计划预览</option>}
            {teamOptions.map((entry) => (
              <option key={entry.id} value={entry.id}>
                第 {entry.generation} 代 · {teamStatusLabel(entry.status)}
              </option>
            ))}
          </Select>
        </label>
        {updateParts.length > 0 && (
          <span className="team-update-notice" role="status">
            有更新：{updateParts.join(' / ')}
          </span>
        )}
      </div>
      <div className="team-summary-line">
        {preview && <span className="team-badge is-preview">计划预览</span>}
        {annotation && <span className="team-badge is-readonly">{annotation}</span>}
        {readOnlyView && <span className="team-badge is-readonly">只读记录</span>}
        {source === 'live' && !online && <span className="team-badge is-offline">实时连接已断开</span>}
      </div>
      <div className="team-roster">
        {model.nodes.map((node) => (
          <button
            type="button"
            key={node.id}
            aria-pressed={state.member === node.id}
            onClick={() => context.onOwnerSelect?.(node.id)}
          >
            <strong>{node.name}</strong>
            <small>{node.kind === 'orchestrator' ? '编排器' : node.template || 'Agent'}</small>
            {node.overlay ? (
              <NodeStatusBadge overlay={node.overlay} showRound={false} />
            ) : (
              <span className="team-badge">{node.preview ? '拟派' : '待执行'}</span>
            )}
          </button>
        ))}
      </div>
      {hasEmptyGraph && (
        <p className="run-hint" role="status">
          {emptyGraphText}
        </p>
      )}
    </section>
  );
}

/** Keep the read-only canvas mounted independently of the parent editor and the card tabs. */
export default function TeamWorkspace(props: TeamWorkspaceProps) {
  const { active, owner, board, plan, team, model, state, crumbs, nodeTypes, memory, onExit, onChange } =
    props;
  const follow = state.follow !== false;
  const selected = selectedTeamNode(model, state.member);
  const selectedEdge = selectedTeamEdge(model, state.edgeKey);
  const selectedNodeId = selected?.id;
  const selectedEdgeIndex = selectedEdge?.index;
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
      const previous = selectionByLayer.current.get(previousSelectionLayer.current) ?? {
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
  function selectNode(id?: string) {
    onChange({ member: id, edgeKey: undefined, ...(id && { tab: 'run' }) });
  }
  function selectEdge(index?: number) {
    if (index === undefined) {
      onChange({ edgeKey: undefined });
      return;
    }
    const edge = model.edges[index];
    onChange({ edgeKey: edge?.key, member: undefined, tab: 'run' });
  }
  return (
    <section className="team-workspace" hidden={!active} aria-label="团队视图">
      <nav className="canvas-bar run-breadcrumb team-breadcrumb" aria-label="团队路径">
        {crumbs.map((crumb, index) => (
          <span key={crumb.key}>
            {index > 0 && <Icon name="chevron-right" size={11} />}
            <button
              type="button"
              title={crumb.label}
              aria-current={crumb.current ? 'page' : undefined}
              onClick={() => onExit(crumb)}
            >
              {crumb.label}
            </button>
          </span>
        ))}
      </nav>
      <div className="team-graph" aria-label="团队图">
        <Canvas
          key={layerKey}
          graph={model.graph}
          layout={model.layout}
          fitPaddingX={model.fitPaddingX}
          types={nodeTypes}
          readOnly
          dependenciesOnly
          visible={active}
          selected={selectedNodeId}
          edge={selectedEdgeIndex}
          onSelect={selectNode}
          onEdge={selectEdge}
          statusByNode={model.overlays}
          memory={memory}
          layer={layerKey}
        />
      </div>
    </section>
  );
}
