import test from 'node:test';
import assert from 'node:assert/strict';
import { environment, reply } from '../fixtures/business';
import { answer } from '../fixtures/model';
import type { Graph } from '@weave/workflow';
const material = '  审查正文 {"result":false}  ';
const question = '候选是否满足要求？';
const graph: Graph = {
  nodes: [
    { id: 'input', type: 'input', config: { value: material } },
    {
      id: 'j',
      type: 'agent',
      config: { mode: 'judge', inputs: [{ id: 'review', label: '审查' }], question },
    },
    {
      id: 'merge',
      type: 'merge',
      config: {
        inputs: [
          { id: 'pass', label: '是' },
          { id: 'fail', label: '否' },
        ],
      },
    },
    { id: 'out', type: 'end', config: { inputs: [{ id: 'text', label: '结果' }] } },
  ],
  edges: [
    { id: 'a', kind: 'data', from: ['input', 'value'], to: ['j', 'review'] },
    { id: 'y', kind: 'data', from: ['j', 'yes'], to: ['merge', 'pass'] },
    { id: 'n', kind: 'data', from: ['j', 'no'], to: ['merge', 'fail'] },
    { id: 'b', kind: 'data', from: ['merge', 'text'], to: ['out', 'text'] },
  ],
};
test('裁决请求失败保留现场，重启后手动继续一次', async (t) => {
  const { s, workspaceId, create, requests } = environment(t, [
    () => { throw Error('TIMEOUT'); },
    answer('{"result":true}'),
  ]);
  const workflowId = s.library.publish('workflows', { name: '裁决', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  assert.equal(s.snapshot(runId).status, 'paused');
  assert.deepEqual(s.snapshot(runId).pauseCodes, ['MODEL_REQUEST_FAILED']);
  assert.equal(s.load(runId).run.root.slots.j.reason, 'TIMEOUT');
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  const held = next.snapshot(runId);
  assert.equal(held.status, 'paused');
  assert.equal(requests.length, 1);
  next.control(runId, held.version, 'resume');
  await next.idle();
  assert.equal(next.snapshot(runId).status, 'completed');
  assert.equal(requests.length, 2);
});

test('暂停允许在途裁决落盘，下一次请求等到继续', async (t) => {
  let release!: () => void;
  let started!: () => void;
  const inFlight = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { s, workspaceId, requests } = environment(t, [
    async () => { started(); await gate; return answer('invalid'); },
    answer('{"result":true}'),
  ]);
  const workflowId = s.library.publish('workflows', { name: '裁决', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await inFlight;
  try {
    s.control(runId, s.snapshot(runId).version, 'pause');
    assert.equal(s.snapshot(runId).status, 'pausing');
  } finally {
    release();
  }
  await s.idle();
  assert.equal(requests.length, 1);
  assert.equal(s.snapshot(runId).status, 'paused');
  s.control(runId, s.snapshot(runId).version, 'resume');
  await s.idle();
  assert.equal(s.snapshot(runId).status, 'completed');
  assert.equal(requests.length, 2);
});

for (const result of [true, false])
  test('D01 无工具判断透传原文 ' + result, async (t) => {
    const { s, dir, requests } = environment(t, [answer(JSON.stringify({ result }))]);
    t.after(() => s.close());
    const { id } = s.projects.create({ path: dir, templateId: 'blank', name: '测试' });
    const copy = structuredClone(graph);
    const model = s.library.current('models', 'default').value;
    copy.nodes[1].config.model = s.library.publish('models', {
      ...model,
      name: '判断',
      jsonObject: result,
    }).id;
    const flow = s.projects.createWorkflow(id, { value: { name: '裁决', graph: copy } });
    const run = await s.startProject(id, { workflowId: flow.id });
    await s.idle();
    const snap = s.snapshot(run.runId);
    assert.equal(snap.status, 'completed', snap.reason);
    assert.deepEqual(snap.graph.slots.find((x) => x.node === 'merge')?.input, {
      [result ? 'pass' : 'fail']: material,
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].tools, undefined);
    assert.equal(requests[0].jsonObject, result ? true : undefined);
    assert.ok(JSON.stringify(requests[0].messages[0]).includes(question));
  });
for (const [i, body] of [
  '{"result":null}',
  'null',
  '{"result":true,"result":false}',
  '{"result":"true"}',
  '{"result":false,"x":1}',
  '~~~json {"result":true} ~~~',
  'incomplete',
].entries())
  test('D02 裁决只等待一次 ' + i, async (t) => {
    const first =
      body === 'incomplete'
        ? { ...answer('{"result":true}'), status: 'incomplete' as const, code: 'INCOMPLETE' }
        : answer(body);
    const { s, workspaceId, requests } = environment(t, [first, answer('invalid')]);
    t.after(() => s.close());
    const workflowId = s.library.publish('workflows', { name: '裁决', graph }).id;
    const { runId } = await s.start({ workspaceId, workflowId });
    await s.idle();
    const snap = s.snapshot(runId);
    assert.equal(snap.status, 'waiting', snap.reason);
    assert.equal(snap.interactions.length, 1);
    const q = snap.interactions[0];
    assert.equal(q.kind, 'judge_unresolved');
    reply(s, q, '否');
    await s.idle();
    assert.equal(s.snapshot(runId).status, 'completed');
    assert.equal(requests.length, i === 0 ? 1 : 2);
    assert.throws(() => reply(s, q, '是'));
  });
