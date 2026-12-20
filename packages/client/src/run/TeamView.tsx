import { useId, useRef, useState } from 'react';
import type { TeamBoardView } from '@weave/contracts';

function messageBody(body: string) {
  try {
    const result = JSON.parse(body);
    if (
      result &&
      typeof result.text === 'string' &&
      typeof result.sha === 'string' &&
      typeof result.unchanged === 'boolean' &&
      Object.keys(result).length === 3
    )
      return (
        <>
          {result.text}
          <br />
          <small>
            {result.unchanged ? '无变更' : '已提交'} · <code>{result.sha}</code>
          </small>
        </>
      );
  } catch {
    /* Ordinary messages contain plain text. */
  }
  return body;
}

const states: Record<string, string> = {
  idle: '待命',
  running: '执行中',
  waiting: '等待',
  released: '已销毁',
  closed: '已结束',
  active: '执行中',
  blocked: '阻塞',
  handed: '已移交',
  revise: '提出修改',
  cancel: '取消',
  automatic: '自动批准',
  approved: '已批准',
};
export default function TeamView({ board, version }: { board: TeamBoardView; version?: number }) {
  const arrow = useId();
  const detail = useRef(new Map<string, HTMLDetailsElement>());
  const show = (key: string) => {
    const el = detail.current.get(key);
    if (!el) return;
    el.open = true;
    el.scrollIntoView({ block: 'nearest' });
  };
  const [selected, setSelected] = useState<number>();
  const [tab, setTab] = useState('团队图');
  const [messages, setMessages] = useState(true);
  const plan = board.plans.find((p) => p.version === (selected ?? version)) ?? board.plans.at(-1);
  if (!plan) return <p>尚未生成团队</p>;
  const team = board.teams.find((t) => t.version === plan.version);
  const tasks = team?.tasks ?? plan.tasks;
  const name = (id: string) => team?.members.find((m) => m.id === id)?.name ?? '编排器';
  const links = new Map<string, NonNullable<typeof team>['messages']>();
  for (const m of team?.messages ?? []) {
    const key = JSON.stringify([m.from, m.to]);
    if (!links.has(key)) links.set(key, []);
    links.get(key)!.push(m);
  }
  const nodes = [{ id: board.instance, name: '编排器', status: '' }, ...(team?.members ?? [])];
  const routes = [...links]
    .map(([key, rows]) => ({
      key,
      rows,
      from: nodes.findIndex((n) => n.id === rows[0].from),
      to: nodes.findIndex((n) => n.id === rows[0].to),
    }))
    .filter((r) => r.from >= 0 && r.to >= 0);
  return (
    <section className="team-view">
      <select
        aria-label="查看计划版本"
        value={selected ?? ''}
        onChange={(e) => setSelected(Number(e.target.value) || undefined)}
      >
        <option value="">跟随当前计划</option>
        {board.plans.map((p) => (
          <option key={p.version} value={p.version}>
            计划 v{p.version}
          </option>
        ))}
      </select>
      <h4>
        计划 v{plan.version} · {plan.decision ? states[plan.decision.kind] : '待确认'}{' '}
        {team && ' · 第 ' + team.generation + ' 代 · ' + states[team.status]}
      </h4>
      <p>
        {plan.reason} {plan.decision?.opinion}
      </p>
      {!team && <p>计划预览 · {plan.members.map((m) => m.name + ' (' + m.template + ')').join('、')}</p>}
      <nav>
        {['团队图', '任务清单', '消息'].map((t) => (
          <button
            key={t}
            type="button"
            className="proj-btn"
            aria-pressed={tab === t}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </nav>
      {tab === '团队图' && (
        <>
          {team && (
            <div className="team-diagram" key={team.id}>
              <svg
                width={messages ? Math.max(274, 186 + routes.length * 26) : 185}
                height={nodes.length * 48}
                aria-label="团队成员与定向消息"
              >
                <defs>
                  <marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                    <path d="M0 0L7 3.5L0 7Z" fill="currentColor" />
                  </marker>
                </defs>
                {nodes.map((member, i) => (
                  <g
                    key={member.id}
                    transform={'translate(2,' + (i * 48 + 4) + ')'}
                    role={i ? 'button' : undefined}
                    tabIndex={i ? 0 : undefined}
                    onClick={() => show(member.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') show(member.id);
                    }}
                  >
                    <title>{member.name}</title>
                    <rect width={144} height={39} rx={6} fill="var(--surface)" stroke="var(--line-strong)" />
                    <text x={8} y={16}>
                      {member.name.length > 10 ? member.name.slice(0, 9) + '…' : member.name}
                    </text>
                    <text x={8} y={32} fill="var(--muted)">
                      {states[member.status] ?? '负责分派'}
                    </text>
                  </g>
                ))}
                {messages &&
                  routes.map(({ key, rows, from, to }, i) => {
                    const x = 172 + i * 26,
                      y = from * 48 + 18,
                      v = to * 48 + 30;
                    const label = name(rows[0].from) + ' → ' + name(rows[0].to) + ' · ' + rows.length + ' 条';
                    const d = 'M146 ' + y + ' H' + x + ' V' + v + ' H148';
                    return (
                      <g
                        key={key}
                        role="button"
                        tabIndex={0}
                        aria-label={label}
                        onClick={() => show(key)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') show(key);
                        }}
                      >
                        <title>{label}</title>
                        <path d={d} stroke="transparent" strokeWidth={10} fill="none" />
                        <path
                          d={d}
                          stroke="currentColor"
                          strokeDasharray="5 3"
                          fill="none"
                          markerEnd={'url(#' + arrow + ')'}
                        />
                        <circle cx={x} cy={(y + v) / 2} r={10} fill="var(--surface)" stroke="currentColor" />
                        <text x={x} y={(y + v) / 2 + 4} textAnchor="middle">
                          {rows.length}
                        </text>
                      </g>
                    );
                  })}
              </svg>
            </div>
          )}
          {team?.members.map((m) => (
            <details
              key={m.id}
              ref={(el) => {
                if (el) detail.current.set(m.id, el);
                else detail.current.delete(m.id);
              }}
            >
              <summary>
                {m.name} · {states[m.status]}
              </summary>
              <p>
                {m.template} · {m.model ?? '默认模型'}
              </p>
              {tasks
                .filter((task) => task.member === m.name)
                .map((task) => {
                  const tree = board.trees.find((t) => t.id === task.tree && t.version === plan.version);
                  return (
                    <p key={task.id}>
                      {task.id} · 工作树 {task.tree} · 依赖 {task.depends.join('、') || '无'} ·{' '}
                      {tree?.writer && tree.writer === task.assignment ? '持有写入权' : '无写入权'}
                    </p>
                  );
                })}
              {team.assignments
                .filter((a) => a.member === m.id)
                .map((a) => (
                  <p key={a.id}>
                    {a.task ?? '消息唤醒'} · {a.ended ? '已结算' : '调用中'} {a.invocation}{' '}
                    {a.blocked ?? a.text}
                  </p>
                ))}
            </details>
          ))}
          {[...new Set(tasks.map((t) => t.tree))].map((id) => {
            const tree = board.trees.find((t) => t.id === id && t.version === plan.version);
            const writer = team?.assignments.find((a) => a.id === tree?.writer);
            return (
              <section key={id}>
                <strong>工作树 {id}</strong>
                {tree && (
                  <p>
                    写入代次 {tree.generation} ·{' '}
                    {writer
                      ? name(writer.member) + ' 写入中'
                      : tree.writer
                        ? '汇总写入中'
                        : tree.removed
                          ? '已回收'
                          : '无写入者'}{' '}
                    {tree.reason && (
                      <>
                        <br />
                        {tree.reason}
                        <br />
                        保留路径 <code>{tree.path}</code>
                        <br />
                        请先核对分支 {tree.branch}
                        、未提交更改和在途操作，再决定是否清理。
                      </>
                    )}
                  </p>
                )}
                {tasks
                  .filter((t) => t.tree === id)
                  .map((t) => (
                    <p key={t.id}>
                      {t.depends.length > 0 && t.depends.join(' + ') + ' → '}
                      {t.id} · {t.title} · {t.member} {t.sha?.slice(0, 9)}
                    </p>
                  ))}
              </section>
            );
          })}
          <label>
            <input type="checkbox" checked={messages} onChange={(e) => setMessages(e.target.checked)} />
            显示消息连线
          </label>
        </>
      )}
      {tab === '任务清单' &&
        tasks.map((t) => (
          <section key={t.id}>
            <strong>
              {t.id} · {t.title} · 修订 {t.revision}
            </strong>
            <p>{t.description}</p>
            <p>
              负责人 {t.member} · 工作树 {t.tree} · 依赖 {t.depends.join('、') || '无'}
            </p>
            <p>范围 {t.target}</p>
            <p>验证 {t.verification}</p>
            <p>
              {t.progress} {t.sha}
            </p>
          </section>
        ))}
      {(tab === '消息' || (tab === '团队图' && messages)) &&
        [...links].map(([k, rows]) => (
          <details
            key={k}
            className="team-link"
            ref={(el) => {
              if (el) detail.current.set(k, el);
              else detail.current.delete(k);
            }}
          >
            <summary>
              {name(rows[0].from)} ⇢ {name(rows[0].to)} · {rows.length} 条
            </summary>
            {rows.map((m) => (
              <p key={m.id}>
                #{m.sequence} {m.delivered ? '已领取' : '未领取'} {m.task} · {messageBody(m.body)}
              </p>
            ))}
          </details>
        ))}
      {tab === '消息' && !links.size && <p>暂无消息</p>}
    </section>
  );
}
