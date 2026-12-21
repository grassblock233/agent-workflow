import test from 'node:test';
import assert from 'node:assert/strict';
import type { Graph } from '@weave/workflow';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { environment, reply } from '../fixtures/business';
import { answer, call } from '../fixtures/model';
import { teamDriver, toolResults, wakeDirectory, type TeamConsultData } from '../fixtures/team-driver';

const design = '设计\n\n保留原文';
function graph(confirm = false, config: Record<string, unknown> = {}): Graph {
  return {
    nodes: [
      { id: 'input', type: 'input', config: { value: design } },
      {
        id: 'lead',
        type: 'agent',
        config: {
          mode: 'supervisor',
          template: 'super-agent',
          inputs: [{ id: 'design', label: '设计' }],
          confirm,
          ...config,
        },
      },
      {
        id: 'finish',
        type: 'agent',
        config: { mode: 'summary', ownerNodeId: 'lead', inputs: [{ id: 'result', label: '成果' }] },
      },
      { id: 'end', type: 'end', config: { inputs: [{ id: 'summary', label: '总结' }] } },
    ],
    edges: [
      { id: 'i', kind: 'data', from: ['input', 'value'], to: ['lead', 'design'] },
      { id: 'f', kind: 'data', from: ['lead', 'text'], to: ['finish', 'result'] },
      { id: 'o', kind: 'data', from: ['finish', 'text'], to: ['end', 'summary'] },
    ],
  };
}
function task(id: string, tree = id, depends: string[] = [], extra: Record<string, unknown> = {}) {
  return {
    id,
    tree,
    depends,
    member: id,
    title: id,
    description: '实现' + id,
    target: '保存',
    verification: '检查',
    ...extra,
  };
}
function plan(...tasks: ReturnType<typeof task>[]) {
  return [
    ...tasks.map((item) => call('create_agent', { name: item.member, template: 'executor' }, 'agent-' + item.member)),
    ...tasks.map((item) => call('create_task', item, 'task-' + item.id)),
    call('finalize_plan'),
  ];
}
const claim = (id: string, revision = 1) => call('claim_task', { task: id, revision }, 'claim-' + id);
const finalize = () => call('finalize_plan');
function notify(data: TeamConsultData, names: string[], body: (name: string) => string) {
  return names.map((name) =>
    call(
      'send_message',
      { to: data.members.find((member) => member.name === name)!.id, body: body(name) },
      'notify-' + name,
    ),
  );
}
const memberIds = (data: TeamConsultData) =>
  Object.fromEntries(data.members.map((member) => [member.name, member.id]));

test('B01 成员在批准范围内补充任务，计划摘要保持不变', async (t) => {
  const driver = teamDriver({
    plan: () => plan(task('A'), task('B', 'B', ['A'])),
    planText: '计划 v1',
    consult: (data) => {
      const a = data.tasks.find((item) => item.id === 'A')!;
      const b = data.tasks.find((item) => item.id === 'B')!;
      if (a.sha && b.sha) return notify(data, ['B'], (name) => '@' + name + ' 请认领补充任务 D');
      if (a.sha) return notify(data, ['B'], (name) => '@' + name + ' 请认领任务 B');
      return notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A');
    },
    wake: (member, step, r) => {
      if (step !== 0) return answer('已认领');
      const history = JSON.stringify(r.messages);
      if (history.includes('补充任务 D')) return answer('', claim('D', 1));
      if (history.includes('请认领任务 B')) return answer('', claim('B', 1));
      return answer('', claim('A', 1));
    },
    work: (item, step) => {
      if (step !== 0) return answer('完成 ' + item.id);
      if (item.id === 'A')
        return answer(
          '',
          call(
            'create_task',
            {
              id: 'D',
              title: '兼容性测试',
              description: '补充测试',
              member: 'B',
              tree: 'B',
              depends: ['B'],
              target: '兼容性',
              verification: '运行兼容性测试',
              basis: 'B',
            },
            'supplement-D',
          ),
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      return answer(
        '',
        call('write_file', { path: item.id + '.txt', content: item.id }),
        call('submit_task_result', { files: [item.id + '.txt'] }, 'submit-' + item.id),
      );
    },
  });
  const env = environment(t, Array(40).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '补充任务', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  assert.deepEqual(board.plans[0]!.tasks.map((item) => item.id), ['A', 'B']);
  assert.equal(board.plans[0]!.tasks.some((item: { id: string }) => item.id === 'D'), false);
  assert.equal(board.plans[0]!.digest.length, 64);
  const added = team.tasks.find((item) => item.id === 'D')!;
  assert.equal(added.source, 'supplement');
  assert.equal(added.creator, ids.A);
  assert.equal(added.basis, 'B');
  assert.deepEqual(added.depends, ['B']);
  assert.equal(added.target, '兼容性');
  assert.equal(added.owner, ids.B);
  assert.equal(added.sha?.length, 40);
  assert.equal(team.tasks.length, 3);
  assert.equal(team.tasks.every((item) => item.sha?.length === 40), true);
  assert.equal(team.claims?.length, 3);
  assert.ok(team.notices?.some((notice) => notice.task === 'D' && notice.revision === 1));
  // 只有明确的协调消息，没有自动抄送或管理线。
  assert.deepEqual(
    team.messages.map((message) => [message.from, message.to, message.body]),
    [
      [board.instance, ids.A, '@A 请认领任务 A'],
      [board.instance, ids.B, '@B 请认领任务 B'],
      [board.instance, ids.B, '@B 请认领补充任务 D'],
    ],
  );
  assert.equal(team.messages.every((message) => message.wake && message.delivered), true);
});

test('B02 两名合格成员用相同修订竞争认领，仅一人成功', async (t) => {
  let arrivals = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const histories: { member: string; history: string }[] = [];
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_agent', { name: 'B', template: 'executor' }, 'agent-B'),
      call('create_task', task('T', 'T', [], { member: 'A' }), 'task-T'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => {
      if (data.tasks[0]?.sha) return answer('已协调');
      return notify(data, ['A', 'B'], (name) => '@' + name + ' 请认领任务 T');
    },
    wake: async (member, step, r) => {
      if (step === 0) {
        arrivals += 1;
        if (arrivals === 2) release();
        await gate;
        return answer('', claim('T', 1));
      }
      histories.push({ member, history: JSON.stringify(r.messages) });
      return answer('已结束 ' + member);
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: 'T.txt', content: 'T' }),
          call('submit_task_result', { files: ['T.txt'] }, 'submit-T'),
        );
      return answer('完成 T');
    },
  });
  const env = environment(t, Array(40).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '竞争认领', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  const winnerName = (Object.entries(ids).find(([, id]) => id === team.tasks[0]!.owner) ?? [])[0];
  assert.ok(winnerName === 'A' || winnerName === 'B');
  assert.equal(team.claims?.length, 1);
  assert.equal(team.claims?.[0]?.member, ids[winnerName]);
  assert.equal(team.tasks[0]!.owner, ids[winnerName]);
  assert.equal(team.tasks[0]!.sha?.length, 40);
  const workAssignments = team.assignments.filter((item) => item.task === 'T');
  assert.equal(workAssignments.length, 1);
  assert.equal(workAssignments[0]!.member, ids[winnerName]);
  assert.equal(team.assignments.length, 3);
  // 失败者收到最新状态：错误码与所有者。
  const failed = histories.find((entry) => entry.history.includes('TASK_STALE') || entry.history.includes('TASK_CLAIMED'));
  assert.ok(failed, JSON.stringify(histories.map((entry) => entry.member)));
  assert.equal(failed!.member === winnerName, false);
  assert.match(failed!.history, new RegExp(ids[winnerName]));
  assert.match(failed!.history, /\\"revision\\":2/);
});

