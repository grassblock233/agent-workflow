import { createHash, randomUUID } from 'node:crypto';

export type MemberSpec = { name: string; template: string; model?: string };
export type TaskSpec = {
  id: string;
  title: string;
  description: string;
  depends: string[];
  member: string;
  tree: string;
  target: string;
  verification: string;
};
export type Draft = {
  members: MemberSpec[];
  tasks: (TaskSpec & { revision: number })[];
  reason: string;
  reuse?: string;
};
export type Plan = Draft & {
  slot?: string;
  id: string;
  version: number;
  previous?: number;
  digest: string;
  decision?: { kind: 'approved' | 'automatic' | 'revise' | 'cancel'; opinion: string };
};
export type Member = MemberSpec & {
  id: string;
  instance: string;
  status: 'idle' | 'running' | 'waiting' | 'released';
};
export type Assignment = {
  id: string;
  member: string;
  task?: string;
  invocation?: string;
  files?: string[];
  problem?: string;
  inboxWait?: string;
  resume?: string;
  started: number;
  ended?: number;
  waits?: string[];
  text?: string;
  blocked?: string;
  sha?: string;
  unchanged?: boolean;
};
export type Message = {
  id: string;
  key: string;
  from: string;
  to: string;
  sequence: number;
  body: string;
  wake: boolean;
  task?: string;
  delivered?: string;
};
export type Team = {
  id: string;
  generation: number;
  version: number;
  status: 'active' | 'blocked' | 'handed' | 'closed';
  members: Member[];
  assignments: Assignment[];
  messages: Message[];
  wakes: number;
  extraWakes?: number;
  consultation?: { key: string; reason: string; waits?: string[] };
  tasks: (TaskSpec & { revision: number; progress?: string; assignment?: string; sha?: string })[];
};
export type Board = {
  run: string;
  frame: string;
  owner: string;
  instance: string;
  design: string;
  limits: { members: number; concurrency: number; wakes: number };
  draft?: Draft;
  removed?: { id: string; revision: number }[];
  plans: Plan[];
  teams: Team[];
};
function ensure(ok: unknown, code: string): asserts ok {
  if (!ok) throw Error(code);
}
function label(value: string) {
  ensure(/^[a-zA-Z0-9-]{1,64}$/.test(value), 'INVALID_ID');
}
export function startDraft(board: Board, reason: string) {
  const last = board.plans.at(-1);
  ensure(
    !board.draft &&
      (!last ||
        last.decision?.kind === 'revise' ||
        (board.teams.at(-1)?.status === 'closed' && board.teams.at(-1)?.version === last.version)),
    'PLAN_STALE',
  );
  return (board.draft =
    last?.decision?.kind === 'revise'
      ? {
          members: structuredClone(last.members),
          tasks: structuredClone(last.tasks),
          reason,
          ...(last.reuse && { reuse: last.reuse }),
        }
      : { members: [], tasks: [], reason });
}
export function propose(board: Board, spec: MemberSpec) {
  const draft = board.draft;
  ensure(draft, 'PLAN_STALE');
  ensure(
    spec.name.trim() && spec.template.trim() && !draft.members.some((m) => m.name === spec.name),
    'INVALID_MEMBER',
  );
  ensure(draft.members.length < board.limits.members, 'MEMBER_LIMIT');
  draft.members.push(structuredClone(spec));
}
export function replaceMember(board: Board, spec: MemberSpec) {
  const draft = board.draft;
  ensure(draft, 'PLAN_STALE');
  const index = draft.members.findIndex((m) => m.name === spec.name);
  ensure(index >= 0 && spec.template.trim(), 'INVALID_MEMBER');
  draft.members[index] = structuredClone(spec);
}
export function removeMember(board: Board, name: string) {
  const draft = board.draft;
  ensure(draft, 'PLAN_STALE');
  ensure(
    draft.members.some((m) => m.name === name),
    'UNKNOWN_MEMBER',
  );
  ensure(!draft.tasks.some((t) => t.member === name), 'MEMBER_IN_USE');
  draft.members = draft.members.filter((m) => m.name !== name);
}
export function removeTask(board: Board, id: string, revision: number) {
  const draft = board.draft;
  ensure(draft?.tasks.find((t) => t.id === id)?.revision === revision, 'PLAN_STALE');
  ensure(!draft.tasks.some((t) => t.depends.includes(id)), 'TASK_IN_USE');
  (board.removed ??= []).push({ id, revision });
  draft.tasks = draft.tasks.filter((t) => t.id !== id);
}
function dependencies(tasks: TaskSpec[]) {
  const graph = new Map(tasks.map((t) => [t.id, t]));
  const closure = new Map<string, Set<string>>();
  const pending = new Set<string>();
  function visit(id: string): Set<string> {
    const done = closure.get(id);
    if (done) return done;
    const task = graph.get(id);
    ensure(task, 'UNKNOWN_DEPENDENCY');
    ensure(!pending.has(id), 'CYCLIC_DEPENDENCY');
    pending.add(id);
    const all = new Set(task.depends);
    ensure(all.size === task.depends.length, 'DUPLICATE_DEPENDENCY');
    for (const dep of task.depends) for (const item of visit(dep)) all.add(item);
    pending.delete(id);
    closure.set(id, all);
    return all;
  }
  for (const task of tasks) visit(task.id);
  return closure;
}
export function putTask(board: Board, task: TaskSpec, expected?: number) {
  const draft = board.draft;
  ensure(draft, 'PLAN_STALE');
  label(task.tree);
  label(task.id);
  ensure(
    [task.title, task.description, task.target, task.verification].every((v) => v.trim()),
    'INVALID_TASK',
  );
  ensure(
    draft.members.some((m) => m.name === task.member),
    'UNKNOWN_MEMBER',
  );
  const previous = draft.tasks.find((t) => t.id === task.id);
  ensure(
    expected === undefined ? !previous : previous?.revision === expected,
    expected === undefined ? 'DUPLICATE_TASK' : 'PLAN_STALE',
  );
  const next = {
    ...structuredClone(task),
    revision: (previous?.revision ?? board.removed?.findLast((t) => t.id === task.id)?.revision ?? 0) + 1,
  };
  const tasks = previous ? draft.tasks.map((t) => (t === previous ? next : t)) : [...draft.tasks, next];
  dependencies(tasks);
  draft.tasks = tasks;
  return next.revision;
}
export function finalize(board: Board, slot?: string) {
  const draft = board.draft;
  ensure(draft?.tasks.length, 'EMPTY_PLAN');
  const deps = dependencies(draft.tasks);
  for (const [index, t] of draft.tasks.entries()) {
    ensure(
      draft.members.some((m) => m.name === t.member),
      'UNKNOWN_MEMBER',
    );
    for (const other of draft.tasks.slice(0, index))
      if (t.tree === other.tree)
        ensure(deps.get(t.id)!.has(other.id) || deps.get(other.id)!.has(t.id), 'WORKTREE_CONFLICT');
  }
  const previous = board.plans.at(-1);
  const data = {
    ...structuredClone(draft),
    slot,
    id: previous?.id ?? randomUUID(),
    version: board.plans.length + 1,
    previous: previous?.version,
  };
  const digest = createHash('sha256')
    .update(JSON.stringify([board.run, board.frame, board.owner, board.design, data]))
    .digest('hex');
  board.plans.push({ ...data, digest });
  delete board.draft;
  return board.plans.at(-1)!;
}
export function decide(board: Board, digest: string, decision: NonNullable<Plan['decision']>) {
  const plan = board.plans.at(-1);
  ensure(plan?.digest === digest && !plan.decision, 'PLAN_STALE');
  plan.decision = structuredClone(decision);
  if (decision.kind === 'revise') startDraft(board, decision.opinion);
}
export function activate(board: Board, create: (spec: MemberSpec) => string) {
  const plan = board.plans.at(-1);
  ensure(
    plan &&
      ['approved', 'automatic'].includes(plan.decision?.kind ?? '') &&
      !board.teams.some((t) => t.version === plan.version || t.status !== 'closed'),
    'PLAN_STALE',
  );
  const team: Team = {
    id: randomUUID(),
    generation: board.teams.length + 1,
    version: plan.version,
    status: 'active',
    messages: [],
    wakes: 0,
    members: plan.members.map((m) => ({ ...m, id: randomUUID(), instance: create(m), status: 'idle' })),
    tasks: structuredClone(plan.tasks),
    assignments: [],
  };
  board.teams.push(team);
  return team;
}
export function participant(team: Team, id: string) {
  const m = team.members.find((m) => m.id === id && m.status !== 'released');
  ensure(m && team.status !== 'closed', 'MEMBER_FORBIDDEN');
  return m;
}
export function mayWake(board: Board, team: Team) {
  return team.wakes < board.limits.wakes + (team.extraWakes ?? 0);
}
export function occupied(team: Team) {
  return team.members.filter((m) => m.status === 'running').length;
}
export function assign(board: Board, team: Team, memberId: string, taskId?: string) {
  ensure(team === board.teams.at(-1) && team.status === 'active', 'TEAM_INACTIVE');
  const m = participant(team, memberId);
  ensure(m.status === 'idle', 'MEMBER_BUSY');
  ensure(occupied(team) < board.limits.concurrency, 'CONCURRENCY_LIMIT');
  const task = team.tasks.find((t) => t.id === taskId);
  if (taskId !== undefined) {
    ensure(task && task.member === m.name && !task.assignment, 'TASK_FORBIDDEN');
    ensure(
      task.depends.every((id) => team.tasks.some((d) => d.id === id && d.sha)),
      'DEPENDENCY_PENDING',
    );
  } else {
    ensure(
      team.messages.some((msg) => msg.to === memberId && !msg.delivered && msg.wake),
      'NO_WAKE',
    );
    ensure(mayWake(board, team), 'WAKE_LIMIT');
    team.wakes++;
  }
  const a: Assignment = { id: randomUUID(), member: m.id, task: taskId, started: Date.now() };
  if (task) {
    task.assignment = a.id;
    task.revision++;
  }
  m.status = 'running';
  team.assignments.push(a);
  return a;
}
export function progress(team: Team, memberId: string, id: string, revision: number, text: string) {
  const task = team.tasks.find((t) => t.id === id);
  ensure(
    task &&
      team.assignments.some(
        (a) => a.id === task.assignment && a.member === memberId && a.ended === undefined,
      ),
    'TASK_FORBIDDEN',
  );
  ensure(task.revision === revision, 'PLAN_STALE');
  task.progress = text;
  return ++task.revision;
}
export function settle(
  team: Team,
  a: Assignment,
  text: string,
  result?: { sha: string; unchanged: boolean } | { blocked: string },
) {
  ensure(team.assignments.includes(a) && a.ended === undefined, 'ASSIGNMENT_STALE');
  const m = participant(team, a.member);
  const task = team.tasks.find((t) => t.assignment === a.id);
  if (task) {
    ensure(result, 'RESULT_REQUIRED');
    if ('blocked' in result) team.status = 'blocked';
    else {
      ensure(result.sha, 'RESULT_REQUIRED');
      task.sha = result.sha;
    }
    task.revision++;
  }
  Object.assign(a, result, { text, ended: Date.now() });
  delete a.waits;
  m.status = 'idle';
}
export function send(
  board: Board,
  team: Team,
  from: string,
  to: string,
  key: string,
  body: string,
  wake = true,
  task?: string,
) {
  ensure(team === board.teams.at(-1) && team.status !== 'closed' && from !== to, 'MEMBER_FORBIDDEN');
  for (const id of [from, to]) if (id !== board.instance) participant(team, id);
  if (task)
    ensure(
      team.tasks.some((t) => t.id === task),
      'UNKNOWN_TASK',
    );
  const old = team.messages.find((m) => m.key === key && m.from === from);
  if (old) return old;
  ensure(body.trim(), 'EMPTY_MESSAGE');
  const message: Message = {
    id: randomUUID(),
    key,
    from,
    to,
    sequence: team.messages.length + 1,
    body,
    wake,
    task,
  };
  team.messages.push(message);
  return message;
}
export function claim(team: Team, to: string, invocation: string) {
  ensure(team.status !== 'closed', 'TEAM_INACTIVE');
  const inbox = team.messages.filter((m) => m.to === to && !m.delivered);
  for (const m of inbox) m.delivered = invocation;
  return inbox;
}
