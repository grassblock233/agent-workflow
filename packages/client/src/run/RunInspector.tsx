import { ReviewHistory } from './ReviewHistory';
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import WorkflowResult from './WorkflowResult';
import type { Interaction, PublicFrame } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { status, toText } from '../api/index';
import Icon from '../primitives/Icon';
import ProcessFilter from './ProcessFilter';
import { runFrameTitle } from './frameLogic';
import ProcessView from './ProcessView';
import {
  describeEdge,
  nodeRoundSlots,
  selectNodeRound,
} from './runLogic';
import { MemoryContents } from '../workflow/MemoryDialog';
import NodeStatusBadge from '../workflow/NodeStatusBadge';
import type { NodeOverlay } from '../workflow/nodeStatus';
import type { FragmentStore } from '../conversation/discussionRows';
import type { RunSnapshot } from './types';
import { findTeamBoard, teamSpeakerNames, teamProcessMessages, teamForSlot } from './teamLogic';
import { useRunTrace } from './useRunTrace';

export type RunTabMode = 'run' | 'snapshot' | 'last';

export function RunEmptyState({ beforeFirstRun = false }: { beforeFirstRun?: boolean }) {
  return (
    <div className="studio-empty">
      <Icon name="play-fill" size={20} />
      <p>{beforeFirstRun
        ? '运行工作流后，在画布上选择节点即可查看执行过程。'
        : '在画布上选择一个节点后，这里会显示它的执行过程。'}</p>
    </div>
  );
}

const topicStates = {
  pending: ['待讨论', 'circle'],
  active: ['讨论中', 'circle-fill'],
  arbitration: ['待裁决', 'exclamation-triangle'],
  done: ['已完成', 'check-lg'],
  stopped: ['已中止', 'stop-circle'],
} as const;
type TopicState = keyof typeof topicStates;
type TopicData = { discussion?: string; topic?: string; text?: unknown };

export function discussionTopics(
  discussion: RunSnapshot['discussion'], slotId: string, interactions: Interaction[] = [], stopped = false,
) {
  const titles = new Map<string, string>();
  const states = new Map<string, TopicState>();
  for (const row of discussion) {
    if (row.nodeInvocationId !== slotId) continue;
    const detail = row.detail as TopicData | undefined;
    if (!detail) continue;
    const key = JSON.stringify([detail.discussion, detail.topic ?? row.id]);
    if (row.type === 'discussion.topic' && typeof detail.text === 'string' && detail.text.trim())
      titles.set(key, detail.text.trim());
    if (row.type === 'discussion.conclusion') states.set(key, 'done');
    if ((row.type === 'discussion.selection' || row.type === 'discussion.speech') && !states.has(key))
      states.set(key, 'active');
  }
  for (const item of interactions) {
    if (item.source !== slotId || item.kind !== 'arbitration' || item.status !== 'Pending') continue;
    const detail = item.details as TopicData | undefined;
    const key = JSON.stringify([detail?.discussion, detail?.topic]);
    if (states.get(key) !== 'done') states.set(key, 'arbitration');
  }
  return Array.from(titles, ([key, title]) => {
    const state = states.get(key) ?? 'pending';
    return { key, title, state: stopped && state !== 'done' ? 'stopped' as const : state };
  });
}

function TopicList({ view, slot }: { view: RunSnapshot; slot: PublicFrame['slots'][number] }) {
  const stopped = [view.status, slot.status].some(status => ['failed', 'cancelled', 'blocked', 'superseded'].includes(status));
  const topics = discussionTopics(view.discussion, slot.id, view.interactions, stopped);
  const done = topics.filter(topic => topic.state === 'done').length;
  const panel = useRef<HTMLDetailsElement>(null);
  const hasTopics = topics.length > 0;
  useEffect(() => {
    if (!hasTopics) return;
    function outside(event: Event) {
      if (panel.current?.open && !panel.current.contains(event.target as Node)) panel.current.open = false;
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !panel.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      panel.current.open = false;
      panel.current.querySelector('summary')?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', dismiss, true);
    };
  }, [hasTopics]);
  if (!hasTopics) return null;
  return (
    <details ref={panel} className="run-topics">
      <summary aria-label="议题列表" title="议题列表"><Icon name="list-task" size={17} /></summary>
      <section className="run-topic-card" aria-label="讨论议题">
        <h4>议题 <span>{done} / {topics.length} 已完成</span></h4>
        <ol>
          {topics.map(({ key, title, state }) => {
            const [label, icon] = topicStates[state];
            return (
              <li key={key} data-state={state}>
                <Icon name={icon} size={state === 'active' ? 10 : 14} />
                <span>{title}</span>
                <small>{label}</small>
              </li>
            );
          })}
        </ol>
      </section>
    </details>
  );
}

