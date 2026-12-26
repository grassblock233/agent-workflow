import { useRunTrace } from '../run/useRunTrace';
import type { TeamBoardView, Trace, Snapshot } from '@weave/contracts';
import { formatDuration } from '../run/runLogic';

export function teamEvents(boards: TeamBoardView[] = []) {
  return boards.flatMap(board => board.teams.flatMap(team => {
    const members = new Map(team.members.map(member => [member.id, member.name]));
    const tasks = new Map(team.tasks.map(task => [task.id, task.title]));
    return team.assignments.flatMap(a => {
      const info = {
        member: members.get(a.member) ?? a.member, task: a.task ? tasks.get(a.task) ?? a.task : '协作',
        generation: team.generation, id: team.id + '/' + a.id,
      };
      const start = { ...info, time: a.started, state: '开始', duration: undefined };
      return a.ended == null ? [start] : [start, { ...info, time: a.ended,
        state: a.blocked ? '阻塞' : a.released ? '释放' : '结束', duration: Math.max(0, a.ended - a.started) }];
    });
  })).sort((a, b) => a.time - b.time);
}

export function requestEvents(entries: readonly Trace[]) {
  return entries.flatMap(row => {
    if (row.type !== 'business' && row.type !== 'summary') return [];
    const data = row.detail as { agent?: string; endedAt?: string; model?: string };
    const time = Date.parse(row.time);
    if (!Number.isFinite(time)) return [];
    const info = { id: row.id, member: data?.agent ?? row.nodeInvocationId, generation: undefined,
      task: (row.type === 'summary' ? '上下文摘要' : '模型请求') + (data?.model ? ' · ' + data.model : '') };
    const start = { ...info, state: '发起', time, duration: undefined };
    const end = Date.parse(data?.endedAt ?? '');
    return Number.isFinite(end) && end >= time
      ? [start, { ...info, state: '返回', time: end, duration: end - time }] : [start];
  });
}

export default function TeamTimeline({ projectId, run }: { projectId: string; run?: Snapshot }) {
  const { entries, loading, error, reload } = useRunTrace(projectId, run?.id ?? '', {}, run?.version, !!run, true);
  const events = [...teamEvents(run?.boards), ...requestEvents(entries)].sort((a, b) => a.time - b.time);
  return <>
    {error && <p role="alert">模型时间线加载失败 <button className="proj-btn" onClick={reload}>重试</button></p>}
    {loading && run && <p role="status">正在读取执行记录…</p>}
    {!events.length && !error && (!run || !loading) && <p className="studio-bottom-note">暂无 Agent 执行记录。</p>}
    <ol style={{ padding: '0 12px', listStyle: 'none' }} aria-label="团队成员执行时间线">
    {events.map(event => (
      <li key={event.id + event.state} style={{ padding: '6px 10px', borderLeft: '2px solid var(--accent)', overflowWrap: 'anywhere' }}>
        <small>{new Date(event.time).toLocaleString('zh-CN')}{event.generation != null && ' · 第 ' + event.generation + ' 代'}</small>
        {' · '}<strong>{event.member}</strong> · {event.state} · {event.task}
        {event.duration != null && ' · 耗时 ' + formatDuration(event.duration)}
      </li>
    ))}
  </ol></>;
}
