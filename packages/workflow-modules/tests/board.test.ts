import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOST,
  USER,
  activate,
  addTask,
  announceReady,
  assign,
  claim,
  claimTask,
  decide,
  eligible,
  finalize,
  progress,
  propose,
  releaseTask,
  removeTask,
  removeMember,
  replaceMember,
  putTask,
  reassignTask,
  send,
  settle,
  startDraft,
  taskView,
  userMessage,
  type Board,
} from '../src/team/board';
import { supplementMember } from '../src/team/plan';

function task(id: string, tree = id, depends: string[] = []) {
  return {
    id,
    tree,
    depends,
    member: id,
    title: id,
    description: '实现',
    target: '交付',
    verification: '自测',
  };
}
function draft(): Board {
  const board: Board = {
    run: 'run',
    frame: 'frame',
    owner: 'lead',
    instance: 'P',
    design: '原文',
    limits: { members: 3, concurrency: 2, wakes: 10 },
    plans: [],
    teams: [],
  };
  startDraft(board, '首次');
  for (const name of ['A', 'B', 'C']) propose(board, { name, template: 'executor' });
  putTask(board, task('A'));
  putTask(board, task('B'));
  putTask(board, task('C', 'B', ['B']));
  return board;
}
test('修订任务必须声明获准 ID 和文件，执行中扩大范围要求重新审批', () => {
  const board = draft();
  board.revisionScope = { sha:'base', tasks:[{id:'R1',text:'校验'}] };
  const a = { ...task('A'), files:['src/a.ts'], revisionIds:['R1'] };
  assert.throws(() => putTask(board,{...a,revisionIds:['R2']},1),/REVISION_SCOPE_REQUIRED/);
  assert.throws(() => putTask(board,{...a,files:[]},1),/REVISION_SCOPE_REQUIRED/);
  assert.equal(putTask(board,a,1),2);
  const live = approved();
  live.board.revisionScope = board.revisionScope;
  assert.throws(() => addTask(live.board,live.team,{kind:'supervisor',id:live.board.instance},
    {...a,id:'extra',basis:'A',title:'夹带重构'},'extra'),/REPLAN_REQUIRED/);
});

