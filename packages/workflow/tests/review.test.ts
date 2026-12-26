import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflow, type Graph, type Handler, type Node, type Shape } from '@weave/workflow';

const graph: Graph = {
  nodes: [
    { id: 'start', type: 'start', config: { outputs: { design: 'String' } } },
    { id: 'lead', type: 'agent', config: { mode: 'supervisor' } },
    { id: 'review', type: 'agent', config: { stage: 'review' } },
    { id: 'gate', type: 'agent', config: { mode: 'judge', binary: true, passThrough: 'review' } },
    { id: 'end', type: 'end', config: { inputs: { result: 'String' } } },
  ],
  edges: [
    { kind: 'data', from: ['start', 'design'], to: ['lead', 'design'] },
    { kind: 'data', from: ['start', 'design'], to: ['review', 'design'] },
    { kind: 'data', from: ['lead', 'text'], to: ['review', 'candidate'] },
    { kind: 'data', from: ['review', 'text'], to: ['gate', 'review'] },
    {
      kind: 'feedback',
      from: 'gate',
      to: 'lead',
      when: false,
      map: { feedback: 'no' },
      limit: 0,
      reviewConfirmation: {},
    },
    { kind: 'data', from: ['gate', 'yes'], to: ['end', 'result'], when: true },
  ],
};
const shapes: Record<string, Shape> = {
  lead: { inputs: { design: 'String', feedback: 'String?' }, outputs: { text: 'String' } },
  review: { inputs: { design: 'String', candidate: 'String' }, outputs: { text: 'String' } },
  gate: { inputs: { review: 'String' }, outputs: { result: 'Boolean', yes: 'String?', no: 'String?' } },
};
const handlers = (node: Node): Handler => ({
  version: 1,
  ports: () => shapes[node.id],
  execute: () => ({
    status: 'completed',
    output: node.id === 'gate' ? { result: false, no: '报告' } : { text: '报告' },
  }),
});
test('复审保留候选，重启后额度许可只恢复一次', async () => {
  const engine = createWorkflow({ handlers });
  const run = engine.restore(structuredClone(await engine.start(graph, { design: '原设计' })));
  const frame = run.root;
  const { lead, review, gate } = frame.slots;
  assert.equal(gate.reason, 'review_confirmation');
  gate.reviewResume = { action: 'recheck', node: 'review' };
  engine.wake(run, gate.waits![0]);
  await engine.pump(run);
  assert.equal(frame.slots.lead.id, lead.id);
  assert.notEqual(frame.slots.review.id, review.id);
  assert.equal(frame.feedbackCounts, undefined);
  const second = frame.slots.gate;
  second.reviewResume = { action: 'revise', feedback: '已确认' };
  engine.wake(run, second.waits![0]);
  await engine.pump(run);
  assert.equal(second.reason, 'feedback_limit');
  assert.equal(frame.history.length, 2);
  const restored = engine.restore(structuredClone(run));
  assert.equal(engine.wake(restored, second.id), true);
  assert.equal(engine.wake(restored, second.id), false);
  await engine.pump(restored);
  assert.equal(restored.root.feedbackCounts?.gate, 1);
  assert.deepEqual(restored.root.slots.lead.input, { design: '原设计', feedback: '已确认' });
  assert.equal(restored.root.history.at(-1)?.output?.no, '报告');
  const last = restored.root.slots.gate;
  last.reviewResume = { action: 'accept_current', text: '未受审' };
  engine.wake(restored, last.waits![0]);
  await engine.pump(restored);
  assert.deepEqual(restored.root.output, { result: '未受审' });
});
test('拒绝审查绑定缺失', () => {
  const invalid = structuredClone(graph);
  invalid.nodes[2].config = {};
  assert.throws(
    () => createWorkflow({ handlers }).create(invalid, { design: '原设计' }),
    /INVALID_REVIEW_BINDING/,
  );
});
