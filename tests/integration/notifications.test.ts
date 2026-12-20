import test from 'node:test';
import assert from 'node:assert/strict';
import type { HostNoticeIntent, Service } from '@weave/core';
import type { Graph } from '@weave/core/public';
import { environment } from '../fixtures/business';
import { answer, call } from '../fixtures/model';

const approvalGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
    {
      id: 'a',
      type: 'agent',
      config: { mode:'normal',inputs:[{id:'task',label:'任务'}],
        definition: { name: '通知验证', systemPrompt: '测试', tools: ['shell', 'ask_user'] },
      },
    },
    { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
  ],
  edges: [
    { id: 'e21', kind: 'data', from: ['in', 'task'], to: ['a', 'task'] },
    { id: 'e22', kind: 'data', from: ['a', 'text'], to: ['out', 'text'] },
  ],
};

const failingGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: [] } },
    { id: 'read', type: 'tool', config: { name: 'read_file', params: { path: {source:'literal',value:'missing.txt'} } } },
    { id: 'out', type: 'end', config: { inputs: [] } },
  ],
  edges: [
    { id: 'e33', kind: 'control', from: 'in', to: 'read' },
    { id: 'e34', kind: 'control', from: 'read', to: 'out' },
  ],
};

test('业务通知意图在新审批与根终态各发一次，额外检查点不重复且摘要脱敏', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer('', call('shell', { command: 'echo approve-secret-command' })),
    answer('完成'),
  ]);
  t.after(() => s.close().catch(() => undefined));
  const flow = s.library.publish('workflows', { name: '通知验证', graph: approvalGraph });
  const notices: HostNoticeIntent[] = [];
  const unsubscribe = s.subscribeNotices((notice) => notices.push(notice));
  t.after(() => unsubscribe());

  const started = await s.start({ workspaceId, workflowId: flow.id, title: "审批" });
  await s.idle();
  assert.deepEqual(
    notices.map((notice) => notice.kind),
    ['approval-pending'],
  );
  const pending = notices[0];
  assert.equal(pending.projectId, workspaceId);
  assert.equal(pending.projectName, '测试');
  assert.equal(pending.runId, started.runId);
  assert.equal(typeof pending.interactionId, 'string');
  assert.equal(pending.terminalSeq, undefined);
  assert.equal(pending.eventKey, 'approval-pending:' + pending.interactionId);
  assert.equal(pending.summary, '需要执行终端命令');
  assert.equal(pending.summary.includes('echo approve-secret-command'), false);
  assert.equal(JSON.stringify(notices).includes('echo approve-secret-command'), false);

  // 暂停/恢复期间已经存在的审批不重复通知。
  const waiting = s.snapshot(started.runId);
  s.control(started.runId, waiting.version, 'pause');
  await s.idle();
  assert.equal(s.snapshot(started.runId).status, 'paused');
  const paused = s.snapshot(started.runId);
  s.control(started.runId, paused.version, 'resume');
  await s.idle();
  assert.equal(notices.filter((notice) => notice.kind === 'approval-pending').length, 1);

  // 回答审批后根运行完成，只发送一次终态通知。
  const resumed = s.snapshot(started.runId);
  const approval = resumed.interactions.find((item) => item.status === 'Pending');
  assert.equal(approval?.kind, 'shell_approval');
  s.answer(approval!.id, approval!.revision, {}, false, 'approve');
  await s.idle();
  const completed = s.snapshot(started.runId);
  assert.equal(completed.status, 'completed', completed.reason);
  const terminal = notices.filter((notice) => notice.kind === 'run-completed');
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].runId, started.runId);
  assert.equal(terminal[0].interactionId, undefined);
  assert.equal(typeof terminal[0].terminalSeq, 'number');
  assert.equal(terminal[0].eventKey, 'run-completed:' + terminal[0].terminalSeq);
  assert.equal(terminal[0].seq, terminal[0].terminalSeq);
  assert.equal(terminal[0].summary, '审批');
  assert.equal(JSON.stringify(notices).includes('完成'), false);

  // 根运行失败同样产生终态通知，并以终态事件序号区分。
  const failing = s.library.publish('workflows', { name: '失败验证', graph: failingGraph });
  const failedRun = await s.start({ workspaceId, workflowId: failing.id });
  await s.idle();
  assert.equal(s.snapshot(failedRun.runId).status, 'failed');
  const failed = notices.filter((notice) => notice.kind === 'run-failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].runId, failedRun.runId);
  assert.equal(typeof failed[0].terminalSeq, 'number');
  assert.equal(failed[0].terminalSeq !== terminal[0].terminalSeq, true);
  assert.equal(JSON.stringify(notices).includes('missing.txt'), false);
});

