import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Interaction, Trace as RunTraceRow } from '@weave/contracts';
import {
  ArchiveIcon,
  ChevronDownIcon,
  DatabaseIcon,
  FilePenIcon,
  FileTextIcon,
  GitMergeIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  SparklesIcon,
  TerminalIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button } from '@/components/ui/button';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from '@/components/ui/code-block';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import { Message, MessageContent } from '@/components/ui/message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
} from '@/components/ui/message-scroller';
import { Spinner } from '@/components/ui/spinner';
import {
  Trace as ActivityTrace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';
import { createFragmentStore, type FragmentStore } from '../conversation/discussionRows';
import MarkdownText, { type MarkdownCache } from '@/lib/markdown-text';
import CollapsibleText from './CollapsibleText';
import ProcessFilter from './ProcessFilter';
import { processRows, type ProcessRow } from './processWindow';
import { toolFailure } from './RunTrace';
import {
  filterProcessSegments,
  processHistory,
  withLiveFragments,
  processSpeakers,
  speakerLabels,
  speakerHeaders,
  toolActivity,
  type Activity,
  type ProcessInput,
  type ProcessToolGroupSegment,
  type ProcessTextSegment,
} from './processModel';

const emptyStream = createFragmentStore();

const toolIcons = {
  memory_read: DatabaseIcon,
  memory_write: DatabaseIcon,
  command: TerminalIcon,
  read: FileTextIcon,
  write: FilePenIcon,
  other: WrenchIcon,
} as const;

/**
 * One speaker turn's header: avatar initial, name and round. Turn headers are kept out of the
 * bubble so the same layout serves both single-agent replies and multi-agent discussion speech.
 */
function Speaker({ name, index, round }: { name: string; index: number; round?: number }) {
  return (
    <div className="process-speaker flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <Avatar size="sm" className="process-avatar" aria-hidden="true">
        <AvatarFallback className="bg-muted text-xs font-semibold text-foreground">
          {name.startsWith('成员 ') ? index + 1 : Array.from(name.trim())[0]}
        </AvatarFallback>
      </Avatar>
      <strong className="min-w-0 truncate text-xs font-semibold text-foreground">{name}</strong>
      {round != null && <small className="shrink-0">第 {round} 轮</small>}
    </div>
  );
}

/** Trace line wording: state text lives beside the label so status is never colour-only. */
function toolState(tool: ProcessToolGroupSegment['tools'][number]) {
  const failed = /fail|error|exception|denied/.test(tool.status ?? '');
  const waiting = /waiting|paused|pending|unknown/.test(tool.status ?? '');
  const cancelled = tool.status === 'cancelled';
  const running = !tool.status || tool.status === 'running';
  const text = failed
    ? toolFailure(tool) === 'CANCELLED' ? '已取消' : toolFailure(tool) || '失败'
    : waiting
      ? '等待处理'
      : cancelled
        ? '已取消'
        : running
          ? '进行中'
          : '';
  const status: 'running' | 'error' | 'pending' | undefined = failed
    ? 'error'
    : waiting || cancelled
      ? 'pending'
      : running
        ? 'running'
        : undefined;
  return { status, text };
}

/**
 * Assistant activity inside one tool group: message sends, reasoning notes and tool calls.
 * A row without produced content stays a plain `TraceLine`; once description/result exists the
 * row becomes a `TraceCollapsible` whose body is only mounted when opened.
 */
export function ToolActivityList({ tools, activities }: Pick<ProcessToolGroupSegment, 'tools'> & { activities?: Activity[] }) {
  const items: Activity[] = activities ?? tools.map(tool => ({ tool }));
  return (
    <ActivityTrace>
      {items.map((item, index) => {
        if ('message' in item) {
          const { outgoing, peer, message } = item;
          return (
            <TraceCollapsible key={message.id} className="process-message">
              <TraceCollapsibleTrigger>
                <TraceLine>
                  <TraceIcon>
                    <MessageSquareIcon />
                  </TraceIcon>
                  <TraceTitle>{outgoing ? '发送消息' : '收到消息'}</TraceTitle>
                  <TraceDescription className="min-w-0 flex-1 truncate">
                    {outgoing ? '→' : '←'} {peer} · {message.body.slice(0, 160)}
                  </TraceDescription>
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <p>{outgoing ? '→' : '←'} {peer}</p>
                <p className="whitespace-pre-wrap">{message.body}</p>
              </TraceCollapsibleContent>
            </TraceCollapsible>
          );
        }
        if ('thought' in item) {
          return (
            <TraceCollapsible key={item.request + item.label} className="process-thought">
              <TraceCollapsibleTrigger>
                <TraceLine>
                  <TraceIcon>
                    <SparklesIcon />
                  </TraceIcon>
                  <TraceTitle>{item.label}</TraceTitle>
                  <TraceDescription className="min-w-0 flex-1 truncate">· {item.thought.slice(0, 160)}</TraceDescription>
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <p className="whitespace-pre-wrap">{item.thought}</p>
              </TraceCollapsibleContent>
            </TraceCollapsible>
          );
        }
        const { tool } = item;
        const { label, description, category, result } = toolActivity(tool);
        const { status, text } = toolState(tool);
        const Icon = toolIcons[category];
        const key = tool.evidenceRef ?? tool.id ?? tool.name + ':' + index;
        const line = (
          <TraceLine status={status}>
            <TraceIcon>
              {status === 'running' ? <Spinner aria-hidden="true" /> : <Icon />}
            </TraceIcon>
            <TraceTitle>{label}</TraceTitle>
            {description && (
              <TraceDescription className="min-w-0 flex-1 truncate">· {description.slice(0, 160)}</TraceDescription>
            )}
            {text && (
              <TraceDescription className={cn(status === 'error' && 'text-destructive')}>· {text}</TraceDescription>
            )}
          </TraceLine>
        );
        if (!description && !result) {
          return <span key={key} className="process-tool block w-fit max-w-full">{line}</span>;
        }
        return (
          <TraceCollapsible key={key} className="process-tool">
            <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
            <TraceCollapsibleContent className="flex flex-col gap-2">
              {description && (
                <CodeBlock size="sm">
                  <CodeBlockContent wrap className="max-h-64">{description}</CodeBlockContent>
                  <CodeBlockActions>
                    <CodeBlockCopyButton value={description} />
                  </CodeBlockActions>
                </CodeBlock>
              )}
              {result && (
                <CodeBlock size="sm" variant={status === 'error' ? 'destructive' : 'default'}>
                  <CodeBlockContent wrap className="max-h-64">{result}</CodeBlockContent>
                  <CodeBlockActions>
                    <CodeBlockCopyButton value={result} />
                  </CodeBlockActions>
                </CodeBlock>
              )}
            </TraceCollapsibleContent>
          </TraceCollapsible>
        );
      })}
    </ActivityTrace>
  );
}

/**
 * Read-only view of the current anchor and visible message ids. Kept in its own subscriber so
 * scroll-driven visibility updates never re-render the transcript rows.
 */
function VisibilityProbe() {
  const { currentAnchorId, visibleMessageIds } = useMessageScrollerVisibility();
  return (
    <span
      hidden
      data-visible-probe=""
      data-current-anchor={currentAnchorId ?? undefined}
      data-visible-messages={visibleMessageIds.join(' ')}
    />
  );
}

/**
 * The scroller lives inside the provider. It owns only UI state derived from the scroller
 * (unread count and the jump-to-latest button); list, order and streaming data come from the
 * run snapshot above. New assistant rows appended while the reader is away from the live edge
 * increment the unread count; returning to the bottom resets it. Re-entering a run after a
 * waiting pause re-attaches following only when the reader is still at the live edge.
 */
function ProcessScroller({ rows, slotId, running, loading, renderRow }: {
  rows: ProcessRow[];
  slotId?: string;
  running: boolean;
  loading: boolean;
  renderRow: (row: ProcessRow, index: number) => ReactNode;
}) {
  const { end } = useMessageScrollerScrollable();
  const { scrollToEnd } = useMessageScroller();
  const settled = useRef(false);
  const [unread, setUnread] = useState(0);
  const seen = useRef<Set<string>>(new Set());
  const ready = useRef(false);
  const wasRunning = useRef(running);
  // Multipart rows of one speech share a segment id: expanding a long speech must not count
  // as unread messages. Brief rows have no segment id and use their stable row key.
  const identities = useMemo(
    () => rows.map(row => row.segment.kind === 'brief' ? row.key : row.segment.id),
    [rows],
  );

  useEffect(() => {
    const next = new Set(identities);
    if (ready.current) {
      let added = 0;
      for (const id of next) if (!seen.current.has(id)) added++;
      if (added > 0 && end) setUnread(value => value + added);
    } else {
      ready.current = true;
    }
    seen.current = next;
  }, [identities, end]);

  useEffect(() => {
    if (!end) setUnread(0);
  }, [end]);

  useEffect(() => {
    // 记录先挂载、数据后到达（只读快照、历史轮次、切换筛选）：首批行渲染后落到最新位置。
    if (settled.current || loading || !rows.length) return;
    settled.current = true;
    scrollToEnd({ behavior: 'auto' });
  }, [loading, rows.length, scrollToEnd]);

  useEffect(() => {
    // A run that resumes after waiting should follow again only if the reader never left the
    // live edge; toggling `autoScroll` alone does not re-enter following-bottom in the scroller.
    if (running && !wasRunning.current && !end) scrollToEnd({ behavior: 'auto' });
    wasRunning.current = running;
  }, [running, end, scrollToEnd]);

  const latestLabel = unread > 0 ? `回到最新（${unread} 条未读）` : '回到最新';
  return (
    <MessageScroller>
      <MessageScrollerViewport
        className="process-body px-1 py-3 text-base leading-relaxed"
        aria-label="节点公开过程"
      >
        <MessageScrollerContent className="gap-4" aria-busy={running || undefined}>
          {rows.map((row, index) => (
            <MessageScrollerItem
              key={row.key}
              messageId={row.key}
              scrollAnchor={row.segment.kind === 'brief' && row.part === 0}
            >
              {renderRow(row, index)}
            </MessageScrollerItem>
          ))}
          {!rows.length && (
            <MessageScrollerItem messageId={`status:${slotId ?? 'process'}`} scrollAnchor={false}>
              <Marker role="status" className="py-6">
                <MarkerIcon>
                  {loading || running ? <Spinner className="size-3.5" /> : <MessagesSquareIcon />}
                </MarkerIcon>
                <MarkerContent>
                  {loading ? '正在读取调用记录…' : running ? '等待首条回复…' : '暂无公开发言。'}
                </MarkerContent>
              </Marker>
            </MessageScrollerItem>
          )}
        </MessageScrollerContent>
      </MessageScrollerViewport>
      <VisibilityProbe />
      {end && (
        <MessageScrollerButton
          direction="end"
          className="process-latest inset-s-auto end-3 translate-x-0 data-[direction=end]:bottom-3 rtl:translate-x-0"
          aria-label={latestLabel}
          title={latestLabel}
        >
          <ChevronDownIcon />
        </MessageScrollerButton>
      )}
    </MessageScroller>
  );
}

/**
 * Shared single-agent / multi-agent process reading view.
 *
 * - Chronological replies with grouped, collapsible tool activity (groups default collapsed).
 * - Multi-agent nodes expose a speaker filter ("全部 Agent") over complete groups.
 * - Scroll following, history anchoring, jump-to-latest, visibility and position restoration are
 *   owned by MessageScroller; this component only decides which stable-ID rows exist.
 */
export default function ProcessView({
  toolbar,
  messages,
  entries,
  brief,
  discussion,
  interactions,
  slotId,
  fragments = emptyStream,
  speakerNames,
  knownInvocationsOnly = false,
  running = false,
  loading = false,
  error,
  onRetry,
}: {
  toolbar?: HTMLDivElement | null;
  brief?: string;
  messages?: ProcessInput['messages'];
  entries: readonly RunTraceRow[];
  discussion?: readonly RunTraceRow[];
  interactions?: readonly Interaction[];
  slotId?: string;
  fragments?: FragmentStore;
  speakerNames?: ReadonlyMap<string, string>;
  knownInvocationsOnly?: boolean;
  running?: boolean;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
}) {
  const history = useMemo(
    () => processHistory({ entries, discussion, interactions, slotId, speakerNames, messages }),
    [entries, discussion, interactions, slotId, speakerNames, messages],
  );
  const stream = running ? fragments : emptyStream;
  const live = useSyncExternalStore(stream.subscribe, stream.getSnapshot, stream.getSnapshot);
  const segments = useMemo(
    () => withLiveFragments(history, running ? live : undefined, knownInvocationsOnly),
    [history, live, running, knownInvocationsOnly],
  );
  const speakers = useMemo(() => processSpeakers(segments), [segments]);
  const labels = useMemo(() => speakerLabels(segments), [segments]);
  const positions = useMemo(() => new Map(speakers.map((speaker, i) => [speaker.id, i])), [speakers]);
  const [filter, setFilter] = useState<string>('');
  const [open, setOpen] = useState<Map<string, boolean>>(() => new Map());
  const visible = useMemo(() => filterProcessSegments(segments, filter || undefined), [segments, filter]);
  const headers = useMemo(() => speakerHeaders(segments), [segments]);
  const multi = speakers.length > 1;

  useEffect(() => {
    // A speaker that disappears (queue change / node switch) resets the filter.
    if (filter && !speakers.some((speaker) => speaker.id === filter)) setFilter('');
  }, [filter, speakers]);

  const cache = useMemo<MarkdownCache>(() => new Map(), [slotId]);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const rows = useMemo(() => processRows(visible, expanded, brief), [visible, expanded, brief]);

  if (error)
    return (
      <div className="process-view flex flex-col gap-2 p-3">
        <Alert variant="destructive">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 wrap-anywhere">{error}</span>
            {onRetry && (
              <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                重试读取
              </Button>
            )}
          </AlertDescription>
        </Alert>
      </div>
    );

  const controls = (
    <div className="process-head flex flex-wrap items-center justify-between gap-2 empty:hidden">
      {!multi && speakers[0] && (
        <small className="process-role text-xs text-muted-foreground">
          角色：{labels.get(speakers[0].id) ?? speakers[0].label}
        </small>
      )}
      {multi && (
        <ProcessFilter
          label="按 Agent 筛选过程"
          caption="发言者"
          value={filter}
          options={[
            { value: '', label: '全部 Agent' },
            ...speakers.map(speaker => ({ value: speaker.id, label: labels.get(speaker.id) ?? speaker.label })),
          ]}
          onChange={id => setFilter(id)}
        />
      )}
    </div>
  );

  function renderRow({ segment, part, count, key }: ProcessRow, rowIndex: number) {
    if (segment.kind === 'brief')
      return (
        <Message align="end">
          <MessageContent>
            <Bubble align="end" variant="muted" className="process-user max-w-[85%]" aria-label="我的需求">
              <BubbleContent className="whitespace-pre-wrap">{segment.text}</BubbleContent>
            </Bubble>
          </MessageContent>
        </Message>
      );
    const id = segment.speaker;
    const name = (id && labels.get(id)) || segment.speakerLabel || '助手';
    const index = (id ? positions.get(id) : undefined) ?? 0;
    const header = headers.get(segment.id);
    const avatar = !part && header && <Speaker name={name} index={index} round={header.round} />;
    if (segment.kind === 'text') {
      const { discussionType } = segment;
      const conclusion = discussionType === 'discussion.summary' || discussionType === 'discussion.conclusion';
      const first = part ? rows[rowIndex - part]?.segment : segment;
      const preview = first?.kind === 'text' && first.discussionType === 'discussion.speech';
      const isExpanded = expanded.has(segment.id);
      const showToggle = !isExpanded || part === count - 1;
      return (
        <Message align="start" className="process-text">
          <MessageContent className="gap-1.5">
            {avatar}
            {!part && conclusion && (
              <Marker variant="separator" className="my-1 text-xs font-semibold text-foreground">
                <MarkerContent>{discussionType === 'discussion.summary' ? '讨论汇总' : '议题结论'}</MarkerContent>
              </Marker>
            )}
            {segment.rationale && (
              <ActivityTrace>
                <TraceCollapsible>
                  <TraceCollapsibleTrigger>
                    <TraceLine>
                      <TraceIcon>
                        <SparklesIcon />
                      </TraceIcon>
                      <TraceTitle>发言依据</TraceTitle>
                      <TraceDescription className="min-w-0 flex-1 truncate">· {segment.rationale.slice(0, 160)}</TraceDescription>
                    </TraceLine>
                  </TraceCollapsibleTrigger>
                  <TraceCollapsibleContent>
                    <p className="whitespace-pre-wrap">{segment.rationale}</p>
                  </TraceCollapsibleContent>
                </TraceCollapsible>
              </ActivityTrace>
            )}
            <Bubble variant="ghost" className="max-w-full">
              <BubbleContent className="process-bubble whitespace-pre-wrap">
                <CollapsibleText
                  preview={preview}
                  showToggle={showToggle}
                  expanded={isExpanded}
                  setExpanded={value => setExpanded(previous => {
                    const next = new Set(previous);
                    if (value) next.add(segment.id);
                    else next.delete(segment.id);
                    return next;
                  })}
                  multipart={count > 1}
                >
                  <MarkdownText text={segment.text} cache={cache} />
                </CollapsibleText>
                {segment.streaming && (
                  <small className="process-streaming mt-1 flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
                    <Spinner className="size-3" />
                    <span className="shimmer">正在接收…</span>
                  </small>
                )}
              </BubbleContent>
            </Bubble>
          </MessageContent>
        </Message>
      );
    }
    if (segment.kind === 'compression') {
      const count = segment.messages ? segment.messages + ' 条历史消息' : segment.steps + ' 组历史记录';
      return (
        <section className="process-compression flex flex-col gap-1">
          {avatar}
          <ActivityTrace>
            <TraceCollapsible>
              <TraceCollapsibleTrigger>
                <TraceLine>
                  <TraceIcon>
                    <ArchiveIcon />
                  </TraceIcon>
                  <TraceTitle>上下文已压缩 · {count}</TraceTitle>
                  <TraceDescription>
                    约减少 {(segment.before - segment.after).toLocaleString('zh-CN')} tokens
                  </TraceDescription>
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <p>
                  预计输入从 {segment.before.toLocaleString('zh-CN')} 降至 {segment.after.toLocaleString('zh-CN')}{' '}
                  tokens。原始记录仍可回看。
                </p>
              </TraceCollapsibleContent>
            </TraceCollapsible>
          </ActivityTrace>
        </section>
      );
    }
    if (segment.kind === 'tools' || segment.kind === 'git') {
      const groupExpanded = open.get(segment.id) ??
        (segment.kind === 'tools' && segment.activities.some(activity => 'message' in activity));
      const failures = segment.kind === 'git' ? 0 : segment.tools.filter((tool) => /fail|error|exception|denied/.test(tool.status ?? '')).length;
      const lastSuccess = failures > 0 && segment.kind === 'tools' && segment.tools.at(-1)?.status === 'success';
      const active = 'active' in segment ? segment.active : false;
      const status: 'running' | 'error' | 'pending' | undefined = active
        ? 'running'
        : segment.tone === 'error'
          ? 'error'
          : segment.tone === 'warn'
            ? 'pending'
            : undefined;
      return (
        <section className="process-tools flex flex-col gap-1" data-tone={segment.tone}>
          {avatar}
          <ActivityTrace>
            <TraceCollapsible
              open={groupExpanded}
              onOpenChange={next => setOpen(current => new Map(current).set(segment.id, next))}
            >
              <TraceCollapsibleTrigger className="process-tools-head">
                <TraceLine status={status}>
                  <TraceIcon>
                    {segment.kind === 'git' ? (
                      <GitMergeIcon />
                    ) : active ? (
                      <Spinner aria-hidden="true" />
                    ) : (
                      <WrenchIcon />
                    )}
                  </TraceIcon>
                  <TraceTitle>
                    {segment.summary}
                    {segment.kind === 'tools' && segment.tone === 'warn' && ' · 等待处理'}
                  </TraceTitle>
                  {failures > 0 && (
                    <TraceDescription className="shrink-0 text-destructive">· {failures} 次失败</TraceDescription>
                  )}
                  {lastSuccess && <TraceDescription className="shrink-0">· 最后一次成功</TraceDescription>}
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                {segment.kind === 'git' ? (
                  segment.details.map((line, lineIndex) => (
                    <p key={lineIndex} className="whitespace-pre-wrap">{line}</p>
                  ))
                ) : (
                  <ToolActivityList tools={segment.tools} activities={segment.activities} />
                )}
              </TraceCollapsibleContent>
            </TraceCollapsible>
          </ActivityTrace>
        </section>
      );
    }
    return (
      <section className="process-interaction flex flex-col gap-2" aria-label={segment.title}>
        {avatar}
        {segment.questions.map((question) => (
          <div className="process-pair flex flex-col gap-2" key={question.id}>
            <Message align="start">
              <MessageContent>
                <Bubble variant="ghost" className="max-w-full">
                  <BubbleContent className="whitespace-pre-wrap">{question.question}</BubbleContent>
                </Bubble>
              </MessageContent>
            </Message>
            {question.answer && (
              <Message align="end">
                <MessageContent>
                  <Bubble align="end" variant="muted" className="process-user max-w-[85%]" aria-label="我的回答">
                    <BubbleContent className="whitespace-pre-wrap">{question.answer}</BubbleContent>
                  </Bubble>
                </MessageContent>
              </Message>
            )}
          </div>
        ))}
        {segment.status !== 'answered' && (
          <Badge variant={segment.status === 'pending' ? 'warning' : 'secondary'} className="w-fit">
            {segment.status === 'pending' ? '待回答' : '提问已结束'}
          </Badge>
        )}
      </section>
    );
  }

  return (
    <div className="process-view relative flex min-h-0 flex-1 flex-col gap-1.5">
      {toolbar ? createPortal(controls, toolbar) : controls}
      <MessageScrollerProvider
        key={`${slotId ?? ''}:${filter}`}
        autoScroll={running}
        defaultScrollPosition="end"
      >
        <div className="relative min-h-0 flex-1">
          <ProcessScroller
            rows={rows}
            slotId={slotId}
            running={running}
            loading={loading}
            renderRow={renderRow}
          />
        </div>
      </MessageScrollerProvider>
    </div>
  );
}
