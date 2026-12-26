import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Graph } from '@weave/workflow';
import type { Reply, Request } from '@weave/llm-api';
import { environment, reply, startAnalysis, secondSelection, closeTopic } from '../fixtures/business';
import { answer, call } from '../fixtures/model';
const design = '点击删除打开确认框。\n\n取消不发请求，确认后禁止重复提交。';
const brief = '删除前用户可以确认或取消。';
const failed = '未通过。快速双击产生两次请求。';
const passed = '通过。取消、确认和快速双击均符合设计。';
function flow(confirmation = false) {
  // Exercise saved workflows from before review confirmation was introduced.
  return JSON.parse(readFileSync('templates/workflows/task-execution/text.json', 'utf8'), (key, value) =>
    !confirmation && key === 'reviewConfirmation' ? undefined : value,
  ) as {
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
function plan(name: string) {
  return answer(
    '',
    call('create_agent', { name, template: 'executor' }),
    call('create_task', {
      id: name,
      member: name,
      title: name,
      depends: [],
      description: '删除功能',
      target: '防重复',
      verification: '检查',
    }),
    call('finalize_plan', {}),
  );
}
function work(file: string) {
  return [
    answer(
      '',
      call('write_file', { path: file, content: '已实现' }),
      call('submit_task_result', { result: '已实现' }),
    ),
    answer('完成 ' + file),
    answer('整合完成'),
  ];
}
function review(verdict: string) {
  return [
    answer('', call('read_file', { path: 'delete.txt' })),
    answer('', call('list_evidence')),
    (r: Request) => {
      const last = r.messages.at(-1)?.content[0];
      assert.ok(last?.type === 'tool-result');
      const [{ ref }] = JSON.parse(last.content);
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
      call('send_message', { to: id(name), body: name + ' 任务就绪，请认领' }, 'notify-' + name),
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
test('G07 审查待核实但判断为是，接受当前结果仍保留审查记录', async (t) => {
  const { s, workspaceId } = environment(t, [
    ...analysis(),
    plan('A'),
    answer('计划'),
    ...start('A'),
    ...work('delete.txt'),
    ...review('pending'),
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
  reply(s, q, '接受当前结果');
  await s.idle();
  assert.equal(s.snapshot(runId).status, 'completed');
});

test('确认型回边拦住判断误放行，重审后接受风险保留失败结论', async (t) => {
  const { s, workspaceId } = environment(t, [
    ...analysis(),
    plan('A'),
    answer('计划'),
    ...start('A'),
    ...work('delete.txt'),
    ...review('pending'),
    answer('', call('read_file', { path: 'delete.txt' })),
    answer('', call('list_evidence')),
    (r: Request) => {
      const [{ ref }] = JSON.parse((r.messages.at(-1)!.content[0] as { content: string }).content);
      return answer(
        '',
        call('submit_review', {
          verdict: 'failed',
          evidenceRefs: [ref],
          issues: [
            {
              title: '快速双击',
              severity: 'major',
              reason: failed,
              locations: [],
              evidenceRefs: [ref],
            },
          ],
        }),
      );
    },
    answer(failed),
    answer(JSON.stringify({ result: true })),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', flow(true)).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  const pending = async () => {
    await s.idle();
    return s.snapshot(runId).interactions.find((q) => q.status === 'Pending')!;
  };
  reply(s, await pending(), '批准');
  const initial = await pending();
  assert.equal(initial.kind, 'review_confirmation');
  const first = initial.details as import('@weave/tool').ReviewDetails;
  assert.ok(first.problem);
  const send = (q: typeof initial, action: string, acknowledgedIssueIds: string[] = []) =>
    s.answer(q.id, q.revision, {
      [q.questions[0].id]: {
        text: JSON.stringify({
          binding: (q.details as import('@weave/tool').ReviewDetails).binding,
          requestId: q.id,
          action,
          reason: '人工核对',
          acknowledgedIssueIds,
        }),
      },
    });
  assert.throws(() => send(initial, 'accept_current'));
  send(initial, 'recheck');
  const next = await pending();
  assert.equal(next.kind, 'review_confirmation');
  const report = next.details as import('@weave/tool').ReviewDetails;
  assert.notEqual(report.binding.reviewId, first.binding.reviewId);
  assert.throws(() => send(next, 'accept_current'));
  send(
    next,
    'accept_current',
    report.issues.map((i) => i.id),
  );
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(
    view.boards![0].reviews?.map((r) => r.verdict),
    ['pending', 'failed'],
  );
});

test('G04 相同设计文本从不同来源输入不能通过审查', async (t) => {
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
  reply(s, q, '接受当前结果');
  await s.idle();
  assert.equal(s.snapshot(runId).boards![0].reviews![0].passed, false);
});
