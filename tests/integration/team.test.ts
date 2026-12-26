import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { environment, reply } from '../fixtures/business';
import { answer, call } from '../fixtures/model';
import type { Graph } from '@weave/workflow';
import type { Reply, Request } from '@weave/llm-api';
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
      { id: 'end', type: 'end', config: { inputs: [{ id: 'result', label: '执行结果' }] } },
    ],
    edges: [
      { id: 'i', kind: 'data', from: ['input', 'value'], to: ['lead', 'design'] },
      { id: 'f', kind: 'data', from: ['lead', 'text'], to: ['end', 'result'] },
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
function prompt(r: Request) {
  const block = r.messages.at(-1)?.content[0];
  assert.ok(block?.type === 'text', '期望文本提示');
  return block.text;
}
/** 读取 supervisor consult 的提示与末尾任务板 JSON。 */
function consulted(r: Request, reason: RegExp) {
  const text = prompt(r);
  assert.match(text, reason);
  const json = JSON.parse(text.split('\n').at(-1)!);
  const id = (name: string) => {
    const found = json.members.find((member: { name: string }) => member.name === name);
    assert.ok(found, '缺少成员 ' + name);
    return found.id as string;
  };
  return { text, json, id };
}
/** 团队激活后的首次协调：supervisor 唤醒指定候选成员。 */
function wake(...names: string[]) {
  return (r: Request): Reply => {
    const { id } = consulted(r, /团队已激活/);
    return answer(
      '',
      ...names.map((name) =>
        call('send_message', { to: id(name), body: name + ' 任务就绪，请认领' }, 'notify-' + name),
      ),
    );
  };
}
/** 被唤醒成员的协调调用：先认领任务，结束本次回复，等宿主安排工作调用。 */
function claim(member: string, task: string, marker = member + ' 任务就绪', revision = 1) {
  return (r: Request): Reply => {
    const history = JSON.stringify(r.messages);
    assert.match(history, /这是协调调用/);
    assert.ok(history.includes(marker), '成员未收到通知: ' + marker);
    return answer('', call('claim_task', { task, revision }, 'claim-' + task));
  };
}
const accepted = (member: string) => answer(member + ' 已认领');
/** 多名成员的协调调用并发交错，按收到的通知识别成员并先认领任务。 */
function coordinate(tasks: Record<string, string>) {
  return (r: Request): Reply => {
    const history = JSON.stringify(r.messages);
    assert.match(history, /这是协调调用/);
    const last = r.messages.at(-1)?.content[0];
    const name = Object.keys(tasks).find((item) => history.includes(item + ' 任务就绪'));
    assert.ok(name, '未识别的协调调用');
    return last?.type === 'tool-result'
      ? answer(name + ' 已认领')
      : answer('', call('claim_task', { task: tasks[name]!, revision: 1 }, 'claim-' + name));
  };
}
/** 协调调用中的成员等待收信后，由原编排器在 consult 中答复。 */
function answerMember(reason: RegExp, name: string, body: string) {
  return (r: Request): Reply => {
    const { id } = consulted(r, reason);
    return answer('', call('send_message', { to: id(name), body }, 'reply-' + name));
  };
}
test('F01 计划修订再批准，预览无工作树，原实例只读总结', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('初版'),
    answer('', call('update_task', { ...task('A'), revision: 1, title: '修正版' }), submit()),
    answer('新版'),
    wake('A'),
    answer('已通知'),
    // 计划修订使任务修订号从 1 变为 2，认领时使用最新修订号。
    claim('A', 'A', 'A 任务就绪', 2),
    accepted('A'),
    (r) => {
      const current = JSON.parse(prompt(r).split('\n').at(-1)!);
      assert.equal(current.revision, 3);
      assert.ok(current.owner);
      return answer(
        '',
        call('update_task', { revision: current.revision, text: '核验中' }),
        report(),
      );
    },
    (r) => {
      const result = r.messages.at(-1)?.content[0];
      assert.ok(result?.type === 'tool-result');
      assert.equal(result.status, 'success');
      return answer('核验无变更');
    },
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
  assert.equal(trees(), 1);
  assert.equal(requests.length, 11);
  assert.match(JSON.stringify(requests.at(-1)?.messages), /初版/);
  assert.deepEqual(requests.at(-1)?.tools, requests[4].tools);
  assert.ok(requests.at(-1)?.tools?.some(t => t.name === 'list_tasks'));
  const work = requests.find((r) =>
    JSON.stringify(r.messages).includes('按已认领任务执行'),
  );
  assert.ok(work, '应存在成员工作调用');
  assert.ok(work.tools?.some((tool) => tool.name === 'submit_task_result'));
  assert.ok(
    !work.tools?.some((tool) => /agent$|memory|graph/.test(tool.name) && tool.name !== 'wait_agent'),
  );
  const board = view().boards![0];
  const slot = board.plans.at(-1)!.slot!;
  const rows = s.trace(runId, 0, 100, slot).entries;
  const gitRows = rows.filter(row => row.type === 'team.git');
  const summaryRow = rows.find(row => (row.detail as { reply?: { text?: string } }).reply?.text === '总结')!;
  assert.ok(rows.indexOf(gitRows[0]) < rows.indexOf(summaryRow) && rows.indexOf(summaryRow) < rows.indexOf(gitRows[1]));
  assert.deepEqual(gitRows.map(row => {
    const detail = row.detail as { action: string; status: string; instance: string; branch: string };
    assert.equal(detail.instance, board.instance);
    assert.equal(detail.branch, board.trees[0].branch);
    return [detail.action, detail.status];
  }), [['merge', 'completed'], ['remove', 'completed']]);
  assert.deepEqual(view().deliveries, []);
  const calls = rows.filter(row => row.type === 'invocation').map(row => row.id);
  for (const plan of board.plans) assert.ok(calls.includes(plan.invocation!));
  for (const id of board.teams[0].invocations!) assert.ok(calls.includes(id));
  assert.ok(rows.some(row => (row.detail as { instance?: string }).instance === board.teams[0].members[0].instance));
  assert.ok(rows.every(row => row.nodeInvocationId === slot));
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  assert.equal(board.teams[0].tasks[0].owner, board.teams[0].members[0].id);
  assert.equal(board.teams[0].tasks[0].member, 'A');
});

