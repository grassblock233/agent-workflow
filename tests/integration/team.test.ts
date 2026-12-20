import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { environment, reply } from '../fixtures/business';
import { answer, call } from '../fixtures/model';
import type { Graph } from '@weave/workflow';
const design = '设计\n\n保留原文';
function graph(confirm = true): Graph {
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
function task(id: string, tree = id, depends: string[] = []) {
  return {
    id,
    tree,
    depends,
    member: id,
    title: id,
    description: '实现' + id,
    target: '保存',
    verification: '检查',
  };
}
function member(name: string) {
  return call('create_agent', { name, template: 'executor' }, 'agent-' + name);
}
function create(id: string, tree = id, depends: string[] = []) {
  return call('create_task', task(id, tree, depends), 'task-' + id);
}
const submit = () => call('finalize_plan');
const report = (files: string[] = []) => call('submit_task_result', { files });
test('F01 计划修订再批准，预览无工作树，原实例只读总结', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('初版'),
    answer('', call('update_task', { ...task('A'), revision: 1, title: '修正版' }), submit()),
    answer('新版'),
    answer('', report()),
    answer('核验无变更'),
    answer('总结'),
  ]);
  t.after(() => s.close());
  const trees = () =>
    execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: dir, encoding: 'utf8' }).match(
      /^worktree /gm,
    )?.length;
  const workflowId = s.library.publish('workflows', { name: '编排', graph: graph() }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = () => s.snapshot(runId);
  assert.equal(view().status, 'waiting', view().reason);
  const first = view().interactions[0];
  assert.equal(first.kind, 'team_plan');
  assert.equal(view().boards?.[0].teams.length, 0);
  assert.equal(trees(), 1);
  reply(s, first, '提出修改', '重新命名');
  await s.idle();
  const next = view().interactions.find((q) => q.status === 'Pending')!;
  assert.match(JSON.stringify(next.details), /修正版/);
  assert.equal(trees(), 1);
  assert.throws(() => reply(s, first, '批准'));
  reply(s, next, '批准');
  await s.idle();
  assert.equal(view().status, 'completed', view().reason);
  assert.equal(trees(), 2);
  assert.equal(requests.length, 7);
  assert.match(JSON.stringify(requests.at(-1)?.messages), /初版/);
  assert.deepEqual(requests.at(-1)?.tools ?? [], []);
  assert.ok(requests[4].tools?.some((tool) => tool.name === 'submit_task_result'));
  assert.ok(
    !requests[4].tools?.some((tool) => /agent$|memory|graph/.test(tool.name) && tool.name !== 'wait_agent'),
  );
});