test('M01 用户消息按序领取，成员可联系其他成员且不自动抄送', async (t) => {
  let startWork!: () => void;
  const started = new Promise<void>((resolve) => (startWork = resolve));
  let releaseWork!: () => void;
  const gate = new Promise<void>((resolve) => (releaseWork = resolve));
  t.after(() => releaseWork());
  const histories: Record<string, string> = {};
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_agent', { name: 'B', template: 'executor' }, 'agent-B'),
      call('create_task', task('A'), 'task-A'),
      call('create_task', task('B'), 'task-B'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
    wake: (member, step, r) => {
      if (step === 0) {
        histories['wake-' + member] = JSON.stringify(r.messages);
        return answer('', claim(member, 1));
      }
      return answer('已认领');
    },
    work: async (item, step, r) => {
      const history = JSON.stringify(r.messages);
      if (item.id === 'A') {
        if (step === 0) {
          startWork();
          await gate;
          return answer('', call('list_agents'));
        }
        if (step === 1) {
          histories['work-A-step1'] = history;
          assert.match(history, /请同步进展/);
          const directory = wakeDirectory(r);
          const b = directory.members.find((member) => member.name === 'B')!.id;
          return answer(
            '',
            call('send_message', { to: b, body: '@B 请同步' }, 'a-to-b'),
            call('write_file', { path: 'A.txt', content: 'A' }),
            call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
          );
        }
        return answer('完成 A');
      }
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: 'B.txt', content: 'B' }),
          call('submit_task_result', { files: ['B.txt'] }, 'submit-B'),
        );
      return answer('完成 B');
    },
  });
  const env = environment(t, Array(40).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '用户消息', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await started;
  const before = env.s.snapshot(runId);
  const board = before.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  const sent = env.s.message(
    runId,
    before.version,
    { teamId: team.id, to: ids.A, body: '请同步进展', wake: true },
    'user-1',
  );
  assert.equal(sent.from, 'user');
  assert.equal(sent.wake, true);
  assert.equal(sent.accepted, true);
  // 读取快照不会把消息标成已领取，成员下一模型准备才领取。
  const read = env.s.snapshot(runId);
  const pending = read.boards![0]!.teams[0]!.messages.find((message) => message.body === '请同步进展')!;
  assert.equal(pending.delivered, undefined);
  releaseWork();
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const finalBoard = view.boards![0];
  const finalTeam = finalBoard.teams[0]!;
  const userMessage = finalTeam.messages.find((message) => message.body === '请同步进展')!;
  assert.equal(userMessage.from, 'user');
  assert.equal(userMessage.to, ids.A);
  assert.equal(userMessage.kind, 'user');
  const aWork = finalTeam.assignments.find((item) => item.task === 'A')!;
  assert.equal(userMessage.delivered, aWork.invocation);
  const aToB = finalTeam.messages.find((message) => message.body === '@B 请同步')!;
  assert.equal(aToB.from, ids.A);
  assert.equal(aToB.to, ids.B);
  assert.equal(aToB.wake, true);
  assert.equal(aToB.delivered?.length, 36);
  // 默认不自动抄送编排器，也没有管理线消息。
  assert.equal(finalTeam.messages.some((message) => message.to === finalBoard.instance), false);
  assert.equal(finalTeam.messages.some((message) => message.body.includes('完成 A')), false);
  assert.match(histories['wake-B'] ?? '', /@B 请同步/);
  assert.match(histories['work-A-step1'] ?? '', /请同步进展/);
});

