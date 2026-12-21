import { once } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { Graph } from '@weave/workflow';
import type { Reply, Request } from '@weave/llm-api';
import { environment, reply, startAnalysis, secondSelection, closeTopic } from '../fixtures/business';
import { answer, call } from '../fixtures/model';
const design = '点击删除打开确认框。\n\n取消不发请求，确认后禁止重复提交。';
const brief = '删除前用户可以确认或取消。';
const failed = '未通过。快速双击产生两次请求。';
const passed = '通过。取消、确认和快速双击均符合设计。';
function flow() {
  return JSON.parse(readFileSync('templates/workflows/task-execution/text.json', 'utf8')) as {
    graph: Graph;
    name: string;
  };
}
const analysis = () => [
  startAnalysis(),
  answer('确认'),
  answer('', secondSelection()),
  answer('取消'),
  answer('', closeTopic(), call('finish_discussion', { summary: '确认' })),
  answer(brief),
  answer(design),
];
function plan(name: string, reuse?: string) {
  return answer(
    '',
    call('create_agent', { name, template: 'executor' }),
    call('create_task', {
      id: name,
      tree: 'W1',
      member: name,
      title: name,
      depends: [],
      description: '删除功能',
      target: '防重复',
      verification: '检查',
    }),
    call('finalize_plan', reuse ? { reuse } : {}),
  );
}
function work(file: string) {
  return [
    answer(
      '',
      call('write_file', { path: file, content: '已实现' }),
      call('submit_task_result', { files: [file] }),
    ),
    answer('完成 ' + file),
    answer('', call('submit_integration', { files: [] })),
    answer('整合完成'),
  ];
}
function review(verdict: string) {
  return [
    answer('', call('candidate_diff')),
    (r: Request) => {
      const last = r.messages.at(-1)?.content[0];
      assert.ok(last?.type === 'tool-result');
      const { ref, diff } = JSON.parse(last.content);
      assert.match(diff, /delete.txt/);
      return answer('', call('submit_review', { verdict, evidenceRefs: [ref] }));
    },
    answer(verdict === 'passed' ? passed : failed),
    answer(JSON.stringify({ result: verdict !== 'failed' })),
  ];
}
function prompt(r: Request) {
  const block = r.messages.at(-1)?.content[0];
  assert.ok(block?.type === 'text', '期望文本提示');
  return block.text;
}
/** 读取团队激活后的首次协调提示与末尾任务板 JSON。 */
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
/** 团队激活：supervisor 唤醒候选成员，成员协调调用认领任务后等待工作调用。 */
function wake(name: string) {
  return (r: Request): Reply => {
    const { id } = consulted(r, /团队已激活/);
    return answer(
      '',
      call(
        'send_message',
        { to: id(name), body: name + ' 任务就绪，请认领' },
        'notify-' + name,
      ),
    );
  };
}
function claim(member: string, task: string, revision = 1) {
  return (r: Request): Reply => {
    const history = JSON.stringify(r.messages);
    assert.match(history, /这是协调调用/);
    assert.ok(history.includes(member + ' 任务就绪'), '成员未收到通知: ' + member);
    return answer('', call('claim_task', { task, revision }, 'claim-' + task));
  };
}
const accepted = (member: string) => answer(member + ' 已认领');
function start(name: string) {
  return [wake(name), answer('已通知'), claim(name, name), accepted(name)];
}
/** 任务就绪待认领等协调调用中，supervisor 唤醒成员。 */
function answerMember(reason: RegExp, name: string, body: string) {
  return (r: Request): Reply => {
    const { id } = consulted(r, reason);
    return answer('', call('send_message', { to: id(name), body }, 'reply-' + name));
  };
}
for (const locked of [false, true])
  test(
    locked
      ? 'G06 锁定首轮工作树保留路径和原因，第二轮交付不受影响'
      : 'G05 原图退回后显式复用 h1，仅独立复审的 h2 可交付',
    async (t) => {
      let h1 = '';
      const { s, workspaceId, dir, requests } = environment(t, [
        ...analysis(),
        plan('A'),
        answer('初版'),
        ...start('A'),
        ...work('delete.txt'),
        ...review('failed'),
        (r) => {
          const text = r.messages.at(-1)?.content[0];
          assert.ok(text?.type === 'text');
          assert.ok(text.text.includes(design) && text.text.includes(failed));
          h1 = JSON.parse(text.text.split('\n').at(-1)!.replace('当前草稿与可复用候选 ', '')).candidate.sha;
          return plan('D2', h1);
        },
        answer('修复版'),
        ...start('D2'),
        ...work('fix.txt'),
        ...review('passed'),
        answer('最终总结'),
      ]);
      t.after(() => s.close());
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
      const h0 = git('rev-parse', 'HEAD');
      const workflowId = s.library.publish('workflows', flow()).id;
      const { runId } = await s.start({ workspaceId, workflowId });
      const snap = () => s.snapshot(runId);
      for (let i = 1; i <= 2; i++) {
        await s.idle();
        assert.equal(snap().status, 'waiting', snap().reason);
        const q = snap().interactions.find((q) => q.status === 'Pending')!;
        assert.equal(q.kind, 'team_plan');
        assert.deepEqual(snap().deliveries, []);
        if (locked && i === 2) git('worktree', 'lock', snap().boards![0].trees[0].path);
        reply(s, q, '批准');
      }
      await s.idle();
      const view = snap();
      assert.equal(view.status, 'completed', view.reason);
      assert.deepEqual(view.output, { summary: '最终总结' });
      assert.match(h1, /^[a-f0-9]{40}$/);
      const delivery = await s.repositories.overview(runId);
      assert.equal(delivery.sha, view.deliveries?.[0]?.sha);
      assert.notEqual(delivery.sha, h1);
      assert.equal(git('rev-parse', delivery.sha + '^'), h1);
      assert.equal(git('rev-parse', 'HEAD'), h0);
      assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, locked ? 2 : 1);
      if (locked) {
        const [first, second] = view.boards![0].trees;
        assert.match(first.reason!, /锁定/);
        assert.ok(git('worktree', 'list', '--porcelain').includes(first.path));
        assert.ok(second.removed);
      }
      assert.equal(view.boards![0].teams.length, 2);
      assert.equal(requests.filter((r) => r.tools?.some((t) => t.name === 'submit_review')).length, 6);
      assert.deepEqual(requests.at(-1)?.tools ?? [], []);
    },
  );
