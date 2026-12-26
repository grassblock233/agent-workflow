import { createHash, randomUUID } from 'node:crypto';

export const USER = 'user';
export const HOST = 'host';

export type MemberSpec = { name: string; template: string; model?: string };
export type TaskSpec = {
  revisionIds?: string[];
  files?: string[];
  id: string;
  title: string;
  description: string;
  depends: string[];
  /** 计划推荐的负责人名称。运行时的实际负责人是 owner。 */
  member: string;
  tree: string;
  target: string;
  verification: string;
  /** 可选的角色资格限制（模板名称）。 */
  role?: string;
  /** 可选的明确执行者名称限制。 */
  assignee?: string;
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
  /** 生成本版本计划的编排器调用 ID。 */
  invocation?: string;
};
export type Member = MemberSpec & {
  id: string;
  instance: string;
  status: 'idle' | 'running' | 'waiting' | 'released';
  source?: 'plan' | 'supervisor';
  creator?: string;
};
export type Assignment = {
  id: string;
  member: string;
  task?: string;
  invocation?: string;
  files?: string[];
  deliveryError?: string;
  deliveryRetry?: { attempt: number; reason: string; pending: boolean };
  problem?: string;
  inboxWait?: string;
  resume?: string;
  started: number;
  ended?: number;
  waits?: string[];
  text?: string;
  blocked?: string;
  released?: string;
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
  sentAt?: string;
  delivered?: string;
  kind?: 'message' | 'ready' | 'replan' | 'user';
  replyTo?: string;
};
export type Claim = { key: string; task: string; member: string; invocation?: string; at: number };
export type Notice = {
  id: string;
  kind: 'ready' | 'closing' | 'replan';
  task?: string;
  revision: number;
  candidates?: string[];
  at: number;
};
export type RunTask = TaskSpec & {
  revision: number;
  progress?: string;
  assignment?: string;
  sha?: string;
  source?: 'plan' | 'supplement' | 'supervisor';
  creator?: string;
  basis?: string;
  owner?: string;
  recommendedId?: string;
  assigneeId?: string;
  wait?: string;
  blocker?: string;
  originKey?: string;
};
export type TeamStatus = 'active' | 'closing' | 'blocked' | 'handed' | 'closed';
export type Team = {
  id: string;
  generation: number;
  version: number;
  status: TeamStatus;
  members: Member[];
  assignments: Assignment[];
  messages: Message[];
  wakes: number;
  extraWakes?: number;
  consultation?: { key: string; reason: string; waits?: string[] };
  tasks: RunTask[];
  claims?: Claim[];
  notices?: Notice[];
  coordinated?: boolean;
  invocations?: string[];
  blockReason?: string;
  replanRequest?: string;
  closing?: boolean;
};
export type Board = {
  revisionScope?: import('@weave/tool').RevisionScope;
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

/** 任务板状态校验错误，携带稳定错误码与可公开的最新状态。 */
export class BoardError extends Error {
  constructor(
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(code + (details === undefined ? '' : ' ' + JSON.stringify(details)));
    this.name = 'BoardError';
  }
}

function ensure(ok: unknown, code: string, details?: unknown): asserts ok {
  if (!ok) throw new BoardError(code, details);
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
  ensure(!draft.tasks.some((t) => t.member === name || t.assignee === name), 'MEMBER_IN_USE');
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
function sameTreeOrdered(tasks: TaskSpec[], closure: Map<string, Set<string>>) {
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index]!;
    for (const other of tasks.slice(0, index)) {
      if (task.tree !== other.tree) continue;
      ensure(
        closure.get(task.id)!.has(other.id) || closure.get(other.id)!.has(task.id),
        'WORKTREE_CONFLICT',
        { task: task.id, other: other.id },
      );
    }
  }
}
export function putTask(board: Board, task: TaskSpec, expected?: number) {
  const draft = board.draft;
  ensure(draft, 'PLAN_STALE');
  if (board.revisionScope) {
    const ids = board.revisionScope.tasks.map(t => t.id);
    ensure(task.revisionIds?.length && task.revisionIds.every(id => ids.includes(id)) &&
      new Set(task.revisionIds).size === task.revisionIds.length &&
      task.files?.length && task.files.every(file => file.trim() && !file.startsWith('/') && !file.split('/').includes('..')),
      'REVISION_SCOPE_REQUIRED');
  }
  label(task.tree);
  label(task.id);
  ensure(
    [task.title, task.description, task.target, task.verification].every((v) => v.trim()),
    'INVALID_TASK',
  );
  ensure(
    !task.member || draft.members.some((m) => m.name === task.member),
    'UNKNOWN_MEMBER',
  );
  ensureRoleAssignee(draft.members, task);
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
function ensureRoleAssignee(
  members: readonly { name: string; template: string }[],
  task: TaskSpec,
) {
  if (!task.role || !task.assignee) return;
  const assignee = members.find((m) => m.name === task.assignee);
  if (assignee && assignee.template !== task.role)
    throw new BoardError('INVALID_TASK', {
      task: task.id,
      role: task.role,
      assignee: task.assignee,
    });
}
export function finalize(board: Board, slot?: string) {
  const draft = board.draft;
  ensure(draft?.tasks.length, 'EMPTY_PLAN');
  const deps = dependencies(draft.tasks);
  for (const t of draft.tasks) {
    ensure(
      !t.member || draft.members.some((m) => m.name === t.member),
      'UNKNOWN_MEMBER',
    );
    ensure(
      !t.assignee || draft.members.some((m) => m.name === t.assignee),
      'UNKNOWN_MEMBER',
    );
    ensure(!t.role || draft.members.some((m) => m.template === t.role), 'UNKNOWN_ROLE');
    ensureRoleAssignee(draft.members, t);
  }
  sameTreeOrdered(draft.tasks, deps);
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
  const members: Member[] = plan.members.map((m) => ({
    ...m,
    id: randomUUID(),
    instance: create(m),
    status: 'idle',
    source: 'plan',
  }));
  const byName = new Map(members.map((m) => [m.name, m.id]));
  const team: Team = {
    id: randomUUID(),
    generation: board.teams.length + 1,
    version: plan.version,
    status: 'active',
    messages: [],
    wakes: 0,
    members,
    tasks: plan.tasks.map((task) => ({
      ...structuredClone(task),
      source: 'plan',
      ...(task.member && byName.has(task.member) ? { recommendedId: byName.get(task.member)! } : {}),
      ...(task.assignee && byName.has(task.assignee) ? { assigneeId: byName.get(task.assignee)! } : {}),
    })),
    assignments: [],
    claims: [],
    notices: [],
    invocations: [],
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
/** 已占用的工作名额。等待中的工作调用与无任务的协调调用不占名额。 */
export function occupied(team: Team) {
  return team.assignments.filter((a) => {
    if (!a.task || a.ended !== undefined) return false;
    return team.members.find((m) => m.id === a.member)?.status === 'running';
  }).length;
}
export function eligible(team: Team, task: RunTask, member: Member) {
  if (member.status === 'released') return false;
  let eligible = true;
  if (task.assigneeId) eligible = member.id === task.assigneeId;
  else if (task.assignee) eligible = member.name === task.assignee;
  if (task.role) eligible = eligible && member.template === task.role;
  return eligible;
}
export function candidates(team: Team, task: RunTask) {
  return team.members.filter((m) => eligible(team, task, m));
}
export function taskState(team: Team, task: RunTask) {
  const assignment = task.assignment
    ? team.assignments.find((a) => a.id === task.assignment && a.ended === undefined)
    : undefined;
  const owner = task.owner ? team.members.find((m) => m.id === task.owner) : undefined;
  const depsVerified = task.depends.every((id) => team.tasks.some((d) => d.id === id && d.sha));
  let state: 'verified' | 'blocked' | 'waiting' | 'running' | 'claimed' | 'ready' | 'pending';
  if (task.sha) state = 'verified';
  else if (task.blocker) state = 'blocked';
  else if (assignment && owner?.status === 'waiting') state = 'waiting';
  else if (assignment) state = 'running';
  else if (task.owner) state = depsVerified ? 'claimed' : 'pending';
  else if (depsVerified) state = 'ready';
  else state = 'pending';
  return { state, depsVerified, ownerName: owner?.name, ownerStatus: owner?.status };
}
export function taskView(team: Team, task: RunTask) {
  return { ...structuredClone(task), ...taskState(team, task) };
}
export function assign(board: Board, team: Team, memberId: string, taskId?: string) {
  ensure(team === board.teams.at(-1) && team.status === 'active', 'TEAM_INACTIVE');
  const m = participant(team, memberId);
  ensure(m.status === 'idle', 'MEMBER_BUSY');
  let task: RunTask | undefined;
  if (taskId !== undefined) {
    ensure(occupied(team) < board.limits.concurrency, 'CONCURRENCY_LIMIT');
    task = team.tasks.find((t) => t.id === taskId);
    ensure(task && task.owner === m.id && !task.sha, 'TASK_FORBIDDEN');
    ensure(!task.assignment, 'TASK_ASSIGNED');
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
    delete task.wait;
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
  ensure(task.revision === revision, 'PLAN_STALE', { task: taskView(team, task) });
  task.progress = text;
  return ++task.revision;
}
export type AssignmentResult =
  | { sha: string; unchanged: boolean }
  | { blocked: string }
  | { released: string };
export function settle(team: Team, a: Assignment, text: string, result?: AssignmentResult) {
  ensure(team.assignments.includes(a) && a.ended === undefined, 'ASSIGNMENT_STALE');
  const m = team.members.find((member) => member.id === a.member);
  ensure(m, 'MEMBER_FORBIDDEN');
  const task = team.tasks.find((t) => t.assignment === a.id);
  if (task) {
    ensure(result, 'RESULT_REQUIRED');
    if ('blocked' in result) {
      if (team.status === 'active' || team.status === 'closing') team.status = 'blocked';
      team.blockReason = result.blocked;
      task.blocker = result.blocked;
    } else if ('released' in result) {
      delete task.wait;
    } else {
      ensure(result.sha, 'RESULT_REQUIRED');
      task.sha = result.sha;
      delete task.blocker;
      delete task.wait;
    }
    delete task.assignment;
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
  replyTo?: string,
  kind?: Message['kind'],
) {
  ensure(team === board.teams.at(-1) && team.status !== 'closed' && from !== to, 'MEMBER_FORBIDDEN');
  const member = (id: string) => team.members.some((m) => m.id === id && m.status !== 'released');
  ensure(
    from === board.instance || from === USER || from === HOST || member(from),
    'MEMBER_FORBIDDEN',
  );
  ensure(to === board.instance || to === USER || member(to), 'MEMBER_FORBIDDEN');
  if (task)
    ensure(
      team.tasks.some((t) => t.id === task),
      'UNKNOWN_TASK',
    );
  if (replyTo) ensure(team.messages.some((m) => m.id === replyTo), 'UNKNOWN_MESSAGE');
  const old = team.messages.find((m) => m.key === key && m.from === from);
  if (old) return old;
  ensure(body.trim(), 'EMPTY_MESSAGE');
  const message: Message = {
    id: randomUUID(),
    key,
    from,
    to,
    sequence: team.messages.length + 1,
    sentAt: new Date().toISOString(),
    body,
    wake: from === HOST ? false : wake,
    ...(task ? { task } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(kind ? { kind } : {}),
    ...(to === USER ? { delivered: USER } : {}),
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
export function claimTask(
  board: Board,
  team: Team,
  memberId: string,
  invocation: string,
  key: string,
  taskId: string,
  revision: number,
) {
  ensure(
    team === board.teams.at(-1) && team.status === 'active',
    team.status === 'closing' ? 'TEAM_CLOSING' : 'TEAM_INACTIVE',
  );
  const m = participant(team, memberId);
  const task = team.tasks.find((t) => t.id === taskId);
  ensure(task, 'UNKNOWN_TASK');
  const replay = team.claims?.find((c) => c.member === m.id && c.key === key);
  if (replay) {
    ensure(replay.task === taskId, 'CALL_REUSED');
    return { task: taskView(team, task!), replay: true };
  }
  const latest = { task: taskView(team, task!) };
  ensure(task.revision === revision, 'TASK_STALE', latest);
  ensure(!task.sha, 'TASK_VERIFIED', latest);
  ensure(!task.owner, 'TASK_CLAIMED', latest);
  ensure(eligible(team, task, m), 'TASK_FORBIDDEN', latest);
  ensure(
    task.depends.every((id) => team.tasks.some((d) => d.id === id && d.sha)),
    'DEPENDENCY_PENDING',
    latest,
  );
  task.owner = m.id;
  task.revision++;
  delete task.wait;
  delete task.assignment;
  (team.claims ??= []).push({
    key,
    task: task.id,
    member: m.id,
    ...(invocation ? { invocation } : {}),
    at: Date.now(),
  });
  return { task: taskView(team, task), replay: false };
}
export function releaseTask(
  board: Board,
  team: Team,
  memberId: string,
  taskId: string,
  expected?: number,
) {
  ensure(team === board.teams.at(-1) && team.status === 'active', 'TEAM_INACTIVE');
  const m = participant(team, memberId);
  const task = team.tasks.find((t) => t.id === taskId);
  const latest = task ? { task: taskView(team, task) } : undefined;
  ensure(task, 'UNKNOWN_TASK');
  ensure(task.owner === m.id, 'TASK_FORBIDDEN', latest);
  ensure(!task.sha, 'TASK_VERIFIED', latest);
  ensure(
    !task.assignment ||
      !team.assignments.some((a) => a.id === task.assignment && a.ended === undefined),
    'TASK_RUNNING',
    latest,
  );
  ensure(expected === undefined || task.revision === expected, 'TASK_STALE', latest);
  delete task.owner;
  delete task.assignment;
  delete task.wait;
  delete task.blocker;
  task.revision++;
  return taskView(team, task);
}
export function reassignTask(
  board: Board,
  team: Team,
  taskId: string,
  memberId: string,
  expected?: number,
) {
  ensure(
    team === board.teams.at(-1) && team.status === 'active',
    team.status === 'closing' ? 'TEAM_CLOSING' : 'TEAM_INACTIVE',
  );
  const m = participant(team, memberId);
  const task = team.tasks.find((t) => t.id === taskId);
  const latest = task ? { task: taskView(team, task) } : undefined;
  ensure(task, 'UNKNOWN_TASK');
  ensure(!task.sha, 'TASK_VERIFIED', latest);
  ensure(eligible(team, task, m), 'TASK_FORBIDDEN', latest);
  ensure(
    !task.assignment ||
      !team.assignments.some((a) => a.id === task.assignment && a.ended === undefined),
    'TASK_RUNNING',
    latest,
  );
  ensure(expected === undefined || task.revision === expected, 'TASK_STALE', latest);
  task.owner = m.id;
  delete task.assignment;
  delete task.wait;
  task.revision++;
  return taskView(team, task);
}
export type TaskActor = { kind: 'member' | 'supervisor'; id: string };
export type NewTask = TaskSpec & { basis: string };
export function addTask(board: Board, team: Team, actor: TaskActor, input: NewTask, key: string) {
  ensure(
    team === board.teams.at(-1) && team.status === 'active',
    team.status === 'closing' ? 'TEAM_CLOSING' : 'TEAM_INACTIVE',
  );
  if (actor.kind === 'member') participant(team, actor.id);
  else ensure(actor.id === board.instance, 'MEMBER_FORBIDDEN');
  const replay = team.tasks.find((t) => t.originKey === key && t.creator === actor.id);
  if (replay) return taskView(team, replay);
  // New work needs the same explicit approval as the original revision plan.
  if (board.revisionScope) throw new BoardError('REPLAN_REQUIRED', { reason: '说明扩大修订范围的原因并重新提交计划' });
  label(input.tree);
  label(input.id);
  ensure(
    [input.title, input.description, input.target, input.verification].every((v) => v.trim()),
    'INVALID_TASK',
  );
  ensure(input.depends.every((dep) => typeof dep === 'string' && dep.trim()), 'INVALID_TASK');
  ensure(!team.tasks.some((t) => t.id === input.id), 'DUPLICATE_TASK');
  const plan = board.plans.find((p) => p.version === team.version) ?? board.plans.at(-1);
  ensure(plan, 'PLAN_STALE');
  const basis = input.basis;
  if (!basis || !plan.tasks.some((t) => t.id === basis))
    throw new BoardError('REPLAN_REQUIRED', { reason: 'basis', basis });
  if (!plan.tasks.some((t) => t.tree === input.tree))
    throw new BoardError('REPLAN_REQUIRED', { reason: 'tree', tree: input.tree });
  if (input.role && !plan.members.some((m) => m.template === input.role))
    throw new BoardError('REPLAN_REQUIRED', { reason: 'role', role: input.role });
  let assigneeId: string | undefined;
  if (input.assignee) {
    const assignee = team.members.find((m) => m.name === input.assignee);
    if (!assignee || assignee.status === 'released')
      throw new BoardError('REPLAN_REQUIRED', { reason: 'assignee', assignee: input.assignee });
    if (!plan.members.some((m) => m.template === assignee.template))
      throw new BoardError('REPLAN_REQUIRED', { reason: 'role', role: assignee.template });
    if (input.role && assignee.template !== input.role)
      throw new BoardError('INVALID_TASK');
    assigneeId = assignee.id;
  }
  let recommendedId: string | undefined;
  if (input.member) {
    const recommended = team.members.find((m) => m.name === input.member);
    ensure(recommended, 'UNKNOWN_MEMBER');
    recommendedId = recommended.id;
  }
  const task: RunTask = {
    ...structuredClone(input),
    revision: 1,
    source: actor.kind === 'supervisor' ? 'supervisor' : 'supplement',
    creator: actor.id,
    originKey: key,
    ...(basis ? { basis } : {}),
    ...(assigneeId ? { assigneeId } : {}),
    ...(recommendedId ? { recommendedId } : {}),
  };
  const next = [...team.tasks, task];
  const closure = dependencies(next);
  for (const other of team.tasks) {
    if (other.tree !== task.tree) continue;
    ensure(
      closure.get(task.id)!.has(other.id) || closure.get(other.id)!.has(task.id),
      'WORKTREE_UNORDERED',
      { task: other.id },
    );
  }
  team.tasks.push(task);
  return taskView(team, task);
}
export function releaseOwnedTasks(team: Team, memberId: string) {
  let changed = 0;
  for (const task of team.tasks) {
    if (task.owner !== memberId || task.sha) continue;
    if (task.assignment && team.assignments.some((a) => a.id === task.assignment && a.ended === undefined))
      continue;
    delete task.owner;
    delete task.assignment;
    delete task.wait;
    task.revision++;
    changed++;
  }
  return changed;
}
export function userMessage(
  board: Board,
  teamId: string,
  to: string,
  body: string,
  key: string,
  wake = true,
  replyTo?: string,
  task?: string,
) {
  const team = board.teams.find((t) => t.id === teamId);
  ensure(team, 'TEAM_INACTIVE');
  ensure(team === board.teams.at(-1), 'TEAM_CHANGED');
  ensure(['active', 'blocked', 'closing'].includes(team.status), 'TEAM_INACTIVE');
  ensure(
    to === board.instance || team.members.some((m) => m.id === to && m.status !== 'released'),
    'MEMBER_FORBIDDEN',
  );
  return send(board, team, USER, to, key, body, wake, task, replyTo, 'user');
}
export function announceReady(board: Board, team: Team) {
  if (team.status !== 'active') return false;
  let changed = false;
  for (const task of team.tasks) {
    if (task.sha || task.owner) continue;
    if (!task.depends.every((id) => team.tasks.some((d) => d.id === id && d.sha))) continue;
    const existing = team.notices?.find(
      (notice) => notice.kind === 'ready' && notice.task === task.id && notice.revision === task.revision,
    );
    if (existing) continue;
    (team.notices ??= []).push({
      id: randomUUID(),
      kind: 'ready',
      task: task.id,
      revision: task.revision,
      candidates: candidates(team, task).map((m) => m.id),
      at: Date.now(),
    });
    changed = true;
  }
  return changed;
}
