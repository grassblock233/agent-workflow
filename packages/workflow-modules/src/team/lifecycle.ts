import { settle, type Assignment, type Team } from './board';
import type { ExecutionBoard, TeamRuntime } from './plan';

export async function stopAssignment(
  rt: TeamRuntime,
  b: ExecutionBoard,
  t: Team,
  a: Assignment,
  reason: string,
) {
  const m = t.members.find((member) => member.id === a.member);
  settle(t, a, reason, { released: reason });
  if (m) await rt.stopCall(m.instance, b.slot);
}
export async function stopTeam(rt: TeamRuntime, b: ExecutionBoard, t: Team, reason: string) {
  await Promise.all(
    t.assignments.filter((a) => a.ended === undefined).map((a) => stopAssignment(rt, b, t, a, reason)),
  );
}
export function endBoard(board: ExecutionBoard, status: string, reason?: string) {
  const cause =
    status === 'completed'
      ? '运行结束'
      : status === 'cancelled'
        ? '运行已取消'
        : '运行中止' + (reason ? ' · ' + reason : '');
  for (const team of board.teams) {
    if (team.status === 'closed') continue;
    team.status = 'closed';
    for (const member of team.members) member.status = 'released';
    for (const assignment of team.assignments) {
      if (assignment.ended !== undefined) continue;
      delete assignment.report;
      assignment.blocked = cause;
      assignment.ended = Date.now();
    }
  }
}