test('G07 审查待核实但判断为是，明确选择未受审后无交付权限', async (t) => {
  const { s, workspaceId } = environment(t, [
    ...analysis(),
    plan('A'),
    answer('计划'),
    ...start('A'),
    ...work('delete.txt'),
    ...review('pending'),
    answer('未受审'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', flow()).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  reply(s, s.snapshot(runId).interactions[0], '批准');
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'waiting', view.reason);
  const q = view.interactions.find((q) => q.status === 'Pending')!;
  assert.equal(q.kind, 'review_mismatch');
  reply(s, q, '以未受审成果结束');
  await s.idle();
  assert.equal(s.snapshot(runId).status, 'completed');
  assert.deepEqual(s.snapshot(runId).deliveries, []);
  await assert.rejects(s.repositories.overview(runId), /DELIVERY_NOT_FOUND/);
});

test('G08 同根两项交付按 ID 隔离文件、预览、下载和快进确认', async (t) => {
  const { s, workspaceId, dir } = environment(t, [
    ...analysis(),
    plan('A'),
    answer('计划'),
    ...start('A'),
    ...work('delete.txt'),
    ...review('passed'),
    answer('第一项'),
    plan('B'),
    answer('计划'),
    ...start('B'),
    ...work('delete.txt.html'),
    ...review('passed'),
    answer('第二项'),
  ]);
  t.after(() => s.close());
  const spec = flow(),
    g = spec.graph;
  const other = structuredClone(g.nodes[2]);
  other.id = 'other';
  g.nodes.push(other);
  g.edges.splice(
    2,
    1,
    { kind: 'data', id: 'next', from: ['execution', 'summary'], to: ['other', 'design'] },
    { kind: 'data', id: 'out', from: ['other', 'summary'], to: ['out', 'summary'] },
  );
  const workflowId = s.library.publish('workflows', spec).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  for (let i = 0; i < 2; i++) {
    await s.idle();
    const view = s.snapshot(runId);
    assert.equal(view.status, 'waiting', view.reason);
    reply(
      s,
      view.interactions.find((q) => q.status === 'Pending')!,
      '批准',
    );
  }
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(view.deliveries?.length, 2);
  const [one, two] = view.deliveries!;
  const { createHttp } = await import('@weave/http');
  const server = createHttp(s).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const root = 'http://127.0.0.1:' + addr.port + '/api/v1/';
  const session = await fetch(root + 'session');
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { csrf } = await session.json();
  const url = root + 'runs/' + runId + '/delivery';
  const get = (path: string) => fetch(url + path, { headers: { Cookie: cookie } });
  const param = '?deliveryId=' + two.deliveryId;
  const file = param + '&path=delete.txt.html';
  assert.equal((await get('')).ok, false);
  assert.equal((await get('?deliveryId=foreign')).ok, false);
  const selected = await (await get(param)).json();
  assert.equal(selected.sha, two.sha);
  assert.equal((await (await get('/files' + param)).json()).files[0].path, 'delete.txt.html');
  assert.equal((await (await get('/file' + file)).json()).sha, two.sha);
  assert.equal((await (await get('/diff' + file)).json()).sha, two.sha);
  for (const action of ['/download', '/preview'])
    assert.equal(await (await get(action + file)).text(), '已实现');
  assert.equal((await get('/file?deliveryId=' + one.deliveryId + '&path=delete.txt.html')).ok, false);
  const post = (deliveryId: string) =>
    fetch(url + '/apply', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'X-Weave-CSRF': csrf,
        'Idempotency-Key': deliveryId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        deliveryId,
        confirmed: true,
        expectedVersion: selected.version,
        expectedBranch: selected.currentBranch,
        expectedHead: selected.currentHead,
        reviewedSha: two.sha,
      }),
    });
  assert.equal((await post(one.deliveryId)).ok, false);
  const result = await post(two.deliveryId);
  assert.ok(result.ok, await result.text());
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(), two.sha);
});
test('G04 相同设计文本从不同来源输入不能授予交付身份', async (t) => {
  const spec = flow();
  const g = spec.graph.nodes[2].config.graph as Graph;
  g.nodes.push({ id: 'copy', type: 'template', config: { template: design } });
  const edge = g.edges.find((e) => e.kind === 'data' && e.to[0] === 'reviewer' && e.to[1] === 'design')!;
  if (edge.kind === 'data') edge.from = ['copy', 'text'];
  const { s, workspaceId } = environment(t, [
    ...analysis(),
    plan('A'),
    answer('计划'),
    ...start('A'),
    ...work('delete.txt'),
    ...review('passed'),
    answer('普通总结'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', spec).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  reply(s, s.snapshot(runId).interactions[0], '批准');
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'waiting', view.reason);
  const q = view.interactions.find((q) => q.status === 'Pending')!;
  assert.equal(q.kind, 'review_mismatch');
  reply(s, q, '以未受审成果结束');
  await s.idle();
  assert.deepEqual(s.snapshot(runId).deliveries, []);
});
test('G03 整合阻塞直接换轮，未调用本轮审查与判断', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    ...analysis(),
    plan('A'),
    answer('计划'),
    ...start('A'),
    ...work('delete.txt').slice(0, 2),
    answer('', call('report_blocker', { reason: '前置冲突' })),
    answer('无法整合'),
    plan('B'),
    answer('重编排'),
    ...start('B'),
    ...work('delete.txt'),
    ...review('passed'),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', flow()).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  for (let i = 0; i < 2; i++) {
    await s.idle();
    const v = s.snapshot(runId);
    assert.equal(v.status, 'waiting', v.reason);
    const q = v.interactions.find((q) => q.status === 'Pending')!;
    if (i) assert.match(JSON.stringify(q.details), /前置冲突/);
    reply(s, q, '批准');
  }
  await s.idle();
  const v = s.snapshot(runId);
  assert.equal(v.status, 'completed', v.reason);
  assert.equal(requests.filter((r) => JSON.stringify(r.messages[0]).includes('你是工作流判断器')).length, 1);
  assert.equal(v.deliveries?.length, 1);
  assert.equal(v.boards![0].trees.filter((t) => t.reason === '前置冲突').length, 1);
});