test('F03 G01 三成员共享两棵树，A 仍在执行时 C 已接管 B 的提交', async (t) => {
  let resolve!: () => void, reject!: (err: Error) => void;
  const barrier = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const arrivals: string[] = [];
  const steps = new Map<string, number>();
  const timed = setTimeout(() => {
    reject(Error('未能并行接管'));
    resolve();
  }, 8000);
  t.after(() => clearTimeout(timed));
  // 工作与协调请求可能交错到达，按请求内容识别成员与阶段。
  const team = async (r: Request): Promise<Reply> => {
    const last = r.messages.at(-1)?.content[0];
    if (last?.type === 'text' && last.text.startsWith('仅总结任务')) return answer('总结');
    const history = JSON.stringify(r.messages);
    if (history.lastIndexOf('这是协调调用') > history.lastIndexOf('按已认领任务执行')) {
      if (history.includes('C 请认领任务 C')) {
        assert.match(history, /接口说明/);
        return last?.type === 'tool-result'
          ? answer('C 已认领')
          : answer('', call('claim_task', { task: 'C', revision: 1 }, 'claim-C'));
      }
      const name = (['A', 'B'] as const).find((item) => history.includes(item + ' 任务就绪'))!;
      assert.ok(name, history);
      return last?.type === 'tool-result'
        ? answer(name + ' 已认领')
        : answer('', call('claim_task', { task: name, revision: 1 }, 'claim-' + name));
    }
    const id = (['A', 'B', 'C'] as const).find((name) => history.includes('实现' + name))!;
    assert.ok(id, history);
    const n = steps.get(id) ?? 0;
    steps.set(id, n + 1);
    if (id === 'A') {
      if (!n) {
        arrivals.push('A');
        await barrier;
        return answer('', call('write_file', { path: 'A.txt', content: 'A' }), report(['A.txt']));
      }
      assert.match(history, /请保留列表/);
      return answer('完成A');
    }
    if (id === 'B') {
      if (!n) {
        arrivals.push('B');
        return answer('', call('list_agents'));
      }
      if (n === 1) {
        const list = r.messages.filter((m) => m.role === 'tool').at(-1)?.content[0];
        assert.ok(list?.type === 'tool-result');
        const members = JSON.parse(list.content).members;
        const to = (name: string) => members.find((m: { name: string }) => m.name === name).id;
        assert.ok(to('C'));
        return answer(
          '',
          call('send_message', { to: to('A'), body: '请保留列表' }, 'msgA'),
          call('send_message', { to: to('C'), body: '接口说明', wake: false }, 'msgC'),
          call('send_message', { to: to('C'), body: 'C 请认领任务 C' }, 'msgC-wake'),
        );
      }
      if (n === 2)
        return answer(
          '',
          call('write_file', { path: 'B.txt', content: '接口正文' }),
          report(['B.txt']),
        );
      if (n === 3) return answer('完成B');
    }
    if (id === 'C') {
      if (!n) {
        assert.match(history, /接口说明/);
        arrivals.push('C');
        resolve();
        return answer('', call('read_file', { path: 'B.txt' }));
      }
      if (n === 1) {
        assert.match(history, /接口正文/);
        return answer('', call('write_file', { path: 'C.txt', content: 'C' }), report(['C.txt']));
      }
      if (n === 2) return answer('完成C');
    }
    throw Error('未知成员步骤 ' + id + ':' + n);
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
    wake('A', 'B'),
    answer('已通知'),
    ...Array(20).fill(team),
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
  assert.equal(refs.length, 4);
  const candidate = refs.find(b => b.startsWith('codex/integration-'))!;
  assert.ok(candidate);
  assert.equal(git('show', candidate + ':A.txt'), 'A');
  assert.equal(git('show', candidate + ':C.txt'), 'C');
  const board = view.boards![0];
  assert.equal(board.trees.reduce((count, tree) => count + tree.generation, 0), 4);
  assert.ok(board.trees.every((t) => !t.writer));
  assert.ok(board.teams[0].members.every((m) => m.status === 'released'));
  const boardTeam = board.teams[0];
  // 任务完成后无自动结果消息；消息只来自显式 send_message。
  assert.equal(boardTeam.messages.filter((m) => m.to === board.instance).length, 0);
  assert.equal(boardTeam.messages.filter((m) => m.from !== board.instance && m.delivered).length, 3);
  assert.deepEqual(
    boardTeam.tasks.map((item) => item.owner),
    boardTeam.members.map((item) => item.id),
  );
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
    wake('A'),
    answer('已通知'),
    claim('A', 'A'),
    accepted('A'),
    answer('', call('wait_agent')),
    answerMember(/所有成员都在等待消息/, 'A', '继续执行'),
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
  const board = view.boards![0];
  assert.equal(board.teams.length, 1);
  // 等待由原编排器的 consult 答复，成员在原任务调用中收到消息后继续。
  const activation = requests.find((r) => JSON.stringify(r.messages).includes('团队已激活'));
  assert.ok(activation);
  assert.match(JSON.stringify(activation.messages), /计划交付/);
  const resumed = requests.find((r) => {
    const history = JSON.stringify(r.messages);
    return history.includes('按已认领任务执行') && history.includes('继续执行');
  });
  assert.ok(resumed, '成员应在原任务调用中收到答复');
  assert.equal(board.teams[0].messages.filter((m) => m.to === board.instance).length, 0);
  assert.equal(board.teams[0].assignments.filter((a) => a.task).length, 1);
});
for (const repeat of [false, true]) {
  test('F07 编排器未发消息时自动解除互等' + (repeat ? '，无进展再次互等则阻塞' : '并继续原任务'), async (t) => {
    const { s, workspaceId, requests } = environment(t, [
      answer('', member('A'), create('A'), submit()),
      answer('计划交付'),
      wake('A'),
      answer('已通知'),
      claim('A', 'A'),
      accepted('A'),
      answer('', call('wait_agent')),
      answer('暂时没有补充信息'),
      ...(repeat ? [answer('', call('wait_agent'))] : [answer('', report()), answer('已核验'), answer('总结完成')]),
    ]);
    t.after(() => s.close());
    const workflowId = s.library.publish('workflows', { name: '自动恢复', graph: graph(false) }).id;
    const { runId } = await s.start({ workspaceId, workflowId });
    await s.idle();
    const view = s.snapshot(runId);
    assert.equal(view.status, repeat ? 'blocked' : 'completed', view.reason);
    assert.ok(requests.some((r) => JSON.stringify(r.messages).includes('系统已自动解除互等')));
    assert.ok(!view.interactions.some((q) => q.kind === 'team_stalled'));
    assert.equal(view.boards![0].teams[0].assignments.filter((a) => a.task).length, 1);
    if (repeat) assert.match(String(view.reason), /再次互等/);
  });
}
test('F07 用户提问未答时不触发互等处理', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('确定计划'),
    wake('A'),
    answer('已通知'),
    claim('A', 'A'),
    accepted('A'),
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
  assert.equal(requests.length, 7);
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
    { id: 'yes', kind: 'data', from: ['judge', 'yes'], to: ['end', 'result'] },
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
    wake('A'),
    answer('已通知'),
    claim('A', 'A'),
    accepted('A'),
    answer('', call('report_blocker', { reason: '缺接口' })),
    answer('阻塞'),
    ...proposal('B'),
    wake('B'),
    answer('已通知'),
    claim('B', 'B'),
    accepted('B'),
    answer('', report()),
    answer('实现B'),
    answer('尚未通过'),
    answer('{"result":false}'),
    ...proposal('C'),
    wake('C'),
    answer('已通知'),
    claim('C', 'C'),
    accepted('C'),
    answer('', report()),
    answer('全部通过'),
    answer('最终总结'),
    answer('{"result":true}'),
  ]);
  const workflowId = s.library.publish('workflows', { name: '退回', graph: withFeedback(1) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'waiting', view.reason);
  assert.equal(view.interactions[0].kind, 'feedback_limit');
  assert.equal(view.graph.feedbackCounts?.judge, 1);
  assert.equal(requests.length, 18);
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
  assert.equal(requests.length, 28);
  const board = final.boards![0];
  assert.deepEqual(
    board.teams.map((t) => t.generation),
    [1, 2, 3],
  );
  assert.equal(new Set(board.teams.flatMap((t) => t.members.map((m) => m.instance))).size, 3);
  assert.equal(board.instance, view.boards![0].instance);
  // 重规划计划调用保留上一代计划、阻塞与审查退回上下文。
  const replan = requests.find((r) => {
    const text = JSON.stringify(r.messages);
    return ['版本A', '版本B', '缺接口', '尚未通过'].every((item) => text.includes(item));
  });
  assert.ok(replan, '重规划请求应保留原编排上下文');
  assert.deepEqual(requests.at(-1)?.tools ?? [], []);
});
test('没有回边的执行阻塞后保留原因，不启动第二代', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('计划'),
    wake('A'),
    answer('已通知'),
    claim('A', 'A'),
    accepted('A'),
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
  assert.equal(requests.length, 8);
});

