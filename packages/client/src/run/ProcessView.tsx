import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Interaction, Trace } from '@weave/contracts';
import { createFragmentStore, type FragmentStore } from '../conversation/discussionRows';
import Icon from '../primitives/Icon';
import MarkdownText from '../primitives/MarkdownText';
import { toolFailure } from './RunTrace';
import {
  filterProcessSegments,
  processHistory,
  withLiveFragments,
  processSpeakers,
  speakerLabels,
  toolActivity,
  type ProcessToolGroupSegment,
  type ProcessTextSegment,
} from './processModel';

const emptyStream = createFragmentStore();

function Speech({ segment, pause }: { segment: ProcessTextSegment; pause: () => void }) {
  const { rationale, context } = segment;
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const element = content.current!;
    const measure = () => {
      const line = parseFloat(getComputedStyle(element).lineHeight);
      setLong(element.offsetHeight > 4 * line + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      {(segment.reasoning || segment.summary) && (
        <details className="process-rationale" onToggle={(event) => { if (event.currentTarget.open) pause(); }}>
          <summary>
            <Icon name="stars" size={13} />
            {segment.reasoning ? '模型思考' : '模型思考摘要'}
            <Icon name="chevron-right" size={11} />
          </summary>
          <div>
            {segment.summary && <p>{segment.summary}</p>}
            {segment.reasoning && <p>{segment.reasoning}</p>}
          </div>
        </details>
      )}
      {(rationale || context) && (
        <details className="process-rationale" onToggle={(event) => { if (event.currentTarget.open) pause(); }}>
          <summary>
            <Icon name={rationale ? 'stars' : 'chat-dots'} size={13} />
            {rationale ? '思考摘要' : '发言背景'}
            {context?.round != null && <small>第 {context.round} 轮</small>}
            <Icon name="chevron-right" size={11} />
          </summary>
          <div>
            {context?.topic && <p>议题 · {context.topic}</p>}
            {context?.question && <p>主持人提问 · {context.question}</p>}
            {rationale && <p>{rationale}</p>}
          </div>
        </details>
      )}
      <div className="process-bubble">
        <div id={id} className={long && !expanded ? 'process-preview' : undefined}
          onFocusCapture={() => { if (long && !expanded) { pause(); setExpanded(true); } }}>
          <div ref={content} className="process-content"><MarkdownText text={segment.text} /></div>
        </div>
        {long && (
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
        {segment.streaming && <small className="process-streaming">{segment.text ? '正在接收…' : '正在思考…'}</small>}
      </div>
    </>
  );
}

function Speaker({ name, index }: { name: string; index: number }) {
  return (
    <div className="process-speaker" data-color={index % 6}>
      <span aria-hidden="true">{name.startsWith('成员 ') ? index + 1 : Array.from(name)[0]}</span>
      <strong>{name}</strong>
    </div>
  );
}

export function ToolActivityList({ tools }: Pick<ProcessToolGroupSegment, 'tools'>) {
  return (
    <div className="process-tools-body">
      {tools.map((tool, index) => {
        const { label, description, category, result } = toolActivity(tool);
        const failed = /fail|error|exception|denied/.test(tool.status ?? '');
        const state = failed ? (toolFailure(tool) === 'CANCELLED' ? '已取消' : toolFailure(tool) || '失败')
          : /waiting|paused|pending|unknown/.test(tool.status ?? '') ? '等待处理'
          : tool.status === 'cancelled' ? '已取消'
          : !tool.status || tool.status === 'running' ? '进行中' : '';
        const icon = { command: 'terminal', read: 'file-earmark-text', write: 'vector-pen', other: 'wrench' } as const;
        const key = tool.evidenceRef ?? tool.id + ':' + index;
        const row = <>
          <Icon name={icon[category]} size={14} />
          <span>{label}</span>
          {description && <span className="process-tool-preview">· {description}</span>}
          {state && <span className={failed ? 'tool-failed' : undefined}>{state}</span>}
        </>;
        if (!description && !result) return <div key={key} className="process-tool-row">{row}</div>;
        return (
          <details className="process-tool" key={key}>
            <summary className="process-tool-row">{row}</summary>
            {description && <p>{description}</p>}
            {result && <p>{result}</p>}
          </details>
        );
      })}
    </div>
  );
}

/**
 * Shared single-agent / multi-agent process reading view.
 *
 * - Chronological replies with grouped, collapsible tool activity (groups default collapsed).
 * - Multi-agent nodes expose a speaker filter ("全部 Agent") over complete groups.
 * - Follows new content while the reader stays at the bottom; scrolling up pauses following and
 *   shows "回到最新" with an unread count.
 */
export default function ProcessView({
  toolbar,
  entries,
  brief,
  discussion,
  interactions,
  slotId,
  fragments = emptyStream,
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
  running?: boolean;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
}) {
  const history = useMemo(
    () => processHistory({ entries, discussion, interactions, slotId }),
    [entries, discussion, interactions, slotId],
  );
  const live = useSyncExternalStore(fragments.subscribe, fragments.getSnapshot, fragments.getSnapshot);
  const segments = useMemo(() => withLiveFragments(history, running ? live : undefined), [history, live, running]);
  const speakers = useMemo(() => processSpeakers(segments), [segments]);
  const labels = useMemo(() => speakerLabels(segments), [segments]);
  const positions = useMemo(() => new Map(speakers.map((speaker, i) => [speaker.id, i])), [speakers]);
  const [filter, setFilter] = useState<string>('');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [follow, setFollow] = useState(true);
  const [unread, setUnread] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  const previousCount = useRef(0);
  const visible = useMemo(() => filterProcessSegments(segments, filter || undefined), [segments, filter]);
  const multi = speakers.length > 1;

  useEffect(() => {
    // A speaker that disappears (queue change / node switch) resets the filter.
    if (filter && !speakers.some((speaker) => speaker.id === filter)) setFilter('');
  }, [filter, speakers]);

  const last = visible.at(-1);
  const tail = last?.kind === 'text' ? last.text : last?.kind === 'tools' ? last.summary : last?.id;
  useEffect(() => {
    const element = body.current;
    if (!element) return;
    const delta = visible.length - previousCount.current;
    previousCount.current = visible.length;
    if (follow) {
      element.scrollTop = element.scrollHeight;
      return;
    }
    if (delta > 0) setUnread((value) => value + delta);
  }, [visible.length, follow, tail, filter]);

  useEffect(() => {
    previousCount.current = 0;
    setFollow(true);
    setUnread(0);
    setOpen(new Set());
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
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
    setFollow(nearBottom);
    if (nearBottom) setUnread(0);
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
        {brief && <div className="process-user" aria-label="我的需求">{brief}</div>}
        {loading && !segments.length && <p role="status" className="run-hint">正在读取调用记录…</p>}
        {!loading && !segments.length && (
          <p className="run-hint">{running ? '等待首条回复…' : '暂无公开发言。'}</p>
        )}
        {visible.map((segment) => {
          const id = segment.speaker;
          const name = (id && labels.get(id)) || segment.speakerLabel || '助手';
          const index = (id && positions.get(id)) || 0;
          if (segment.kind === 'text') {
            return (
              <article key={segment.id} className="process-segment process-text">
                <Speaker name={name} index={index} />
                <Speech segment={segment} pause={() => setFollow(false)} />
              </article>
            );
          }
          if (segment.kind === 'compression') {
            const count = segment.messages ? segment.messages + ' 条历史消息' : segment.steps + ' 组历史记录';
            return (
              <details key={segment.id} className="process-segment process-tools process-compression"
                onToggle={event => { if (event.currentTarget.open) setFollow(false); }}>
                <summary>
                  {multi && id && name + ' · '}上下文已压缩 · {count}（约减少 {(segment.before - segment.after).toLocaleString('zh-CN')} tokens）
                </summary>
                <p>预计输入从 {segment.before.toLocaleString('zh-CN')} 降至 {segment.after.toLocaleString('zh-CN')} tokens。原始记录仍可回看。</p>
              </details>
            );
          }
          if (segment.kind === 'tools') {
            const expanded = open.has(segment.id);
            const failures = segment.tools.filter((tool) => /fail|error|exception|denied/.test(tool.status ?? '')).length;
            return (
              <section key={segment.id} className={'process-segment process-tools is-' + segment.tone}>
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
                    {multi && id && name + ' · '}
                    {segment.summary}
                    {segment.tone === 'warn' && ' · 等待处理'}
                    {failures > 0 && <span className="tool-failed"> · {failures} 次失败</span>}
                    {failures > 0 && segment.tools.at(-1)?.status === 'success' && ' · 最后一次成功'}
                  </span>
                </button>
                {expanded && <ToolActivityList tools={segment.tools} />}
              </section>
            );
          }
          return (
            <section key={segment.id} className="process-segment process-interaction" aria-label={segment.title}>
              <Speaker name={id ? name : '提问'} index={index} />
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
        })}
        {!follow && (
          <button type="button" className="proj-btn process-latest" onClick={scrollToLatest}>
            回到最新{unread > 0 ? '（' + unread + ' 条未读）' : ''}
          </button>
        )}
      </div>
    </div>
  );
}
