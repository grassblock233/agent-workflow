import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import type { Interaction, PublicFrame } from '@weave/contracts';
import {
  CheckCircle2Icon,
  CircleDotIcon,
  CircleIcon,
  CircleStopIcon,
  ListTodoIcon,
  PlayIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from '@/components/ui/code-block';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
} from '@/components/ui/item';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import type { NodeCatalog } from '../api/index';
import { status, toText } from '../api/index';
import { MemoryContents } from '../workflow/MemoryDialog';
import NodeStatusBadge from '../workflow/NodeStatusBadge';
import type { NodeOverlay } from '../workflow/nodeStatus';
import type { FragmentStore } from '../conversation/discussionRows';
import ProcessFilter from './ProcessFilter';
import ProcessView from './ProcessView';
import { runFrameTitle } from './frameLogic';
import {
  describeEdge,
  nodeRoundSlots,
  selectNodeRound,
} from './runLogic';
import type { RunSnapshot } from './types';
import { findTeamBoard, teamSpeakerNames, teamProcessMessages, teamForSlot } from './teamLogic';
import { useRunTrace } from './useRunTrace';
import WorkflowResult from './WorkflowResult';

export type RunTabMode = 'run' | 'snapshot' | 'last';

export function RunEmptyState({ beforeFirstRun = false }: { beforeFirstRun?: boolean }) {
  return (
    <Empty className="studio-empty">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <PlayIcon />
        </EmptyMedia>
        <EmptyDescription>
          {beforeFirstRun
            ? '运行工作流后，在画布上选择节点即可查看执行过程。'
            : '在画布上选择一个节点后，这里会显示它的执行过程。'}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

const topicStates = {
  pending: { label: '待讨论', icon: CircleIcon, tone: 'text-muted-foreground' },
  active: { label: '讨论中', icon: CircleDotIcon, tone: 'text-primary' },
  arbitration: { label: '待裁决', icon: TriangleAlertIcon, tone: 'text-warning' },
  done: { label: '已完成', icon: CheckCircle2Icon, tone: 'text-success' },
  stopped: { label: '已中止', icon: CircleStopIcon, tone: 'text-muted-foreground' },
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
  const hasTopics = topics.length > 0;
  if (!hasTopics) return null;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="run-topics shrink-0"
            aria-label="议题列表"
            title="议题列表"
          />
        }
      >
        <ListTodoIcon />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        className="run-topic-card w-[min(320px,calc(100vw-32px))] max-h-[40dvh] overflow-auto p-3.5 text-sm"
      >
        <section className="flex flex-col gap-2" aria-label="讨论议题">
          <h4 className="m-0 flex items-center justify-between text-xs font-medium text-muted-foreground">
            议题 <span>{done} / {topics.length} 已完成</span>
          </h4>
          <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
            {topics.map(({ key, title, state }) => {
              const { label, icon: StateIcon, tone } = topicStates[state];
              return (
                <li
                  key={key}
                  data-state={state}
                  className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-baseline gap-2"
                >
                  <StateIcon className={cn('size-3.5 justify-self-center', tone)} aria-hidden="true" />
                  <span className="min-w-0 wrap-anywhere">{title}</span>
                  <small className={cn('whitespace-nowrap', tone)}>{label}</small>
                </li>
              );
            })}
          </ol>
        </section>
      </PopoverContent>
    </Popover>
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
  active = true,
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
  /** False while the containing tab or card is folded; stops trace pre-fetching. */
  active?: boolean;
}) {
  const node = frame.graph.nodes.find((item) => item.id === selected);
  const rounds = useMemo(() => nodeRoundSlots(frame, selected), [frame, selected]);
  const [pinnedRound, setPinnedRound] = useState<string | null>(null);
  // 隐藏页签或收起侧卡时恢复跟随，和旧实现卸载后重开一致。
  useEffect(() => {
    if (!active) setPinnedRound(null);
  }, [active]);
  const shownRound = selectNodeRound(rounds, pinnedRound);
  const slot = shownRound?.slot;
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
    active && ready && !!slot && node?.type !== 'memory',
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
            label: `第 ${option.round} 轮${option.id === latestRound?.slot.id ? '（最新）' : ''}`,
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
        <section className="run-memory min-h-0 overflow-auto" aria-label="记忆池内容">
          <MemoryContents view={pool} />
        </section>
      ) : slot ? (
        <>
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
          {resultView && (
            node && inlineResultNodes.has(node.type) ? (
              <div className="min-h-0 overflow-auto">{resultView}</div>
            ) : (
              <Collapsible
                defaultOpen
                className="run-inspector-section flex min-h-0 flex-col gap-1.5 overflow-auto border-t pt-2"
              >
                <CollapsibleTrigger
                  render={<Button type="button" variant="ghost" size="xs" className="w-fit px-0" />}
                >
                  输出
                </CollapsibleTrigger>
                <CollapsibleContent>{resultView}</CollapsibleContent>
              </Collapsible>
            )
          )}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          {fromLastRun
            ? '该节点在上次运行中没有活动槽位（新增、替换或尚未执行）。'
            : '该节点当前没有活动槽位；等待到达或查看其他节点。'}
        </p>
      )}
      {chat && !ready && <p role="status" className="text-xs text-muted-foreground">正在读取调用记录…</p>}
    </NodeRunPanel>
  );
}

