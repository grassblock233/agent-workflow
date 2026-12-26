import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Service, defaultGrants } from '@weave/core';
import type { Graph } from '@weave/core/public';
import { answer, call } from '../fixtures/model';
import { environment, reply } from '../fixtures/business';
const graph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
    {
      id: 'a',
      type: 'agent',
      config: { mode:'normal',inputs:[{id:'task',label:'任务'}], definition: { name: '本机验证', systemPrompt: '测试', tools: ['shell', 'ask_user'] } },
    },
    { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
  ],
  edges: [
    { id: 'e20', kind: 'data', from: ['in', 'task'], to: ['a', 'task'] },
    { id: 'e21', kind: 'data', from: ['a', 'text'], to: ['out', 'text'] },
  ],
};
async function start(s: Service, id: string) {
  const w = s.library.current('workspaces', id);
  s.library.publish(
    'workspaces',
    { ...w.value, grants: { ...defaultGrants, shell: 'allow' } },
    id,
    w.version,
  );
  const f = s.library.publish('workflows', { name: '验证', graph });
  return (await s.start({ workspaceId: id, workflowId: f.id })).runId;
}
test('手动暂停期间回答，重启后只在显式继续时消费一次', async (t) => {
  const { s, workspaceId, create, requests } = environment(t, [
    answer('', call('ask_user', { questions: [{ type: 'text', question: '继续？' }] })),
    answer('完成'),
  ]);
  const id = await start(s, workspaceId);
  await s.idle();
  const waiting = s.snapshot(id);
  assert.ok(waiting.actions.includes('pause'));
  s.control(id, waiting.version, 'pause');
  await s.idle();
  reply(s, waiting.interactions[0], '好');
  await s.idle();
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  const held = next.snapshot(id);
  assert.equal(held.status, 'paused');
  assert.equal(held.manualHold, true);
  assert.equal(held.interactions[0].status, 'Answered');
  assert.equal(requests.length, 1);
  next.control(id, held.version, 'resume');
  assert.throws(() => next.control(id, held.version, 'resume'), /VERSION_CONFLICT/);
  await next.idle();
  assert.equal(next.snapshot(id).status, 'completed');
  assert.equal(requests.length, 2);
});