test('F03 G01 三成员共享两棵树，A 仍在执行时 C 已接管 B 的提交', async (t) => {
  let resolve!: () => void, reject!: (err: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const barrier = { promise, resolve, reject };
  const arrivals: string[] = [];
  const steps = new Map<string, number>();
  const timed = setTimeout(() => barrier.reject(Error('未能并行接管')), 8000);
  t.after(() => clearTimeout(timed));
  const worker = async (r: import('@weave/llm-api').Request) => {
    const history = JSON.stringify(r.messages);
    const id = ['A', 'B', 'C'].find((name) => history.includes('实现' + name))!;
    assert.ok(id, history);
    const n = steps.get(id) ?? 0;
    steps.set(id, n + 1);
    if (!n) {
      arrivals.push(id);
      if (id === 'A') await barrier.promise;
      if (id === 'B') return answer('', call('list_agents'));
      if (id === 'C') {
        assert.match(history, /接口说明/);
        barrier.resolve();
        return answer('', call('read_file', { path: 'B.txt' }));
      }
    }
    if (id === 'B' && n === 1) {
      const list = r.messages.find((m) => m.role === 'tool')?.content[0];
      if (!list || list.type !== 'tool-result') throw Error(history);
      const members = JSON.parse(list.content).members;
      const to = (name: string) => members.find((m: { name: string }) => m.name === name).id;
      return answer(
        '',
        call('send_message', { to: to('A'), body: '请保留列表' }, 'msgA'),
        call('send_message', { to: to('C'), body: '接口说明', wake: false }, 'msgC'),
      );
    }
    if (n === ({ A: 0, B: 2, C: 1 } as Record<string, number>)[id]) {
      if (id === 'C') assert.match(history, /接口正文/);
      return answer(
        '',
        call('write_file', { path: id + '.txt', content: id === 'B' ? '接口正文' : id }),
        report([id + '.txt']),
      );
    }
    if (id === 'A') assert.match(history, /请保留列表/);
    return answer('完成' + id);
  };
  const { s, dir, workspaceId } = environment(t, [
    answer(
      '',
      member('A'),
      member('B'),
      member('C'),
      create('A', 'W1'),
      create('B', 'W2'),
      create('C', 'W2', ['B']),
      submit(),
    ),
    answer('计划'),
    ...Array(9).fill(worker),
    answer('总结'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '并发', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(arrivals.slice(0, 2).sort(), ['A', 'B']);
  assert.equal(arrivals[2], 'C');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const refs = git('branch', '--format=%(refname:short)').split('\n');
  assert.equal(refs.length, 3);
  const board = view.boards![0];
  assert.equal(board.trees.find((t) => t.id === 'W2')?.generation, 2);
  assert.ok(board.trees.every((t) => !t.writer));
  assert.ok(board.teams[0].members.every((m) => m.status === 'released'));
  assert.equal(board.teams[0].messages.filter((m) => m.delivered).length, 2);
  const branch = refs.find((b) => b.endsWith('W2'))!;
  assert.equal(git('show', branch + '^:B.txt'), '接口正文');
  assert.equal(git('show', branch + ':C.txt'), 'C');
  assert.equal(git('rev-list', '--count', 'main..' + branch), '2');
  assert.equal(git('status', '--porcelain'), '');
});
test('F04 F07 成员互等由原编排器答复，收件后继续原任务', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('计划交付'),
    answer('', call('wait_agent')),
    (r) => {
      const content = r.messages.at(-1)?.content[0];
      assert.ok(content?.type === 'text');
      const member = JSON.parse(content.text.split('\n').at(-1)!).members[0];
      return answer('', call('send_message', { to: member.id, body: '继续执行' }));
    },
    answer('已答复'),
    answer('', report()),
    answer('已核验'),
    answer('总结完成'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '互等', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.match(JSON.stringify(requests[5].messages), /继续执行/);
  assert.match(JSON.stringify(requests[3].messages), /计划交付/);
});
test('F07 用户提问未答时不触发互等处理', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('确定计划'),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '需要验证吗？' }] })),
    answer('', report()),
    answer('已确认'),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '用户等待', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const pending = s.snapshot(runId).interactions.filter((q) => q.status === 'Pending');
  assert.equal(pending.length, 1);
  assert.equal(requests.length, 3);
  reply(s, pending[0], '需要');
  await s.idle();
  assert.equal(s.snapshot(runId).status, 'completed', s.snapshot(runId).reason);
});
function withFeedback(limit: number) {
  const g = graph(false);
  (g.nodes[1].config.inputs as unknown[]).push({ id: 'feedback', label: '修订', required: false });
  g.nodes.push({
    id: 'judge',
    type: 'agent',
    config: { mode: 'judge', inputs: [{ id: 'review', label: '结论' }], question: '通过吗？' },
  });
  g.edges.splice(
    1,
    1,
    { id: 'decide', kind: 'data', from: ['lead', 'text'], to: ['judge', 'review'] },
    { id: 'yes', kind: 'data', from: ['judge', 'yes'], to: ['finish', 'result'] },
    {
      id: 'back',
      kind: 'feedback',
      from: ['judge', 'no'],
      to: ['lead', 'feedback'],
      limit,
    } as unknown as Graph['edges'][number],
  );
  return g;
}
test('F06 阻塞在原槽换代，审查退回共享额度，重启后原编排器保留上下文', async (t) => {
  const proposal = (name: string) => [
    answer('', member(name), create(name), submit()),
    answer('版本' + name),
  ];
  const {
    s,
    workspaceId,
    requests,
    create: restart,
  } = environment(t, [
    ...proposal('A'),
    answer('', call('report_blocker', { reason: '缺接口' })),
    answer('阻塞'),
    ...proposal('B'),
    answer('', report()),
    answer('尚未通过'),
    answer('{"result":false}'),
    ...proposal('C'),
    answer('', report()),
    answer('全部通过'),
    answer('{"result":true}'),
    answer('最终总结'),
  ]);
  const workflowId = s.library.publish('workflows', { name: '退回', graph: withFeedback(1) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'waiting', view.reason);
  assert.equal(view.interactions[0].kind, 'feedback_limit');
  assert.equal(view.graph.feedbackCounts?.judge, 1);
  assert.equal(requests.length, 9);
  assert.equal(view.graph.history.length, 0);
  await s.close();
  const resumed = restart();
  t.after(() => resumed.close());
  await resumed.idle();
  reply(resumed, view.interactions[0], '再执行一轮');
  await resumed.idle();
  const final = resumed.snapshot(runId);
  assert.equal(final.status, 'completed', final.reason);
  assert.equal(final.graph.feedbackCounts?.judge, 2);
  assert.equal(final.graph.history.find((s) => s.node === 'lead')?.feedbackUsed, 1);
  assert.equal(final.graph.history.filter((s) => s.node === 'lead').length, 1);
  assert.equal(requests.length, 15);
  const board = final.boards![0];
  assert.deepEqual(
    board.teams.map((t) => t.generation),
    [1, 2, 3],
  );
  assert.equal(new Set(board.teams.flatMap((t) => t.members.map((m) => m.instance))).size, 3);
  assert.equal(board.instance, view.boards![0].instance);
  for (const text of ['版本A', '版本B', '缺接口', '尚未通过'])
    assert.match(JSON.stringify(requests[9].messages), new RegExp(text));
  assert.deepEqual(requests.at(-1)?.tools ?? [], []);
});
test('没有回边的执行阻塞后保留原因，不启动第二代', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('计划'),
    answer('', call('report_blocker', { reason: '缺少前置环境' })),
    answer('无法继续'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '无回边', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'blocked', view.reason);
  assert.match(String(view.reason), /缺少前置环境/);
  assert.equal(requests.length, 4);
});

