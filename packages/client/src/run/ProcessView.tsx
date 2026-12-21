import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Interaction, Trace } from '@weave/contracts';
import { createFragmentStore, type FragmentStore } from '../conversation/discussionRows';
import Icon from '../primitives/Icon';
import { useVirtualizer } from '@tanstack/react-virtual';
import { processRows, type ProcessRow } from './processWindow';
import MarkdownText, { type MarkdownCache } from '../primitives/MarkdownText';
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
  type ProcessToolGroupSegment,
  type ProcessTextSegment,
} from './processModel';

const emptyStream = createFragmentStore();

function LazyDetail({ summary, children, className = '', pause }: {
  summary: React.ReactNode; children: React.ReactNode; className?: string; pause?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className={'process-tool ' + className} onToggle={event => {
      setOpen(event.currentTarget.open);
      if (event.currentTarget.open) pause?.();
    }}>
      <summary className="process-tool-row">{summary}</summary>
      {open && children}
    </details>
  );
}

function Speech({ segment, pause, expanded, setExpanded, multipart, cache }: {
  segment: ProcessTextSegment; pause: () => void; expanded: boolean; setExpanded: (value: boolean) => void;
  multipart: boolean; cache: MarkdownCache;
}) {
  const preview = segment.discussionType === 'discussion.speech';
  const { rationale } = segment;
  const [long, setLong] = useState(false);
  const collapsible = preview && (long || multipart);
  const content = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (!preview || multipart) return;
    const element = content.current!;
    const measure = () => {
      const line = parseFloat(getComputedStyle(element).lineHeight);
      setLong(element.offsetHeight > 8 * line + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [preview, multipart]);

  return (
    <>
      {rationale && (
        <LazyDetail className="process-legacy" pause={pause} summary={<>
          <Icon name="stars" size={13} />发言依据
          <span className="process-tool-preview">· {rationale.slice(0, 160)}</span>
        </>}>
          <p>{rationale}</p>
        </LazyDetail>
      )}
      <div className="process-bubble">
        <div id={id} className={collapsible && !expanded ? 'process-preview' : undefined}
          onFocusCapture={() => { if (collapsible && !expanded) { pause(); setExpanded(true); } }}>
          <div ref={content} className="process-content"><MarkdownText text={segment.text} cache={cache} /></div>
        </div>
        {collapsible && (
          <button type="button" className="process-expand" aria-expanded={expanded} aria-controls={id}
            onClick={() => {
              if (!expanded) pause();
              setExpanded(!expanded);
              if (expanded) requestAnimationFrame(() => content.current?.parentElement?.scrollIntoView({ block: 'nearest' }));
            }}>
            {expanded ? '收起' : '展开全文'}
            <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
          </button>
        )}
        {segment.streaming && <small className="process-streaming">正在接收…</small>}
      </div>
    </>
  );
}

function Speaker({ name, index, round }: { name: string; index: number; round?: number }) {
  return (
    <div className="process-speaker" data-color={index % 6}>
      <span className="process-avatar" aria-hidden="true">
        {name.startsWith('成员 ') ? index + 1 : Array.from(name.trim())[0]}
      </span>
      <strong>{name}</strong>
      {round != null && <small>第 {round} 轮</small>}
    </div>
  );
}

export function ToolActivityList({ tools, activities }: Pick<ProcessToolGroupSegment, 'tools'> & { activities?: Activity[] }) {
  const items: Activity[] = activities ?? tools.map(tool => ({ tool }));
  return (
    <div className="process-tools-body">
      {items.map((item, index) => {
        if ('thought' in item) return (
          <LazyDetail className="process-thought" key={item.request + item.label} summary={<>
              <Icon name="stars" size={14} />{item.label}
              <span className="process-tool-preview">· {item.thought.slice(0, 160)}</span>
            </>}>
            <p>{item.thought}</p>
          </LazyDetail>
        );
        const { tool } = item;
        const { label, description, category, result } = toolActivity(tool);
        const failed = /fail|error|exception|denied/.test(tool.status ?? '');
        const state = failed ? (toolFailure(tool) === 'CANCELLED' ? '已取消' : toolFailure(tool) || '失败')
          : /waiting|paused|pending|unknown/.test(tool.status ?? '') ? '等待处理'
          : tool.status === 'cancelled' ? '已取消'
          : !tool.status || tool.status === 'running' ? '进行中' : '';
        const icon = { memory_read: 'collection', memory_write: 'collection', command: 'terminal', read: 'file-earmark-text', write: 'vector-pen', other: 'wrench' } as const;
        const key = tool.evidenceRef ?? tool.id + ':' + index;
        const row = <>
          <Icon name={icon[category]} size={14} />
          <span>{label}</span>
          {description && <span className="process-tool-preview">· {description.slice(0, 160)}</span>}
          {state && <span className={failed ? 'tool-failed' : undefined}>{state}</span>}
        </>;
        if (!description && !result) return <div key={key} className="process-tool-row">{row}</div>;
        return (
          <LazyDetail key={key} summary={row}>
            {description && <p>{description}</p>}
            {result && <p>{result}</p>}
          </LazyDetail>
        );
      })}
    </div>
  );
}

function hasContentBelow(element: HTMLElement) {
  return element.clientHeight > 0 && element.scrollHeight - element.clientHeight - Math.max(0, element.scrollTop) >= 32;
}

/**
 * Shared single-agent / multi-agent process reading view.
 *
 * - Chronological replies with grouped, collapsible tool activity (groups default collapsed).
 * - Multi-agent nodes expose a speaker filter ("全部 Agent") over complete groups.
 * - Follows new content while the reader stays at the bottom; scrolling up pauses following and
 *   shows a down arrow with the unread count in its tooltip.
 */
export default function ProcessView({
  toolbar,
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
  entries: readonly Trace[];
  discussion?: readonly Trace[];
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
    () => processHistory({ entries, discussion, interactions, slotId, speakerNames }),
    [entries, discussion, interactions, slotId, speakerNames],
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
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [follow, setFollow] = useState(true);
  const [canJump, setCanJump] = useState(false);
  const [unread, setUnread] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  const previousCount = useRef(0);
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
  // Small conversations fit a single window and need no scroll bookkeeping.
  const virtual = rows.length > 8;
  const list = useVirtualizer({
    enabled: virtual,
    count: rows.length,
    getScrollElement: () => body.current,
    getItemKey: useCallback((index: number) => rows[index].key, [rows]),
    estimateSize: index => {
      const { segment } = rows[index];
      return segment.kind === 'text' || segment.kind === 'brief' ? 56 + Math.ceil(segment.text.length / 32) * 24 : 64;
    },
    overscan: 2,
  });
  const height = list.getTotalSize();
  // Inspecting details pauses following even when all rows still fit.
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || follow) return;
    const measure = () => setCanJump(hasContentBelow(element));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of Array.from(element.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [follow, rows, error, loading]);

  const last = visible.at(-1);
  const tail = last?.kind === 'text' ? last.text : last?.kind === 'tools' ? last.summary : last?.id;
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const delta = visible.length - previousCount.current;
    previousCount.current = visible.length;
    if (follow) {
      element.scrollTop = element.scrollHeight;
      return;
    }
    if (delta > 0) setUnread((value) => value + delta);
  }, [visible.length, follow, tail, filter, height]);

  useEffect(() => {
    previousCount.current = 0;
    setFollow(true);
    setUnread(0);
    setOpen(new Set());
    setExpanded(new Set());
    setFilter('');
  }, [slotId]);

  function scrollToLatest() {
    const element = body.current;
    if (element) element.scrollTop = element.scrollHeight;
    setFollow(true);
    setUnread(0);
  }

  function onScroll() {
    const element = body.current;
    if (!element) return;
    const below = hasContentBelow(element);
    setCanJump(below);
    setFollow(!below);
    if (!below) setUnread(0);
  }

  if (error)
    return (
      <div className="process-view">
        <p role="alert" className="proj-alert">
          {error}
        </p>
        {onRetry && (
          <button type="button" className="proj-btn" onClick={onRetry}>
            重试读取
          </button>
        )}
      </div>
    );

  const latestLabel = unread > 0 ? `回到最新（${unread} 条未读）` : '回到最新';
  const controls = (
      <div className="process-head">
        {!multi && speakers[0] && (
          <small className="process-role">
            角色：{labels.get(speakers[0].id) ?? speakers[0].label}
          </small>
        )}
        {multi && (
          <label className="process-filter">
            <span>发言者</span>
            <select
              aria-label="按 Agent 筛选过程"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value);
                setUnread(0);
                setFollow(true);
                // Filtering re-renders a shorter list; treat it as a fresh reading position.
                requestAnimationFrame(() => {
                  const element = body.current;
                  if (element) element.scrollTop = element.scrollHeight;
                });
              }}
            >
              <option value="">全部 Agent</option>
              {speakers.map((speaker) => (
                <option key={speaker.id} value={speaker.id}>
                  {labels.get(speaker.id) ?? speaker.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
  );
  return (
    <div className="process-view">
      {toolbar ? createPortal(controls, toolbar) : controls}
      <div className="process-body" ref={body} onScroll={onScroll} tabIndex={0} aria-label="节点公开过程">
        {loading && !segments.length && <p role="status" className="run-hint">正在读取调用记录…</p>}
        {!loading && !segments.length && (
          <p className="run-hint">{running ? '等待首条回复…' : '暂无公开发言。'}</p>
        )}
        {renderRows()}
      </div>
      {!follow && canJump && (
        <button type="button" className="process-latest" onClick={scrollToLatest}
          aria-label={latestLabel} title={latestLabel}>
          <Icon name="chevron-down" size={14} />
        </button>
      )}
    </div>
  );

  function rowSpacing(index: number) {
    const { segment, part } = rows[index];
    if (!index || part) return 0;
    const previous = rows[index - 1].segment.kind;
    if ((previous === 'tools' && segment.kind === 'text') ||
        (previous === 'text' && segment.kind === 'tools')) return 6;
    return 18;
  }

  function renderRows() {
    if (!virtual) return rows.map(renderRow);
    return (
      <div style={{ height, position: 'relative' }}>
        {list.getVirtualItems().map(item => (
          <div key={item.key} data-index={item.index} ref={list.measureElement}
            style={{ position: 'absolute', top: 0, width: '100%', transform: 'translateY(' + item.start + 'px)',
              paddingTop: rowSpacing(item.index) }}>
            {renderRow(rows[item.index], item.index)}
          </div>
        ))}
      </div>
    );
  }

  function renderRow({ segment, part, count, key }: ProcessRow, rowIndex: number) {
    const spacing = virtual ? undefined : { marginTop: rowSpacing(rowIndex) };
    if (segment.kind === 'brief')
      return <div key={key} className="process-user" aria-label="我的需求">{segment.text}</div>;
    const id = segment.speaker;
    const name = (id && labels.get(id)) || segment.speakerLabel || '助手';
    const index = (id && positions.get(id)) || 0;
    const header = headers.get(segment.id);
    const avatar = !part && header && <Speaker name={name} index={index} round={header.round} />;
    if (segment.kind === 'text') {
      const { discussionType } = segment;
      const conclusion = discussionType === 'discussion.summary' || discussionType === 'discussion.conclusion';
      return (
        <article key={key} className="process-segment process-text" style={spacing}>
          {!part && conclusion && <div className="process-divider">{discussionType === 'discussion.summary' ? '讨论汇总' : '议题结论'}</div>}
          {avatar}
          <Speech segment={segment}
            cache={cache} multipart={count > 1} pause={() => setFollow(false)}
            expanded={expanded.has(segment.id)} setExpanded={value => setExpanded(previous => {
              const next = new Set(previous);
              if (value) next.add(segment.id);
              else next.delete(segment.id);
              return next;
            })} />
        </article>
      );
    }
    if (segment.kind === 'compression') {
      const count = segment.messages ? segment.messages + ' 条历史消息' : segment.steps + ' 组历史记录';
      return (
        <section key={key} className="process-segment process-tools">
          {avatar}
          <details className="process-compression"
            onToggle={event => { if (event.currentTarget.open) setFollow(false); }}>
            <summary>
              上下文已压缩 · {count}（约减少 {(segment.before - segment.after).toLocaleString('zh-CN')} tokens）
            </summary>
            <p>预计输入从 {segment.before.toLocaleString('zh-CN')} 降至 {segment.after.toLocaleString('zh-CN')} tokens。原始记录仍可回看。</p>
          </details>
        </section>
      );
    }
    if (segment.kind === 'tools') {
      const expanded = open.has(segment.id);
      const failures = segment.tools.filter((tool) => /fail|error|exception|denied/.test(tool.status ?? '')).length;
      return (
        <section key={key} className={'process-segment process-tools is-' + segment.tone} style={spacing}>
          {avatar}
          <button
            type="button"
            className="process-tools-head"
            aria-expanded={expanded}
            onClick={() => {
              if (!expanded) setFollow(false);
              setOpen((current) => {
                const next = new Set(current);
                if (next.has(segment.id)) next.delete(segment.id);
                else next.add(segment.id);
                return next;
              });
            }}
          >
            <Icon name={segment.active ? 'arrow-repeat' : expanded ? 'chevron-down' : 'chevron-right'} size={13} />
            <span>
              <span className="process-activity-label">{segment.summary}</span>
              {segment.tone === 'warn' && ' · 等待处理'}
              {failures > 0 && <span className="tool-failed"> · {failures} 次失败</span>}
              {failures > 0 && segment.tools.at(-1)?.status === 'success' && ' · 最后一次成功'}
            </span>
          </button>
          {expanded && <ToolActivityList tools={segment.tools} activities={segment.activities} />}
        </section>
      );
    }
    return (
      <section key={key} className="process-segment process-interaction" aria-label={segment.title}>
        {avatar}
        {segment.questions.map((question) => (
          <div className="process-pair" key={question.id}>
            <div className="process-bubble">{question.question}</div>
            {question.answer && <div className="process-user" aria-label="我的回答">{question.answer}</div>}
          </div>
        ))}
        {segment.status !== 'answered' && (
          <small>{segment.status === 'pending' ? '待回答' : '提问已结束'}</small>
        )}
      </section>
    );
  }
}
