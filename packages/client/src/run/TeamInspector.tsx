import { useEffect, useRef, useState } from 'react';
import type { PublicFrame, TeamBoardView, TeamTaskView as TaskView } from '@weave/contracts';
import { projects } from '../api/projects';
import { simpleError } from '../projects/logic';
import NodeStatusBadge from '../workflow/NodeStatusBadge';
import { NodeRunPanel, RunEmptyState } from './RunInspector';
import type { RunSnapshot } from './types';
import { useRunTrace } from './useRunTrace';
import type { FragmentStore } from '../conversation/discussionRows';
import {
  memberTraceTarget,
  orchestratorTraceTarget,
  relatedTeamMessages,
  selectTeamTraceEntries,
  teamSpeakerNames,
  selectedTeamIsLatest,
  teamDraft,
  teamDraftKey,
  teamSendAvailability,
  teamSendTarget,
  teamRunReadOnly,
  teamTaskStatus,
  type TeamDependencyEdge,
  type TeamGraphModel,
  type TeamNodeModel,
  type TeamPlan,
  type TeamSendSource,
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
  source: TeamSendSource;
  live: boolean;
  online: boolean;
  runStatus?: string;
  refreshKey: number;
  /** Local live fragments for the selected call; history and snapshots have none. */
  fragments?: FragmentStore;
  /** Drafts keyed by team.id + recipient; shared by the whole team view. */
  drafts?: Map<string, { body: string; wake: boolean }>;
  onSent?: () => void;
  onOpenMessages?: () => void;
  onTaskLocate?: (taskId: string) => void;
  onOwnerSelect?: (nodeId: string) => void;
};

type SendStatus = { kind: 'ok' | 'error'; text: string };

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
              <span className="team-message-seq">#{message.sequence}</span>
              <span className="team-message-party" data-party={from.kind}>
                {from.label}
              </span>
              <span aria-hidden="true">→</span>
              <span className="team-message-party" data-party={to.kind}>
                {to.label}
              </span>
              <span className={'team-message-badge is-' + entry.delivery}>{entry.deliveryLabel}</span>
              <span className={'team-message-badge is-wake' + (message.wake ? '' : ' is-muted')}>
                {entry.wakeLabel}
              </span>
              {entry.kindLabel && <span className="team-message-badge">{entry.kindLabel}</span>}
              {entry.replyToSequence !== undefined && (
                <span className="team-message-badge">回复 #{entry.replyToSequence}</span>
              )}
              {message.task && (
                <span className="team-message-badge is-task">
                  任务 {entry.taskTitle ?? entry.taskId ?? message.task}
                </span>
              )}
            </header>
            <p className="team-message-body">{message.body}</p>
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