test('初次恢复、已完成历史与已有待审批不补发通知，之后的真实终态仍会通知', async (t) => {
  const { s, create, workspaceId } = environment(t, [
    answer('', call('shell', { command: 'echo recovered-secret' })),
    answer('恢复完成'),
  ]);
  let current: Service | undefined = s;
  t.after(() => current?.close().catch(() => undefined));
  const flow = s.library.publish('workflows', { name: '通知恢复', graph: approvalGraph });
  const started = await s.start({ workspaceId, workflowId: flow.id, title: "审批" });
  await s.idle();
  assert.equal(s.snapshot(started.runId).status, 'waiting');
  await s.close();
  current = undefined;

  // 恢复时已有待审批：不补发；后续与它无关的检查点也不补发。
  const next = create();
  current = next;
  const recoveredNotices: HostNoticeIntent[] = [];
  next.subscribeNotices((notice) => recoveredNotices.push(notice));
  next.recover();
  await next.idle();
  assert.equal(recoveredNotices.length, 0);
  const waiting = next.snapshot(started.runId);
  assert.equal(waiting.interactions.find((item) => item.status === 'Pending')?.kind, 'shell_approval');
  next.control(started.runId, waiting.version, 'pause');
  await next.idle();
  const paused = next.snapshot(started.runId);
  next.control(started.runId, paused.version, 'resume');
  await next.idle();
  assert.deepEqual(
    recoveredNotices.filter((notice) => notice.kind === 'approval-pending'),
    [],
  );

  // 恢复后的回答使根运行完成：这是新的业务提交，应发送终态通知。
  const resumed = next.snapshot(started.runId);
  const approval = resumed.interactions.find((item) => item.status === 'Pending')!;
  next.answer(approval.id, approval.revision, {}, false, 'approve');
  await next.idle();
  assert.equal(next.snapshot(started.runId).status, 'completed');
  assert.deepEqual(
    recoveredNotices.map((notice) => notice.kind),
    ['run-completed'],
  );
  await next.close();
  current = undefined;

  // 已完成的运行在再次恢复时不补发。
  const third = create();
  current = third;
  const thirdNotices: HostNoticeIntent[] = [];
  third.subscribeNotices((notice) => thirdNotices.push(notice));
  third.recover();
  await third.idle();
  assert.equal(thirdNotices.length, 0);
});

test('父子图只在根运行终态通知，子图完成不单独产生终态通知', async (t) => {
  const { s, workspaceId } = environment(t, []);
  t.after(() => s.close().catch(() => undefined));
  const inner: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [] } },
      {
        id: 'q',
        type:'question',config:{question:'继续？',type:'text'},
      },
      { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e178', kind: 'control', from: 'in', to: 'q' },
      { id: 'e179', kind: 'data', from: ['q', 'answer'], to: ['out', 'text'] },
    ],
  };
  const outer: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [] } },
      { id: 'sub', type: 'module', config: {kind:'composite', graph: inner } },
      { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e189', kind: 'control', from: 'in', to: 'sub' },
      { id: 'e190', kind: 'data', from: ['sub', 'text'], to: ['out', 'text'] },
    ],
  };
  const flow = s.library.publish('workflows', { name: '父子图', graph: outer });
  const notices: HostNoticeIntent[] = [];
  s.subscribeNotices((notice) => notices.push(notice));
  const started = await s.start({ workspaceId, workflowId: flow.id, title: "审批" });
  await s.idle();
  assert.equal(s.snapshot(started.runId).status, 'waiting');
  assert.equal(notices.length, 0, '子图等待阶段不产生终态通知');

  const pending = s
    .snapshot(started.runId)
    .interactions.find((item) => item.status === 'Pending');
  assert.ok(pending);
  s.answer(pending.id, pending.revision, {
    [pending.questions[0].id]: { text: '继续' },
  });
  await s.idle();
  assert.equal(s.snapshot(started.runId).status, 'completed');
  assert.deepEqual(
    notices.map((notice) => notice.kind),
    ['run-completed'],
  );
  assert.equal(notices[0].runId, started.runId);
});
