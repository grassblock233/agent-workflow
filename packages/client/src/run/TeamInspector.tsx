import { useEffect, useRef, useState } from 'react';
import type { PublicFrame, TeamBoardView, TeamTaskView as TaskView } from '@weave/contracts';
import { projects } from '../api/projects';
import { simpleError } from '../projects/logic';
import NodeStatusBadge from '../workflow/NodeStatusBadge';
import ProcessView from './ProcessView';
import type { RunSnapshot } from './types';
import { useRunTrace } from './useRunTrace';
import type { FragmentStore } from '../conversation/discussionRows';
import {
  memberTraceTarget,
  orchestratorTraceTarget,
  relatedTeamMessages,
  selectTeamTraceEntries,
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
  /** Live public fragments for the selected call; history and snapshots have none. */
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

function SendArea({
  context,
  target,
  selected,
}: {
  context: TeamSideContext;
  target: ReturnType<typeof teamSendTarget>;
  selected: TeamNodeModel;
}) {
  const { team, board, plan, preview, source, live, online, runStatus, view, runId } = context;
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

/**
 * Right-hand card for a selected team member, preview member or the orchestrator.
 * Shows public execution records, current task / wait reason, related messages and the send area.
 */
export function TeamInspector({
  context,
  selected,
}: {
  context: TeamSideContext;
  selected: TeamNodeModel;
}) {
  const {
    projectId,
    runId,
    view,
    parentFrame,
    frameId,
    board,
    plan,
    team,
    model,
    owner,
    preview,
    source,
    live,
    online,
    runStatus,
    refreshKey,
    fragments,
  } = context;
  const isOrchestrator = selected.kind === 'orchestrator';
  const isPreviewMember = selected.kind === 'preview';
  const member = !isOrchestrator && !isPreviewMember
    ? team?.members.find((entry) => entry.id === selected.memberId)
    : undefined;
  const planning = live && !plan && !team && (!!board || live);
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
  const target = teamSendTarget({ board, team, preview, selected, plan });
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
  const teamStatus = team?.status;
  const running =
    live &&
    online &&
    (isOrchestrator
      ? model.orchestrator.overlay?.status === 'running'
      : member?.status === 'running');
  const canLoadProcess = trace.enabled && !!runId;
  const readonlyRecord = source !== 'live' || teamRunReadOnly(runStatus);
  const processEmpty = !canLoadProcess || (!loading && !entries.length);
  const emptyText = isPreviewMember
    ? '计划预览：该成员尚未创建执行实例，暂无公开执行记录。'
    : !runId
      ? '尚未生成团队。'
      : planning
        ? '编排器正在规划，暂无公开执行记录。'
        : !canLoadProcess
          ? '尚无可读取的公开执行记录。'
          : '暂无公开执行记录。';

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
      <div className="team-inspector-badges">
        {preview && <span className="team-badge is-preview">计划预览</span>}
        {source === 'snapshot' && <span className="team-badge is-readonly">只读快照</span>}
        {source === 'last' && <span className="team-badge is-readonly">来自上次运行</span>}
        {readonlyRecord && <span className="team-badge is-readonly">只读记录</span>}
        {team && <span className="team-badge">第 {team.generation} 代</span>}
        {teamStatus && <span className="team-badge">团队{teamLabel(teamStatus)}</span>}
        {isOrchestrator && plan && (
          <span className="team-badge">计划 v{plan.version} · {planDecision(plan)}</span>
        )}
      </div>
      {isOrchestrator && plan?.reason && (
        <p className="team-plan-reason">
          <small>计划说明：{plan.reason}</small>
          {plan.decision?.opinion && <small> · {plan.decision.opinion}</small>}
        </p>
      )}
      {isPreviewMember && plan && (
        <p className="run-hint">
          计划 v{plan.version} 拟派成员 {selected.name}（{selected.template ?? '成员'}）；计划预览阶段尚未创建真实成员实例。
        </p>
      )}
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
      {!isOrchestrator && !isPreviewMember && member && member.status === 'idle' && (
        <p className="run-hint">成员空闲只表示当前没有正在执行的调用；公开回复与工具活动保留在下方记录中。</p>
      )}
      {!isOrchestrator &&
        !isPreviewMember &&
        member?.status === 'waiting' &&
        !currentTasks.some((task) => task.wait || task.blocker) && (
          <p className="run-hint">该成员正在等待消息或可用资源；具体等待项未记录在公开任务字段中。</p>
        )}
      {isOrchestrator && team && !currentTasks.some((task) => task.wait || task.blocker) && (
        <p className="run-hint">团队状态：{teamLabel(teamStatus)}。任务板没有报告等待或阻塞原因。</p>
      )}
      <section className="run-conversation team-process" aria-label="公开执行记录">
        <h4>公开执行记录</h4>
        {processEmpty ? (
          <p className="run-hint team-process-empty">{error || emptyText}</p>
        ) : (
          <ProcessView
            key={selected.id + '|' + (team?.id ?? 'plan:' + (plan?.version ?? 'none'))}
            entries={entries}
            slotId={trace.node}
            fragments={fragments}
            running={running}
            loading={loading}
            error={undefined}
            onRetry={reload}
          />
        )}
        {error && processEmpty && (
          <button type="button" className="proj-btn" onClick={reload}>
            重试读取
          </button>
        )}
      </section>
      <section className="team-inspector-section run-inspector-section team-related-messages" aria-label="相关消息">
        <div className="team-section-head">
          <h4>相关消息</h4>
          {context.onOpenMessages && team && (
            <button type="button" className="proj-btn team-open-messages" onClick={context.onOpenMessages}>
              在消息页签查看全部
            </button>
          )}
        </div>
        {related.length ? (
          <TeamMessageList messages={related} ariaLabel="相关消息" />
        ) : (
          <p className="run-hint">暂无相关消息。</p>
        )}
      </section>
      <SendArea
        key={teamDraftKey(team?.id, target.id ?? selected.id)}
        context={context}
        target={target}
        selected={selected}
      />
    </div>
  );
}

function teamLabel(status: string | undefined): string {
  return (
    {
      active: '执行中',
      closing: '收尾中',
      blocked: '阻塞',
      handed: '已移交',
      closed: '已关闭',
    }[status ?? ''] ?? status ?? '尚未生成'
  );
}

function planDecision(plan: TeamPlan): string {
  return plan.decision
    ? { approved: '已批准', automatic: '自动批准', revise: '提出修改', cancel: '已取消' }[
        plan.decision.kind
      ] ?? plan.decision.kind
    : '等待审批';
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

/** Empty right-hand state when no team node or dependency arrow is selected. */
export function TeamInspectorEmpty({
  model,
  preview,
  hasRecord,
}: {
  model: TeamGraphModel;
  preview: boolean;
  hasRecord: boolean;
}) {
  return (
    <div className="run-inspector team-inspector team-empty" aria-label="团队详情">
      <div className="studio-empty">
        <p>
          {preview
            ? '计划预览：点击拟派成员可查看计划内容；计划批准前不能发送消息。'
            : !hasRecord
              ? '尚未生成团队。运行工作流后，这里会显示编排器与成员的公开记录。'
              : model.members.length
                ? '点击成员或图内编排器查看公开执行过程、相关消息与发送区；点击依赖箭头查看任务对与阻塞原因。'
                : '点击图内编排器查看公开执行过程与相关消息。'}
        </p>
      </div>
    </div>
  );
}