test('M02 M03 仅通知不唤醒，明确唤醒受额度约束；重试不重复、读取不改领取', async (t) => {
  let startWork!: () => void;
  const started = new Promise<void>((resolve) => (startWork = resolve));
  let releaseWork!: () => void;
  const gate = new Promise<void>((resolve) => (releaseWork = resolve));
  t.after(() => releaseWork());
  let bWakeHistory = '';
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_agent', { name: 'B', template: 'executor' }, 'agent-B'),
      call('create_task', task('A'), 'task-A'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
    wake: (member, step, r) => {
      if (member === 'A') {
        if (step === 0) return answer('', claim('A', 1));
        return answer('已认领');
      }
      bWakeHistory = JSON.stringify(r.messages);
      if (step === 0) return answer('', call('write_file', { path: 'denied.txt', content: 'x' }, 'b-write'));
      return answer('仅通知处理');
    },
    work: async (item, step) => {
      if (step === 0) {
        startWork();
        await gate;
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      }
      return answer('完成 A');
    },
  });
  const env = environment(t, Array(30).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '通知与唤醒', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await started;
  const before = env.s.snapshot(runId);
  const board = before.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  const wakesBefore = team.wakes;
  const quiet = env.s.message(
    runId,
    before.version,
    { teamId: team.id, to: ids.B, body: '仅通知', wake: false },
    'quiet',
  );
  assert.equal(quiet.wake, false);
  const afterQuiet = env.s.snapshot(runId);
  assert.equal(afterQuiet.boards![0]!.teams[0]!.messages.filter((m) => m.to === ids.B).length, 1);
  assert.equal(afterQuiet.boards![0]!.teams[0]!.wakes, wakesBefore);
  assert.equal(
    afterQuiet.boards![0]!.teams[0]!.assignments.some((item) => item.member === ids.B),
    false,
  );
  // 重试同键消息不重复记录。
  const retry = env.s.message(
    runId,
    afterQuiet.version,
    { teamId: team.id, to: ids.B, body: '仅通知', wake: false },
    'quiet',
  );
  assert.equal(retry.id, quiet.id);
  const afterRetry = env.s.snapshot(runId);
  assert.equal(afterRetry.boards![0]!.teams[0]!.messages.filter((m) => m.to === ids.B).length, 1);
  // 明确唤醒：空闲成员在收到唤醒消息后进入协调调用，但不自动认领或获得写入权。
  const wake = env.s.message(
    runId,
    afterRetry.version,
    { teamId: team.id, to: ids.B, body: '请回复', wake: true },
    'wake',
  );
  assert.equal(wake.wake, true);
  releaseWork();
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const finalTeam = view.boards![0]!.teams[0]!;
  const bMessages = finalTeam.messages.filter((m) => m.to === ids.B);
  assert.equal(bMessages.length, 2);
  assert.deepEqual(bMessages.map((m) => m.wake), [false, true]);
  assert.equal(bMessages.every((m) => m.delivered?.length === 36), true);
  assert.equal(finalTeam.wakes, wakesBefore + 1);
  assert.equal(finalTeam.assignments.some((item) => item.task && item.member === ids.B), false);
  assert.equal(finalTeam.tasks.find((item) => item.id === 'A')!.owner, ids.A);
  assert.match(bWakeHistory, /TOOL_UNAVAILABLE|TOOL_DENIED|denied|not permitted/i);
  // 读取快照后领取状态保持不变。
  const reread = env.s.snapshot(runId).boards![0]!.teams[0]!;
  assert.deepEqual(
    reread.messages.filter((m) => m.to === ids.B).map((m) => m.delivered),
    bMessages.map((m) => m.delivered),
  );
});

test('M02 唤醒额度不足时明确暂停并提示，不把消息当作已处理', async (t) => {
  let consultCount = 0;
  const driver = teamDriver({
    plan: () => plan(task('A')),
    planText: '计划',
    consult: (data) => {
      consultCount += 1;
      return notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A');
    },
    wake: (member, step) => {
      if (step === 0) return answer('', claim('A', 1));
      return answer('已认领');
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      return answer('完成 A');
    },
  });
  const env = environment(t, Array(30).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', {
    name: '额度不足',
    graph: graph(false, { wakes: 1 }),
  }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const waiting = env.s.snapshot(runId);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  const q = waiting.interactions.find((item) => item.status === 'Pending')!;
  assert.equal(q.kind, 'team_stalled');
  assert.match(JSON.stringify(q), /唤醒额度已用完/);
  const team = waiting.boards![0]!.teams[0]!;
  assert.equal(team.wakes, 1);
  assert.equal(team.messages.every((message) => message.delivered === undefined), true);
  assert.equal(team.assignments.length, 0);
  reply(env.s, q, '增加一次唤醒');
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const finalTeam = view.boards![0]!.teams[0]!;
  assert.equal(finalTeam.messages.every((message) => message.delivered?.length === 36), true);
  assert.equal(finalTeam.wakes, 2);
  assert.equal(consultCount >= 1, true);
});

