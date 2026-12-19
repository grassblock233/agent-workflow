import { useEffect, useMemo, useRef, useState } from 'react';
import type { Interaction, Trace } from '@weave/contracts';
import type { Live } from '../conversation/discussionRows';
import Icon from '../primitives/Icon';
import MarkdownText from '../primitives/MarkdownText';
import { TraceTools } from './RunTrace';
import {
  filterProcessSegments,
  processSegments,
  processSpeakers,
  speakerLabels,
  type ProcessSegment,
  type ProcessSpeaker,
} from './processModel';

function speakerName(
  segment: ProcessSegment,
  labels: Map<string, string>,
  speakers: Map<string, ProcessSpeaker>,
): string | undefined {
  if (segment.kind === 'interaction' || !segment.speaker) return undefined;
  return labels.get(segment.speaker) ?? speakers.get(segment.speaker)?.label ?? segment.speaker;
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
  entries,
  discussion,
  interactions,
  slotId,
  fragments,
  running = false,
  loading = false,
  error,
  onRetry,
}: {
  entries: readonly Trace[];
  discussion?: readonly Trace[];
  interactions?: readonly Interaction[];
  slotId?: string;
  fragments?: Live;
  running?: boolean;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
}) {
  const segments = useMemo(
    () => processSegments({ entries, discussion, interactions, slotId, fragments }),
    [entries, discussion, interactions, slotId, fragments],
  );
  const speakers = useMemo(() => processSpeakers(segments), [segments]);
  const labels = useMemo(() => speakerLabels(segments), [segments]);
  const speakerMap = useMemo(() => new Map(speakers.map((speaker) => [speaker.id, speaker])), [speakers]);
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
  }, [visible.length, follow]);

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

  return (
    <div className="process-view">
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
        {running && <small className="process-running">实时</small>}
      </div>
      <div className="process-body" ref={body} onScroll={onScroll} tabIndex={0} aria-label="节点公开过程">
        {loading && !segments.length && <p role="status" className="run-hint">正在读取调用记录…</p>}
        {!loading && !segments.length && (
          <p className="run-hint">没有公开回复、工具活动或提问记录；输入、输出与状态见上方。</p>
        )}
        {visible.map((segment) => {
          if (segment.kind === 'text') {
            const name = speakerName(segment, labels, speakerMap);
            return (
              <article key={segment.id} className={'process-segment process-text' + (segment.streaming ? ' is-streaming' : '')}>
                {name && <strong className="process-speaker">{name}</strong>}
                {multi && !name && segment.speaker && (
                  <strong className="process-speaker">{labels.get(segment.speaker) ?? segment.speaker}</strong>
                )}
                <MarkdownText text={segment.text} />
                {segment.streaming && <small className="process-streaming">正在接收…</small>}
              </article>
            );
          }
          if (segment.kind === 'tools') {
            const name = speakerName(segment, labels, speakerMap);
            const expanded = open.has(segment.id);
            return (
              <section key={segment.id} className={'process-segment process-tools is-' + segment.tone}>
                <button
                  type="button"
                  className="process-tools-head"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpen((current) => {
                      const next = new Set(current);
                      if (next.has(segment.id)) next.delete(segment.id);
                      else next.add(segment.id);
                      return next;
                    })
                  }
                >
                  <Icon name={segment.active ? 'arrow-repeat' : expanded ? 'chevron-down' : 'chevron-right'} size={12} />
                  <span>{segment.summary}</span>
                  {name && <small className="process-speaker">{name}</small>}
                </button>
                {expanded && (
                  <div className="process-tools-body">
                    <TraceTools tools={segment.tools as unknown as never[]} />
                  </div>
                )}
              </section>
            );
          }
          return (
            <section
              key={segment.id}
              className={'process-segment process-interaction is-' + segment.status}
              aria-label={segment.title}
            >
              <header>
                <Icon name="question-circle" size={13} />
                <strong>{segment.title}</strong>
                <small>{segment.status === 'pending' ? '待回答' : '已记录'}</small>
              </header>
              <ul>
                {segment.questions.map((question) => (
                  <li key={question.id}>
                    <span>{question.question}</span>
                    {question.answer !== undefined && <small>回答：{question.answer}</small>}
                  </li>
                ))}
              </ul>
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
