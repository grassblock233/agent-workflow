import { once } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { Graph } from '@weave/workflow';
import type { Request } from '@weave/llm-api';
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
  const first = [plan('A'), answer('计划'), ...work('delete.txt'), ...review('passed')];
  const { s, workspaceId, dir } = environment(t, [
    ...analysis(),
    ...first,
    answer('第一项'),
    plan('B'),
    answer('计划'),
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
    ...work('delete.txt').slice(0, 2),
    answer('', call('report_blocker', { reason: '前置冲突' })),
    answer('无法整合'),
    plan('B'),
    answer('重编排'),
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
    answer('', call('report_blocker', { reason: '执行阻塞' })),
    answer('无法执行'),
    plan('B'),
    answer('换代'),
    ...work('delete.txt'),
    ...review('failed'),
    plan('C'),
    answer('修订'),
    ...work('delete.txt').slice(0, 2),
    answer('', call('report_blocker', { reason: '汇总阻塞' })),
    answer('无法汇总'),
    plan('D'),
    answer('修订汇总'),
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
