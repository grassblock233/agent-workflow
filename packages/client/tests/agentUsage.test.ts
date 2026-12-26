import test from 'node:test';
import assert from 'node:assert/strict';
import { agentUsage } from '../src/run/AgentUsage';

test('只汇总模型请求，保留未知用量，区分同名实例', () => {
  const row = (type: string, instance: string, usage?: object) => ({
    id: type + instance, type, time: '', nodeInvocationId: 'slot', detail: { agent: 'A', instance, reply: { usage } },
  });
  assert.deepEqual(agentUsage([row('invocation', '1'), row('business', '1', { input: 4, output: 2 }),
    row('summary', '1', { input: 1 }), row('business', '2')]), [
    { name: 'A', calls: 2, input: 5, output: 2, missing: 1 },
    { name: 'A', calls: 1, input: 0, output: 0, missing: 1 },
  ]);
});