test('F07 单并发下等待收信释放名额，另一成员可以开工并答复', async (t) => {
  const g = graph(false);
  g.nodes[1].config.concurrency = 1;
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), member('B'), create('A'), create('B'), submit()),
    answer('计划'),
    answer('', call('wait_agent')),
    answer('', call('list_agents')),
    (r) => {
      const list = r.messages.find((m) => m.role === 'tool')?.content[0];
      assert.ok(list?.type === 'tool-result');
      const a = JSON.parse(list.content).members[0];
      assert.equal(a.status, 'waiting');
      return answer('', call('send_message', { to: a.id, body: '可以继续' }), report());
    },
    answer('完成B'),
    answer('', report()),
    answer('完成A'),
    answer('总结'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '单并发', graph: g }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.match(JSON.stringify(requests[6].messages), /可以继续/);
  assert.equal(view.boards![0].teams[0].assignments.length, 2);
});

for (const step of ['commit', 'merge', 'changed'])
  test('G02 Git 已完成但回执未落盘，进程重启核验 ' + step, async (t) => {
    const env = environment(t, [answer('', report()), answer('完成C'), answer('总结')]);
    const { root, workspaceId, dir } = env;
    const workflowId = env.s.library.publish('workflows', { name: '恢复', graph: graph(false) }).id;
    await env.s.close();
    const { runId, op } = crash(root, workspaceId, workflowId, step);
    const cwd = op.intent.tree.path;
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    assert.equal(git('rev-parse', 'HEAD'), op.evidence.result);
    assert.equal(git('show', 'HEAD:B.txt'), '接口正文');
    if (step === 'changed') writeFileSync(join(cwd, 'late.txt'), '外部写入');
    const s = env.create();
    t.after(() => s.close());
    s.recover();
    await s.idle();
    const view = s.snapshot(runId);
    assert.equal(git('rev-list', '--count', 'main..HEAD'), '1');
    assert.equal(git('rev-parse', 'HEAD'), op.evidence.result);
    if (step === 'changed') {
      assert.notEqual(view.status, 'completed');
      assert.equal(env.requests.length, 0);
      assert.equal(readFileSync(join(cwd, 'late.txt'), 'utf8'), '外部写入');
      assert.equal(view.boards![0].trees[0].generation, 1);
      return;
    }
    assert.equal(view.status, 'completed', view.reason);
    assert.equal(env.requests.length, 3);
    const board = view.boards![0];
    assert.equal(board.trees.length, step === 'merge' ? 2 : 1);
    assert.equal(board.trees.find((t) => t.id === 'shared')!.generation, step === 'merge' ? 1 : 2);
    assert.ok(board.trees.every((t) => !t.writer));
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }), '');
  });

