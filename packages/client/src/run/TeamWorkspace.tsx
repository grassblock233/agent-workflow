import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TeamBoardView, TeamTaskView } from '@weave/contracts';
import {
  ArrowRightIcon,
  ChevronRightIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader } from '@/components/ui/empty';
import {
  Item,
  ItemContent,
  ItemGroup,
} from '@/components/ui/item';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { NodeCatalog } from '../api/index';
import Canvas from '../workflow/Canvas';
import NodeStatusBadge from '../workflow/NodeStatusBadge';
import type { CanvasMemory } from '../workflow/viewport';
import { TeamText } from './CollapsibleText';
import { TeamBadge, TeamTaskStatusBadge } from './TeamBadges';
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

function TaskField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="team-field grid grid-cols-[6em_minmax(0,1fr)] gap-2">
      <small className="text-muted-foreground">{label}</small>
      <div className="min-w-0 wrap-anywhere">{children}</div>
    </div>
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
      <section className="team-task-list flex min-w-0 flex-col gap-2" aria-label="任务">
        <header className="team-panel-head flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <h3 className="m-0 text-sm font-semibold">共享任务板</h3>
        </header>
        <Empty className="team-empty-note flex-none border border-dashed px-3 py-2.5 text-xs" role="status">
          <EmptyHeader>
            <EmptyDescription>
              {preview ? '计划尚未包含任务。' : team ? '当前代次暂无任务。' : '尚未生成团队。'}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </section>
    );
  }
  return (
    <section className="team-task-list flex min-w-0 flex-col gap-2" aria-label="任务">
      <header className="team-panel-head flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h3 className="m-0 text-sm font-semibold">共享任务板</h3>
        <Badge variant="secondary" className="team-task-count ms-auto font-normal">
          {tasks.length} 项
        </Badge>
      </header>
      <ItemGroup className="team-task-items flex min-w-0 flex-col gap-2">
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
            <Item
              key={task.id}
              className={cn(
                'team-task-item flex w-full flex-col items-stretch gap-0 rounded-lg border bg-card p-0',
                focused && 'is-focused border-primary ring-2 ring-primary/15',
              )}
              data-task-id={task.id}
              data-task-state={status.state}
            >
              <div className="team-task-summary flex min-w-0 flex-col gap-1.5 px-3 py-2.5">
                <Button
                  type="button"
                  variant="ghost"
                  ref={(element) => {
                    if (element) refs.current.set(task.id, element);
                    else refs.current.delete(task.id);
                  }}
                  className="team-task-heading h-auto w-full flex-wrap justify-start gap-x-2 gap-y-1 whitespace-normal p-0 text-left hover:bg-transparent"
                  aria-expanded={openNow}
                  onClick={() =>
                    setOpen((previous) => {
                      const next = new Set(previous);
                      if (next.has(task.id)) next.delete(task.id);
                      else next.add(task.id);
                      return next;
                    })
                  }
                >
                  <span className="team-task-title min-w-0 font-semibold wrap-anywhere">{task.title}</span>
                  <TeamTaskStatusBadge status={status} />
                  <code className="team-task-id min-w-0 text-[11px] text-muted-foreground wrap-anywhere">
                    {task.id}
                  </code>
                  <ChevronRightIcon
                    className={cn(
                      'ms-auto size-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none',
                      openNow && 'rotate-90',
                    )}
                    aria-hidden="true"
                  />
                </Button>
                <span className="team-task-meta flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground/80">
                  <span className="team-task-owner-line inline-flex flex-wrap items-center gap-1">
                    负责人：
                    {owner.nodeId && !preview ? (
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="team-member-link team-task-owner h-auto gap-0 p-0 font-normal"
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onOwnerSelect?.(owner.nodeId!);
                        }}
                      >
                        {owner.name}
                      </Button>
                    ) : (
                      <span className="team-task-owner is-pending">{owner.name}</span>
                    )}
                    {owner.proposed &&
                      (preview && owner.nodeId ? (
                        <small className="team-task-proposed text-[11px] text-muted-foreground">
                          拟派：
                          <Button
                            type="button"
                            variant="link"
                            size="xs"
                            className="team-member-link team-task-owner h-auto gap-0 p-0 font-normal"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              onOwnerSelect?.(owner.nodeId!);
                            }}
                          >
                            {owner.proposed}
                          </Button>
                        </small>
                      ) : (
                        <small className="team-task-proposed text-[11px] text-muted-foreground">
                          拟派：{owner.proposed}
                        </small>
                      ))}
                  </span>
                  {depends.length > 0 && (
                    <span className="team-task-depends-inline">
                      前置：{depends.map((item) => item.title ?? item.id).join('、')}
                    </span>
                  )}
                </span>
                {focused && (
                  <Badge variant="info" className="team-task-focus-mark w-fit font-normal">
                    已定位
                  </Badge>
                )}
              </div>
              <div
                className={cn(
                  'team-task-fold grid transition-[grid-template-rows] duration-200 motion-reduce:transition-none motion-reduce:duration-0',
                  openNow ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
                )}
                inert={!openNow}
              >
                <div className="min-h-0 overflow-hidden">
                  <div className="team-task-details flex flex-col gap-1.5 border-t px-3 pt-1.5 pb-3 text-xs">
                    <TaskField label="描述"><TeamText>{task.description}</TeamText></TaskField>
                    <TaskField label="工作范围"><TeamText>{task.target}</TeamText></TaskField>
                    <TaskField label="工作树">
                      <span>
                        {task.tree}
                        {tree ? (
                          <>
                            {' '}
                            <small className="text-[11.5px] text-muted-foreground">
                              {tree.branch ? '分支 ' + tree.branch : ''}
                              {tree.path ? ' · ' + tree.path : ''}
                              {tree.head ? ' · 基线 ' + tree.head : ''}
                            </small>
                          </>
                        ) : null}
                        {writer ? (
                          <small className="text-[11.5px] text-muted-foreground"> · 写入者 {writer}</small>
                        ) : null}
                      </span>
                    </TaskField>
                    <TaskField label="核验要求"><TeamText>{task.verification}</TeamText></TaskField>
                    <TaskField label="核验结果">
                      <span>{task.sha ? '已核验 · 提交 ' + task.sha : '尚未核验'}</span>
                    </TaskField>
                    {basis && <TaskField label="依据"><span>{basis}</span></TaskField>}
                    {task.role && <TaskField label="角色资格"><span>{task.role}</span></TaskField>}
                    {task.assignee && <TaskField label="限定执行者"><span>{task.assignee}</span></TaskField>}
                    {task.progress && <TaskField label="进展"><TeamText>{task.progress}</TeamText></TaskField>}
                    {task.blocker && <TaskField label="阻塞原因"><TeamText>{task.blocker}</TeamText></TaskField>}
                    {task.wait && <TaskField label="等待原因"><TeamText>{task.wait}</TeamText></TaskField>}
                  </div>
                </div>
              </div>
            </Item>
          );
        })}
      </ItemGroup>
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
  const senderItems = [
    { value: null as string | null, label: '全部发送者' },
    ...senders.map((item) => ({ value: item.id as string | null, label: item.label })),
  ];
  const recipientItems = [
    { value: null as string | null, label: '全部接收者' },
    ...recipients.map((item) => ({ value: item.id as string | null, label: item.label })),
  ];
  return (
    <section className="team-messages flex min-h-0 min-w-0 flex-1 flex-col gap-3" aria-label="消息">
      {!team ? (
        <Empty className="team-empty-note flex-none border border-dashed px-3 py-2.5 text-xs" role="status">
          <EmptyHeader>
            <EmptyDescription>
              {preview ? '计划预览没有消息记录。' : '尚未生成团队。'}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div
            className="team-message-filters flex flex-none flex-wrap items-center gap-2 border-b pb-3 text-muted-foreground"
            role="group"
            aria-label="消息筛选"
          >
            <Select
              items={senderItems}
              value={from || null}
              onValueChange={(value) => setFrom(typeof value === 'string' ? value : '')}
            >
              <SelectTrigger aria-label="按发送者筛选" size="sm" className="min-w-0 flex-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {senderItems.map((item, index) => (
                    <SelectItem key={item.value ?? `all-${index}`} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <ArrowRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <Select
              items={recipientItems}
              value={to || null}
              onValueChange={(value) => setTo(typeof value === 'string' ? value : '')}
            >
              <SelectTrigger aria-label="按接收者筛选" size="sm" className="min-w-0 flex-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {recipientItems.map((item, index) => (
                    <SelectItem key={item.value ?? `all-${index}`} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <small role="status" className="whitespace-nowrap text-[11.5px] tabular-nums">
              {filtered.length} / {all.length} 条
            </small>
          </div>
          {all.length === 0 ? (
            <Empty className="team-empty-note flex-none border border-dashed px-3 py-2.5 text-xs" role="status">
              <EmptyHeader>
                <EmptyDescription>当前代次暂无消息。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : filtered.length === 0 ? (
            <Empty className="team-empty-note flex-none border border-dashed px-3 py-2.5 text-xs" role="status">
              <EmptyHeader>
                <EmptyDescription>没有符合筛选条件的消息。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="relative min-h-0 flex-1">
              <TeamMessageList key={`${from}|${to}`} messages={filtered} ariaLabel="消息" />
            </div>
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
  const roundItems = roundOptions.map((option) => ({
    value: option.slotId || '__none__',
    label: option.label,
  }));
  const roundValue = selectedSlotKey || '__none__';
  const teamItems: { value: string; label: string }[] = [
    ...(!selection.team
      ? [{ value: '__none__', label: preview ? '计划预览（尚未生成团队）' : '尚未生成团队' }]
      : []),
    ...(selection.team && !selection.latest.teamId
      ? [{ value: '__latest__', label: '最新计划预览' }]
      : []),
    ...teamOptions.map((entry) => ({
      value: entry.id,
      label: `第 ${entry.generation} 代 · ${teamStatusLabel(entry.status)}`,
    })),
  ];
  if (!board && !runId) return <p className="text-xs text-muted-foreground">{emptyGraphText}</p>;
  return (
    <section className="team-details flex min-w-0 flex-col gap-3" aria-label="团队成员">
      <div className="team-selectors flex flex-col gap-2">
        {roundOptions.length > 1 && (
          <div className="team-select grid grid-cols-[5em_minmax(0,1fr)] items-center gap-2 text-xs text-muted-foreground">
            <span>轮次</span>
            <Select
              items={roundItems}
              value={roundValue}
              onValueChange={(value) => {
                if (value == null) return;
                changePin({ slotId: String(value) === '__none__' ? '' : String(value) });
              }}
            >
              <SelectTrigger aria-label="轮次" size="sm" className="w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {roundItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="team-select grid grid-cols-[5em_minmax(0,1fr)] items-center gap-2 text-xs text-muted-foreground">
          <span>团队代次</span>
          <Select
            items={teamItems}
            value={selection.team?.id ?? '__none__'}
            disabled={!teamOptions.length}
            onValueChange={(value) => {
              if (value == null) return;
              const id = String(value);
              if (id === '__none__' || id === '__latest__') {
                onChange({ follow: true, pin: undefined, taskFocus: undefined });
                return;
              }
              const chosen = board?.teams.find((entry) => entry.id === id);
              if (!chosen) return;
              const chosenPlan = board?.plans.find((entry) => entry.version === chosen.version);
              changePin({
                ...(chosenPlan?.slot !== undefined ? { slotId: chosenPlan.slot } : {}),
                teamId: chosen.id,
              });
            }}
          >
            <SelectTrigger aria-label="团队代次" size="sm" className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {teamItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        {updateParts.length > 0 && (
          <TeamBadge tone="update" className="w-fit">
            <span role="status">有更新：{updateParts.join(' / ')}</span>
          </TeamBadge>
        )}
      </div>
      <div className="team-summary-line flex w-full flex-wrap items-center gap-1.5 text-xs text-muted-foreground empty:hidden">
        {preview && <TeamBadge tone="preview">计划预览</TeamBadge>}
        {annotation && <TeamBadge tone="readonly">{annotation}</TeamBadge>}
        {readOnlyView && <TeamBadge tone="readonly">只读记录</TeamBadge>}
        {source === 'live' && !online && <TeamBadge tone="offline">实时连接已断开</TeamBadge>}
      </div>
      <div className="team-roster flex flex-col gap-1">
        {model.nodes.map((node) => (
          <Button
            type="button"
            key={node.id}
            variant="outline"
            aria-pressed={state.member === node.id}
            onClick={() => context.onOwnerSelect?.(node.id)}
            className="h-auto w-full flex-wrap justify-start gap-x-2 gap-y-1 whitespace-normal px-2.5 py-2 text-left wrap-anywhere aria-pressed:border-primary aria-pressed:bg-primary/10"
          >
            <strong className="min-w-0 font-semibold wrap-anywhere">{node.name}</strong>
            <small className="text-xs font-normal text-muted-foreground">
              {node.kind === 'orchestrator' ? '编排器' : node.template || 'Agent'}
            </small>
            <span className="ms-auto">
              {node.overlay ? (
                <NodeStatusBadge overlay={node.overlay} showRound={false} />
              ) : (
                <TeamBadge>{node.preview ? '拟派' : '待执行'}</TeamBadge>
              )}
            </span>
          </Button>
        ))}
      </div>
      {hasEmptyGraph && (
        <p className="text-xs text-muted-foreground" role="status">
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
    <section
      className="team-workspace relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      hidden={!active}
      aria-label="团队视图"
    >
      <nav
        className="canvas-bar run-breadcrumb team-breadcrumb flex flex-none items-center gap-1 overflow-auto px-3 py-2 text-xs"
        aria-label="团队路径"
      >
        {crumbs.map((crumb, index) => (
          <span key={crumb.key} className="inline-flex min-w-0 items-center gap-1">
            {index > 0 && <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title={crumb.label}
              aria-current={crumb.current ? 'page' : undefined}
              className="h-auto min-w-0 max-w-[18em] justify-start rounded-[7px] border border-border bg-card px-2.5 py-1 text-xs font-normal shadow-sm hover:bg-muted hover:text-foreground aria-[current=page]:border-transparent aria-[current=page]:bg-primary/10 aria-[current=page]:font-semibold aria-[current=page]:text-primary"
              onClick={() => onExit(crumb)}
            >
              <span className="min-w-0 truncate">{crumb.label}</span>
            </Button>
          </span>
        ))}
      </nav>
      <div className="team-graph relative flex min-h-0 min-w-0 flex-1 [&>.board]:min-h-0 [&>.board]:min-w-0 [&>.board]:flex-1" aria-label="团队图">
        <Canvas
          key={layerKey}
          graph={model.graph}
          layout={model.layout}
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