test('F07 单并发下等待收信释放名额，另一成员可以开工并答复', async (t) => {
  const g = graph(false);
  g.nodes[1].config.concurrency = 1;
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), member('B'), create('A'), create('B'), submit()),
    answer('计划'),
    wake('A', 'B'),
    answer('已通知'),
    ...Array(4).fill(coordinate({ A: 'A', B: 'B' })),
    answer('', call('wait_agent')),
    answer('', call('list_agents')),
    (r) => {
      const list = r.messages.filter((m) => m.role === 'tool').at(-1)?.content[0];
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
  const resumed = requests.find((r) => {
    const history = JSON.stringify(r.messages);
    return history.includes('按已认领任务执行') && history.includes('可以继续');
  });
  assert.ok(resumed, '等待释放名额后原成员应收到消息继续');
  const assignments = view.boards![0].teams[0].assignments;
  assert.equal(assignments.filter((a) => a.task).length, 2);
  assert.equal(assignments.filter((a) => !a.task).length, 2);
});

for (const step of ['commit', 'merge', 'changed'])
  test('G02 Git 已完成但回执未落盘，进程重启核验 ' + step, async (t) => {
    const env = environment(
      t,
      step === 'commit'
        ? // B 已提交但回执未落盘；恢复后 C 的任务就绪，由编排器协调唤醒并认领。
          [
            answerMember(/存在就绪任务待认领：C/, 'C', 'C 任务就绪，请认领'),
            answer('已通知'),
            claim('C', 'C'),
            accepted('C'),
            answer('', report()),
            answer('完成C'),
            answer('总结'),
          ]
        : step === 'merge'
          ? [answer('', report()), answer('完成C'), answer('总结')]
          : [],
    );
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
    const branch = view.boards![0].trees.find(tree => tree.path === cwd)!.branch;
    const inspect = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(inspect('rev-list', '--count', 'main..' + branch), '1');
    assert.equal(inspect('rev-parse', branch), op.evidence.result);
    if (step === 'changed') {
      assert.notEqual(view.status, 'completed');
      assert.equal(env.requests.length, 0);
      assert.equal(readFileSync(join(cwd, 'late.txt'), 'utf8'), '外部写入');
      assert.equal(view.boards![0].trees[0].generation, 1);
      return;
    }
    assert.equal(view.status, 'completed', view.reason);
    assert.equal(env.requests.length, step === 'commit' ? 7 : 3);
    const board = view.boards![0];
    assert.equal(board.trees.length, step === 'merge' ? 2 : 1);
    assert.equal(board.trees.find((t) => t.id === 'shared')!.generation, step === 'merge' ? 2 : 3);
    assert.ok(board.trees.every((t) => !t.writer));
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }), '');
  });

