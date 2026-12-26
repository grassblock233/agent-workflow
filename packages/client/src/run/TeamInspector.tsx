import type { PublicFrame, TeamBoardView } from '@weave/contracts';
import {
  ArrowRightIcon,
  BellIcon,
  BotIcon,
  CircleCheckIcon,
  ClockIcon,
  ListTodoIcon,
  NetworkIcon,
  ServerIcon,
  UserRoundIcon,
  ZapIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Message, MessageAvatar, MessageContent, MessageFooter, MessageHeader } from '@/components/ui/message';
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { TeamText } from './CollapsibleText';
import { TeamBadge, TeamTaskStatusBadge } from './TeamBadges';
import { NodeRunPanel, RunEmptyState, RunNotice } from './RunInspector';
import type { RunSnapshot } from './types';
import { useRunTrace } from './useRunTrace';
import type { FragmentStore } from '../conversation/discussionRows';
import {
  memberTraceTarget,
  orchestratorTraceTarget,
  teamProcessMessages,
  selectTeamTraceEntries,
  teamSpeakerNames,
  teamRunReadOnly,
  teamTaskStatus,
  type TeamDependencyEdge,
  type TeamGraphModel,
  type TeamNodeModel,
  type TeamPlan,
  type TeamSource,
  type TeamTaskPair,
  type TeamEntry,
  type TeamMessageView,
} from './teamLogic';

export type TeamSideContext = {
  projectId: string;
  runId?: string;
  view?: RunSnapshot;
  /** Parent frame that contains the orchestrator node. */
  parentFrame?: PublicFrame;
  frameId?: string;
  board?: TeamBoardView;
  plan?: TeamPlan;
  team?: TeamEntry;
  model: TeamGraphModel;
  owner: string;
  preview: boolean;
  source: TeamSource;
  live: boolean;
  online: boolean;
  runStatus?: string;
  refreshKey: number;
  /** Local live fragments for the selected call; history and snapshots have none. */
  fragments?: FragmentStore;
  onTaskLocate?: (taskId: string) => void;
  onOwnerSelect?: (nodeId: string) => void;
};

const partyIcon = {
  orchestrator: NetworkIcon,
  member: BotIcon,
  user: UserRoundIcon,
  host: ServerIcon,
  unknown: UserRoundIcon,
} as const;

/**
 * Read-only team message log built on the chat primitives: one scrollable thread, one Message
 * row per routed message with its stable message id. The list never claims or acknowledges
 * messages, and opening it starts at the beginning of the generation record.
 */