test('M05 完成后的任务板、消息与工作树记录可持久回读，终态拒绝新消息', async (t) => {
  const driver = teamDriver({
    plan: () => plan(task('A')),
    planText: '计划',
    consult: (data) => notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
    wake: (member, step) => {
      if (step === 0) return answer('', claim('A', 1));
      return answer('已认领');
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      return answer('完成 A');
    },
  });
  const env = environment(t, Array(20).fill(driver));
  const workflowId = env.s.library.publish('workflows', { name: '历史', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const first = env.s.snapshot(runId);
  assert.equal(first.status, 'completed', first.reason);
  const boards = structuredClone(first.boards);
  const workflow = structuredClone(first.workflow);
  const requests = env.requests.length;
  await env.s.close();
  const restarted = env.create();
  t.after(() => restarted.close());
  restarted.recover();
  await restarted.idle();
  const view = restarted.snapshot(runId);
  assert.equal(view.status, 'completed');
  assert.deepEqual(view.boards, boards);
  assert.deepEqual(view.workflow, workflow);
  assert.equal(env.requests.length, requests);
  const team = view.boards![0]!.teams[0]!;
  assert.equal(team.status, 'closed');
  assert.equal(team.tasks[0]!.sha?.length, 40);
  assert.equal(team.messages.length, 1);
  const tree = view.boards![0]!.trees[0]!;
  assert.equal(tree.writer, undefined);
  assert.equal(tree.branch.length > 0, true);
  assert.equal(tree.path.length > 0, true);
  assert.throws(
    () =>
      restarted.message(
        runId,
        view.version,
        { teamId: team.id, to: team.members[0]!.id, body: '迟到消息' },
        'late',
      ),
    /RUN_TERMINAL/,
  );
  assert.equal(restarted.snapshot(runId).boards![0]!.teams[0]!.messages.length, 1);
});

test('M06 终止后修改草稿仍保留原运行记录，不创建新运行或成员', async (t) => {
  let startWork!: () => void;
  const started = new Promise<void>((resolve) => (startWork = resolve));
  let releaseWork!: () => void;
  const gate = new Promise<void>((resolve) => (releaseWork = resolve));
  t.after(() => releaseWork());
  const driver = teamDriver({
    plan: () => plan(task('A')),
    planText: '计划',
    consult: (data) => notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
    wake: (member, step) => {
      if (step === 0) return answer('', claim('A', 1));
      return answer('已认领');
    },
    work: async (item, step) => {
      if (step === 0) {
        startWork();
        await gate;
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      }
      return answer('完成 A');
    },
  });
  const env = environment(t, Array(20).fill(driver));
  t.after(() => env.s.close());
  const original = graph(false);
  const workflowId = env.s.library.publish('workflows', { name: '原稿', graph: original }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await started;
  const active = env.s.snapshot(runId);
  env.s.control(runId, active.version, 'cancel');
  releaseWork();
  await env.s.idle();
  const cancelled = env.s.snapshot(runId);
  assert.equal(cancelled.status, 'cancelled', cancelled.reason);
  const boards = structuredClone(cancelled.boards);
  const originalWorkflow = structuredClone(cancelled.workflow);
  // 修改草稿（发布同一工作流的新版本），旧运行快照保持原样。
  env.s.library.publish(
    'workflows',
    { name: '改后草稿', graph: graph(false, { concurrency: 2 }) },
    workflowId,
    env.s.library.current('workflows', workflowId).version,
  );
  const reread = env.s.snapshot(runId);
  assert.equal(reread.status, 'cancelled');
  assert.deepEqual(reread.boards, boards);
  assert.deepEqual(reread.workflow, originalWorkflow);
  assert.equal(reread.boards![0]!.teams[0]!.status, 'closed');
  assert.equal(reread.boards![0]!.teams[0]!.tasks.length, 1);
  assert.equal(reread.boards![0]!.plans[0]!.tasks.length, 1);
  assert.equal(
    env.s.library.current('workflows', workflowId).value.name,
    '改后草稿',
  );
  assert.equal(env.s.library.current('workflows', workflowId).value.graph.nodes.length, original.nodes.length);
});

test('B08 收尾前并发新增的补充任务被纳入关闭检查，不被静默漏掉', async (t) => {
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_agent', { name: 'B', template: 'executor' }, 'agent-B'),
      call('create_task', task('A'), 'task-A'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => {
      const a = data.tasks.find((item) => item.id === 'A')!;
      const d = data.tasks.find((item) => item.id === 'D');
      if (a.sha && d && !d.owner)
        return notify(data, ['B'], (name) => '@' + name + ' 请认领补充任务 D');
      return [
        ...notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
        ...notify(data, ['B'], (name) => '@' + name + ' 请创建补充任务 D'),
      ];
    },
    wake: (member, step, r) => {
      if (step === 0) {
        if (member === 'A') return answer('', claim('A', 1));
        if (JSON.stringify(r.messages).includes('请认领补充任务 D')) return answer('', claim('D', 1));
        return answer(
          '',
          call(
            'create_task',
            {
              id: 'D',
              title: '补充实现',
              description: '在 A 完成后补充实现',
              member: 'B',
              tree: 'A',
              depends: ['A'],
              target: '保存',
              verification: '检查',
              basis: 'A',
            },
            'supplement-D',
          ),
        );
      }
      return answer('已协调');
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: item.id + '.txt', content: item.id }),
          call('submit_task_result', { files: [item.id + '.txt'] }, 'submit-' + item.id),
        );
      return answer('完成 ' + item.id);
    },
  });
  const env = environment(t, Array(50).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '收尾并发', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  assert.deepEqual(board.plans[0]!.tasks.map((item) => item.id), ['A']);
  assert.deepEqual(team.tasks.map((item) => item.id).sort(), ['A', 'D']);
  const added = team.tasks.find((item) => item.id === 'D')!;
  assert.equal(added.source, 'supplement');
  assert.equal(added.creator, ids.B);
  assert.equal(added.owner, ids.B);
  assert.equal(added.sha?.length, 40);
  assert.equal(team.tasks.every((item) => item.sha?.length === 40), true);
  assert.equal(team.status, 'closed');
  assert.equal(team.assignments.filter((item) => item.task === 'D').length, 1);
});

test('B08 无人可认领的任务报告阻塞而不是静默交付', async (t) => {
  let consultCount = 0;
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_agent', { name: 'B', template: 'executor' }, 'agent-B'),
      call('create_task', task('A'), 'task-A'),
      call('create_task', task('U', 'U', [], { member: 'B', assignee: 'B' }), 'task-U'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => {
      consultCount += 1;
      const a = data.tasks.find((item) => item.id === 'A')!;
      if (a.sha) {
        const ids = memberIds(data);
        return [call('remove_agent', { member: ids.B }, 'remove-B')];
      }
      return notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A');
    },
    wake: (member, step) => {
      if (step === 0) return answer('', claim('A', 1));
      return answer('已认领');
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      return answer('完成 A');
    },
  });
  const env = environment(t, Array(30).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '无人可领', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'blocked', view.reason + ' requests=' + env.requests.length);
  assert.match(String(view.reason), /无人可认领/);
  assert.match(String(view.reason), /U/);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  assert.equal(team.status, 'closed');
  assert.equal(team.members.find((member) => member.id === ids.B)!.status, 'released');
  const stuck = team.tasks.find((item) => item.id === 'U')!;
  assert.equal(stuck.owner, undefined);
  assert.equal(stuck.sha, undefined);
  assert.equal(team.assignments.some((item) => item.task === 'U'), false);
  assert.equal(team.tasks.find((item) => item.id === 'A')!.sha?.length, 40);
  assert.equal(consultCount >= 2, true);
});

