import test from 'node:test';
import assert from 'node:assert/strict';
import type { Graph } from '@weave/core/public';
import { environment } from '../fixtures/business';
import { answer } from '../fixtures/model';

const graph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
    {
      id: 'a',
      type: 'agent',
      config: { mode:'normal',inputs:[{id:'task',label:'任务'}], definition: { name: '冻结验证', systemPrompt: '测试', tools: [] } },
    },
    { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
  ],
  edges: [
    { id: 'e18', kind: 'data', from: ['in', 'task'], to: ['a', 'task'] },
    { id: 'e19', kind: 'data', from: ['a', 'text'], to: ['out', 'text'] },
  ],
};

test('冻结新外部写请求后，已开始运行仍可提交内部检查点并完成', async (t) => {
  let release!: () => void;
  let began!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const started = new Promise<void>((resolve) => (began = resolve));
  const { s, workspaceId } = environment(t, [
    async () => {
      began();
      await gate;
      return answer('完成');
    },
  ]);
  t.after(() => s.close().catch(() => undefined));
  const flow = s.library.publish('workflows', { name: '冻结验证', graph });
  const run = await s.start({ workspaceId, workflowId: flow.id });
  await started;
  assert.equal(s.snapshot(run.runId).status, 'running');

  s.freezeExternalWrites(true);
  assert.equal(s.externalWritesAccepted(), false);
  const frozenSummary = s.quitSummary();
  assert.equal(frozenSummary.activeRuns, 1);
  assert.equal(frozenSummary.runs[0]?.status, 'running');

  release();
  await s.idle();
  const completed = s.snapshot(run.runId);
  assert.equal(completed.status, 'completed', completed.reason);
  assert.equal(s.quitSummary().activeRuns, 0);

  s.freezeExternalWrites(false);
  assert.equal(s.externalWritesAccepted(), true);
});