const inlineResultNodes = new Set(['input', 'constant', 'template', 'concat', 'merge', 'start', 'wait', 'end']);

export function NodeInspector({
  projectId,
  runId,
  view,
  nodes,
  frame,
  selected,
  refreshKey,
  live,
  online,
  overlay,
  fragments,
  mode,
}: {
  projectId: string;
  runId: string;
  view: RunSnapshot;
  nodes?: NodeCatalog;
  frame: PublicFrame;
  selected: string;
  refreshKey: number;
  live: boolean;
  online: boolean;
  overlay?: NodeOverlay;
  fragments?: FragmentStore;
  mode: RunTabMode;
}) {
  const node = frame.graph.nodes.find((item) => item.id === selected);
  const rounds = useMemo(() => nodeRoundSlots(frame, selected), [frame, selected]);
  const [pinnedRound, setPinnedRound] = useState<string | null>(null);
  const shownRound = selectNodeRound(rounds, pinnedRound);
  const slot = shownRound?.slot;
  const review = view.boards?.flatMap(b => b.reviews ?? []).find(r => r.slot === slot?.id);
  const latestRound = rounds.find((round) => round.current) ?? rounds.at(-1);
  const viewingLatest = !!slot && slot.id === latestRound?.slot.id;
  useEffect(() => {
    if (pinnedRound && !rounds.some((round) => round.slot.id === pinnedRound)) setPinnedRound(null);
  }, [pinnedRound, rounds]);
  const pool = node?.type === 'memory'
    ? view.memoryPools?.find(item => item.frameId === frame.id && item.nodeId === selected)
    : undefined;
  const title = pool?.name ?? runFrameTitle(node, selected, nodes);
  const pending: Interaction[] = slot
    ? view.interactions.filter((item) => item.status === 'Pending' && item.source === slot.id)
    : [];
  // A double click enters the child frame. Keep selection and navigation immediate.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setReady(true), 150);
    return () => clearTimeout(timer);
  }, []);
  const { entries: rawEntries, loading, error, reload } = useRunTrace(
    projectId,
    runId,
    { node: slot?.id },
    refreshKey,
    ready && !!slot && node?.type !== 'memory',
    true, // Late compression events may be beyond the first page.
  );
  // Trace rows carry the queried slot id. While the hook resets for another round, rows from the
  // previous query must not appear under the newly selected round.
  const slotId = slot?.id;
  const entries = useMemo(
    () => rawEntries.filter((row) => row.nodeInvocationId === slotId),
    [rawEntries, slotId],
  );
  const stale = !!slotId && rawEntries.some((row) => row.nodeInvocationId !== slotId);
  const chat = !!slot && (['module', 'agent'].includes(node?.type ?? '') ||
    view.interactions.some((item) => item.source === slot.id && item.kind === 'business') ||
    entries.some((row) => ['business', 'summary', 'tool'].includes(row.type)) || !!pending.length);
  const fromLastRun = mode === 'last' || overlay?.fromLastRun === true;
  const brief = slot?.input?.brief;
  const supervisor = node?.type === 'agent' && node.config?.mode === 'supervisor';
  const board = supervisor ? findTeamBoard(view, frame.id, selected) : undefined;
  const generation = teamForSlot(board, slot?.id);
  const isEnd = node?.type === 'end';
  const decisions = isEnd ? (view.operations ?? []).flatMap(op => {
    const last = op.decisions?.at(-1);
    if (!last) return [];
    const name = op.intent.publicName ?? op.intent.tool ?? op.intent.command ?? op.kind;
    const description = last.outcome === 'verified' ? '收到实测结果，按凭证结算' :
      last.action === 'skip' ? '已跳过，实际效果未验证，可能已生效' :
      last.action === 'retry' ? '已交给 Agent 核查，原操作结果未验证' : undefined;
    return description ? [<li key={op.id}>{String(name).slice(0, 240)} · {description}</li>] : [];
  }) : [];
  const result = isEnd ? slot?.input : slot?.output;
  const portLabels = frame.portLabels?.[selected];
  const resultView = !chat && slot && result && Object.keys(result).length > 0 && (
    <WorkflowResult
      key={slot.id}
      result={result}
      exit={isEnd}
      order={isEnd ? node.config.order : undefined}
      labels={isEnd ? portLabels?.inputs : portLabels?.outputs}
      ports={isEnd || node?.type === 'wait' ? node.config.inputs : node?.config.outputs}
    />
  );
  // The parent overlay describes the current round (pending questions, child waiting, last-run
  // projection). A historical round shows only its own recorded state.
  const overlayForRound = slot
    ? viewingLatest
      ? (overlay ?? { status: slot.status, round: slot.round })
      : {
          status: slot.status,
          round: slot.round,
          ...(slot.reason !== undefined ? { reason: slot.reason } : {}),
          ...(overlay?.fromLastRun ? { fromLastRun: true } : {}),
        }
    : undefined;

  return (
    <NodeRunPanel
      title={title}
      snapshot={mode === 'snapshot'}
      overlay={overlayForRound}
      roundSelector={rounds.length > 1 && slot && (
        <ProcessFilter
          label="切换轮次"
          centered
          value={slot.id}
          options={rounds.map(({ slot: option }) => ({
            value: option.id,
            label: `第 ${option.round} 轮${option.recheck ? ' · 复审 ' + option.recheck : ''}${option.id === latestRound?.slot.id ? '（最新）' : ''}`,
          }))}
          onChange={id => setPinnedRound(id === latestRound?.slot.id ? null : id)}
        />
      )}
      topics={slot && <TopicList key={slot.id} view={view} slot={slot} />}
      process={chat && ready ? {
        brief: typeof brief === 'string' ? brief : undefined,
        entries,
        speakerNames: teamSpeakerNames(board),
        messages: teamProcessMessages(board, generation, board?.instance),
        discussion: view.discussion,
        interactions: view.interactions,
        slotId: slot.id,
        fragments,
        running: live && online && slot.status === 'running' && viewingLatest,
        loading: loading || stale,
        error,
        onRetry: reload,
      } : undefined}
    >
      {node?.type === 'memory' ? (
        <section className="run-memory" aria-label="记忆池内容">
          <MemoryContents view={pool} />
        </section>
      ) : slot ? (
        <>
          {slot.originalDecision && <details className="run-inspector-section">
            <summary>原判断输出</summary><pre>{toText(slot.originalDecision)}</pre>
          </details>}
          {review && <ReviewHistory review={review} interactions={view.interactions}/>}
          {slot.reason && (slot.reason !== 'interaction' || !pending.length) && (
            <RunNotice key={JSON.stringify([slot.id, slot.reason])} kind="reason" text={slot.reason} />
          )}
          {pending.some((item) => item.kind !== 'business') && (
            <RunNotice
              key={JSON.stringify(pending.map(item => [item.id, item.revision]))}
              kind="waiting"
              text={pending.map(item => item.title).join('、')}
            />
          )}
          {decisions.length > 0 && (
            <section className="run-inspector-section">
              <strong>外部操作核对报告</strong>
              <ul>{decisions}</ul>
            </section>
          )}
          {resultView && (
            node && inlineResultNodes.has(node.type) ? resultView : (
              <details className="run-inspector-section" open>
                <summary>输出</summary>
                {resultView}
              </details>
            )
          )}
        </>
      ) : (
        <p className="run-hint">
          {fromLastRun
            ? '该节点在上次运行中没有活动槽位（新增、替换或尚未执行）。'
            : '该节点当前没有活动槽位；等待到达或查看其他节点。'}
        </p>
      )}
      {chat && !ready && <p role="status">正在读取调用记录…</p>}
    </NodeRunPanel>
  );
}