test('B07 改派前现场待核对时禁止交接并回收旧写权限', async (t) => {
  let consultCount = 0;
  const consultHistories: string[] = [];
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_agent', { name: 'B', template: 'executor' }, 'agent-B'),
      call('create_task', task('T', 'T', [], { member: 'A' }), 'task-T'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => {
      consultCount += 1;
      if (consultCount === 1)
        return notify(data, ['A'], (name) => '@' + name + ' 请认领任务 T');
      const ids = memberIds(data);
      const task = data.tasks.find((item) => item.id === 'T')!;
      return [
        call(
          'reassign_task',
          { task: 'T', member: ids.B, revision: task.revision },
          'reassign-T',
        ),
      ];
    },
    consultAfter: (r) => {
      consultHistories.push(JSON.stringify(r.messages));
      return answer('已协调');
    },
    wake: (member, step) => {
      if (step === 0) return answer('', claim('T', 1));
      return answer('已认领');
    },
    work: (item, step) => {
      if (step === 0)
        return answer('', call('write_file', { path: 'partial.txt', content: '半成品' }));
      if (step === 1) return answer('', call('wait_agent'));
      return answer('未完成');
    },
  });
  const env = environment(t, Array(40).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', {
    name: '改派核对',
    graph: graph(false),
  }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'blocked', view.reason);
  assert.match(String(view.reason), /现场待核对/);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  const taskRow = team.tasks.find((item) => item.id === 'T')!;
  assert.equal(taskRow.owner, ids.A);
  assert.equal(taskRow.sha, undefined);
  assert.match(String(taskRow.blocker), /现场待核对/);
  assert.equal(team.assignments.some((item) => item.task === 'T' && item.member === ids.B), false);
  const lease = board.trees.find((tree) => tree.id === 'T')!;
  assert.equal(lease.writer, undefined);
  assert.match(String(lease.reason), /待核对/);
  assert.equal(existsSync(join(lease.path, 'partial.txt')), true);
  assert.equal(consultHistories.some((history) => history.includes('EFFECT_UNKNOWN')), true);
  // 现场仍保留，等待核对；没有把未完成结果当作已核验。
  assert.equal(team.assignments.find((item) => item.task === 'T')?.ended !== undefined, true);
});

test('B07 干净现场改派后旧提交不生效，新负责人获得新写入代次', async (t) => {
  let consultCount = 0;
  let idsByName: Record<string, string> = {};
  const consultHistories: string[] = [];
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_agent', { name: 'B', template: 'executor' }, 'agent-B'),
      call('create_task', task('T', 'T', [], { member: 'A' }), 'task-T'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => {
      consultCount += 1;
      idsByName = memberIds(data);
      if (consultCount === 1)
        return notify(data, ['A'], (name) => '@' + name + ' 请认领任务 T');
      const taskRow = data.tasks.find((item) => item.id === 'T')!;
      return [
        call(
          'reassign_task',
          { task: 'T', member: idsByName.B, revision: taskRow.revision },
          'reassign-T',
        ),
      ];
    },
    consultAfter: (r) => {
      consultHistories.push(JSON.stringify(r.messages));
      return answer('已协调');
    },
    wake: (member, step) => {
      if (step === 0) return answer('', claim('T', 1));
      return answer('已认领');
    },
    work: (item, step, r) => {
      const history = JSON.stringify(r.messages);
      if (item.owner === idsByName.A) {
        // 原负责人先登记空变更，再等待；此时尚未核验。
        if (history.includes('wait_agent')) return answer('旧提交结束');
        if (history.includes('old-submit')) return answer('', call('wait_agent'));
        return answer('', call('submit_task_result', { files: [] }, 'old-submit'));
      }
      if (history.includes('submit-T')) return answer('完成 T');
      return answer(
        '',
        call('write_file', { path: 'T.txt', content: 'T' }),
        call('submit_task_result', { files: ['T.txt'] }, 'submit-T'),
      );
    },
  });
  const env = environment(t, Array(40).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', {
    name: '干净改派',
    graph: graph(false),
  }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  const taskRow = team.tasks.find((item) => item.id === 'T')!;
  assert.equal(taskRow.owner, ids.B);
  assert.equal(taskRow.sha?.length, 40);
  const oldWork = team.assignments.find((item) => item.task === 'T' && item.member === ids.A)!;
  assert.equal(oldWork.sha, undefined);
  assert.equal(oldWork.unchanged, undefined);
  assert.match(String(oldWork.released), /改派给 B/);
  const newWork = team.assignments.find((item) => item.task === 'T' && item.member === ids.B)!;
  assert.equal(newWork.sha, taskRow.sha);
  assert.equal(newWork.ended !== undefined, true);
  const lease = board.trees.find((tree) => tree.id === 'T')!;
  assert.equal(lease.writer, undefined);
  assert.equal(lease.generation, 2);
  assert.equal(team.claims?.filter((claimRow) => claimRow.task === 'T').length, 1);
});