test('D09 执行阻塞、审查退回和汇总阻塞共享额度，重启后许可只消费一次', async (t) => {
  const spec = flow();
  const graph = spec.graph.nodes[2].config.graph as Graph;
  const back = graph.edges.find((e) => e.kind === 'feedback')!;
  back.limit = 2;
  const env = environment(t, [
    ...analysis(),
    plan('A'),
    answer('初版'),
    ...start('A'),
    answer('', call('report_blocker', { reason: '执行阻塞' })),
    answer('无法执行'),
    plan('B'),
    answer('换代'),
    ...start('B'),
    ...work('delete.txt'),
    ...review('failed'),
    plan('C'),
    answer('修订'),
    ...start('C'),
    ...work('delete.txt').slice(0, 2),
    answer('', call('report_blocker', { reason: '汇总阻塞' })),
    answer('无法汇总'),
    plan('D'),
    answer('修订汇总'),
    ...start('D'),
    ...work('delete.txt'),
    ...review('passed'),
    answer('完成'),
  ]);
  let s = env.s;
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', spec).id;
  const { runId } = await s.start({ workspaceId: env.workspaceId, workflowId });
  const frame = () => s.snapshot(runId).graph.slots.find((x) => x.node === 'execution')!.child!;
  async function pending(kind: string, round: number, count: number) {
    await s.idle();
    const view = s.snapshot(runId);
    assert.equal(view.status, 'waiting', view.reason);
    const rows = view.interactions.filter((q) => q.status === 'Pending');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, kind);
    assert.equal(frame().slots.find((x) => x.node === 'lead')!.round, round);
    assert.equal(frame().feedbackCounts?.decision ?? 0, count);
    return rows[0];
  }
  for (const [round, used] of [
    [1, 0],
    [1, 1],
    [2, 2],
  ])
    reply(s, await pending('team_plan', round, used), '批准');
  const permission = await pending('team_limit', 2, 2);
  const calls = env.requests.length;
  await s.close();
  s = env.create();
  s.recover();
  assert.equal((await pending('team_limit', 2, 2)).id, permission.id);
  assert.equal(env.requests.length, calls);
  reply(s, permission, '再执行一轮');
  const last = await pending('team_plan', 3, 3);
  assert.throws(() => reply(s, permission, '再执行一轮'));
  reply(s, last, '批准');
  await s.idle();
  const result = s.snapshot(runId);
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(result.boards![0].teams.length, 4);
  assert.equal(frame().feedbackCounts?.decision, 3);
  assert.deepEqual(
    frame()
      .history.filter((x) => x.node === 'lead')
      .map((x) => x.feedbackUsed),
    [1, 2],
  );
  assert.equal(s.db.events(runId, 0).filter((e) => e.type === 'judge.replied').length, 2);
  assert.equal(result.deliveries?.length, 1);
});