export function RunNotice({ kind, text }: { kind: 'reason' | 'waiting'; text: string }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const label = kind === 'reason' ? '等待/失败原因' : '等待用户处理';
  const close = `关闭${label}提示`;
  return (
    <div className={`run-inspector-notice run-inspector-${kind}`}>
      <span role="status">{label}：{text}</span>
      <button type="button" aria-label={close} title={close} onClick={() => setDismissed(true)}>
        <Icon name="x-lg" size={12} />
      </button>
    </div>
  );
}

/** The same status, speaker toolbar and scrollable conversation for workflow and team agents. */
export function NodeRunPanel({
  title, snapshot, overlay, roundSelector, topics, process, children,
}: {
  title: string;
  snapshot?: boolean;
  overlay?: NodeOverlay;
  roundSelector?: ReactNode;
  topics?: ReactNode;
  process?: Omit<ComponentProps<typeof ProcessView>, 'toolbar'>;
  children?: ReactNode;
}) {
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  return (
    <div className="run-inspector run-node" aria-label="节点执行过程">
      <header className="run-inspector-head">
        <div className="run-node-title">
          <h3 title={title}>{title}</h3>
          {snapshot && <small>只读快照</small>}
          {overlay && <NodeStatusBadge overlay={overlay} showRound={!roundSelector} />}
        </div>
        <div className="run-node-filter" ref={setToolbar}>{roundSelector}</div>
        {topics}
      </header>
      {children}
      {process && (
        <section className="run-conversation" aria-label="节点过程">
          <ProcessView key={process.slotId} toolbar={toolbar} {...process} />
        </section>
      )}
    </div>
  );
}