export function RunNotice({ kind, text }: { kind: 'reason' | 'waiting'; text: string }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const label = kind === 'reason' ? '等待/失败原因' : '等待用户处理';
  const close = `关闭${label}提示`;
  return (
    <Alert
      variant="warning"
      className={cn(
        'run-inspector-notice flex items-center gap-2 py-1 pr-1 pl-2 *:[svg]:translate-y-0',
        `run-inspector-${kind}`,
      )}
    >
      <TriangleAlertIcon aria-hidden="true" />
      <AlertDescription className="flex min-w-0 items-center gap-2 text-xs">
        <span role="status" className="min-w-0 flex-1 wrap-anywhere">
          {label}：{text}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={close}
          title={close}
          onClick={() => setDismissed(true)}
        >
          <XIcon />
        </Button>
      </AlertDescription>
    </Alert>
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
    <div className="run-inspector run-node @container flex min-h-0 flex-1 flex-col gap-2" aria-label="节点执行过程">
      <header className="run-inspector-head relative flex flex-wrap items-center justify-start gap-x-2 gap-y-1 border-b pb-1.5">
        <div className="run-node-title flex min-w-0 max-w-full flex-1 basis-0 flex-wrap items-center gap-1.5">
          <h3 className="m-0 truncate text-sm font-semibold" title={title}>{title}</h3>
          {snapshot && <small className="shrink-0 text-xs text-muted-foreground">只读快照</small>}
          {overlay && <NodeStatusBadge overlay={overlay} showRound={!roundSelector} />}
        </div>
        <div
          className="run-node-filter ms-auto flex max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 [&_.process-filter>span]:hidden [&_.process-filter-trigger]:max-w-32 has-[.process-filter]:@max-[350px]:order-1 has-[.process-filter]:@max-[350px]:basis-full @max-[350px]:[&_.process-filter-trigger]:max-w-full"
          ref={setToolbar}
        >
          {roundSelector}
        </div>
        {topics}
      </header>
      {children}
      {process && (
        <section className="run-conversation flex min-h-0 flex-1 flex-col" aria-label="节点过程">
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
      <div className="run-inspector flex flex-col gap-2">
        <p className="text-xs text-muted-foreground">选中的连线已不在当前子图中。</p>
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
    <div className="run-inspector flex min-w-0 flex-col gap-2">
      <header className="run-inspector-head flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="m-0 text-[15px] font-semibold wrap-anywhere">{labels[transfer.kind] ?? transfer.kind}</h3>
          <small className="text-xs text-muted-foreground">连线 #{transfer.index + 1}</small>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          关闭
        </Button>
      </header>
      <p className="run-edge-endpoints m-0 text-xs wrap-anywhere">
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
        <p className="run-edge-state m-0 text-xs wrap-anywhere">
          <small>
            源第 {transfer.source.round ?? '—'} 轮 · 目标第 {transfer.target.round ?? '—'} 轮 · 源状态{' '}
            {transfer.source.status ? status(transfer.source.status) : '—'} · 目标状态{' '}
            {transfer.target.status ? status(transfer.target.status) : '—'} ·{' '}
            {transfer.skipped ? '已跳过或条件未命中' : '已生效'}
          </small>
        </p>
      )}
      {transfer.condition && (
        <p className="run-edge-condition m-0 text-xs wrap-anywhere text-muted-foreground">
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
        <p className="run-edge-condition m-0 text-xs wrap-anywhere text-muted-foreground">
          <small>
            反馈映射：{' '}
            {Object.entries(transfer.map)
              .map(([targetPort, sourcePort]) => targetPort + ' ← ' + sourcePort)
              .join('；')}
            {transfer.limit !== undefined ? '；迭代上限 ' + transfer.limit : ''}
          </small>
        </p>
      )}
      <section className="run-inspector-section flex flex-col gap-1.5 border-t pt-2" aria-label="传递值">
        <h4 className="m-0 text-xs font-medium text-muted-foreground">传递值</h4>
        {transfer.transfers.length ? (
          <ItemGroup className="gap-2">
            {transfer.transfers.map((item, index) => (
              <Item
                key={index}
                variant="muted"
                size="sm"
                className="run-edge-value flex-col items-stretch gap-1"
                data-source-port={item.sourcePort}
                data-target-port={item.targetPort}
              >
                <ItemContent>
                  <ItemDescription className="line-clamp-none text-xs">
                    源 {transfer.source.title}.{item.sourcePort}
                    {item.present ? '' : '（无值）'}
                  </ItemDescription>
                  <CodeBlock size="sm">
                    <CodeBlockContent wrap className="max-h-40">{toText(item.sourceValue ?? '（无）')}</CodeBlockContent>
                    <CodeBlockActions>
                      <CodeBlockCopyButton value={toText(item.sourceValue ?? '（无）')} />
                    </CodeBlockActions>
                  </CodeBlock>
                  <ItemDescription className="line-clamp-none text-xs">
                    目标 {transfer.target.title}.{item.targetPort}（
                    {transfer.kind === 'feedback' ? '反馈/下一轮输入' : '输入'}）
                  </ItemDescription>
                  <CodeBlock size="sm">
                    <CodeBlockContent wrap className="max-h-40">{toText(item.targetValue ?? '（无）')}</CodeBlockContent>
                    <CodeBlockActions>
                      <CodeBlockCopyButton value={toText(item.targetValue ?? '（无）')} />
                    </CodeBlockActions>
                  </CodeBlock>
                </ItemContent>
              </Item>
            ))}
          </ItemGroup>
        ) : (
          <p className="text-xs text-muted-foreground">该边不传递数据值。</p>
        )}
      </section>
      <p className="text-xs text-muted-foreground">{transfer.note}</p>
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
  active = true,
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
  /** False while the containing tab or card is folded; stops trace pre-fetching. */
  active?: boolean;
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
        active={active}
      />
    );
  return <RunEmptyState />;
}
