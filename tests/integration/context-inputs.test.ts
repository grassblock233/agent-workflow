import test from 'node:test';
import assert from 'node:assert/strict';
import { answer, call } from '../fixtures/model';
import { environment } from '../fixtures/business';
import type { Request } from '@weave/llm-api';

function debateWorkflow(config: Record<string, unknown>): any {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { goal: 'String' } } },
      { id: 'discuss', type: 'module', config: { name: 'multi-agent-debate', ...config } },
      { id: 'end', type: 'end', config: { inputs: { discussion: 'JSON' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'goal'], to: ['discuss', 'goal'] },
      { kind: 'data', from: ['discuss', 'discussion'], to: ['end', 'discussion'] },
    ],
  };
}
function taskOf(request: Request) {
  const message = [...request.messages]
    .reverse()
    .find(
      (entry) => entry.role === 'user' && entry.content[0]?.type === 'text' && entry.content[0].text.startsWith('{'),
    );
  return message ? JSON.parse((message.content[0] as any).text) : undefined;
}
const script = [
  answer(
    '',
    call('create_topic', { title: '第一题' }, 't1'),
    call('create_participant', { role: '甲' }, 'p1'),
    call('create_participant', { role: '乙' }, 'p2'),
    call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's1'),
  ),
  answer('T1原始发言甲'),
  answer('', call('select_speaker', { topic: 'T1', member: 'P2', question: '问题一' }, 's2')),
  answer('T1原始发言乙'),
  answer('', call('finish_topic', { topic: 'T1', converged: true, conclusion: 'T1结论' }, 'f1')),
  answer(
    '',
    call('create_topic', { title: '第二题' }, 't2'),
    call('select_speaker', { topic: 'T2', member: 'P1', question: '问题二' }, 's3'),
  ),
  answer('T2发言'),
  answer('', call('finish_topic', { topic: 'T2', converged: true, conclusion: 'T2结论' }, 'f2'), call('finish_discussion', { summary: '完成' })),
  answer('结束'),
];
test('跨议题只交付当前议题的公开发言与已结束议题结论', async (t) => {
  const { s, workspaceId, requests } = environment(t, script);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '跨议题讨论',
    graph: debateWorkflow({ rounds: 12 }),
  }).id;
  const id = s.start({ workspaceId, workflowId, inputs: { goal: '讨论' } }).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const task = taskOf(requests[6]);
  assert.equal(task.topic.id, 'T2');
  assert.equal(task.question, '问题二');
  assert.deepEqual(task.messages, []);
  assert.match(JSON.stringify(task.conclusions), /T1结论/);
  assert.ok(!JSON.stringify(task).includes('T1原始发言'));
});
test('同一成员再次发言只补游标后的当前议题公开发言', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '第一题' }, 't1'),
      call('create_participant', { role: '甲' }, 'p1'),
      call('create_participant', { role: '乙' }, 'p2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's1'),
    ),
    answer('甲第一次发言'),
    answer('', call('select_speaker', { topic: 'T1', member: 'P2', question: '问题一' }, 's2')),
    answer('乙的发言'),
    answer('', call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's3')),
    answer('甲第二次发言'),
    answer('', call('finish_topic', { topic: 'T1', converged: true, conclusion: '结论' }, 'f1'), call('finish_discussion', { summary: '完成' })),
    answer('结束'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '连续发言',
    graph: debateWorkflow({ rounds: 12 }),
  }).id;
  const id = s.start({ workspaceId, workflowId, inputs: { goal: '讨论' } }).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const task = taskOf(requests[5]);
  assert.equal(task.topic.id, 'T1');
  assert.deepEqual(
    task.messages.map((message: any) => message.text),
    ['乙的发言'],
  );
});