test('B06 单层团队：子成员无管理工具，编排器不能创建子编排器', async (t) => {
  const consultHistories: string[] = [];
  const wakeHistories: string[] = [];
  const driver = teamDriver({
    plan: () => [
      call('create_agent', { name: 'X', template: 'super-agent' }, 'agent-X'),
      call('create_agent', { name: 'R', template: 'reviewer' }, 'agent-R'),
      call('create_agent', { name: 'A', template: 'executor' }, 'agent-A'),
      call('create_task', task('A'), 'task-A'),
      call('finalize_plan'),
    ],
    planText: '计划',
    consult: (data) => [
      call('create_agent', { name: 'S', template: 'super-agent' }, 'sub-supervisor'),
      ...notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
    ],
    consultAfter: (r) => {
      consultHistories.push(JSON.stringify(r.messages));
      return answer('已协调');
    },
    wake: (member, step, r) => {
      if (step === 0) {
        return answer(
          '',
          call('create_agent', { name: 'X', template: 'executor' }, 'child-create'),
          call('reassign_task', { task: 'A', member: member }, 'child-reassign'),
          call('request_replan', { reason: '越权' }, 'child-replan'),
          claim('A', 1),
        );
      }
      wakeHistories.push(JSON.stringify(r.messages));
      return answer('已认领');
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      return answer('完成 A');
    },
  });
  const env = environment(t, Array(40).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', {
    name: '单层角色',
    graph: graph(false, { participants: ['executor', 'super-agent'] }),
  }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  const team = board.teams[0]!;
  assert.deepEqual(team.members.map((member) => member.name), ['A']);
  assert.equal(team.members.some((member) => member.name === 'S'), false);
  assert.equal(board.teams.length, 1);
  // 规划阶段：管理型模板与未授权模板都被拒绝。
  const planTool = env.requests[1]!.messages.at(-1)?.content[0];
  assert.ok(planTool?.type === 'tool-result');
  const planResult = JSON.stringify(env.requests[1]!.messages.at(-1));
  assert.match(planResult, /NESTED_SUPERVISOR/);
  assert.match(planResult, /TEMPLATE_FORBIDDEN/);
  // 执行期编排器尝试创建子编排器被拒绝。
  assert.match(consultHistories.join('\n'), /NESTED_SUPERVISOR/);
  assert.equal(team.members.some((member) => member.template === 'super-agent'), false);
  // 子成员工具列表与调用都被限制。
  const memberRequest = env.requests.find((r) =>
    JSON.stringify(r.messages).includes('这是协调调用'),
  )!;
  const memberTools = (memberRequest.tools ?? []).map((tool) => tool.name);
  assert.ok(memberTools.includes('claim_task'));
  assert.equal(memberTools.includes('create_agent'), false);
  assert.equal(memberTools.includes('reassign_task'), false);
  assert.equal(memberTools.includes('request_replan'), false);
  assert.equal(memberTools.includes('finalize_plan'), false);
  const failHistory = wakeHistories.join('\n');
  assert.match(failHistory, /TOOL_UNAVAILABLE/);
  // 编排器 consult 确实有执行期管理工具。
  const supervisorRequest = env.requests.find((r) =>
    JSON.stringify(r.messages).includes('团队已激活'),
  )!;
  const supervisorTools = (supervisorRequest.tools ?? []).map((tool) => tool.name);
  assert.ok(supervisorTools.includes('reassign_task'));
  assert.ok(supervisorTools.includes('create_agent'));
  assert.ok(supervisorTools.includes('request_replan'));
  assert.ok(supervisorTools.includes('create_task'));
});

function feedbackGraph(limit = 2): Graph {
  const base = graph(false);
  (base.nodes[1]!.config.inputs as unknown[]).push({ id: 'feedback', label: '修订', required: false });
  base.nodes.push({
    id: 'judge',
    type: 'agent',
    config: { mode: 'judge', inputs: [{ id: 'review', label: '结论' }], question: '通过吗？' },
  });
  base.edges.splice(
    1,
    1,
    { id: 'decide', kind: 'data', from: ['lead', 'text'], to: ['judge', 'review'] },
    { id: 'yes', kind: 'data', from: ['judge', 'yes'], to: ['finish', 'result'] },
    { id: 'back', kind: 'feedback', from: ['judge', 'no'], to: ['lead', 'feedback'], limit } as unknown as Graph['edges'][number],
  );
  return base;
}