export function TeamMessageList({
  messages,
  ariaLabel = '团队消息',
}: {
  messages: readonly TeamMessageView[];
  ariaLabel?: string;
}) {
  return (
    <MessageScrollerProvider autoScroll={false} defaultScrollPosition="start">
      <MessageScroller>
        <MessageScrollerViewport aria-label={ariaLabel} className="px-0.5" tabIndex={0}>
          <MessageScrollerContent className="gap-0" aria-label={ariaLabel}>
            {messages.map((entry) => {
              const { message, from, to } = entry;
              const FromIcon = partyIcon[from.kind] ?? UserRoundIcon;
              return (
                <MessageScrollerItem
                  key={message.id}
                  messageId={message.id}
                  scrollAnchor={false}
                  className="team-message flex flex-col gap-2 border-b border-border/70 py-3.5 last:border-b-0"
                  data-from={message.from}
                  data-to={message.to}
                  data-delivery={entry.delivery}
                >
                  <Message align="start" className="min-w-0">
                    <MessageAvatar className="size-7 self-start rounded-xl bg-transparent">
                      <span
                        className="team-message-avatar flex size-7 items-center justify-center rounded-xl bg-muted text-muted-foreground"
                        data-party={from.kind}
                      >
                        <FromIcon className="size-3.5" aria-hidden="true" />
                      </span>
                    </MessageAvatar>
                    <MessageContent className="min-w-0 gap-1.5">
                      <MessageHeader className="team-message-head team-message-route flex max-w-full flex-wrap items-center gap-2 px-0 text-xs text-muted-foreground">
                        <strong className="min-w-0 text-sm font-semibold text-foreground wrap-anywhere">
                          {from.label}
                        </strong>
                        <ArrowRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
                        <span data-party={to.kind} className="min-w-0 text-foreground wrap-anywhere">
                          {to.label}
                        </span>
                        <span className="team-message-seq ms-auto shrink-0 text-[11.5px] tabular-nums">
                          #{message.sequence}
                        </span>
                      </MessageHeader>
                      <Bubble variant="muted" className="max-w-full">
                        <BubbleContent className="w-full px-3 py-2">
                          <TeamText markdown>{message.body}</TeamText>
                        </BubbleContent>
                      </Bubble>
                      <MessageFooter className="team-message-meta flex max-w-full flex-wrap items-center gap-x-3 gap-y-1 px-0 text-[11.5px] text-muted-foreground">
                        <Badge
                          variant={entry.delivery === 'pending' ? 'warning' : 'success'}
                          className="team-message-delivery gap-1 font-normal"
                        >
                          {entry.delivery === 'pending' ? <ClockIcon /> : <CircleCheckIcon />}
                          {entry.deliveryLabel}
                        </Badge>
                        <span className="inline-flex items-center gap-1">
                          {message.wake ? (
                            <ZapIcon className="size-3" aria-hidden="true" />
                          ) : (
                            <BellIcon className="size-3" aria-hidden="true" />
                          )}
                          {entry.wakeLabel}
                        </span>
                        {entry.kindLabel && <span>{entry.kindLabel}</span>}
                        {entry.replyToSequence !== undefined && <span>回复 #{entry.replyToSequence}</span>}
                        {message.task && (
                          <span className="team-message-task inline-flex items-baseline gap-1">
                            <ListTodoIcon className="size-3 self-center" aria-hidden="true" />
                            任务 {entry.taskTitle ?? message.task}
                          </span>
                        )}
                      </MessageFooter>
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>
              );
            })}
          </MessageScrollerContent>
        </MessageScrollerViewport>
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

type TeamNodeProps = {
  context: TeamSideContext;
  selected: TeamNodeModel;
  /** False while the containing tab or card is folded; stops trace pre-fetching. */
  active?: boolean;
};

export function TeamRunInspector({ context, selected, active = true }: TeamNodeProps) {
  const {
    projectId, runId, parentFrame, frameId, board, plan, team, owner,
    source, live, online, refreshKey, fragments,
  } = context;
  const isOrchestrator = selected.kind === 'orchestrator';
  const isPreviewMember = selected.kind === 'preview';
  const member = !isOrchestrator && !isPreviewMember
    ? team?.members.find((entry) => entry.id === selected.memberId)
    : undefined;
  const planning = !!board && !plan && !team;
  const trace = isOrchestrator
    ? orchestratorTraceTarget({
        runId,
        frameId: board?.frame ?? frameId,
        owner: board?.owner ?? owner,
        plan,
        team,
        planning,
      })
    : member
      ? memberTraceTarget({
          runId,
          frame: parentFrame,
          plan,
          owner: board?.owner ?? owner,
          member,
        })
      : { kind: 'member' as const, enabled: false };
  const { entries: rawEntries, loading, error, reload } = useRunTrace(
    projectId,
    runId ?? '',
    { node: trace.node },
    refreshKey,
    active && trace.enabled && !!runId,
    true,
  );
  const entries = selectTeamTraceEntries(trace, rawEntries);
  const messages = teamProcessMessages(board, team, isOrchestrator ? board?.instance : member?.id);
  if (!runId) return <RunEmptyState beforeFirstRun />;
  return (
    <NodeRunPanel
      title={selected.name}
      snapshot={source === 'snapshot'}
      overlay={selected.overlay}
      process={trace.enabled || messages?.length ? {
        messages,
        entries,
        slotId: trace.node,
        fragments,
        speakerNames: teamSpeakerNames(board),
        knownInvocationsOnly: true,
        running: live && online && selected.overlay?.status === 'running',
        loading,
        error,
        onRetry: reload,
      } : undefined}
    >
      {selected.overlay?.reason && (
        <RunNotice
          key={JSON.stringify([runId, frameId, team?.id, selected.id, selected.overlay.reason])}
          kind="reason"
          text={selected.overlay.reason}
        />
      )}
      {!trace.enabled && !messages?.length && (
        <p className="text-xs text-muted-foreground">
          {isPreviewMember ? '计划预览中的成员尚未执行。' : '该节点暂无执行记录。'}
        </p>
      )}
    </NodeRunPanel>
  );
}

const edgeStateTone: Record<TeamTaskPair['state'], string> = {
  verified: 'text-success',
  blocked: 'text-destructive',
  waiting: 'text-warning',
  preview: 'text-warning',
  claimed: 'text-primary',
  running: 'text-primary',
  pending: 'text-muted-foreground',
};

function EdgePair({
  pair,
  context,
}: {
  pair: TeamTaskPair;
  context: TeamSideContext;
}) {
  const { preview } = context;
  const fromStatus = teamTaskStatus(pair.fromTask, preview);
  const toStatus = teamTaskStatus(pair.toTask, preview);
  return (
    <section
      className="team-edge-pair flex min-w-0 flex-col gap-1.5 rounded-xl border bg-muted/40 px-2.5 py-2 text-xs"
      data-pair-key={pair.key}
    >
      <div className="team-edge-pair-head flex flex-wrap items-center gap-1.5 text-xs">
        <strong className="min-w-0 wrap-anywhere">{pair.fromTask.title}</strong>
        <span aria-hidden="true">→</span>
        <strong className="min-w-0 wrap-anywhere">{pair.toTask.title}</strong>
      </div>
      <p className="team-edge-task-pair m-0 flex flex-wrap items-center gap-x-1.5 gap-y-1 wrap-anywhere">
        <small>前置任务</small> <code>{pair.fromTask.id}</code> <TeamTaskStatusBadge status={fromStatus} />{' '}
        <small>依赖任务</small> <code>{pair.toTask.id}</code> <TeamTaskStatusBadge status={toStatus} />
      </p>
      <p className="team-edge-state m-0 wrap-anywhere">
        <small>依赖状态：</small>
        <span className={cn('team-edge-state-label', 'is-' + pair.state, edgeStateTone[pair.state])}>
          {pair.label}
        </span>
      </p>
      <p className="team-edge-blocker m-0 wrap-anywhere">
        <small>阻塞原因：</small>
        {pair.blocker ?? '无'}
      </p>
      {pair.wait && (
        <p className="team-edge-wait m-0 wrap-anywhere">
          <small>等待原因：</small>
          {pair.wait}
        </p>
      )}
      <div className="team-edge-actions flex flex-wrap gap-1.5 pt-0.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => context.onTaskLocate?.(pair.toTask.id)}
        >
          定位到任务
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => context.onOwnerSelect?.(pair.fromNodeId)}
        >
          查看前置负责人
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => context.onOwnerSelect?.(pair.toNodeId)}
        >
          查看依赖负责人
        </Button>
      </div>
    </section>
  );
}

/** Right-hand card for a selected task-dependency arrow. */
export function TeamEdgeInspector({
  context,
  edge,
}: {
  context: TeamSideContext;
  edge: TeamDependencyEdge;
}) {
  const { team, plan } = context;
  const ownerButton = (nodeId: string, name: string) => (
    <Button
      type="button"
      variant="link"
      size="xs"
      className="team-member-link h-auto gap-0 p-0 font-normal"
      onClick={() => context.onOwnerSelect?.(nodeId)}
    >
      {name}
    </Button>
  );
  return (
    <div
      className="run-inspector team-edge-detail flex min-w-0 flex-col gap-2.5"
      aria-label="依赖详情"
      data-edge-key={edge.key}
    >
      <header className="run-inspector-head flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="m-0 text-[15px] font-semibold">任务依赖</h3>
          <small className="text-xs text-muted-foreground">
            {edge.pairs.length} 组任务对 · {edge.back ? '反向依赖（保留，调度依据任务图）' : '正向依赖'}
          </small>
        </div>
      </header>
      <div className="team-inspector-badges flex flex-wrap gap-1.5">
        {context.preview && <TeamBadge tone="preview">计划预览</TeamBadge>}
        {context.source === 'snapshot' && <TeamBadge tone="readonly">只读快照</TeamBadge>}
        {context.source === 'last' && <TeamBadge tone="readonly">来自上次运行</TeamBadge>}
        {(context.source !== 'live' || teamRunReadOnly(context.runStatus)) && (
          <TeamBadge tone="readonly">只读记录</TeamBadge>
        )}
        {team && <TeamBadge>第 {team.generation} 代</TeamBadge>}
        {plan && <TeamBadge>计划 v{plan.version}</TeamBadge>}
      </div>
      <p className="team-edge-endpoints m-0 text-xs wrap-anywhere">
        前置成员 {ownerButton(edge.fromNodeId, edge.fromName)}
        <span aria-hidden="true"> → </span>
        后续成员 {ownerButton(edge.toNodeId, edge.toName)}
      </p>
      <p className="m-0 text-xs text-muted-foreground">
        待认领任务按指定或推荐成员连线，认领后显示实际负责人。所有前置任务核验通过后，才能认领后续任务。
      </p>
      {edge.pairs.map((pair) => (
        <EdgePair key={pair.key} pair={pair} context={context} />
      ))}
    </div>
  );
}