function approved() {
  const board = draft();
  decide(board, finalize(board).digest, { kind: 'automatic', opinion: '' });
  const team = activate(board, (m) => m.name);
  const [a, b, c] = team.members.map((m) => m.id);
  return { board, team, a, b, c };
}
test('计划确认绑定原文和版本，修改不激活团队，旧确认及取消不能开工', () => {
  const board = draft(),
    p = finalize(board);
  assert.throws(() => activate(board, () => assert.fail()), /PLAN_STALE/);
  decide(board, p.digest, { kind: 'revise', opinion: '增加验证' });
  putTask(board, { ...task('A'), verification: '运行测试' }, 1);
  const next = finalize(board);
  assert.equal(p.tasks[0].verification, '自测');
  assert.equal(next.reason, '增加验证');
  assert.equal(next.previous, 1);
  assert.throws(() => decide(board, p.digest, { kind: 'approved', opinion: '' }), /PLAN_STALE/);
  decide(board, next.digest, { kind: 'cancel', opinion: '' });
  assert.throws(() => activate(board, () => assert.fail()), /PLAN_STALE/);
  assert.deepEqual(board.teams, []);
});
test('增改失败保留原草稿，串行工作树依赖在定稿时检查', () => {
  const b = draft(),
    snapshot = structuredClone(b);
  assert.throws(() => putTask(b, task('A')), /DUPLICATE/);
  assert.throws(() => putTask(b, task('D')), /UNKNOWN_MEMBER/);
  assert.throws(() => putTask(b, task('A', 'A', ['D']), 1), /UNKNOWN_DEPENDENCY/);
  assert.throws(() => putTask(b, task('B', 'B', ['C']), 1), /CYCLIC/);
  assert.throws(() => putTask(b, task('B'), 2), /PLAN_STALE/);
  assert.deepEqual(b, snapshot);
  putTask(b, task('C', 'B'), 1);
  assert.throws(() => finalize(b), /WORKTREE_CONFLICT/);
});
test('角色资格与明确执行者在定稿时校验', () => {
  const one = draft();
  putTask(one, { ...task('A'), role: 'reviewer' }, 1);
  assert.throws(() => finalize(one), /UNKNOWN_ROLE/);
  const two = draft();
  putTask(two, { ...task('A'), assignee: 'Z' }, 1);
  assert.throws(() => finalize(two), /UNKNOWN_MEMBER/);
  const three = draft();
  putTask(three, { ...task('A'), role: 'executor', assignee: 'A' }, 1);
  assert.doesNotThrow(() => finalize(three));
  const four = draft();
  four.limits.members = 4;
  propose(four, { name: 'R', template: 'reviewer' });
  assert.throws(
    () => putTask(four, { ...task('A'), role: 'reviewer', assignee: 'A' }, 1),
    /INVALID_TASK/,
  );
});
test('团队任务缺省未认领，认领按修订原子写入且重放不重复', () => {
  const { board, team, a, b } = approved();
  const initial = team.tasks[0];
  assert.equal(initial.owner, undefined);
  assert.equal(initial.revision, 1);
  assert.equal(initial.recommendedId, a);
  // 前置依赖未核实。
  assert.throws(
    () => claimTask(board, team, b, 'inv', 'k1', 'C', 1),
    (error: Error) => /DEPENDENCY_PENDING/.test(error.message) && /"revision":1/.test(error.message),
  );
  const claimed = claimTask(board, team, a, 'inv', 'claim-A', 'A', 1);
  assert.equal(claimed.replay, false);
  assert.equal(claimed.task.owner, a);
  assert.equal(claimed.task.revision, 2);
  assert.equal(claimed.task.state, 'claimed');
  assert.equal(team.claims?.length, 1);
  // 重放同一调用不递增修订。
  const replay = claimTask(board, team, a, 'inv', 'claim-A', 'A', 1);
  assert.equal(replay.replay, true);
  assert.equal(team.tasks[0].revision, 2);
  // 另一名合格成员用旧修订或已被认领都失败，并拿到最新状态。
  assert.throws(
    () => claimTask(board, team, b, 'inv2', 'claim-B', 'A', 1),
    (error: Error) => /TASK_STALE/.test(error.message) && /"revision":2/.test(error.message),
  );
  assert.throws(
    () => claimTask(board, team, b, 'inv2', 'claim-B', 'A', 2),
    /TASK_CLAIMED/,
  );
  // 重放键不能换任务。
  assert.throws(() => claimTask(board, team, a, 'inv', 'claim-A', 'B', 1), /CALL_REUSED/);
});
test('明确限定执行者或角色模板的任务校验资格', () => {
  const b: Board = {
    run: 'run',
    frame: 'frame',
    owner: 'lead',
    instance: 'P',
    design: '原文',
    limits: { members: 4, concurrency: 2, wakes: 10 },
    plans: [],
    teams: [],
  };
  startDraft(b, '首次');
  propose(b, { name: 'A', template: 'executor' });
  propose(b, { name: 'B', template: 'executor' });
  propose(b, { name: 'R', template: 'reviewer' });
  putTask(b, { ...task('A'), assignee: 'A' });
  putTask(b, { ...task('B'), role: 'reviewer' });
  decide(b, finalize(b).digest, { kind: 'automatic', opinion: '' });
  const team = activate(b, (m) => m.name);
  const [a, memberB, reviewer] = team.members.map((m) => m.id);
  assert.throws(() => claimTask(b, team, memberB, 'i', 'k', 'A', 1), /TASK_FORBIDDEN/);
  assert.throws(() => claimTask(b, team, reviewer, 'i', 'k', 'A', 1), /TASK_FORBIDDEN/);
  assert.equal(claimTask(b, team, a, 'i', 'k', 'A', 1).task.owner, a);
  assert.throws(() => claimTask(b, team, a, 'i', 'k2', 'B', 1), /TASK_FORBIDDEN/);
  assert.equal(claimTask(b, team, reviewer, 'i', 'k3', 'B', 1).task.owner, reviewer);
  // A legacy/inconsistent role + assigneeId pair must still satisfy both restrictions.
  assert.equal(
    eligible(team, { ...team.tasks[0]!, role: 'reviewer', assigneeId: a }, team.members[0]!),
    false,
  );
  assert.equal(
    eligible(team, { ...team.tasks[0]!, role: 'reviewer', assigneeId: reviewer }, team.members[2]!),
    true,
  );
});

