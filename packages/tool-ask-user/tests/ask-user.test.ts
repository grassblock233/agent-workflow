import assert from 'node:assert/strict';
import test from 'node:test';
import { Registry, batch, dispatch } from '@weave/tool';
import { askUser } from '@weave/tool-ask-user';

test('正式提问通过公开入口产生业务等待', async () => {
  const tools = new Registry([askUser()]);
  const request = batch(tools, [{
    id: 'question',
    name: 'ask_user',
    arguments: { questions: [{ type: 'text', question: '是否保留空标题？' }] },
  }], null);
  assert.equal(await dispatch(request, tools), 'waiting');
  const result = request.entries[0].result;
  assert.equal(result?.status === 'waiting' && result.wait.kind, 'interaction');
});

test('提问指导和工具说明跟随实际题数与选项上限', () => {
  for (const [questions, options] of [[5, 6], [2, 3]]) {
    const tool = askUser(questions, options);
    assert.match(tool.definition.description, new RegExp('至 ' + questions + ' 题'));
    assert.match(tool.definition.description, new RegExp('至 ' + options + ' 个'));
    assert.match(tool.guidance!.render(new Set(['ask_user'])), new RegExp('最多 ' + questions + ' 题'));
  }
});

test('超出题数或选项上限时提示纠正，不截断内容或生成等待', async () => {
  const tools = new Registry([askUser()]);
  const text = { type: 'text', question: '确认范围' };
  const choice = { type: 'single_select', question: '选哪项', options: Array(7).fill({ label: '选项' }) };
  for (const [questions, hint] of [[Array(6).fill(text), /最多 5 题.*分批/], [[text, choice], /第 2 题.*6 项/]] as const) {
    const request = batch(tools, [{ id: 'q', name: 'ask_user', arguments: { questions } }], null);
    assert.equal(await dispatch(request, tools), 'completed');
    const result = request.entries[0].result;
    assert.equal(result?.status, 'error');
    assert.equal(result.code, 'INVALID_ARGUMENTS');
    assert.match(result.modelContent, hint);
  }
});