test('G06 取消待答成员撤回写入权，保留现场并拒绝迟到答复', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('计划'),
    answer('', call('write_file', { path: 'pending.txt', content: '在途' })),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '继续吗？' }] })),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '取消', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const waiting = s.snapshot(runId);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  const q = waiting.interactions.find((q) => q.status === 'Pending')!;
  assert.ok(q);
  assert.ok(waiting.boards![0].trees[0].writer);
  s.control(runId, waiting.version, 'cancel');
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'cancelled');
  const { teams, trees } = view.boards![0];
  assert.equal(teams[0].status, 'closed');
  assert.equal(teams[0].members[0].status, 'released');
  assert.equal(trees[0].writer, undefined);
  assert.match(trees[0].reason!, /取消/);
  assert.equal(readFileSync(join(trees[0].path, 'pending.txt'), 'utf8'), '在途');
  assert.throws(() => reply(s, q, '继续'));
  assert.equal(requests.length, 4);
});

function crash(root: string, workspaceId: string, workflowId: string, step: string) {
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tests/fixtures/team-crash.ts', root, workspaceId, workflowId, step],
    { encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(child.status, 73, child.stderr + child.stdout);
  return JSON.parse(readFileSync(join(root, 'checkpoint.json'), 'utf8'));
}
for (const step of ['judge', 'transition', 'handoff', 'inbox', 'file', 'edited']) {
  test('进程退出后从持久化边界恢复 ' + step, async (t) => {
    const loop = step === 'judge' || step === 'transition';
    const env = environment(
      t,
      loop
        ? [
            answer('', member('D'), create('D'), submit()),
            answer('新计划'),
            answer('', report()),
            answer('修复'),
            answer('{"result":true}'),
            answer('总结'),
          ]
        : [
            ...(step === 'file' ? [answer('完成B')] : []),
            answer('', report()),
            answer('完成C'),
            answer('总结'),
          ],
    );
    const { root, workspaceId } = env;
    const workflowId = env.s.library.publish('workflows', {
      name: '恢复',
      graph: loop ? withFeedback(2) : graph(false),
    }).id;
    await env.s.close();
    const { runId, op } = crash(root, workspaceId, workflowId, step === 'edited' ? 'file' : step);
    const path = op && join(op.cwd, 'B.txt');
    if (step === 'edited') writeFileSync(path, '人工修改');
    const modified = path && statSync(path, { bigint: true }).mtimeNs;
    const s = env.create();
    t.after(() => s.close());
    s.recover();
    await s.idle();
    const first = s.snapshot(runId);
    if (path) {
      assert.equal(statSync(path, { bigint: true }).mtimeNs, modified);
      assert.equal(readFileSync(path, 'utf8'), step === 'edited' ? '人工修改' : '接口正文');
      const files = first.operations.filter((o) => o.kind === 'files');
      assert.equal(files.length, 1);
      assert.equal(files[0].id, op.id);
      if (step === 'edited') {
        assert.equal(first.status, 'waiting', first.reason);
        assert.equal(first.interactions.find((i) => i.status === 'Pending')?.kind, 'reconciliation');
        assert.equal(env.requests.length, 0);
        return;
      }
      assert.equal(files[0].status, 'confirmed');
    }
    if (step === 'inbox') {
      assert.equal(first.status, 'waiting', first.reason);
      const q = first.interactions.find((i) => i.status === 'Pending')!;
      assert.equal(q.kind, 'model_interrupted');
      assert.equal(env.requests.length, 0);
      reply(s, q, '重新请求');
      await s.idle();
      assert.equal(JSON.stringify(env.requests[0].messages).split('移交说明').length, 2);
    }
    const v = s.snapshot(runId);
    assert.equal(v.status, 'completed', v.reason);
    const board = v.boards![0];
    assert.equal(board.teams.length, loop ? 2 : 1);
    assert.equal(board.trees[0].generation, 2);
    assert.equal(board.teams[0].assignments.length, 2);
    assert.equal(env.requests.length, loop ? 6 : step === 'file' ? 4 : 3);
    if (loop) {
      assert.equal(v.graph.feedbackCounts?.judge, 1);
      assert.equal(v.graph.history.filter((x) => x.node === 'judge').length, 1);
      assert.equal(v.graph.slots.find((x) => x.node === 'lead')?.input?.design, design);
      assert.match(String(v.graph.slots.find((x) => x.node === 'lead')?.input?.feedback), /完成C/);
      assert.equal(s.db.events(runId, 0).filter((e) => e.type === 'judge.replied').length, 2);
    }
    if (step === 'inbox') {
      const msgs = board.teams[0].messages.filter((m) => m.body === '移交说明');
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].delivered, board.teams[0].assignments[1].invocation);
    }
  });
}