test('补充成员省略模型时使用有效默认模型并校验批准范围', () => {
  const board: Board = {
    run: 'run',
    frame: 'frame',
    owner: 'lead',
    instance: 'P',
    design: '原文',
    limits: { members: 4, concurrency: 2, wakes: 10 },
    plans: [],
    teams: [],
  };
  startDraft(board, '首次');
  propose(board, { name: 'A', template: 'executor', model: 'fast' });
  putTask(board, { ...task('A'), assignee: 'A' });
  decide(board, finalize(board).digest, { kind: 'automatic', opinion: '' });
  const team = activate(board, (member) => 'inst-' + member.name);
  const rt = {
    role: (_template: string, override?: { model?: string }) => ({
      name: 'executor',
      systemPrompt: '执行',
      tools: [],
      model: override?.model ?? 'fixture',
      agentManage: false,
      graphEdit: false,
    }),
    checkRole: () => undefined,
    createRole: () => 'inst-new',
  } as unknown as Parameters<typeof supplementMember>[0];
  const ctx = {
    node: { config: { participants: ['executor'], models: ['fast', 'fixture'] } },
    slot: {},
  } as unknown as Parameters<typeof supplementMember>[1];
  const execution = board as unknown as Parameters<typeof supplementMember>[2];
  const current = team as unknown as Parameters<typeof supplementMember>[3];
  assert.throws(
    () => supplementMember(rt, ctx, execution, current, { name: 'C', template: 'executor' }, 'P'),
    /REPLAN_REQUIRED/,
  );
  assert.doesNotThrow(() =>
    supplementMember(rt, ctx, execution, current, { name: 'C', template: 'executor', model: 'fast' }, 'P'),
  );
});
test('分派只接受已认领任务，进展校验修订并释放分派', () => {
  const { board, team, a, b, c } = approved();
  assert.throws(() => assign(board, team, a, 'A'), /TASK_FORBIDDEN/);
  claimTask(board, team, a, 'i', 'ca', 'A', 1);
  claimTask(board, team, b, 'i', 'cb', 'B', 1);
  const workA = assign(board, team, a, 'A');
  assert.equal(workA.task, 'A');
  const workB = assign(board, team, b, 'B');
  assert.throws(() => assign(board, team, a, 'A'), /MEMBER_BUSY/);
  // 依赖未核实，C 不能认领。
  assert.throws(() => claimTask(board, team, c, 'i', 'cc', 'C', 1), /DEPENDENCY_PENDING/);
  // 进展只能由本人按修订号登记。
  const revision = team.tasks[0].revision;
  assert.throws(() => progress(team, b, 'A', revision, '冒名'), /TASK_FORBIDDEN/);
  assert.equal(progress(team, a, 'A', revision, '完成编码'), revision + 1);
  assert.throws(() => progress(team, a, 'A', revision, '重放'), /PLAN_STALE/);
  settle(team, workA, '完成', { sha: 'sha-a', unchanged: false });
  assert.equal(team.members[0].status, 'idle');
  assert.equal(team.tasks[0].sha, 'sha-a');
  assert.equal(team.tasks[0].assignment, undefined);
  // B 提交核验后，C 才可认领并分派。
  settle(team, workB, '完成', { sha: 'sha-b', unchanged: false });
  claimTask(board, team, c, 'i2', 'cc2', 'C', team.tasks[2].revision);
  const workC = assign(board, team, c, 'C');
  assert.equal(workC.task, 'C');
  settle(team, workC, '完成', { sha: 'sha-c', unchanged: false });
  assert.equal(team.tasks.every((task) => task.sha), true);
});
test('并发只约束工作调用：协调调用与等待不占名额', () => {
  const b: Board = {
    run: 'run',
    frame: 'frame',
    owner: 'lead',
    instance: 'P',
    design: '原文',
    limits: { members: 2, concurrency: 1, wakes: 10 },
    plans: [],
    teams: [],
  };
  startDraft(b, '首次');
  propose(b, { name: 'A', template: 'executor' });
  propose(b, { name: 'B', template: 'executor' });
  putTask(b, task('A'));
  putTask(b, task('B'));
  decide(b, finalize(b).digest, { kind: 'automatic', opinion: '' });
  const team = activate(b, (m) => m.name);
  const [a, memberB] = team.members.map((m) => m.id);
  claimTask(b, team, a, 'i', 'ca', 'A', 1);
  claimTask(b, team, memberB, 'i', 'cb', 'B', 1);
  const workA = assign(b, team, a, 'A');
  assert.throws(() => assign(b, team, memberB, 'B'), /CONCURRENCY_LIMIT/);
  // 协调调用不占工作名额，结束后成员回到待命。
  send(b, team, a, memberB, 'wake', '请查看任务板', true);
  const wake = assign(b, team, memberB);
  assert.equal(wake.task, undefined);
  settle(team, wake, '已完成协调');
  // 成员等待时释放工作名额。
  team.members[0].status = 'waiting';
  const workB = assign(b, team, memberB, 'B');
  assert.equal(workB.task, 'B');
  team.members[0].status = 'running';
  settle(team, workA, '完成', { sha: 'sha-a', unchanged: false });
  settle(team, workB, '完成', { sha: 'sha-b', unchanged: false });
  assert.equal(team.tasks.every((task) => task.sha), true);
});
test('释放与改派保持归属与修订，已核验任务不能再改派', () => {
  const { board, team, a, b } = approved();
  claimTask(board, team, a, 'i', 'ca', 'A', 1);
  assert.throws(() => assign(board, team, b, 'A'), /TASK_FORBIDDEN/);
  const released = releaseTask(board, team, a, 'A', 2);
  assert.equal(released.owner, undefined);
  assert.equal(released.revision, 3);
  assert.throws(() => releaseTask(board, team, a, 'A', 3), /TASK_FORBIDDEN/);
  claimTask(board, team, b, 'i', 'cb', 'A', 3);
  const work = assign(board, team, b, 'A');
  // 执行中禁止直接改派；调用方必须先停止旧调用并清空分派。
  assert.throws(() => reassignTask(board, team, 'A', a), /TASK_RUNNING/);
  settle(team, work, '完成', { sha: 'sha-a', unchanged: false });
  assert.throws(() => reassignTask(board, team, 'A', a), /TASK_VERIFIED/);
  assert.throws(() => claimTask(board, team, a, 'i', 'ca2', 'A', team.tasks[0].revision), /TASK_VERIFIED/);
  // 未执行任务可由编排器改派给其他合格成员，归属与修订一次写入。
  claimTask(board, team, a, 'i', 'ca3', 'B', team.tasks[1].revision);
  const beforeReassign = team.tasks[1].revision;
  const moved = reassignTask(board, team, 'B', b);
  assert.equal(moved.owner, b);
  assert.equal(moved.revision, beforeReassign + 1);
});
test('补充任务校验批准范围、依赖环与工作树顺序，计划摘要不变', () => {
  const { board, team, a, b } = approved();
  const before = JSON.stringify(board.plans[0]);
  const digest = board.plans[0].digest;
  const base = {
    id: 'D',
    title: '补充',
    description: '补充测试',
    member: 'B',
    tree: 'A',
    depends: ['A'],
    target: '测试',
    verification: '运行测试',
    basis: 'A',
  };
  const added = addTask(board, team, { kind: 'member', id: a }, base, 'key-D');
  assert.equal(added.source, 'supplement');
  assert.equal(added.creator, a);
  assert.equal(added.basis, 'A');
  assert.equal(added.revision, 1);
  assert.equal(added.owner, undefined);
  assert.equal(added.member, 'B');
  assert.equal(JSON.stringify(board.plans[0]), before);
  assert.equal(board.plans[0].digest, digest);
  // 同调用重放不新增。
  assert.equal(addTask(board, team, { kind: 'member', id: a }, base, 'key-D').id, 'D');
  assert.equal(team.tasks.filter((t) => t.id === 'D').length, 1);
  // 新工作树、缺依据或新角色需要重规划。
  assert.throws(
    () => addTask(board, team, { kind: 'member', id: a }, { ...base, id: 'E', tree: 'NEW' }, 'k'),
    /REPLAN_REQUIRED/,
  );
  assert.throws(
    () => addTask(board, team, { kind: 'member', id: a }, { ...base, id: 'E', basis: 'missing' }, 'k'),
    /REPLAN_REQUIRED/,
  );
  assert.throws(
    () => addTask(board, team, { kind: 'member', id: a }, { ...base, id: 'E', role: 'reviewer' }, 'k'),
    /REPLAN_REQUIRED/,
  );
  // 循环与重复 ID 被拒绝。
  assert.throws(
    () => addTask(board, team, { kind: 'member', id: a }, { ...base, id: 'E', depends: ['E'] }, 'k'),
    /CYCLIC/,
  );
  assert.throws(
    () => addTask(board, team, { kind: 'member', id: a }, { ...base, id: 'A' }, 'k'),
    /DUPLICATE/,
  );
  // 同树任务必须可比较：E 与 B、C 都在 B 树，却只依赖 A。
  assert.throws(
    () => addTask(board, team, { kind: 'member', id: a }, { ...base, id: 'E', tree: 'B', depends: ['A'] }, 'k'),
    /WORKTREE_UNORDERED/,
  );
});
test('就绪提示与认领分开记录，通知不产生消息也不唤醒', () => {
  const { board, team, a, b } = approved();
  const before = team.wakes;
  assert.equal(announceReady(board, team), true);
  assert.equal(team.messages.length, 0);
  assert.equal(team.wakes, before);
  assert.deepEqual(
    team.notices?.map((notice) => [notice.task, notice.revision]),
    [
      ['A', 1],
      ['B', 1],
    ],
  );
  // 已核实前置后才会提示 C。
  claimTask(board, team, a, 'i', 'ca', 'A', 1);
  const workA = assign(board, team, a, 'A');
  settle(team, workA, '完成', { sha: 'sha-a', unchanged: false });
  claimTask(board, team, b, 'i', 'cb', 'B', 1);
  const workB = assign(board, team, b, 'B');
  settle(team, workB, '完成', { sha: 'sha-b', unchanged: false });
  announceReady(board, team);
  assert.ok(team.notices?.some((notice) => notice.task === 'C' && notice.revision === 1));
  assert.equal(team.messages.length, 0);
  // 候选成员看到通知，但宿主不自动占用任务。
  assert.equal(team.tasks.find((task) => task.id === 'A')?.owner, a);
  assert.equal(team.tasks.find((task) => task.id === 'C')?.owner, undefined);
  assert.equal(
    taskView(team, team.tasks.find((task) => task.id === 'C')!).state,
    'ready',
  );
});
test('消息支持用户、宿主与回复关联，重放不重复，等待不唤醒', () => {
  const { board, team, a, b, c } = approved();
  const user = userMessage(board, team.id, a, '请同步进展', 'u1');
  assert.equal(user.from, USER);
  assert.equal(user.kind, 'user');
  // 重试同键同发送者不产生第二条。
  assert.equal(userMessage(board, team.id, a, '请同步进展', 'u1').id, user.id);
  assert.equal(team.messages.length, 1);
  // 用户选择仅通知。
  const quiet = userMessage(board, team.id, b, '仅通知', 'u2', false);
  assert.equal(quiet.sequence, 2);
  assert.equal(quiet.wake, false);
  // 成员回复用户并关联原消息。
  const reply = send(board, team, a, USER, 'r1', '已收到', true, undefined, user.id);
  assert.ok(Number.isFinite(Date.parse(reply.sentAt!)));
  assert.equal(send(board, team, a, USER, 'r1', '已收到', true, undefined, user.id).sentAt, reply.sentAt);
  assert.equal(reply.to, USER);
  assert.equal(reply.replyTo, user.id);
  assert.equal(reply.delivered, USER);
  // 成员可定向发信，默认不抄送编排器。
  assert.throws(() => send(board, team, a, a, 'self', '自己'), /MEMBER_FORBIDDEN/);
  assert.equal(
    team.messages.filter((message) => message.to === board.instance).length,
    0,
  );
  assert.throws(() => send(board, team, a, b, 'r2', '回复错误消息', true, undefined, 'missing'), /UNKNOWN_MESSAGE/);
  // 宿主就绪提示不是收件消息。
  assert.equal(team.messages.some((message) => message.from === HOST), false);
  // 仅通知消息不触发唤醒；唤醒消息交接收件箱但不自动认领任务。
  const delivered = claim(team, b, 'inv');
  assert.deepEqual(
    delivered.map((message) => message.body),
    ['仅通知'],
  );
  assert.throws(() => assign(board, team, c), /NO_WAKE/);
  send(board, team, a, c, 'wake', '请认领任务', true);
  const wake = assign(board, team, c);
  assert.equal(wake.task, undefined);
  assert.equal(claim(team, c, 'call').length, 1);
  // 任务板更新与仅通知都不改变唤醒计数。
  const wakes = team.wakes;
  announceReady(board, team);
  assert.equal(team.wakes, wakes);
});
test('拟派角色可替换，删除须先解除引用，同 ID 重建拒绝旧修订', () => {
  const b = draft(),
    original = finalize(b);
  decide(b, original.digest, { kind: 'revise', opinion: '调整人选' });
  replaceMember(b, { name: 'A', template: 'other' });
  assert.equal(original.members[0].template, 'executor');
  assert.equal(b.draft?.members[0].template, 'other');
  assert.throws(() => removeMember(b, 'C'), /MEMBER_IN_USE/);
  assert.throws(() => removeTask(b, 'B', 1), /TASK_IN_USE/);
  assert.throws(() => removeTask(b, 'C', 2), /PLAN_STALE/);
  removeTask(b, 'C', 1);
  removeMember(b, 'C');
  propose(b, { name: 'C', template: 'other' });
  assert.equal(putTask(b, task('C')), 2);
  assert.throws(() => removeTask(b, 'C', 1), /PLAN_STALE/);
  finalize(b);
  assert.throws(() => removeMember(b, 'C'), /PLAN_STALE/);
});
test('团队关闭状态拒绝新任务，旧代消息不能转给新团队', () => {
  const { board, team, a } = approved();
  claimTask(board, team, a, 'i', 'ca', 'A', 1);
  const work = assign(board, team, a, 'A');
  settle(team, work, '完成', { sha: 'sha-a', unchanged: false });
  team.status = 'closing';
  assert.throws(
    () =>
      addTask(
        board,
        team,
        { kind: 'member', id: a },
        { id: 'X', title: 'x', description: 'x', member: 'A', tree: 'A', depends: [], target: 'x', verification: 'x', basis: 'A' },
        'x',
      ),
    /TEAM_CLOSING/,
  );
  team.status = 'closed';
  startDraft(board, '退回');
  propose(board, { name: 'A', template: 'executor' });
  putTask(board, task('A'));
  decide(board, finalize(board).digest, { kind: 'approved', opinion: '' });
  const next = activate(board, () => 'new');
  assert.equal(next.generation, 2);
  assert.throws(() => send(board, next, board.instance, a, 'old', '旧代'), /MEMBER_FORBIDDEN/);
  assert.throws(() => userMessage(board, team.id, next.members[0].id, '旧代', 'old'), /TEAM_CHANGED/);
});