test('正常关闭清理待答实例的后台进程，退出通知在恢复后只投递一次', async (t) => {
  const { s, workspaceId, create, requests } = environment(t, [
    answer(
      '',
      call('shell', {
        command: process.platform === 'win32' ? 'Start-Sleep 60' : 'sleep 60',
        background: true,
      }),
      call('ask_user', { questions: [{ type: 'text', question: '继续？' }] }),
    ),
    answer('好'),
  ]);
  const id = await start(s, workspaceId);
  await s.idle();
  const v = s.snapshot(id);
  assert.equal(v.status, 'waiting', v.reason);
  assert.equal(v.operations[0].status, 'unknown');
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  const restored = next.snapshot(id);
  assert.equal(restored.operations[0].exit?.confirmed, true);
  assert.equal(restored.operations[0].status, 'confirmed');
  reply(next, restored.interactions[0], '好');
  await next.idle();
  assert.equal(next.snapshot(id).status, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(Object.values(next.load(id).agents)[0].injections.length, 1);
});
test('丢失前台工具结果时只使用同一进程的退出凭证，不重跑命令', async (t) => {
  const { s, workspaceId, dir, create } = environment(t, [
    answer('', call('shell', { command: 'echo test >> count.txt' })),
    answer('好'),
  ]);
  const save = s.db.save.bind(s.db);
  let cut = false;
  s.db.save = (w) => {
    if (cut) throw Error('POWER_LOSS');
    const result = save(w);
    if (w.type === 'agent.injection' && JSON.stringify(w.snapshot).includes('"confirmed":true')) cut = true;
    return result;
  };
  const id = await start(s, workspaceId);
  await s.idle();
  assert.ok(cut);
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  assert.equal(v.operations[0].status, 'confirmed');
  assert.equal(readFileSync(join(dir, 'count.txt'), 'utf8').match(/test/g)?.length, 1);
});
test('两次意图后断电，重试重新审批，第二次独立核对并跳过', async t => {
  const { s, workspaceId, create, requests, dir } = environment(t, [
    answer('', call('shell', {command:'echo one >> attempts.txt'}, 'one')),
    answer('', call('shell', {command:'echo two >> attempts.txt'}, 'two')),
    answer('已跳过，未验证'),
  ]);
  function loseExit(service: Service) {
    const save = service.db.save.bind(service.db);
    let cut = false;
    service.db.save = w => {
      if (cut) throw Error('POWER_LOSS');
      const saved = save(w);
      if (w.type === 'operation.intent') cut = true;
      return saved;
    };
  }
  const flow = s.library.publish('workflows', { name:'人工核对', graph });
  const id = (await s.start({workspaceId, workflowId:flow.id})).id;
  await s.idle();
  const approve = async (service:Service) => {
    const approval = service.snapshot(id).interactions.find(i => i.status === 'Pending')!;
    assert.equal(approval.kind, 'shell_approval');
    loseExit(service);
    service.answer(approval.id, approval.revision, {}, false, 'approve');
    await service.idle();
    await service.close();
  };
  const restore = async () => {
    const service = create();
    service.recover();
    await service.idle();
    const q = service.snapshot(id).interactions.find(i => i.status === 'Pending')!;
    assert.equal(q.kind, 'reconciliation');
    return {service, q};
  };
  await approve(s);
  const first = await restore();
  reply(first.service, first.q, '让 Agent 重试', '检查后改用脚本');
  assert.throws(() => reply(first.service, first.q, '跳过'), /CONFLICT/);
  await first.service.idle();
  assert.match(JSON.stringify(requests[1]), /AGENT_RETRY_REQUESTED/);
  await approve(first.service);
  const second = await restore();
  assert.match(JSON.stringify(second.q.details), /检查后改用脚本/);
  assert.equal((second.q.details as {attempt:number}).attempt, 2);
  assert.equal(requests.length, 2);
  reply(second.service, second.q, '跳过');
  await second.service.idle();
  const final = second.service.snapshot(id);
  assert.equal(final.status, 'completed', final.reason);
  assert.deepEqual(final.operations.map(o => o.decisions?.map(d => d.action)), [['retry'], ['skip']]);
  assert.match(JSON.stringify(requests[2]), /OPERATION_SKIPPED/);
  assert.match(readFileSync(join(dir, 'attempts.txt'), 'utf8'), /^one\s+two\s+$/);
});

test('服务关闭中断模型后等待明确重发，恢复不自动消耗额外请求', async (t) => {
  let signal!: () => void;
  const began = new Promise<void>((r) => (signal = r));
  const { s, workspaceId, create, requests } = environment(t, [
    (req) =>
      new Promise((resolve) => {
        signal();
        req.signal!.addEventListener(
          'abort',
          () => resolve({ status: 'cancelled', code: 'CANCELLED', text: '部分', blocks: [] }),
          { once: true },
        );
      }),
    answer('重发完成'),
  ]);
  const id = await start(s, workspaceId);
  await began;
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'waiting', v.reason);
  assert.equal(v.interactions[0].kind, 'model_interrupted');
  assert.equal(requests.length, 1);
  reply(next, v.interactions[0], '重新请求');
  await next.idle();
  assert.equal(next.snapshot(id).status, 'completed');
  assert.equal(requests.length, 2);
});

test('异常退出时只有后台启动记录，转入未知状态并禁止重跑及删除', async (t) => {
  const { s, workspaceId, create, requests } = environment(t, [
    answer(
      '',
      call('shell', {
        command: process.platform === 'win32' ? 'Start-Sleep 60' : 'sleep 60',
        background: true,
      }),
      call('ask_user', { questions: [{ type: 'text', question: '继续？' }] }),
    ),
  ]);
  const id = await start(s, workspaceId);
  await s.idle();
  const before = s.load(id);
  await s.close();
  // Restore a copy of the last checkpoint before the exit notification, after cleaning up the real process.
  const next = create();
  t.after(() => next.close());
  const entry = next.db.load(id)!;
  const snapshot = { ...before, version: entry.version + 1, seq: entry.seq + 1 };
  next.db.save({
    id,
    expectedVersion: entry.version,
    status: 'waiting',
    summary: { id, status: 'waiting' },
    snapshot,
    ready: [],
    type: 'test.crash',
  });
  next.recover();
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.reason, 'BACKGROUND_EXIT_UNKNOWN');
  assert.equal(v.operations[0].status, 'unknown');
  assert.equal(v.status, 'paused');
  assert.deepEqual(v.actions, ['pause', 'cancel']);
  assert.equal(v.operations[0].canReconcile, true);
  assert.throws(() => next.control(id, v.version, 'resume'), /BACKGROUND_EXIT_UNKNOWN/);
  assert.equal(v.interactions[0].status, 'Pending');
  assert.equal(requests.length, 1);
  assert.throws(() => next.remove(id, v.version));
});