test('G06 取消待答成员撤回写入权，保留现场并拒绝迟到答复', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', member('A'), create('A'), submit()),
    answer('计划'),
    wake('A'),
    answer('已通知'),
    claim('A', 'A'),
    accepted('A'),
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
  assert.equal(requests.length, 8);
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
            wake('D'),
            answer('已通知'),
            claim('D', 'D'),
            accepted('D'),
            answer('', report()),
            answer('修复'),
            answer('总结'),
            answer('{"result":true}'),
          ]
        : step === 'file'
          ? [
              answer('完成B'),
              answerMember(/存在就绪任务待认领：C/, 'C', 'C 任务就绪，请认领'),
              answer('已通知'),
              claim('C', 'C'),
              accepted('C'),
              answer('', report()),
              answer('完成C'),
              answer('总结'),
            ]
          : step === 'edited'
            ? []
            : [answer('', report()), answer('完成C'), answer('总结')],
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
      if (step === 'edited') {
        assert.equal(statSync(path, { bigint: true }).mtimeNs, modified);
        assert.equal(readFileSync(path, 'utf8'), '人工修改');
      } else {
        const tree = first.boards![0].trees.find(tree => tree.path === op.cwd)!;
        assert.ok(tree.removed);
        assert.equal(execFileSync('git', ['show', tree.branch + ':B.txt'], { cwd: env.dir, encoding: 'utf8' }), '接口正文');
      }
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
    assert.equal(board.trees[0].generation, 3);
    assert.equal(board.teams[0].assignments.length, 4);
    assert.equal(board.teams[0].assignments.filter((a) => !a.task).length, 2);
    assert.equal(env.requests.length, loop ? 10 : step === 'file' ? 8 : 3);
    if (loop) {
      assert.equal(v.graph.feedbackCounts?.judge, 1);
      assert.equal(v.graph.history.filter((x) => x.node === 'judge').length, 1);
      assert.equal(v.graph.slots.find((x) => x.node === 'lead')?.input?.design, design);
      assert.match(String(v.graph.slots.find((x) => x.node === 'lead')?.input?.feedback), /总结/);
      assert.equal(s.db.events(runId, 0).filter((e) => e.type === 'judge.replied').length, 2);
    }
    if (step === 'inbox') {
      const msgs = board.teams[0].messages.filter((m) => m.body === '移交说明');
      assert.equal(msgs.length, 1);
      const cWork = board.teams[0].assignments.find((a) => a.task === 'C');
      assert.ok(cWork);
      assert.equal(msgs[0].delivered, cWork.invocation);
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
    // B 的任务依赖 A，首次协调只唤醒可立即认领的 A。
    wake('A'),
    answer('已通知'),
    claim('A', 'A'),
    accepted('A'),
    answer('', call('list_agents')),
    async (r) => {
      const block = r.messages.filter((m) => m.role === 'tool').at(-1)?.content[0];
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
  const board = view.boards![0];
  const [a, b] = teams[0].members;
  // 取消后不再派发或唤醒：成员没有发出迟到消息，B 未被唤醒也未认领任务。
  assert.equal(teams[0].messages.filter((m) => m.from !== board.instance).length, 0);
  assert.equal(teams[0].messages.filter((m) => m.body === '迟到消息').length, 0);
  assert.equal(teams[0].messages.filter((m) => m.to === b.id).length, 0);
  assert.equal(teams[0].assignments.length, 2);
  assert.ok(teams[0].assignments.every((item) => item.member === a.id && item.ended !== undefined));
  assert.equal(teams[0].tasks.find((item) => item.id === 'B')?.owner, undefined);
  assert.equal(teams[0].wakes, 2);
  assert.equal(trees[0].writer, undefined);
  assert.equal(view.operations.some((o) => o.kind === 'files'), false);
  assert.throws(() => statSync(join(trees[0].path, 'late.txt')), { code: 'ENOENT' });
  assert.equal(requests.length, 8);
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
    wake('A'),
    answer('已通知'),
    claim('A', 'A'),
    accepted('A'),
    answer('', report()),
    answer('实现A'),
    answer('需要修订'),
    answer('{"result":false}'),
    answer('', member('B'), create('B'), submit()),
    answer('新版'),
    wake('B'),
    answer('已通知'),
    claim('B', 'B'),
    accepted('B'),
    answer('', report()),
    answer('通过'),
    answer('完成'),
    answer('{"result":true}'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '自定义编排', graph: spec }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  const plans = requests.filter((r) => {
    const block = r.messages.at(-1)?.content[0];
    return block?.type === 'text' && block.text.startsWith('依据完整设计编排执行');
  });
  assert.equal(plans.length, 2);
  for (const [index, request] of plans.entries()) {
    const block = request.messages.at(-1)?.content[0];
    assert.ok(block?.type === 'text');
    assert.ok(block.text.includes(design));
    assert.ok(block.text.indexOf('  额外材料\n  ') > block.text.indexOf(design));
    if (index) assert.match(block.text, /修订原因[\s\S]*需要修订/);
  }
  assert.deepEqual(view.deliveries, []);
});

