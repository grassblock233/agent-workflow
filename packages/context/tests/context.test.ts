import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accept, budget, estimate, inject, memory, prepare, task, verify } from '@weave/context';
import { createClient, deepseek, DEFAULT_MODEL_WINDOW, DEFAULT_MAX_OUTPUT, message, sourceOf, type Message } from '@weave/llm-api';
const model = deepseek('fake', 128000, 8000);
test('业务输入基准按净差量计算，估值异常回退完整估算', () => {
  assert.deepEqual(budget(model, 8000), { window: 115200, input: 101440 });
  const base = { requestId: 'a', source: sourceOf(model), input: 6000, local: 8000 };
  const messages = [message('A'.repeat(1952))];
  assert.equal(estimate(model, messages, [], 8000, {}, base).basis, 'local-full');
  for (const input of [91295, 91296]) {
    const value = estimate(model, messages, [], 8000, {}, { ...base, input, local: 500 });
    assert.equal(value.pressure >= 0.9, input === 91296);
  }
  assert.throws(() => budget(model, 8000, { contextWindowLimit: 8000 }));
});
test('相同数量错误 ID 仍禁止切分', () => {
  const messages: Message[] = [
    {
      role: 'assistant',
      content: ['A', 'B'].map((id) => ({ type: 'tool-call', name: 'read', id, arguments: {} })),
    },
    {
      role: 'tool',
      content: ['A', 'A'].map((callId) => ({
        type: 'tool-result',
        callId,
        status: 'success',
        content: 'x',
      })),
    },
  ];
  assert.throws(() => verify(messages), /MISMATCHED/);
});
test('摘要只替换完整前文，注入在业务完成后只消费一次', async () => {
  const m = memory('系统', ['环境']);
  task(m, '先检查笔记');
  for (let i = 0; i < 6; i++) m.groups.push({ id: String(i), messages: [message('正文'.repeat(500))] });
  task(m, '再检查标题');
  inject(m, { id: 'event', source: 'exit', text: '退出' });
  const old = structuredClone(m);
  const client = createClient(model, {
    transport: async (body) => {
      assert.equal(body.tools, undefined);
      assert.doesNotMatch(JSON.stringify(body), /退出/);
      return { choices: [{ message: { content: '压缩' }, finish_reason: 'stop' }] };
    },
  });
  const req = await prepare(m, client, {
    tools: [],
    output: 8000,
    policy: { triggerRatio: 0.01, recentContextRatio: 0.001 },
  });
  assert.equal(m.version, 2);
  assert.equal(m.groups.length, 3);
  assert.equal(req.compression?.messageCount, 5);
  assert.equal(old.groups.length, 6);
  assert.equal(m.pending.length, 1);
  assert.equal(JSON.stringify(req.messages).split('再检查标题').length, 2);
  accept(m, req, model, 'next', {
    status: 'completed',
    text: '完成',
    blocks: [{ type: 'text', text: '完成' }],
  });
  inject(m, { id: 'event', source: 'exit', text: '退出' });
  assert.equal(m.pending.length, 0);
});
test('总结中断不替换，强制压缩不可降级，取消不提交', async () => {
  const m = memory('a');
  m.groups.push({ id: 'old', messages: [message('x'.repeat(10000))] });
  const client = createClient(model, {
    transport: async () => ({ choices: [{ message: { content: '半截' }, finish_reason: 'length' }] }),
  });
  await assert.rejects(prepare(m, client, { tools: [], output: 8000, force: true }), /CONTEXT_CAPACITY/);
  assert.equal(m.version, 1);
  assert.equal(m.groups[0].id, 'old');
});

test('单步超窗按材料分片，整步提交，分片失败时保留原始配对', async () => {
  const m = memory('系统');
  m.groups.push({ id: 'large', messages: [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'A', name: 'read', arguments: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', callId: 'A', status: 'success', content: '😀'.repeat(500000) + '末尾' }] },
  ] });
  const old = structuredClone(m);
  const client = createClient(model, { transport: async () => { throw Error('unexpected'); } });
  const seen: string[] = [];
  let interrupt = true;
  const run = () => prepare(m, client, { tools: [], output: 8000, summary: async (request, trace) => {
    assert.deepEqual(trace.range, ['large']);
    const block = request.messages.at(-1)!.content[0];
    assert.ok(block.type === 'text');
    if (trace.segment && interrupt) throw Error('STOP');
    seen.push(block.text);
    return { status: 'completed', blocks: [], text: '前段摘要' };
  } });
  await assert.rejects(run(), /STOP/);
  assert.deepEqual(m, old);
  interrupt = false;
  seen.length = 0;
  const result = await run();
  assert.ok(seen.length > 1);
  assert.match(seen.at(-1)!, /前段摘要.*末尾/s);
  assert.equal(seen.join('').split('😀').length - 1, 500000);
  assert.deepEqual(result.compression?.covered, ['large']);
  assert.equal(m.groups.length, 1);
});

test('默认 Flash 预留完整输出后仍可使用约 50 万 Token 输入', () => {
  const flash = deepseek('deepseek-flash', DEFAULT_MODEL_WINDOW, DEFAULT_MAX_OUTPUT);
  assert.equal(flash.maxOutput, 393_216);
  assert.equal(flash.window, 1_048_576);
  assert.deepEqual(budget(flash, flash.maxOutput), { window: 943_718, input: 503_316 });
});
