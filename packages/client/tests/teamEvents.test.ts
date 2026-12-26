import test from 'node:test';
import assert from 'node:assert/strict';
import type { TeamBoardView } from '@weave/contracts';
import { teamEvents, requestEvents } from '../src/projects/TeamTimeline';

test('并行任务按时间穿插，未结束的成员没有虚构结束事件', () => {
  const board = { teams: [{ id: 't', members: [], tasks: [], assignments: [
    { member: 'a', started: 20 }, { member: 'b', started: 10, ended: 30, blocked: '缺少输入' },
  ] }] } as unknown as TeamBoardView;
  assert.deepEqual(teamEvents([board]).map(e => [e.time, e.member, e.state]), [
    [10, 'b', '开始'], [20, 'a', '开始'], [30, 'b', '阻塞'],
  ]);
  assert.deepEqual(teamEvents(), []);
  const row = { id: 'r', type: 'business', nodeInvocationId: 'n', time: new Date(20).toISOString(), detail: {} };
  assert.equal(requestEvents([row]).length, 1);
  assert.equal(requestEvents([{ ...row, detail: { endedAt: new Date(45).toISOString() } }])[1].duration, 25);
});