test('并行成员执行期间可审批 Shell，后续命令自动执行且使用分配工作树', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  let step = 0;
  const respond = async (r: Request): Promise<Reply> => {
    const history = JSON.stringify(r.messages);
    if (history.lastIndexOf('这是协调调用') > history.lastIndexOf('按已认领任务执行'))
      return coordinate({ A: 'A', B: 'B' })(r);
    if (!history.includes('按已认领任务执行')) return answer('总结');
    if (history.includes('实现B')) {
      await gate;
      return r.messages.at(-1)?.role === 'tool' ? answer('完成B') : answer('', report());
    }
    switch (step++) {
      case 0: return answer('', call('shell', { command: 'echo one > one.txt' }));
      case 1: return answer('', call('shell', { command: 'echo two > two.txt' }));
      case 2: return answer('', report(['one.txt', 'two.txt']));
      default: return answer('完成A');
    }
  };
  const { s, workspaceId } = environment(t, [
    answer('', member('A'), member('B'), create('A'), create('B'), submit()),
    answer('计划'), wake('A', 'B'), answer('已通知'), ...Array(18).fill(respond),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '并行审批', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  try {
    for (let i = 0; i < 300 && !s.snapshot(runId).pending; i++)
      await new Promise((done) => setTimeout(done, 20));
    const view = s.snapshot(runId);
    const item = view.interactions.find((q) => q.status === 'Pending');
    assert.ok(item, view.reason);
    assert.equal(view.status, 'running');
    assert.equal(item.kind, 'shell_approval');
    assert.equal((item.details as { cwd: string }).cwd, view.boards![0].trees.find((tree) => tree.id === 'A')!.path);
    s.answer(item.id, item.revision, {}, false, 'approve_run');
    assert.equal(s.snapshot(runId).pending, 0);
  } finally {
    release();
  }
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(view.interactions.filter((item) => item.kind === 'shell_approval').length, 1);
});

test('交付清单可在同一调用内修正非法路径、重复项和多余的工程前缀', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer('', member('A'), create('A'), submit()), answer('计划'), wake('A'), answer('通知'),
    claim('A', 'A'), accepted('A'),
    answer('', call('write_file', { path: 'README.md', content: '说明' }), report(['../README.md'])),
    (r: Request) => {
      assert.match(JSON.stringify(r.messages.at(-1)), /INVALID_DELIVERABLE/);
      return answer('', call('submit_task_result', { files: ['README.md', 'README.md'] }, 'dup'));
    },
    (r: Request) => {
      assert.match(JSON.stringify(r.messages.at(-1)), /INVALID_ARGUMENTS.*duplicate/);
      return answer('', call('submit_task_result', { files: ['test-1/README.md'] }, 'prefix'));
    },
    (r: Request) => {
      assert.match(JSON.stringify(r.messages.at(-1)), /UNDECLARED_CHANGES.*test-1.*变更但未声明.*README/);
      return answer('', call('submit_task_result', { files: ['README.md'] }, 'fixed'));
    },
    answer('完成'), answer('总结'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '当场修正', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.ok(!view.interactions.some(q => q.kind === 'task_delivery'));
});

test('清单错误结束调用后仅重试交付，保留已有文件与原分派', async (t) => {
  const { s, workspaceId, dir } = environment(t, [
    answer('', member('A'), create('A'), submit()), answer('计划'), wake('A'), answer('通知'),
    claim('A', 'A'), accepted('A'),
    answer('', call('write_file', { path: 'README.md', content: '原成果' }), report(['missing.ts'])),
    answer('完成'),
    (r: Request) => {
      assert.match(prompt(r), /仅重试任务.*README.md/);
      assert.doesNotMatch(JSON.stringify(r.tools), /write_file|apply_patch|shell/);
      return answer('', call('submit_task_result', { files: ['README.md'] }, 'retry'));
    },
    answer('核对完成'), answer('总结'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', { name: '清单检查', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  const q = view.interactions.find(item => item.kind === 'task_delivery' && item.status === 'Pending');
  assert.ok(q, view.reason);
  assert.match(q.questions[0].question, /UNDECLARED_CHANGES .*missing\.ts/);
  assert.ok(!view.operations.some((op) => op.status === 'unknown'));
  const tree = view.boards![0].trees.find(row => row.id === 'A')!;
  assert.ok(tree.writer);
  assert.equal(readFileSync(join(tree.path, 'README.md'), 'utf8'), '原成果');
  reply(s, q, '仅重试交付');
  await s.idle();
  const done = s.snapshot(runId);
  assert.equal(done.status, 'completed', done.reason);
  const work = done.boards![0].teams[0].assignments.filter(a => a.task === 'A');
  assert.deepEqual(work.map(a => a.id), [tree.writer]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const ref = git('branch', '--format=%(refname:short)').split('\n').find(b => b.startsWith('codex/integration-'));
  assert.equal(git('show', ref + ':README.md'), '原成果');
});

test('交付等待跨重启保留，再次漏报产生独立待办，可取消本轮', async (t) => {
  const env = environment(t, [
    answer('', member('A'), create('A'), submit()), answer('计划'), wake('A'), answer('通知'),
    claim('A', 'A'), accepted('A'), answer('漏报清单'), answer('再次漏报'),
  ]);
  const workflowId = env.s.library.publish('workflows', { name: '交付恢复', graph: graph(false) }).id;
  const { runId } = await env.s.start({ workspaceId: env.workspaceId, workflowId });
  await env.s.idle();
  const first = env.s.snapshot(runId).interactions.find(q => q.kind === 'task_delivery');
  await env.s.close();
  assert.ok(first);
  const s = env.create();
  t.after(() => s.close());
  s.recover();
  await s.idle();
  const pending = () => s.snapshot(runId).interactions.filter(q =>
    q.kind === 'task_delivery' && q.status === 'Pending');
  assert.deepEqual(pending().map(q => q.id), [first.id]);
  reply(s, pending()[0], '仅重试交付');
  await s.idle();
  const second = pending();
  assert.equal(second.length, 1, s.snapshot(runId).reason);
  assert.notEqual(second[0].id, first.id);
  reply(s, second[0], '取消运行');
  await s.idle();
  assert.equal(s.snapshot(runId).status, 'cancelled');
  assert.equal(s.snapshot(runId).pending, 0);
});

test('外层 HEAD 为空时提示子仓库未进入工作树', async (t) => {
  const { s, workspaceId, dir } = environment(t, [
    answer('', member('A'), create('A'), submit()), answer('计划'),
  ]);
  t.after(() => s.close());
  const nested = join(dir, '内层工程');
  mkdirSync(nested);
  execFileSync('git', ['init', '-q'], { cwd: nested });
  const workflowId = s.library.publish('workflows', { name: '空基线', graph: graph(false) }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const item = s.snapshot(runId).interactions.find((q) => q.status === 'Pending');
  assert.equal(item?.kind, 'baseline');
  assert.match(item.title, /HEAD 为空.*内层工程/);
});