test('B09 成员补充任务进入候选与交付，退回后旧代现场保留且新代不复用旧租约', async (t) => {
  const supplemental = {
    id: 'B',
    title: '补充任务',
    description: '实现B',
    member: 'A',
    tree: 'W1',
    depends: ['A'],
    target: '补充交付',
    verification: '检查 B',
    basis: 'A',
  };
  const b09Failed = '未通过。补充任务尚未被审查覆盖。';
  const b09Passed = '通过。补充任务已包含在候选中。';
  let h1 = '';
  const stage = (verdict: 'failed' | 'passed', expected: string[]) => [
    answer('', call('candidate_diff')),
    (r: Request) => {
      const last = r.messages.at(-1)?.content[0];
      assert.ok(last?.type === 'tool-result');
      const { ref, diff } = JSON.parse(last.content);
      for (const file of expected) assert.ok(diff.includes(file), '差异缺少 ' + file);
      return answer('', call('submit_review', { verdict, evidenceRefs: [ref] }));
    },
    answer(verdict === 'passed' ? b09Passed : b09Failed),
    answer(JSON.stringify({ result: verdict === 'passed' })),
  ];
  const { s, workspaceId, dir } = environment(t, [
    ...analysis(),
    plan('A'),
    answer('初版'),
    ...start('A'),
    (r: Request) => {
      const task = JSON.parse(prompt(r).split('\n').at(-1)!);
      assert.equal(task.id, 'A');
      // 工作调用中按批准范围补充任务：复用已批准树、依赖已批准任务、记录依据。
      return answer('', call('create_task', supplemental, 'supp-B'));
    },
    (r: Request) => {
      const block = r.messages.at(-1)?.content[0];
      assert.ok(block?.type === 'tool-result');
      const created = JSON.parse(block.content);
      assert.equal(created.id, 'B');
      assert.equal(created.source, 'supplement');
      assert.equal(created.basis, 'A');
      assert.deepEqual(created.depends, ['A']);
      assert.equal(created.tree, 'W1');
      assert.equal(created.member, 'A');
      assert.equal(created.revision, 1);
      return answer(
        '',
        call('write_file', { path: 'A.txt', content: 'A 实现' }),
        call('submit_task_result', { files: ['A.txt'] }),
      );
    },
    answer('完成A'),
    answerMember(/存在就绪任务待认领：B/, 'A', 'B 任务就绪，请认领'),
    answer('已通知'),
    claim('A', 'B'),
    accepted('A'),
    (r: Request) => {
      const task = JSON.parse(prompt(r).split('\n').at(-1)!);
      assert.equal(task.id, 'B');
      assert.equal(task.revision, 2);
      assert.equal(task.source, 'supplement');
      assert.equal(task.basis, 'A');
      return answer(
        '',
        call('write_file', { path: 'B.txt', content: 'B 实现' }),
        call('submit_task_result', { files: ['B.txt'] }),
      );
    },
    answer('完成B'),
    answer('', call('submit_integration', { files: [] })),
    answer('整合完成'),
    ...stage('failed', ['A.txt', 'B.txt']),
    (r: Request) => {
      const block = r.messages.at(-1)?.content[0];
      assert.ok(block?.type === 'text');
      assert.ok(block.text.includes(design) && block.text.includes(b09Failed));
      h1 = JSON.parse(
        block.text.split('\n').at(-1)!.replace('当前草稿与可复用候选 ', ''),
      ).candidate.sha;
      return plan('D2', h1);
    },
    answer('修复版'),
    ...start('D2'),
    ...work('fix.txt'),
    ...stage('passed', ['A.txt', 'B.txt', 'fix.txt']),
    answer('最终总结'),
  ]);
  t.after(() => s.close());
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const h0 = git('rev-parse', 'HEAD');
  const workflowId = s.library.publish('workflows', flow()).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  const snap = () => s.snapshot(runId);
  let old: { tasks: unknown[]; messages: unknown[]; trees: unknown[] } | undefined;
  for (let i = 1; i <= 2; i++) {
    await s.idle();
    assert.equal(snap().status, 'waiting', snap().reason);
    const q = snap().interactions.find((q) => q.status === 'Pending')!;
    assert.equal(q.kind, 'team_plan');
    if (i === 2) {
      // 审查退回后、新代计划批准前：旧代已关闭，任务、消息与租约都还在且没有写入者。
      const board = snap().boards![0];
      assert.equal(board.teams.length, 1);
      assert.equal(board.teams[0].status, 'closed');
      old = {
        tasks: structuredClone(board.teams[0].tasks),
        messages: structuredClone(board.teams[0].messages),
        trees: structuredClone(board.trees),
      };
    }
    reply(s, q, '批准');
  }
  await s.idle();
  const view = snap();
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(view.deliveries?.length, 1);
  assert.match(h1, /^[a-f0-9]{40}$/);
  assert.ok(old);
  const board = view.boards![0];
  const [oldTeam, newTeam] = board.teams;
  assert.equal(board.teams.length, 2);
  // 补充任务来自已批准范围，核验后进入汇总/审查候选与交付。
  const extra = oldTeam.tasks.find((task) => task.id === 'B');
  assert.ok(extra);
  assert.equal(extra.source, 'supplement');
  assert.equal(extra.basis, 'A');
  assert.equal(extra.tree, 'W1');
  assert.deepEqual(extra.depends, ['A']);
  assert.equal(extra.member, 'A');
  assert.equal(extra.owner, oldTeam.members[0].id);
  assert.match(extra.sha!, /^[a-f0-9]{40}$/);
  assert.equal(h1, extra.sha);
  assert.equal(git('show', h1 + ':A.txt'), 'A 实现');
  assert.equal(git('show', h1 + ':B.txt'), 'B 实现');
  // 旧代 tasks/messages 保留，新代只含修订任务。
  assert.deepEqual(oldTeam.tasks, old!.tasks);
  assert.deepEqual(oldTeam.messages, old!.messages);
  assert.ok(oldTeam.messages.some((m) => m.body === 'B 任务就绪，请认领' && m.delivered));
  assert.deepEqual(newTeam.tasks.map((task) => task.id), ['D2']);
  assert.notEqual(newTeam.id, oldTeam.id);
  // 旧代 lease（version 1）保留，新代使用独立 lease（version 2），不复用旧租约或写入者。
  const w1 = board.trees.filter((tree) => tree.id === 'W1');
  assert.deepEqual(w1.map((tree) => tree.version).sort(), [1, 2]);
  const oldLease = w1.find((tree) => tree.version === 1)!;
  const newLease = w1.find((tree) => tree.version === 2)!;
  assert.equal(oldLease.head, h1);
  assert.notEqual(oldLease.path, newLease.path);
  assert.ok(
    old!.trees.some(
      (tree) =>
        (tree as { id: string; version: number; removed?: boolean; writer?: string }).id === 'W1' &&
        (tree as { version: number }).version === 1 &&
        !(tree as { removed?: boolean }).removed &&
        !(tree as { writer?: string }).writer,
    ),
  );
  assert.ok(oldLease.removed && newLease.removed);
  assert.ok(!oldLease.writer && !newLease.writer);
  const delivery = await s.repositories.overview(runId);
  assert.equal(delivery.sha, view.deliveries![0].sha);
  assert.notEqual(delivery.sha, h1);
  assert.equal(git('rev-parse', delivery.sha + '^'), h1);
  assert.equal(git('rev-parse', 'HEAD'), h0);
  assert.equal(git('show', delivery.sha + ':B.txt'), 'B 实现');
  assert.equal(git('show', delivery.sha + ':A.txt'), 'A 实现');
  assert.equal(git('show', delivery.sha + ':fix.txt'), '已实现');
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(new Set(board.teams.flatMap((team) => team.members.map((m) => m.instance))).size, 2);
});
