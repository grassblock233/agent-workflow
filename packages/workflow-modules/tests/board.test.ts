import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activate,
  assign,
  claim,
  decide,
  finalize,
  progress,
  propose,
  removeTask,
  removeMember,
  replaceMember,
  putTask,
  send,
  settle,
  startDraft,
  type Board,
} from '../src/team/board';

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
    limits: { members: 3, concurrency: 2, wakes: 1 },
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
test('分派绑定成员和核实的依赖提交，进展只能由本人按修订号登记', () => {
  const { board, team, a, b, c } = approved();
  assert.throws(() => assign(board, team, c, 'C'), /DEPENDENCY/);
  assign(board, team, a, 'A');
  assert.throws(() => assign(board, team, a, 'A'), /BUSY/);
  const work = assign(board, team, b, 'B');
  assert.throws(() => assign(board, team, c, 'C'), /CONCURRENCY/);
  assert.throws(() => progress(team, a, 'B', 2, '冒名'), /FORBIDDEN/);
  assert.equal(progress(team, b, 'B', 2, '完成编码'), 3);
  assert.throws(() => progress(team, b, 'B', 2, '重放'), /STALE/);
  assert.throws(() => settle(team, work, '完成'), /RESULT_REQUIRED/);
  settle(team, work, '完成', { sha: 'b', unchanged: false });
  assert.equal(team.members[1].status, 'idle');
  assert.equal(assign(board, team, c, 'C').member, c);
  assert.equal(board.plans[0].tasks[1].revision, 1);
});
test('通知不唤醒，工具重放不重复，检查点保留领取位置和唤醒额度', () => {
  const { board, team, a, b, c } = approved();
  send(board, team, b, c, '1', '说明', false);
  assert.throws(() => assign(board, team, c), /NO_WAKE/);
  for (let i = 0; i < 2; i++) send(board, team, a, c, '2', '问题');
  const wake = assign(board, team, c);
  assert.equal(wake.task, undefined);
  assert.deepEqual(
    claim(team, c, 'call').map((m) => m.body),
    ['说明', '问题'],
  );
  assert.deepEqual(claim(structuredClone(team), c, 'next'), []);
  settle(team, wake, '答复');
  send(board, team, board.instance, c, '3', '追问');
  assert.throws(() => assign(board, team, c), /WAKE_LIMIT/);
  assert.equal(team.messages.at(-1)?.delivered, undefined);
  assert.throws(() => assign(board, team, c, 'C'), /DEPENDENCY/);
  assert.throws(() => send(board, team, c, c, '4', '自己'), /FORBIDDEN/);
  assert.throws(() => send(board, team, approved().a, b, '5', '异队'), /FORBIDDEN/);
  team.status = 'handed';
  assert.throws(() => assign(board, team, c), /INACTIVE/);
  team.status = 'closed';
  startDraft(board, '退回');
  propose(board, { name: 'A', template: 'executor' });
  putTask(board, task('A'));
  decide(board, finalize(board).digest, { kind: 'approved', opinion: '' });
  const next = activate(board, () => 'new');
  assert.equal(next.generation, 2);
  assert.throws(() => send(board, next, board.instance, a, '6', '旧代'), /FORBIDDEN/);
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