test('B05 越界补充任务转交编排器重规划，循环被拒绝且批准记录不变', async (t) => {
  let consultCount = 0;
  const gen1Wake: { history: string }[] = [];
  const driver = teamDriver({
    plan: (generation) => plan(task('A')),
    planText: '计划',
    consult: (data) => {
      consultCount += 1;
      if (consultCount === 1)
        return notify(data, ['A'], (name) => '@' + name + ' 请查看任务板并尝试补充任务');
      if (consultCount === 2)
        return [call('request_replan', { reason: '补充任务越界' }, 'request-replan')];
      if (data.tasks.every((item) => item.sha)) return answer('已协调');
      return notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A');
    },
    consultText: '已协调',
    wake: (member, step, r) => {
      const history = JSON.stringify(r.messages);
      if (history.includes('尝试补充任务')) {
        if (step === 0) {
          gen1Wake.push({ history });
          return answer(
            '',
            call(
              'create_task',
              {
                id: 'X',
                title: '自环',
                description: '依赖自己',
                member: 'A',
                tree: 'A',
                depends: ['X'],
                target: '保存',
                verification: '检查',
                basis: 'A',
              },
              'cycle-X',
            ),
            call(
              'create_task',
              {
                id: 'Y',
                title: '新工作树',
                description: '越界',
                member: 'A',
                tree: 'NEW',
                depends: ['A'],
                target: '保存',
                verification: '检查',
                basis: 'A',
              },
              'tree-Y',
            ),
          );
        }
        gen1Wake.push({ history });
        assert.match(history, /CYCLIC_DEPENDENCY/);
        assert.match(history, /REPLAN_REQUIRED/);
        return answer('申请重规划');
      }
      if (step === 0) return answer('', claim('A', 1));
      return answer('已认领');
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      return answer('完成 A');
    },
  });
  const env = environment(t, Array(50).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '重规划', graph: feedbackGraph(2) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  assert.equal(board.plans.length, 2);
  assert.deepEqual(board.plans.map((planRow) => planRow.version), [1, 2]);
  assert.deepEqual(board.plans[0]!.tasks.map((item) => item.id), ['A']);
  assert.equal(board.plans[0]!.digest.length, 64);
  assert.equal(board.teams.length, 2);
  assert.equal(board.teams[0]!.status, 'closed');
  assert.equal(board.teams[1]!.status, 'closed');
  assert.equal(board.teams[0]!.generation, 1);
  assert.equal(board.teams[1]!.generation, 2);
  assert.equal(board.teams[0]!.members[0]!.instance === board.teams[1]!.members[0]!.instance, false);
  assert.equal(board.teams[0]!.tasks.length, 1);
  assert.equal((board.teams[0]!.claims ?? []).length, 0);
  assert.equal(board.teams[0]!.tasks[0]!.owner, undefined);
  assert.equal(board.teams[1]!.tasks[0]!.sha?.length, 40);
  assert.equal(board.teams[1]!.claims?.length, 1);
  assert.equal(board.trees.some((tree) => tree.id === 'NEW' || tree.id === 'X'), false);
  assert.equal(consultCount >= 3, true);
  // 重规划后没有把旧消息转给同名新成员：新代消息只指向新成员地址。
  const oldMember = board.teams[0]!.members[0]!.id;
  const newMember = board.teams[1]!.members[0]!.id;
  assert.notEqual(oldMember, newMember);
  assert.equal(board.teams[1]!.messages.every((message) => message.to !== oldMember), true);
  assert.equal(board.teams[1]!.messages.some((message) => message.to === newMember), true);
  assert.equal(gen1Wake.length >= 2, true);
});

test('运行中拒绝过期版本或未知团队的消息不破坏团队状态', async (t) => {
  let started!: () => void;
  const startedWork = new Promise<void>((resolve) => (started = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  t.after(() => release());
  const driver = teamDriver({
    plan: () => plan(task('A')),
    planText: '计划',
    consult: (data) =>
      data.tasks[0]?.sha ? answer('已协调') : notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
    wake: (_member, step) => (step === 0 ? answer('', claim('A', 1)) : answer('已认领')),
    work: async (item, step) => {
      if (step === 0) {
        started();
        await gate;
        return answer(
          '',
          call('write_file', { path: item.id + '.txt', content: item.id }),
          call('submit_task_result', { files: [item.id + '.txt'] }, 'submit-' + item.id),
        );
      }
      return answer('完成 ' + item.id);
    },
    summary: () => answer('总结'),
  });
  const env = environment(t, Array(30).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '失败命令回滚', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await startedWork;
  const before = env.s.snapshot(runId);
  const team = before.boards![0]!.teams[0]!;
  const member = team.members[0]!;
  assert.throws(
    () =>
      env.s.message(
        runId,
        before.version,
        { teamId: 'missing-team', to: member.id, body: '无效地址', wake: true },
        'bad-team',
      ),
    /TEAM_INACTIVE/,
  );
  assert.equal(env.s.snapshot(runId).version, before.version);
  assert.throws(
    () =>
      env.s.message(
        runId,
        before.version - 1,
        { teamId: team.id, to: member.id, body: '过期版本', wake: true },
        'stale-version',
      ),
    /VERSION_CONFLICT/,
  );
  // The running runtime still owns the same board objects after both failed commands.
  assert.equal(env.s.snapshot(runId).boards![0]!.teams[0]!.tasks[0]!.sha, undefined);
  release();
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  assert.equal(view.boards![0]!.teams[0]!.tasks[0]!.sha?.length, 40);
});

test('阻塞后同槽重规划先停止挂起写入者并收回工作树', async (t) => {
  let aWorkCalls = 0;
  const driver = teamDriver({
    plan: (generation) => (generation === 1 ? plan(task('A'), task('B')) : plan(task('A'))),
    planText: '计划',
    consult: (data) => {
      if (data.tasks.every((item) => item.sha)) return answer('已协调');
      const ready = data.tasks.filter(
        (item) =>
          !item.owner &&
          item.depends.every((dep) => data.tasks.find((entry) => entry.id === dep)?.sha),
      );
      return ready.flatMap((item) =>
        notify(data, [item.member], (name) => '@' + name + ' 请认领任务 ' + item.id),
      );
    },
    wake: (member, step, r) => {
      if (step !== 0) return answer('已认领');
      const history = JSON.stringify(r.messages);
      const taskId = member === 'B' && history.includes('任务 B') ? 'B' : 'A';
      return answer('', claim(taskId, 1));
    },
    work: (item, step) => {
      if (item.id === 'B') {
        if (step === 0) return answer('', call('report_blocker', { reason: '现场阻塞' }, 'blocker-B'));
        return answer('已阻塞');
      }
      if (step === 0) {
        aWorkCalls += 1;
        if (aWorkCalls === 1) return answer('', call('wait_agent'));
        return answer(
          '',
          call('write_file', { path: 'A.txt', content: 'A' }, 'write-A'),
          call('submit_task_result', { files: ['A.txt'] }, 'submit-A'),
        );
      }
      return answer('完成 A');
    },
    consultText: '已协调',
    summary: () => answer('总结'),
  });
  const env = environment(t, Array(60).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', {
    name: '阻塞重规划',
    graph: feedbackGraph(2),
  }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0]!;
  assert.equal(board.plans.length, 2);
  assert.equal(board.teams.length, 2);
  assert.equal(board.teams[0]!.status, 'closed');
  // The suspended writer was stopped and its clean lease released before the next generation.
  const suspended = board.teams[0]!.assignments.find((item) => item.task === 'A');
  assert.ok(suspended?.released);
  assert.equal(board.teams[0]!.tasks.find((item) => item.id === 'A')!.sha, undefined);
  assert.equal(board.teams[1]!.tasks.find((item) => item.id === 'A')!.sha?.length, 40);
  assert.equal(board.teams[1]!.status, 'closed');
});

test('阻塞重规划遇到未提交改动时保留隔离并阻止下一轮', async (t) => {
  const driver = teamDriver({
    plan: () => plan(task('A'), task('B')),
    planText: '计划',
    consult: (data) => {
      if (data.tasks.every((item) => item.sha)) return answer('已协调');
      const ready = data.tasks.filter(
        (item) =>
          !item.owner &&
          item.depends.every((dep) => data.tasks.find((entry) => entry.id === dep)?.sha),
      );
      return ready.flatMap((item) =>
        notify(data, [item.member], (name) => '@' + name + ' 请认领任务 ' + item.id),
      );
    },
    wake: (member, step, r) => {
      if (step !== 0) return answer('已认领');
      const history = JSON.stringify(r.messages);
      const taskId = member === 'B' && history.includes('任务 B') ? 'B' : 'A';
      return answer('', claim(taskId, 1));
    },
    work: (item, step) => {
      if (item.id === 'B') {
        if (step === 0) return answer('', call('report_blocker', { reason: '现场阻塞' }, 'blocker-B'));
        return answer('已阻塞');
      }
      if (step === 0)
        return answer('', call('write_file', { path: 'A.txt', content: '未提交' }, 'write-A'));
      if (step === 1) return answer('', call('wait_agent'));
      return answer('不应继续');
    },
    consultText: '已协调',
    summary: () => answer('总结'),
  });
  const env = environment(t, Array(50).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', {
    name: '脏现场重规划',
    graph: feedbackGraph(2),
  }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'blocked', view.reason + ' requests=' + env.requests.length);
  assert.match(view.reason ?? '', /现场待核对/);
  const board = view.boards![0]!;
  assert.equal(board.teams.length, 1);
  const team = board.teams[0]!;
  // The terminal checkpoint closes membership, but the isolated site and reason stay recorded.
  assert.equal(team.status, 'closed');
  const blocked = team.tasks.find((item) => item.id === 'A')!;
  assert.match(blocked.blocker ?? '', /现场待核对/);
  assert.equal(board.trees.find((tree) => tree.id === 'A')?.reason, '改派或释放前现场待核对');
});

test('B04 单并发下成员在协调调用中等待回复，等待不占工作名额且不重复执行', async (t) => {
  let bReplied = false;
  const driver = teamDriver({
    plan: () => plan(task('A'), task('B')),
    planText: '计划',
    consult: (data) => {
      if (data.tasks.every((item) => item.sha)) return answer('已协调');
      return [
        ...notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
        ...notify(data, ['B'], (name) => '@' + name + ' 请认领任务 B'),
      ];
    },
    wake: (member, step, r) => {
      const history = JSON.stringify(r.messages);
      const directory = wakeDirectory(r);
      const address = (name: string) => directory.members.find((item) => item.name === name)!.id;
      const replyToA = () => {
        bReplied = true;
        return answer('', call('send_message', { to: address('A'), body: '@A 已回复' }, 'b-to-a'));
      };
      if (member === 'A') {
        if (step === 0)
          return answer(
            '',
            claim('A', 1),
            call('send_message', { to: address('B'), body: '@B 请回复 A' }, 'a-to-b'),
          );
        if (history.includes('@A 已回复')) return answer('收到回复');
        if (step === 1) return answer('', call('wait_agent'));
        assert.match(history, /@A 已回复/);
        return answer('收到回复');
      }
      assert.equal(member, 'B');
      if (step === 0) return answer('', claim('B', 1));
      if (!bReplied && history.includes('@B 请回复 A')) return replyToA();
      if (!bReplied) return answer('', call('wait_agent'));
      return answer('已回复 A');
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: item.id + '.txt', content: item.id }),
          call('submit_task_result', { files: [item.id + '.txt'] }, 'submit-' + item.id),
        );
      return answer('完成 ' + item.id);
    },
  });
  const env = environment(t, Array(50).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', {
    name: '单并发协调',
    graph: graph(false, { concurrency: 1 }),
  }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  assert.equal(team.tasks.every((item) => item.sha?.length === 40), true);
  const work = team.assignments.filter((item) => item.task);
  assert.equal(work.length, 2);
  assert.deepEqual(work.map((item) => item.task).sort(), ['A', 'B']);
  assert.equal(work.filter((item) => item.task === 'A' && item.member === ids.A).length, 1);
  assert.equal(work.filter((item) => item.task === 'B' && item.member === ids.B).length, 1);
  assert.ok(work.every((item) => item.ended !== undefined));
  // 协调等待释放名额：A 的等待协调分派在 B 的回复后恢复并结束。
  const aWake = team.assignments.find((item) => item.member === ids.A && !item.task)!;
  assert.match(aWake.text ?? '', /收到回复/);
  assert.match(aWake.ended !== undefined ? 'ended' : 'open', /ended/);
  const messageA = team.messages.find((item) => item.body === '@B 请回复 A')!;
  const messageB = team.messages.find((item) => item.body === '@A 已回复')!;
  assert.equal(messageA.from, ids.A);
  assert.equal(messageA.to, ids.B);
  assert.equal(messageA.delivered?.length, 36);
  assert.equal(messageB.from, ids.B);
  assert.equal(messageB.to, ids.A);
  assert.equal(messageB.delivered?.length, 36);
});

