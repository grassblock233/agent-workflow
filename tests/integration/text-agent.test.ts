import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { environment } from '../fixtures/business';
import { answer, call, scripted } from '../fixtures/model';
import type { Graph } from '@weave/workflow';
const material = '  需求\n\n第一段\r\n 第二段\n';
async function run(t: TestContext, responses: Parameters<typeof scripted>, body = material) {
  const { s, dir, requests } = environment(t, responses);
  t.after(() => s.close());
  const graph: Graph = {
    nodes: [
      { id: 'i', type: 'input', config: { value: body } },
      {
        id: 'd',
        type: 'agent',
        config: {
          mode: 'normal',
          definition: { name: '设计', systemPrompt: '写设计方案。' },
          inputs: [
            { id: 'brief', label: '需求规格' },
            { id: 'feedback', label: '修订', default: '' },
          ],
        },
      },
      { id: 'out', type: 'end', config: { inputs: [{ id: 'design', label: '设计' }] } },
    ],
    edges: [
      { kind: 'data', id: 'a', from: ['i', 'value'], to: ['d', 'brief'] },
      { kind: 'data', id: 'b', from: ['d', 'text'], to: ['out', 'design'] },
    ],
  };
  const { id } = s.projects.create({ path: dir, templateId: 'blank', name: '测试' });
  const flow = s.projects.createWorkflow(id, { value: { name: '正文', graph } });
  const { runId } = await s.startProject(id, { workflowId: flow.id });
  await s.idle();
  const snap = s.snapshot(runId);
  return { s, runId, snap, requests, out: snap.graph.slots.find((s) => s.node === 'out')?.input };
}
test('E03 按声明顺序完整保留输入与终结消息的多段正文', async (t) => {
  const { snap, requests, out } = await run(t, [
    answer('过程', call('finish_task', { outputs: { bad: '拒绝' } })),
    answer('设计\n', { type: 'text', text: '\n  正文  ' }),
  ]);
  assert.equal(snap.status, 'completed', snap.reason);
  assert.deepEqual(out, { design: '设计\n\n  正文  ' });
  const task = requests[0].messages.at(-1)!.content[0];
  assert.ok(
    task.type === 'text' &&
      task.text.includes(material) &&
      task.text.indexOf('需求规格') < task.text.indexOf('修订'),
  );
});
for (const first of [answer('  '), answer('', call('finish_task'))])
  test('E04 无正文补写一次且不提供工具 ' + first.blocks[0].type, async (t) => {
    const { snap, requests, out } = await run(t, [first, answer('最终正文')]);
    assert.equal(snap.status, 'completed', snap.reason);
    assert.deepEqual(out, { design: '最终正文' });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].tools ?? [], []);
  });
test('E04 补写仍为空时失败', async (t) => {
  const { s, runId, snap, requests } = await run(t, [answer('', call('finish_task')), answer('\n'), answer('完成')]);
  assert.equal(snap.status, 'paused');
  assert.match(String(snap.failures?.[0].code), /FINAL_TEXT_MISSING/);
  assert.equal(requests.length, 2);
  const preview = await s.recovery(runId);
  assert.deepEqual(preview.failures[0].actions, ['retry-node']);
  await s.legacyCommand({ method: 'POST', name: 'runs', id: runId, verb: 'retry',
    command: 'POST runs/retry', target: runId, key: 'agent-step',
    body: { expectedVersion: preview.version, mode: 'retry-node', failureId: preview.failures[0].failureId } });
  await s.idle();
  const done = s.snapshot(runId);
  assert.equal(done.status, 'completed', done.reason);
  assert.equal(done.failures?.[0].status, 'resolved');
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].tools ?? [], []);
  assert.match(JSON.stringify(requests[2].messages), /finish_task/);
  assert.deepEqual(done.output, { design: '完成' });
});
test('E04 任务超过输入容量时不发起模型调用', async (t) => {
  const { snap, requests } = await run(t, [], '正文'.repeat(300000));
  assert.equal(snap.status, 'paused');
  assert.match(String(snap.failures?.[0].code), /INPUT_CONTEXT_EXCEEDED/);
  assert.equal(requests.length, 0);
});

test('同名子节点按完整路径分别预检和加载手动技能', async (t) => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { s, dir, requests } = environment(t, [answer('甲'), answer('乙')]);
  t.after(() => s.close());
  const root = join(dir, '.agents', 'skills', 'release-check');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'SKILL.md'),
    `---
name: release-check
description: 发布前检查
user-invocable: true
disable-model-invocation: true
---

发布检查专用指令。
`,
  );
  const { id } = s.projects.create({ path: dir, templateId: 'blank', name: '测试' });
  const skill = { id: 'release-check', source: 'project-agents' };
  const child: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [] } },
      {
        id: 'writer',
        type: 'agent',
        config: {
          mode: 'normal',
          inputs: [],
          definition: {
            name: '编写',
            systemPrompt: '编写报告。',
            skills: [{ ...skill, mode: 'manual', required: true }],
          },
        },
      },
      { id: 'o', type: 'end', config: { inputs: [{ id: 'text', label: '结果' }] } },
    ],
    edges: [{ id: 'r', kind: 'data', from: ['writer', 'text'], to: ['o', 'text'] }],
  };
  const ids = ['left', 'right'];
  const graph: Graph = {
    nodes: [
      ...ids.map((id) => ({
        id,
        type: 'module' as const,
        config: { kind: 'composite', graph: structuredClone(child) },
      })),
      { id: 'out', type: 'end', config: { inputs: ids.map((id) => ({ id, label: id })) } },
    ],
    edges: ids.map((id) => ({ id, kind: 'data', from: [id, 'text'], to: ['out', id] })),
  };
  const workflowId = s.projects.createWorkflow(id, { value: { name: '两份报告', graph } }).id;
  const skillSelections = ids.map((key) => ({ ...skill, nodeId: key + '/writer' }));
  const preflight = await s.preflightRunCapabilities(id, workflowId, skillSelections.slice(0, 1));
  assert.deepEqual(
    preflight.issues.map((i) => i.nodeId),
    ['right/writer'],
  );
  await assert.rejects(
    s.startProject(id, { workflowId, skillSelections: skillSelections.slice(0, 1) }),
    /SKILL_SELECTION_REQUIRED/,
  );
  const { runId } = await s.startProject(id, { workflowId, skillSelections });
  await s.idle();
  const snap = s.snapshot(runId);
  assert.equal(snap.status, 'completed', snap.reason);
  assert.equal(requests.length, 2);
  for (const req of requests) assert.match(JSON.stringify(req.messages), /发布检查专用指令/);
});