export function TeamSendArea({
  context,
  selected,
}: {
  context: TeamSideContext;
  selected: TeamNodeModel;
}) {
  const { team, board, plan, preview, source, live, online, runStatus, view, runId } = context;
  const target = teamSendTarget({ board, team, preview, selected, plan });
  const localStore = useRef(new Map<string, { body: string; wake: boolean }>());
  const store = context.drafts ?? localStore.current;
  const teamId = team?.id;
  const recipientId = target.id ?? selected.id;
  const key = teamDraftKey(teamId, recipientId);
  const draft = teamDraft(store, key);
  const [version, bump] = useState(0);
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<SendStatus>();
  void version;
  const availability = teamSendAvailability({
    source,
    live,
    online,
    runStatus,
    hasTeam: !!team,
    preview,
    teamIsLatest: selectedTeamIsLatest(board, team),
    teamStatus: team?.status,
    target,
  });
  const disabled = sending || !availability.allowed || !runId || !view || !team;
  const recipientLabel =
    target.kind === 'preview'
      ? `拟派成员：${target.name}`
      : target.kind === 'orchestrator'
        ? `${target.name}${preview ? '（计划预览）' : ''}`
        : `${target.name}（成员）`;
  const update = (next: { body: string; wake: boolean }) => {
    store.set(key, next);
    bump((value) => value + 1);
  };
  useEffect(() => {
    setStatus(undefined);
    setSending(false);
  }, [key]);

  async function send() {
    const body = draft.body.trim();
    if (!body) {
      setStatus({ kind: 'error', text: '请输入消息内容。' });
      return;
    }
    if (disabled || !team || !target.id || !runId || !view) return;
    // Capture the addressed generation and recipient; an update meanwhile is rejected by the
    // server version check and never redirected to a same-named member of a newer team.
    const sendingKey = key;
    setSending(true);
    setStatus(undefined);
    try {
      const result = await projects.messageRun(runId, {
        teamId: team.id,
        to: target.id,
        body,
        wake: draft.wake,
        expectedVersion: view.version,
      });
      if (store.get(sendingKey)?.body.trim() === body) store.delete(sendingKey);
      bump((value) => value + 1);
      setStatus({
        kind: 'ok',
        text:
          '已送入收件箱（序号 #' +
          result.sequence +
          '）。发送确认只代表收件箱接受' +
          (result.woke ? '，已请求唤醒。' : '，等待成员领取。'),
      });
      context.onSent?.();
    } catch (error) {
      const message = simpleError(error, '发送失败，请保留内容后重试。');
      setStatus({
        kind: 'error',
        text:
          /VERSION_CONFLICT|版本/i.test(message)
            ? '团队状态已更新，消息未发送；草稿已保留，请核对收件人后重试。'
            : message + ' 发送确认只代表收件箱接受。',
      });
    } finally {
      setSending(false);
    }
  }

  return (
    <section
      className="team-send"
      aria-label="发送消息"
      data-team-id={team?.id ?? ''}
      data-plan-version={plan?.version ?? ''}
      data-generation={team?.generation ?? ''}
      data-to={target.id ?? ''}
      data-draft-key={key}
    >
      <div className="team-send-head">
        <h4>发送消息</h4>
        <span className="team-send-recipient" aria-label="收件人">
          收件人：{recipientLabel}
        </span>
      </div>
      <label className="team-send-body">
        <span>消息内容</span>
        <textarea
          aria-label="消息内容"
          value={draft.body}
          rows={3}
          disabled={disabled}
          placeholder={disabled ? '当前不可发送消息' : '输入消息内容；发送确认只代表收件箱接受。'}
          onChange={(event) => update({ ...draft, body: event.target.value })}
        />
      </label>
      <div className="team-send-options">
        <label className="team-send-wake">
          <input
            type="checkbox"
            aria-label="唤醒收件人（需要回复）"
            checked={draft.wake}
            disabled={disabled}
            onChange={(event) => update({ ...draft, wake: event.target.checked })}
          />
          唤醒收件人（需要回复）
        </label>
        <small>取消勾选则仅通知，不主动唤醒空闲成员。</small>
      </div>
      {!availability.allowed && availability.reason && (
        <p className="team-send-reason" role="status">
          {availability.reason}
        </p>
      )}
      <div className="team-send-actions">
        <button
          type="button"
          className="proj-btn primary team-send-submit"
          aria-label="发送消息"
          disabled={disabled || !draft.body.trim()}
          onClick={() => void send()}
        >
          {sending ? '发送中…' : '发送'}
        </button>
        <small>发送只表示收件箱接受；成员领取、唤醒与回复分别记录。</small>
      </div>
      {status && (
        <p
          className={'team-send-status is-' + status.kind}
          role={status.kind === 'error' ? 'alert' : 'status'}
        >
          {status.text}
        </p>
      )}
    </section>
  );
}

