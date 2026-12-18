import Icon from '../primitives/Icon';
import { useState, useLayoutEffect, useRef, useMemo } from 'react';
import type { Values, Trace } from '@weave/contracts';
import MarkdownText from '../primitives/MarkdownText';
import { status } from '../api/index';
import { discussionGroups, type Live } from './discussionRows';

const names: Record<string, string> = {
  'discussion.topic': '主持人 · 议题',
  'discussion.selection': '主持人 · 点名',
  'discussion.speech': '公开发言',
  'discussion.summary': '主持人 · 汇总',
  'discussion.conclusion': '议题结论',
  'discussion.decision': '用户决定',
  'review.result': '独立审查',
};

export type DiscussionTraceFetcher = (
  node: string,
  invocation: string,
) => Promise<{ entries: Trace[]; more: boolean }>;

function Tools({
  node,
  invocation,
  open,
  fetchTrace,
}: {
  node: string;
  invocation: string;
  open: () => void;
  fetchTrace: DiscussionTraceFetcher;
}) {
  const [tools, set] = useState<Values[]>();
  const [more, next] = useState(false);
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  return (
    <details
      className="speech-tools"
      onToggle={async (e) => {
        if (!e.currentTarget.open || busy || tools) return;
        wait(true);
        fail('');
        try {
          const result = await fetchTrace(node, invocation);
          set(result.entries.flatMap((r) => (r.detail as { tools?: Values[] }).tools ?? []));
          next(result.more);
        } catch (e) {
          fail((e as Error).message);
        } finally {
          wait(false);
        }
      }}
    >
      <summary>工具调用</summary>
      {busy && <small>正在读取…</small>}
      {error && <p role="alert">{error}</p>}
      {tools?.map((tool, i) => (
        <p key={i}>
          <code>{String(tool.name)}</code> · {status(String(tool.status ?? '待执行'))}
        </p>
      ))}
      {tools && !tools.length && !more && <small>本次没有工具调用。</small>}
      {more && <button onClick={open}>打开报告查看更多</button>}
    </details>
  );
}

type Reading = { top: number; follow: boolean; expanded: Record<string, boolean>; seen: number };
export function Discussion({
  id,
  entries,
  open,
  locate,
  live,
  phase,
  running,
  fetchTrace,
}: {
  id: string;
  entries: Trace[];
  open: (id: string, invocation?: string) => void;
  locate: (node: string) => void;
  live: Live;
  phase: string;
  running: boolean;
  fetchTrace: DiscussionTraceFetcher;
}) {
  const key = 'weave.discussion.' + id;
  const [memory] = useState<Reading>(() => {
    const initial = { top: 0, follow: true, expanded: {}, seen: entries.length };
    try {
      return { ...initial, ...JSON.parse(sessionStorage.getItem(key) ?? '{}') };
    } catch {
      return initial;
    }
  });
  const box = useRef<HTMLElement>(null);
  const [unread, count] = useState(0);
  const [following, follow] = useState(memory.follow);
  const groups = useMemo(() => discussionGroups(entries), [entries]);
  const latest = entries.at(-1);
  const previews = running
    ? Object.entries(live).filter(
        ([inv, part]) =>
          !!part.publicSpeaker &&
          !entries.some((r) => r.type === 'discussion.speech' && (r.detail as Values).invocationId === inv),
      )
    : [];
  const tail = previews.map(([, p]) => p.text).join('');
  const save = () => {
    try {
      sessionStorage.setItem(key, JSON.stringify(memory));
    } catch {
      // Reading position is optional when storage is unavailable.
    }
  };
  useLayoutEffect(() => {
    const el = box.current!;
    el.scrollTop = memory.follow ? el.scrollHeight : memory.top;
    window.addEventListener('pagehide', save);
    return () => {
      window.removeEventListener('pagehide', save);
      save();
    };
  }, [memory]);
  useLayoutEffect(() => {
    const el = box.current!;
    if (memory.follow) {
      el.scrollTop = el.scrollHeight;
      memory.seen = entries.length;
    } else count(Math.max(0, entries.length - memory.seen));
  }, [entries.length, tail]);
  function read() {
    const el = box.current!;
    memory.top = el.scrollTop;
    memory.follow = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (following && !memory.follow) {
      for (const group of groups) {
        memory.expanded[group.rows[0].id] ??= group.rows.at(-1) === latest;
      }
    }
    follow(memory.follow);
    if (memory.follow) {
      count(0);
      memory.seen = entries.length;
    }
  }
  return (
    <section ref={box} className="page discussion" onScroll={read} aria-label="群聊讨论">
      {!entries.length && <p className="notice">{phase} · 暂无公开发言。</p>}
      {groups.map(({ rows, title }) => {
        const groupId = rows[0].id;
        const active = rows.at(-1) === latest;
        const expanded = memory.expanded[groupId] ?? active;
        return (
          <details
            key={groupId}
            open={expanded}
            className="topic"
            onToggle={(e) => {
              if (e.target === e.currentTarget && e.currentTarget.open !== expanded)
                memory.expanded[groupId] = e.currentTarget.open;
            }}
          >
            <summary>
              {title} <small>{rows.filter((r) => r.type === 'discussion.speech').length} 次发言</small>
            </summary>
            {rows.map((row) => {
              const d = row.detail as Values;
              const name = String(d.role ?? names[row.type] ?? row.type);
              const invocation = d.invocationId as string | undefined;
              const report = () => open(row.nodeInvocationId, invocation);
              return (
                <article key={row.id} className={row.type === 'discussion.conclusion' ? 'conclusion' : ''}>
                  <header>
                    <span className="avatar" aria-hidden>
                      {Array.from(name)[0]}
                    </span>
                    <strong>{name}</strong>
                    {d.round != null && <small>第 {String(d.round)} 轮</small>}
                    {d.version != null && <small>v{String(d.version)}</small>}
                    <small>{new Date(row.time).toLocaleTimeString()}</small>
                    <button onClick={() => locate(row.nodeInvocationId)}>定位节点</button>
                    <button onClick={report}>报告</button>
                  </header>
                  <MarkdownText
                    text={
                      String(d.text ?? '') +
                      (row.type === 'discussion.selection' ? '　@' + String(d.agent) : '')
                    }
                  />
                  {Array.isArray(d.issues) &&
                    d.issues.map((issue, i) => (
                      <p className="notice" key={i}>
                        {issue.blocking ? '阻塞' : '建议'} · {String(issue.item)} · {String(issue.reason)}
                      </p>
                    ))}
                  {invocation &&
                    (row.type === 'discussion.speech' || row.type === 'discussion.summary') && (
                      <Tools
                        node={row.nodeInvocationId}
                        invocation={invocation}
                        open={report}
                        fetchTrace={fetchTrace}
                      />
                    )}
                </article>
              );
            })}
          </details>
        );
      })}
      {previews.map(([inv, part]) => (
        <article key={inv} className="speaking">
          <strong>{part.publicSpeaker!.role} 正在发言</strong>
          <small> · {part.publicSpeaker!.topic} · 实时片段</small>
          <p>{part.text}</p>
        </article>
      ))}
      {!following && (
        <button
          className="new-messages"
          onClick={() => {
            const el = box.current!;
            el.scrollTop = el.scrollHeight;
            read();
          }}
        >
          {unread ? '查看 ' + unread + ' 条新消息' : '返回最新消息'} <Icon name="arrow-down" size={14} />
        </button>
      )}
    </section>
  );
}
