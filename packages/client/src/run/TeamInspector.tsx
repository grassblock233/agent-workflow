import Icon from '../primitives/Icon';
import { TeamText } from './CollapsibleText';
import type { PublicFrame, TeamBoardView } from '@weave/contracts';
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
  type TeamTaskStatus,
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

export function TeamMessageList({
  messages,
  ariaLabel = '团队消息',
}: {
  messages: readonly TeamMessageView[];
  ariaLabel?: string;
}) {
  return (
    <ol className="team-message-list" aria-label={ariaLabel}>
      {messages.map((entry) => {
        const { message, from, to } = entry;
        return (
          <li
            key={message.id}
            className="team-message"
            data-message-id={message.id}
            data-from={message.from}
            data-to={message.to}
            data-delivery={entry.delivery}
          >
            <header className="team-message-head">
              <span className="team-message-avatar" data-party={from.kind}>
                <Icon name={from.kind === 'orchestrator' ? 'diagram-3-fill' : from.kind === 'member' ? 'robot' : 'person'} size={15} />
              </span>
              <div className="team-message-route">
                <strong>{from.label}</strong>
                <Icon name="arrow-right" size={13} />
                <span data-party={to.kind}>{to.label}</span>
              </div>
              <span className="team-message-seq">#{message.sequence}</span>
            </header>
            <TeamText>{message.body}</TeamText>
            <footer className="team-message-meta">
              <span className="team-message-delivery">
                <Icon name={entry.delivery === 'pending' ? 'clock-history' : 'check2-circle'} size={12} />
                {entry.deliveryLabel}
              </span>
              <span>
                <Icon name={message.wake ? 'lightning-charge' : 'bell'} size={12} />
                {entry.wakeLabel}
              </span>
              {entry.kindLabel && <span>{entry.kindLabel}</span>}
              {entry.replyToSequence !== undefined && <span>回复 #{entry.replyToSequence}</span>}
              {message.task && (
                <span className="team-message-task">
                  <Icon name="list-task" size={13} />
                  任务 {entry.taskTitle ?? message.task}
                </span>
              )}
            </footer>
          </li>
        );
      })}
    </ol>
  );
}

function TaskStatusBadge({ status }: { status: { state: TeamTaskStatus; label: string } }) {
  return (
    <span className={'team-task-status is-' + status.state} data-state={status.state}>
      {status.label}
    </span>
  );
}

type TeamNodeProps = { context: TeamSideContext; selected: TeamNodeModel };

export function TeamRunInspector({ context, selected }: TeamNodeProps) {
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
    trace.enabled && !!runId,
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
        <p className="run-hint">
          {isPreviewMember ? '计划预览中的成员尚未执行。' : '该节点暂无执行记录。'}
        </p>
      )}
    </NodeRunPanel>
  );
}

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
    <section className="team-edge-pair" data-pair-key={pair.key}>
      <div className="team-edge-pair-head">
        <strong>{pair.fromTask.title}</strong>
        <span aria-hidden="true">→</span>
        <strong>{pair.toTask.title}</strong>
      </div>
      <p className="team-edge-task-pair">
        <small>前置任务</small> <code>{pair.fromTask.id}</code> <TaskStatusBadge status={fromStatus} />{' '}
        <small>依赖任务</small> <code>{pair.toTask.id}</code> <TaskStatusBadge status={toStatus} />
      </p>
      <p className="team-edge-state">
        <small>依赖状态：</small>
        <span className={'team-edge-state-label is-' + pair.state}>{pair.label}</span>
      </p>
      <p className="team-edge-blocker">
        <small>阻塞原因：</small>
        {pair.blocker ?? '无'}
      </p>
      {pair.wait && (
        <p className="team-edge-wait">
          <small>等待原因：</small>
          {pair.wait}
        </p>
      )}
      <div className="team-edge-actions">
        <button
          type="button"
          className="proj-btn"
          onClick={() => context.onTaskLocate?.(pair.toTask.id)}
        >
          定位到任务
        </button>
        <button
          type="button"
          className="proj-btn"
          onClick={() => context.onOwnerSelect?.(pair.fromNodeId)}
        >
          查看前置负责人
        </button>
        <button
          type="button"
          className="proj-btn"
          onClick={() => context.onOwnerSelect?.(pair.toNodeId)}
        >
          查看依赖负责人
        </button>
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
    <button
      type="button"
      className="team-member-link"
      onClick={() => context.onOwnerSelect?.(nodeId)}
    >
      {name}
    </button>
  );
  return (
    <div className="run-inspector team-edge-detail" aria-label="依赖详情" data-edge-key={edge.key}>
      <header className="run-inspector-head">
        <div>
          <h3>任务依赖</h3>
          <small>
            {edge.pairs.length} 组任务对 · {edge.back ? '反向依赖（保留，调度依据任务图）' : '正向依赖'}
          </small>
        </div>
      </header>
      <div className="team-inspector-badges">
        {context.preview && <span className="team-badge is-preview">计划预览</span>}
        {context.source === 'snapshot' && <span className="team-badge is-readonly">只读快照</span>}
        {context.source === 'last' && <span className="team-badge is-readonly">来自上次运行</span>}
        {(context.source !== 'live' || teamRunReadOnly(context.runStatus)) && (
          <span className="team-badge is-readonly">只读记录</span>
        )}
        {team && <span className="team-badge">第 {team.generation} 代</span>}
        {plan && <span className="team-badge">计划 v{plan.version}</span>}
      </div>
      <p className="team-edge-endpoints">
        前置成员 {ownerButton(edge.fromNodeId, edge.fromName)}
        <span aria-hidden="true"> → </span>
        后续成员 {ownerButton(edge.toNodeId, edge.toName)}
      </p>
      <p className="run-hint">
        待认领任务按指定或推荐成员连线，认领后显示实际负责人。所有前置任务核验通过后，才能认领后续任务。
      </p>
      {edge.pairs.map((pair) => (
        <EdgePair key={pair.key} pair={pair} context={context} />
      ))}
    </div>
  );
}
