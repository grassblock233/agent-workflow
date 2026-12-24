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

test('长正文跨批追加时保留开头和表头，思考与摘要仍只预览尾段', () => {
  const store = createFragmentStore();
  const request = { requestId: 'r', nodeInvocationId: 'node' };
  const header = '# 设计规范\n\n|编号|说明|\n|---|---|\n';
  const rows = '|项目|内容|\n'.repeat(300);
  const thought = '思'.repeat(4096);
  store.publish([['a', { ...request, text: header, reasoning: '前', summary: '前' }]]);
  for (let i = 1; i <= 3; i++) {
    store.publish([['a', { ...request, text: rows }]]);
    const fragments = store.getSnapshot();
    const reply = processSegments({ entries: [], fragments, slotId: 'node' }).at(-1);
    assert.ok(reply?.kind === 'text' && reply.streaming);
    assert.ok(reply.text === header + rows.repeat(i), '第 ' + i + ' 批正文应完整');
  }
  store.publish([['a', { ...request, text: '', reasoning: thought, summary: thought }]]);
  const current = store.getSnapshot().a;
  assert.equal(current.reasoning, thought);
  assert.equal(current.summary, thought);
  assert.equal(current.text, header + rows.repeat(3));
});

test('实时思考在首个正文到达前可见，按节点隔离且换请求时清空', () => {
  const part = { requestId: 'r', nodeInvocationId: 'node', role: '审查', text: '' };
  const first = appendFragment({}, 'a', { ...part, reasoning: '检查' });
  const read = (fragments: typeof first, slotId = 'node') => processSegments({ entries: [], fragments, slotId });
  assert.equal(read(first).length, 1);
  assert.equal(read(first, 'other').length, 0);
  const second = appendFragment(first, 'a', { ...part, text: '通过' });
  const third = appendFragment(second, 'a', { ...part, reasoning: '测试' });
  const [group, segment] = read(third);
  assert.ok(group.kind === 'tools');
  assert.deepEqual(group.activities, [{ request: 'r', label: '思考', thought: '检查测试' }]);
  assert.ok(segment.kind === 'text');
  assert.equal(segment.text, '通过');
  const retry = appendFragment(third, 'a', { ...part, requestId: 'next', summary: '重新检查' });
  assert.equal(retry.a.reasoning, undefined);
  assert.equal(retry.a.text, '');
});

test('连续思考与工具按请求顺序合并，落盘的请求不会再追加实时副本', () => {
  const entries = ['a', 'b', 'c'].map(id => ({
    id, type: 'business', time: '', nodeInvocationId: 'node',
    detail: {
      invocationId: 'one', instance: 'worker', agent: '作者',
      localThought: { reasoning: '思考' + id },
      reply: { text: id === 'c' ? '答复' : '' },
      tools: id === 'c' ? [] : [{ name: 'read_file', id, status: 'success' }],
    },
  }));
  const fragments = { one: { requestId: 'c', text: '答复', reasoning: '思考c' } };
  const live = processSegments({ entries: entries.slice(0, 2), fragments });
  const finished = processSegments({ entries, fragments });
  for (const segments of [live, finished]) {
    assert.equal(segments.length, 2);
    const [group, reply] = segments;
    assert.ok(group.kind === 'tools' && reply.kind === 'text');
    assert.equal(group.id, 'thought:a');
    assert.deepEqual(group.activities.map(item => 'tool' in item ? item.tool.id : 'thought' in item ? item.thought : item.message.id),
      ['思考a', 'a', '思考b', 'b', '思考c']);
    assert.equal(reply.text, '答复');
  }
});