function MemberTaskList({
  tasks,
  title,
  empty,
}: {
  tasks: readonly TaskView[];
  title: string;
  empty: string;
}) {
  return (
    <section className="team-inspector-section run-inspector-section team-current-task" aria-label={title}>
      <h4>{title}</h4>
      {tasks.length ? (
        <ul className="team-current-tasks">
          {tasks.map((task) => {
            const status = teamTaskStatus(task);
            return (
              <li key={task.id}>
                <span className="team-current-task-title">{task.title}</span>
                <TaskStatusBadge status={status} />
                {task.wait && <small className="team-current-wait">等待：{task.wait}</small>}
                {task.blocker && <small className="team-current-blocker">阻塞：{task.blocker}</small>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="run-hint">{empty}</p>
      )}
    </section>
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
  if (!runId) return <RunEmptyState beforeFirstRun />;
  return (
    <NodeRunPanel
      title={selected.name}
      snapshot={source === 'snapshot'}
      overlay={selected.overlay}
      process={trace.enabled ? {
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
        <p role="status" className="run-inspector-reason">等待/失败原因：{selected.overlay.reason}</p>
      )}
      {!trace.enabled && (
        <p className="run-hint">
          {isPreviewMember ? '计划预览中的成员尚未执行。' : '该节点暂无执行记录。'}
        </p>
      )}
    </NodeRunPanel>
  );
}

/** Supplementary details belong to the team tab, outside the conversation scroll area. */
export function TeamInspector({ context, selected }: TeamNodeProps) {
  const { board, team, model } = context;
  const isOrchestrator = selected.kind === 'orchestrator';
  const isPreviewMember = selected.kind === 'preview';
  const address = isOrchestrator ? board?.instance : selected.memberId;
  const related = relatedTeamMessages(team, address, { board });
  const memberId = selected.memberId;
  const currentTasks = isPreviewMember
    ? model.tasks.filter((task) => task.member === selected.name)
    : isOrchestrator
      ? model.tasks
      : model.tasks.filter((task) => task.owner === memberId);
  const taskTitle = isOrchestrator
    ? '当前等待与阻塞'
    : isPreviewMember
      ? '拟派任务'
      : '当前任务与等待原因';
  return (
    <div
      className="run-inspector team-inspector"
      aria-label="团队实例"
      data-team-node={selected.id}
      data-node-kind={selected.kind}
    >
      <header className="run-inspector-head team-inspector-head">
        <div className="run-node-title">
          <h3 title={selected.name}>{selected.name}</h3>
          <small>
            {isOrchestrator ? '编排器' : '成员'}
            {selected.template ? ' · ' + selected.template : ''}
            {selected.model ? ' · ' + selected.model : ''}
          </small>
        </div>
        {selected.overlay && <NodeStatusBadge overlay={selected.overlay} />}
      </header>
      <MemberTaskList
        tasks={
          isOrchestrator
            ? currentTasks.filter((task) => task.wait || task.blocker)
            : isPreviewMember
              ? currentTasks
              : currentTasks.filter((task) => !task.sha)
        }
        title={taskTitle}
        empty={
          isOrchestrator
            ? '当前没有等待或阻塞的任务。'
            : isPreviewMember
              ? '计划没有给该拟派成员分配任务。'
              : '该成员当前没有正在执行或等待的任务。'
        }
      />
      {selected.status === 'waiting' && !currentTasks.some((task) => task.wait || task.blocker) && (
        <p className="run-hint">该成员正在等待消息或可用资源。</p>
      )}
      <section className="team-inspector-section run-inspector-section team-related-messages" aria-label="相关消息">
        <div className="team-section-head">
          <h4>相关消息</h4>
          {context.onOpenMessages && team && (
            <button type="button" className="proj-btn team-open-messages" onClick={context.onOpenMessages}>
              查看全部与发送
            </button>
          )}
        </div>
        {related.length ? (
          <TeamMessageList messages={related} ariaLabel="相关消息" />
        ) : (
          <p className="run-hint">暂无相关消息。</p>
        )}
      </section>
    </div>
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
          定位到任务清单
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
        前置负责人 {ownerButton(edge.fromNodeId, edge.fromName)}
        <span aria-hidden="true"> → </span>
        依赖负责人 {ownerButton(edge.toNodeId, edge.toName)}
      </p>
      <p className="run-hint">
        箭头从前置任务负责人指向依赖任务负责人；同向任务对已合并，反向依赖保留并错开。
      </p>
      {edge.pairs.map((pair) => (
        <EdgePair key={pair.key} pair={pair} context={context} />
      ))}
    </div>
  );
}
