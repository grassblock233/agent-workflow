import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processSegments } from '../src/run/processModel';
import { appendFragment, createFragmentStore, discussionGroups } from '../src/conversation/discussionRows';

test('提前建题、重命名、独立审查复用 T1 时，各条发言保留原议题归属', () => {
  const row = (id: string, type: string, discussion?: string, topic?: string, text?: string) => ({
    id,
    type,
    time: '',
    nodeInvocationId: 'node',
    detail: { discussion, topic, text },
  });
  const groups = discussionGroups([
    row('1', 'discussion.topic', 'a', 'T1', '保存'),
    row('2', 'discussion.topic', 'a', 'T2', '读取'),
    row('3', 'discussion.topic', 'a', 'T1', '写入'),
    row('4', 'discussion.speech', 'a', 'T1'),
    row('5', 'discussion.speech', 'a', 'T2'),
    row('6', 'discussion.summary', 'a'),
    row('7', 'discussion.topic', 'b', 'T1', '核验'),
    row('8', 'review.result'),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.title, g.rows.map((r) => r.id)]),
    [
      ['写入', ['1', '3', '4']],
      ['读取', ['2', '5', '6']],
      ['核验', ['7', '8']],
    ],
  );
});

test('同一调用的重试片段不会拼接上次正文，非公开请求不继承公开角色', () => {
  const publicSpeaker = { discussion: 's', role: '审查', nodeInvocationId: 'n', topic: 'T1' };
  const first = appendFragment({}, 'one', { requestId: '1', text: '发', publicSpeaker });
  const second = appendFragment(first, 'one', { requestId: '1', text: '言', publicSpeaker });
  assert.equal(second.one.text, '发言');
  const retry = appendFragment(second, 'one', { requestId: '2', text: '新请求' });
  assert.deepEqual(retry.one, { requestId: '2', text: '新请求' });
  const other = appendFragment(second, 'two', { requestId: '3', text: '另一调用' });
  assert.equal(other.one.text, '发言');
});

test('文本片段按批通知订阅者，取消订阅和清空不影响其他运行', () => {
  const store = createFragmentStore();
  const other = createFragmentStore();
  let updates = 0;
  const unsubscribe = store.subscribe(() => updates++);
  store.publish(Array.from({ length: 100 }, () => ['a', { requestId: 'r', text: '文' }]));
  assert.equal(updates, 1);
  assert.equal(store.getSnapshot().a.text, '文'.repeat(100));
  assert.deepEqual(other.getSnapshot(), {});
  const snapshot = store.getSnapshot();
  store.clear();
  assert.equal(updates, 2);
  assert.deepEqual(store.getSnapshot(), {});
  assert.equal(snapshot.a.text.length, 100);
  unsubscribe();
  store.publish([['b', { requestId: 'next', text: '下一轮' }]]);
  assert.equal(updates, 2);
});

test('实时思考在首个正文到达前可见，按节点隔离且换请求时清空', () => {
  const part = { requestId: 'r', nodeInvocationId: 'node', role: '审查', text: '' };
  const first = appendFragment({}, 'a', { ...part, reasoning: '检查' });
  const read = (fragments: typeof first, slotId = 'node') => processSegments({ entries: [], fragments, slotId });
  assert.equal(read(first).length, 1);
  assert.equal(read(first, 'other').length, 0);
  const second = appendFragment(first, 'a', { ...part, text: '通过' });
  const third = appendFragment(second, 'a', { ...part, reasoning: '测试' });
  const segment = read(third)[0];
  assert.ok(segment.kind === 'text');
  assert.equal(segment.reasoning, '检查测试');
  assert.equal(segment.text, '通过');
  const retry = appendFragment(third, 'a', { ...part, requestId: 'next', summary: '重新检查' });
  assert.equal(retry.a.reasoning, undefined);
  assert.equal(retry.a.text, '');
});