export function EdgeInspector({
  frame,
  edge,
  nodes,
  onClose,
}: {
  frame: PublicFrame;
  edge: number;
  nodes?: NodeCatalog;
  onClose: () => void;
}) {
  const transfer = describeEdge(frame, edge, nodes);
  if (!transfer) {
    return (
      <div className="run-inspector">
        <p className="run-hint">选中的连线已不在当前子图中。</p>
      </div>
    );
  }
  const labels: Record<string, string> = {
    data: '数据连线',
    control: '控制连线',
    feedback: '反馈连线',
    memory: '记忆授权',
  };
  return (
    <div className="run-inspector">
      <header className="run-inspector-head">
        <div>
          <h3>{labels[transfer.kind] ?? transfer.kind}</h3>
          <small>连线 #{transfer.index + 1}</small>
        </div>
        <button type="button" className="proj-btn" onClick={onClose}>
          关闭
        </button>
      </header>
      <p className="run-edge-endpoints">
        <strong>{transfer.source.title}</strong>{' '}
        <code>
          {transfer.source.node}
          {transfer.source.port ? '.' + transfer.source.port : ''}
        </code>{' '}
        → <strong>{transfer.target.title}</strong>{' '}
        <code>
          {transfer.target.node}
          {transfer.target.port ? '.' + transfer.target.port : ''}
        </code>
      </p>
      {transfer.kind !== 'memory' && (
        <p className="run-edge-state">
          <small>
            源第 {transfer.source.round ?? '—'} 轮 · 目标第 {transfer.target.round ?? '—'} 轮 · 源状态{' '}
            {transfer.source.status ? status(transfer.source.status) : '—'} · 目标状态{' '}
            {transfer.target.status ? status(transfer.target.status) : '—'} ·{' '}
            {transfer.skipped ? '已跳过或条件未命中' : '已生效'}
          </small>
        </p>
      )}
      {transfer.condition && (
        <p className="run-edge-condition">
          <small>
            条件{' '}
            {transfer.condition.when !== undefined
              ? 'when=' + String(transfer.condition.when)
              : 'case=' + String(transfer.condition.case ?? '')}
            ；实际结果 {toText(transfer.condition.actual)}；{' '}
            {transfer.condition.matched ? '命中' : '未命中'}
          </small>
        </p>
      )}
      {transfer.map && (
        <p className="run-edge-condition">
          <small>
            反馈映射：{' '}
            {Object.entries(transfer.map)
              .map(([targetPort, sourcePort]) => targetPort + ' ← ' + sourcePort)
              .join('；')}
            {transfer.limit !== undefined ? '；迭代上限 ' + transfer.limit : ''}
          </small>
        </p>
      )}
      <section className="run-inspector-section" aria-label="传递值">
        <h4>传递值</h4>
        {transfer.transfers.length ? (
          transfer.transfers.map((item, index) => (
            <div className="run-edge-value" key={index}>
              <small>
                源 {transfer.source.title}.{item.sourcePort}
                {item.present ? '' : '（无值）'}
              </small>
              <pre>{toText(item.sourceValue ?? '（无）')}</pre>
              <small>
                目标 {transfer.target.title}.{item.targetPort}（
                {transfer.kind === 'feedback' ? '反馈/下一轮输入' : '输入'}）
              </small>
              <pre>{toText(item.targetValue ?? '（无）')}</pre>
            </div>
          ))
        ) : (
          <p className="run-hint">该边不传递数据值。</p>
        )}
      </section>
      <p className="run-hint">{transfer.note}</p>
    </div>
  );
}

export default function RunInspector({
  projectId,
  runId,
  view,
  nodes,
  frame,
  selected,
  edge,
  refreshKey,
  live,
  online,
  overlay,
  fragments,
  mode = 'run',
  onEdgeClose,
}: {
  projectId: string;
  runId: string;
  view: RunSnapshot;
  nodes?: NodeCatalog;
  frame: PublicFrame;
  selected?: string;
  edge?: number;
  refreshKey: number;
  live: boolean;
  online: boolean;
  overlay?: NodeOverlay;
  fragments?: FragmentStore;
  mode?: RunTabMode;
  onEdgeClose: () => void;
}) {
  if (edge !== undefined) return <EdgeInspector frame={frame} edge={edge} nodes={nodes} onClose={onEdgeClose} />;
  if (selected)
    return (
      <NodeInspector
        key={JSON.stringify([runId, frame.id, selected])}
        projectId={projectId}
        runId={runId}
        view={view}
        nodes={nodes}
        frame={frame}
        selected={selected}
        refreshKey={refreshKey}
        live={live}
        online={online}
        overlay={overlay}
        fragments={fragments}
        mode={mode}
      />
    );
  return <RunEmptyState />;
}