test('Shell 待办重启恢复，仅一次消费，运行免审批可撤销且工作区禁止优先', async (t) => {
  const { s, workspaceId, dir, create } = environment(t, [
    answer('', call('shell', { command: 'echo before >> count.txt' })),
    answer('', call('shell', { command: 'echo automatic >> count.txt' })),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '继续执行？' }] })),
    answer('', call('shell', { command: 'echo rejected >> count.txt' })),
    answer('', call('shell', { command: 'echo denied >> count.txt' })),
  ]);
  const flow = s.library.publish('workflows', { name: '验证 Shell 审批策略', graph });
  const id = (await s.start({ workspaceId, workflowId: flow.id })).runId;
  await s.idle();
  const first = s.snapshot(id).interactions[0];
  assert.equal(first.kind, 'shell_approval');
  assert.match(JSON.stringify(first.details), /before >> count/);
  await s.close();

  const next = create();
  t.after(() => next.close());
  next.recover();
  assert.equal(next.snapshot(id).interactions[0].id, first.id);
  next.answer(first.id, first.revision, {}, false, 'approve_run');
  assert.throws(() => next.answer(first.id, first.revision, {}, false, 'approve_run'), /INTERACTION_CONFLICT/);
  await next.idle();
  const waiting = next.snapshot(id);
  assert.equal(waiting.shell?.effective, 'allow');
  assert.match(readFileSync(join(dir, 'count.txt'), 'utf8'), /^before\s+automatic\s+$/);
  next.setShellPolicy(id, waiting.version, 'ask');
  reply(next, waiting.interactions.find((item) => item.kind === 'business')!, '继续');
  await next.idle();
  const second = next.snapshot(id).interactions.find((item) => item.status === 'Pending')!;
  assert.equal(second.kind, 'shell_approval');
  const workspace = next.library.current('workspaces', workspaceId);
  next.library.publish('workspaces', { ...workspace.value, grants: { ...workspace.value.grants, shell: 'deny' } }, workspaceId, workspace.version);
  assert.throws(() => next.answer(second.id, second.revision, {}, false, 'approve'), /SHELL_FORBIDDEN/);
  next.answer(second.id, second.revision, {}, false, 'reject');
  await next.idle();
  assert.match(readFileSync(join(dir, 'count.txt'), 'utf8'), /^before\s+automatic\s+$/);
  assert.equal(next.snapshot(id).shell?.effective, 'deny');
});

test('并行节点的 Shell 待办独立授权，切换运行免审批不处理已排队的命令', async (t) => {
  const { s, workspaceId, dir } = environment(t, [
    answer('', call('shell', { command: 'echo first > first.txt' })),
    answer('', call('shell', { command: 'echo second > second.txt' })),
    answer('第一条处理完毕'),
    answer('第二条处理完毕'),
  ]);
  t.after(() => s.close());
  const parallel = structuredClone(graph);
  parallel.nodes.push({ ...parallel.nodes[1], id: 'b' });
  parallel.nodes[2].config.inputs = [{id:'text',label:'正文'},{id:'other',label:'其他'}];
  parallel.edges.push(
    { id: 'e214', kind: 'data', from: ['in', 'task'], to: ['b', 'task'] },
    { id: 'e215', kind: 'data', from: ['b', 'text'], to: ['out', 'other'] },
  );
  const flow = s.library.publish('workflows', { name: '并行 Shell 审批', graph: parallel });
  const id = (await s.start({ workspaceId, workflowId: flow.id })).runId;
  await s.idle();
  const queued = s.snapshot(id).interactions.filter((item) => item.status === 'Pending');
  assert.equal(queued.length, 2);
  const first = queued.find((item) => JSON.stringify(item.details).includes('first.txt'))!;
  const second = queued.find((item) => JSON.stringify(item.details).includes('second.txt'))!;
  assert.equal(first.kind, 'shell_approval');
  assert.equal(second.kind, 'shell_approval');
  s.answer(first.id, first.revision, {}, false, 'approve_run');
  await s.idle();
  assert.equal(s.snapshot(id).interactions.find((item) => item.id === second.id)?.status, 'Pending');
  assert.equal(readFileSync(join(dir, 'first.txt'), 'utf8').trim(), 'first');
  assert.equal(existsSync(join(dir, 'second.txt')), false);
  s.answer(second.id, second.revision, {}, false, 'reject');
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed');
  assert.equal(existsSync(join(dir, 'second.txt')), false);
});
