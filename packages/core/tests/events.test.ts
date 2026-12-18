import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '@weave/dao';
import { Events, type Notice } from '../src/events';

function fixture(t: TestContext) {
  const db = new Database();
  const source = new Events(db);
  t.after(() => {
    source.close();
    db.close();
  });
  let expectedVersion = 0;
  const send = () =>
    db.save({
      id: 'r',
      expectedVersion: expectedVersion++,
      status: 'running',
      type: 'run.updated',
      ready: [],
      summary: {},
      snapshot: {},
    }).event;
  return { db, source, send };
}

test('事件源：监听接收持久与瞬时通知，取消订阅和关闭通知连接', (t) => {
  const { source, send } = fixture(t);
  const received: Notice[] = [];
  const closes: number[] = [];
  const unsubscribe = source.listen(
    'r',
    (event) => received.push(event),
    () => closes.push(1),
  );
  const first = send();
  source.publish(first);
  const second = send();
  source.publish(second);
  source.publish({ runId: 'r', type: 'stream.delta', payload: { invocationId: 'x' } });
  assert.deepEqual(
    received.map((event) => event.type),
    ['run.updated', 'run.updated', 'stream.delta'],
  );
  unsubscribe();
  const third = send();
  source.publish(third);
  assert.equal(received.length, 3);
  const closeAgain = () => {
    closes.push(2);
  };
  const secondUnsubscribe = source.listen('r', () => {}, closeAgain);
  source.close();
  assert.deepEqual(closes, [2]);
  secondUnsubscribe();
});

test('事件源：高水位与分页读取按序覆盖已提交事件', (t) => {
  const { source, send } = fixture(t);
  for (let i = 0; i < 5; i++) source.publish(send());
  assert.equal(source.highWater('r'), 5);
  assert.deepEqual(
    source.page('r', 0, 5, 2).map((event) => event.seq),
    [1, 2],
  );
  assert.deepEqual(
    source.page('r', 2, 5, 2).map((event) => event.seq),
    [3, 4],
  );
  assert.deepEqual(
    source.page('r', 0, 3, 10).map((event) => event.seq),
    [1, 2, 3],
  );
  assert.equal(source.highWater('missing'), 0);
  assert.deepEqual(source.page('missing', 0, 0, 10), []);
});

test('重复取消旧订阅不会移除同一运行的新订阅', (t) => {
  const { source, send } = fixture(t);
  const cancel = source.listen('r', () => {}, () => {});
  cancel();
  let received = 0;
  source.listen('r', () => received++, () => {});
  cancel();
  source.publish(send());
  assert.equal(received, 1);
});

test('关闭回调独立执行，重复关闭不再通知，关闭后不再广播', (t) => {
  const { source, send } = fixture(t);
  let closes = 0;
  let received = 0;
  const shared = () => closes++;
  source.listen('r', () => {}, () => { throw Error('CLOSE_FAILED'); });
  source.listen('r', () => received++, shared);
  source.listen('other', () => {}, shared);
  source.close();
  source.close();
  source.publish(send());
  assert.equal(closes, 2);
  assert.equal(received, 0);
});