test('B03 前置未核验时拒绝认领，核验后重试成功且没有提前占用', async (t) => {
  const wakeHistories: { member: string; history: string }[] = [];
  const driver = teamDriver({
    plan: () => plan(task('A'), task('B', 'B', ['A'])),
    planText: '计划',
    consult: (data) => {
      const a = data.tasks.find((item) => item.id === 'A')!;
      if (a.sha) return notify(data, ['B'], (name) => '@' + name + ' 请认领任务 B');
      return [
        ...notify(data, ['A'], (name) => '@' + name + ' 请认领任务 A'),
        ...notify(data, ['B'], (name) => '@' + name + ' 请尝试认领任务 B'),
      ];
    },
    wake: (member, step, r) => {
      if (step === 0) {
        const history = JSON.stringify(r.messages);
        if (history.includes('请认领任务 B')) {
          // B 的第二次唤醒在 A 核验之后。
          return answer('', claim('B', 1));
        }
        if (history.includes('请尝试认领任务 B')) return answer('', claim('B', 1));
        return answer('', claim('A', 1));
      }
      wakeHistories.push({ member, history: JSON.stringify(r.messages) });
      return answer('已结束 ' + member);
    },
    work: (item, step) => {
      if (step === 0)
        return answer(
          '',
          call('write_file', { path: item.id + '.txt', content: item.id }),
          call('submit_task_result', { files: [item.id + '.txt'] }, 'submit-' + item.id),
        );
      return answer('完成 ' + item.id);
    },
  });
  const env = environment(t, Array(40).fill(driver));
  t.after(() => env.s.close());
  const workflowId = env.s.library.publish('workflows', { name: '依赖核验', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const view = env.s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason + ' requests=' + env.requests.length);
  const board = view.boards![0];
  const team = board.teams[0]!;
  const ids = Object.fromEntries(team.members.map((member) => [member.name, member.id]));
  assert.equal(team.tasks.find((item) => item.id === 'B')!.owner, ids.B);
  assert.equal(team.tasks.every((item) => item.sha?.length === 40), true);
  // 第一次 B 唤醒收到依赖未核验的最新状态。
  const rejected = wakeHistories.find((entry) => entry.member === 'B' && entry.history.includes('DEPENDENCY_PENDING'));
  assert.ok(rejected, 'first B wake should be rejected');
  assert.equal(rejected!.history.includes('"owner":"'), false);
  // B 只有一次工作调用，一次有效认领。
  assert.equal(team.assignments.filter((item) => item.task === 'B').length, 1);
  assert.equal(team.claims?.filter((claimRow) => claimRow.task === 'B').length, 1);
});