test('F07 取消先于成员的消息和写入请求到达，不再派发或唤醒', { timeout: 15000 }, async (t) => {
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => (started = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), member('B'), create('A'), create('B', 'A', ['A']), submit()),
    answer('计划'),
    answer('', call('list_agents')),
    async (r) => {
      const block = r.messages.at(-1)?.content[0];
      assert.ok(block?.type === 'tool-result');
      const to = JSON.parse(block.content).members[1].id;
      started();
      await gate;
      return answer(
        '',
        call('send_message', { to, body: '迟到消息' }),
        call('write_file', { path: 'late.txt', content: '迟到写入' }),
      );
    },
  ]);
  t.after(() => {
    release();
    return s.close();
  });
  const workflowId = s.library.publish('workflows', { name: '取消', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await ready;
  s.control(runId, s.snapshot(runId).version, 'cancel');
  release();
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'cancelled');
  const { teams, trees } = view.boards![0];
  assert.deepEqual(teams[0].messages, []);
  assert.equal(teams[0].assignments.length, 1);
  assert.equal(trees[0].writer, undefined);
  assert.equal(view.operations.some((o) => o.kind === 'files'), false);
  assert.throws(() => statSync(join(trees[0].path, 'late.txt')), { code: 'ENOENT' });
  assert.equal(requests.length, 4);
});

test('自定义编排输入按声明顺序保留原文，改名后的回边只更新修订原因', async (t) => {
  const spec = withFeedback(1);
  spec.nodes[1].config.inputs = [
    { id: 'brief', label: '任务' },
    { id: 'extra', label: '补充', default: '  额外材料\n  ' },
    { id: 'revision', label: '意见', required: false },
  ];
  const input = spec.edges[0];
  assert.ok(input.kind === 'data');
  input.to[1] = 'brief';
  const back = spec.edges.find((e) => e.kind === 'feedback')!;
  assert.ok(Array.isArray(back.to));
  back.to[1] = 'revision';
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('计划'),
    answer('', report()),
    answer('需要修订'),
    answer('{"result":false}'),
    answer('', member('B'), create('B'), submit()),
    answer('新版'),
    answer('', report()),
    answer('通过'),
    answer('{"result":true}'),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '自定义编排', graph: spec }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  for (const index of [0, 5]) {
    const block = requests[index].messages.at(-1)?.content[0];
    assert.ok(block?.type === 'text');
    assert.ok(block.text.includes(design));
    assert.ok(block.text.indexOf('  额外材料\n  ') > block.text.indexOf(design));
    if (index) assert.match(block.text, /修订原因[\s\S]*需要修订/);
  }
  assert.deepEqual(view.deliveries, []);
});
