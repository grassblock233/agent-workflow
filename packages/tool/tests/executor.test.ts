import test from 'node:test';
import assert from 'node:assert/strict';
import {
  batch,
  Registry,
  define,
  ok,
  fail,
  dispatch,
  schema,
  choose,
  interaction,
  submit,
  consume,
  invalidate,
  ask,
  validateQuestions,
  type Batch,
} from '@weave/tool';
const call = (name: string, i: number) => ({ id: String(i), name, arguments: {} });
const empty = schema({});
test('授权执行一次，回答和子调用只结算，预算按原顺序分配', async () => {
  const seen: string[] = [];
  const registry = new Registry([
    define(
      'read',
      '',
      empty,
      (_, ctx) => {
        seen.push(ctx.callId);
        return ok(null, '🍎'.repeat(10));
      },
      {
        concurrency: 'parallel',
        presenter: { version: '1', measure: () => 1, render: (_, n) => '🍎'.repeat(n - 1) + '…' },
      },
    ),
    define('question', '', empty, () => {
      seen.push('q');
      return ask(choose('business', '保留？', ['是', '否']));
    }),
    define('child', '', empty, () => {
      seen.push('c');
      return { status: 'waiting', wait: { kind: 'childInvocation', id: 'kid', next: 'settle' } };
    }),
    define(
      'write',
      '',
      empty,
      () => {
        seen.push('w');
        return ok(null, 'ok');
      },
      { policy: 'ask' },
    ),
  ]);
  assert.throws(() => registry.bind(['missing']));
  const b = batch(registry, ['read', 'read', 'question', 'child', 'write'].map(call), 18);
  assert.equal(await dispatch(b, registry), 'waiting');
  const resumed = structuredClone(b);
  for (const item of resumed.entries.slice(0, 3)) assert.ok((item.durationMs ?? -1) >= 0);
  const elapsed = resumed.entries[0].durationMs;
  const settle = () => ok('yes', '是');
  assert.equal(await dispatch(resumed, registry, { settle }), 'waiting');
  assert.equal(resumed.entries[0].durationMs, elapsed);
  assert.equal(await dispatch(resumed, registry, { settle }), 'waiting');
  for (let i = 0; i < 2; i++)
    assert.equal(await dispatch(resumed, registry, { settle: () => ({ approved: true }) }), 'completed');
  assert.deepEqual(seen, ['0', '1', 'q', 'c', 'w']);
  assert.deepEqual(
    resumed.entries.map((e) => Array.from(e.modelContent!).length),
    [10, 4, 1, 1, 2],
  );
});
test('写入意图后崩溃、抛错均不重放，核对后才派发余项', async () => {
  let count = 0,
    log: Batch | undefined;
  const r = new Registry([
    define('write', '', empty, (_, ctx) => {
      ctx.intent({ file: 'A' });
      count++;
      throw Error();
    }),
    define('read', '', empty, () => ok(++count)),
  ]);
  const b = batch(r, ['write', 'read'].map(call));
  assert.equal(
    await dispatch(b, r, {
      save: () => {
        log ??= structuredClone(b);
      },
    }),
    'waiting',
  );
  assert.equal(await dispatch(log!, r), 'waiting');
  assert.equal(count, 1);
  assert.equal(await dispatch(log!, r, { settle: () => fail('PARTIAL') }), 'completed');
  assert.equal(count, 2);
  assert.throws(() => batch(r, [call('a', 1), call('b', 1)]));
});
test('撤权、并行异常、暂停和取消均保留逐项事实', async () => {
  let n = 0;
  const r = new Registry([
    define('write', '', empty, () => ok(++n), { policy: 'ask' }),
    define(
      'bad',
      '',
      empty,
      () => {
        throw Error();
      },
      { concurrency: 'parallel' },
    ),
    define('good', '', empty, () => ok(++n), { concurrency: 'parallel' }),
  ]);
  const b = batch(r, ['bad', 'good', 'write'].map(call));
  assert.equal(await dispatch(b, r, { paused: () => true }), 'paused');
  assert.equal(await dispatch(b, r), 'waiting');
  assert.equal(
    await dispatch(b, r, { settle: () => ({ approved: true }), policy: () => 'deny' }),
    'completed',
  );
  assert.deepEqual(
    b.entries.map((e) => e.result?.status),
    ['error', 'success', 'error'],
  );
  assert.equal(
    await dispatch(batch(r, [call('good', 0)]), r, { signal: AbortSignal.abort() }),
    'cancelled',
  );
  assert.equal(n, 1);
});
test('草稿不消费，正式答案只写一次，旧版本不能唤醒', () => {
  const p = choose('approval', '允许？', ['允许', '拒绝']);
  const item = interaction('tool', p);
  const q = item.questions[0];
  const data = { [q.id]: { selected: [q.options[0].id] } };
  submit(item, 1, data, true);
  assert.throws(() => consume(item));
  assert.throws(() => submit(item, 2, {}));
  submit(item, 2, data);
  const old = structuredClone(item);
  invalidate(old);
  assert.throws(() => consume(old));
  assert.throws(() => submit(item, 3, data, true));
  assert.deepEqual(consume(item), [['允许']]);
  assert.throws(() => consume(item));
  assert.throws(() => validateQuestions(Array(6).fill(p.questions[0])));
  assert.throws(() =>
    validateQuestions([{ ...p.questions[0], options: Array(2).fill({ label: 'a', recommended: true }) }]),
  );
});
