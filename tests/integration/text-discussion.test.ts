import test from 'node:test';
import assert from 'node:assert/strict';
import {
  environment,
  selection,
  startDebate,
  startAnalysis,
  secondSelection,
  closeTopic,
  reply,
  clarify,
} from '../fixtures/business';
import { answer, call, scripted } from '../fixtures/model';
import type { Request } from '@weave/llm-api';
import type { Graph } from '@weave/workflow';

function assertFileTools(request: Request) {
  const names = request.tools?.map(tool => tool.name);
  for (const name of ['glob', 'grep', 'read_file']) assert.ok(names?.includes(name));
}

const requirement = '  需求\n\n删除前允许取消。\n',
  design = '采用确认对话框。\n\n取消保留笔记。\n';
const finish = () => call('finish_discussion', { summary: '确认删除行为' });
for (const ask of [false, true])
  test('E01 E03 模板群聊直接交设计，保留两份正文，澄清=' + ask, async (t) => {
    const { s, dir, requests } = environment(t, [
      ...(ask
        ? [
            answer('', clarify(false, ['是否允许取消？'])),
            answer('', call('ask_user', { questions: [{ question: '是否允许取消？', type: 'text' }] })),
          ]
        : []),
      startAnalysis(),
      answer('需要确认'),
      answer('', secondSelection()),
      answer('覆盖取消行为'),
      answer('', closeTopic(), finish()),
      answer(requirement),
      answer(design),
    ]);
    t.after(() => s.close());
    const project = s.projects.create({ name: '需求', templateId: 'requirement-analysis', path: dir });
    const flow = project.workflows[0];
    flow.value.graph.nodes[0].config.value = '删除笔记';
    s.projects.updateWorkflow(project.id, flow.id, { value: flow.value, expectedVersion: flow.version });
    const { runId } = await s.startProject(project.id, { workflowId: flow.id });
    await s.idle();
    if (ask) {
      const view = s.snapshot(runId);
      assert.equal(view.status, 'waiting', view.reason);
      reply(s, view.interactions[0], '可以取消');
      await s.idle();
    }
    const view = s.snapshot(runId);
    assert.equal(view.status, 'completed', view.reason);
    assert.deepEqual(view.graph.slots.find((n) => n.node === 'out')?.input, { requirement, design });
    assert.equal(requests.length, ask ? 9 : 7);
    requests.slice(0, -1).forEach(assertFileTools);
    assert.match(JSON.stringify(requests.at(-1)?.messages), /删除前允许取消/);
    assert.match(JSON.stringify(requests.at(-1)?.messages), /将输入的需求规格转化为可供开发和测试直接使用的设计规格/);
    assert.doesNotMatch(JSON.stringify(requests), /submit_section|finalize_requirement_spec/);
  });

function discussion(text: string, review = false) {
  return [
    review ? startDebate() : startAnalysis(),
    answer('先确认'),
    answer('', secondSelection()),
    answer('关注取消'),
    answer('', closeTopic(), finish()),
    answer(text),
  ];
}
test('D07 需求审查团退回后只放行修订稿，设计只调用一次', async (t) => {
  const { s, dir, requests } = environment(t, [
    ...discussion('首版'),
    ...discussion('补充取消行为', true),
    answer('{"result":false}'),
    ...discussion(requirement),
    ...discussion('通过', true),
    answer('{"result":true}'),
    answer(design),
  ]);
  t.after(() => s.close());
  const project = s.projects.create({ name: '可选审查', templateId: 'requirement-analysis', path: dir });
  const flow = project.workflows[0];
  flow.value.graph.nodes[0].config.value = '删除笔记';
  const graph = flow.value.graph.nodes[1].config.graph as Graph;
  graph.nodes.push(
    {
      id: 'review',
      type: 'module',
      config: { kind: 'atomic', name: 'review-panel', host: 'requirements-reviewer' },
    },
    {
      id: 'judge',
      type: 'agent',
      config: { mode: 'judge', inputs: [{ id: 'opinion', label: '意见' }], question: '是否通过？' },
    },
  );
  graph.edges.push(
    { id: 'read', kind: 'data', from: ['chat', 'text'], to: ['review', 'material'] },
    { id: 'decide', kind: 'data', from: ['review', 'text'], to: ['judge', 'opinion'] },
    ...([
      { id: 'back', kind: 'feedback', from: ['judge', 'no'], to: ['chat', 'feedback'] },
      ...['designer', 'out'].map((to) => ({
        kind: 'control',
        id: 'allow-' + to,
        from: 'judge',
        branch: 'yes',
        to,
      })),
    ] as unknown as Graph['edges']),
  );
  s.projects.updateWorkflow(project.id, flow.id, { value: flow.value, expectedVersion: flow.version });
  const { runId } = await s.startProject(project.id, { workflowId: flow.id });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.graph.slots.find((n) => n.node === 'out')?.input, { requirement, design });
  assert.equal(requests.length, 27);
  // Both review rounds include the chair and two temporary participants.
  requests.slice(6, 12).forEach(assertFileTools);
  requests.slice(19, 25).forEach(assertFileTools);
  assert.match(JSON.stringify(requests[13].messages), /补充取消行为/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)?.messages), /首版/);
});
test('E02 末轮分歧重启后沿用唯一裁决', async (t) => {
  const { s, dir, create } = environment(t, [
    startAnalysis(),
    answer('确认'),
    answer('', secondSelection()),
    answer('撤销'),
    answer(
      '',
      call('finish_topic', {
        topic: 'T1',
        converged: false,
        conclusion: '确认增加一次操作，撤销需要保留数据',
        options: ['确认', '撤销'],
      }),
    ),
    answer('', closeTopic(), finish()),
    answer(requirement),
    answer(design),
  ]);
  const project = s.projects.create({ name: '分歧', templateId: 'requirement-analysis', path: dir });
  const flow = project.workflows[0];
  flow.value.graph.nodes[0].config.value = '删除笔记';
  const graph = flow.value.graph.nodes[1].config.graph as Graph;
  graph.nodes.find((n) => n.id === 'chat')!.config.rounds = 2;
  s.projects.updateWorkflow(project.id, flow.id, { value: flow.value, expectedVersion: flow.version });
  const { runId } = await s.startProject(project.id, { workflowId: flow.id });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'waiting', view.reason);
  const q = view.interactions[0];
  assert.equal(q.kind, 'arbitration');
  await s.close();
  const resumed = create();
  t.after(() => resumed.close());
  await resumed.idle();
  reply(resumed, q, '确认');
  await resumed.idle();
  assert.equal(resumed.snapshot(runId).status, 'completed', resumed.snapshot(runId).reason);
  assert.equal(resumed.snapshot(runId).interactions.length, 1);
  assert.throws(() => reply(resumed, q, '撤销'));
});

test('E05 同一角色可分别主持和参与，按位置跟随模板或覆盖模型，失效覆盖在启动前拒绝', async (t) => {
  const seen: string[] = [];
  const transport = scripted(
    answer(
      '',
      clarify(),
      call('create_topic', { title: '标题' }),
      call('create_participant', { template: 'speaker' }, 'p1'),
      call('create_participant', { role: '测试' }, 'p2'),
      selection(),
    ),
    answer('需要确认'),
    answer('', secondSelection()),
    answer('覆盖取消行为'),
    answer('', closeTopic(), finish()),
    answer(requirement),
    answer(design),
  );
  const { s, workspaceId } = environment(t, [], {
    client: (m) => ({
      ...transport.client,
      model: m,
      stream: async (request) => {
        seen.push(m.id);
        return transport.client.stream(request);
      },
    }),
  });
  t.after(() => s.close());
  const base = s.library.current('models', 'default').value;
  for (const id of ['host', 'participant', 'design'])
    s.library.publish('models', { ...base, id, name: id }, id);
  s.library.publish('agent-templates', { name: '主持角色', systemPrompt: '主持', model: 'host', context: { contextWindowLimit: 9000 } }, 'speaker');
  const graph = structuredClone(s.library.current('workflows', 'requirement-analysis').value.graph);
  graph.nodes[0].config.value = '需求';
  const inner = graph.nodes[1].config.graph as Graph;
  const chat = inner.nodes.find((n) => n.id === 'chat')!.config;
  Object.assign(chat, {
    host: 'speaker',
    followRole: true,
    participants: ['speaker'],
    participantModels: { speaker: 'missing' },
  });
  inner.nodes.find((n) => n.id === 'designer')!.config.model = 'design';
  assert.throws(() => s.validate(graph), /missing|MODEL|RESOURCE/);
  assert.equal(seen.length, 0);
  chat.participantModels = { speaker: 'participant' };
  const workflowId = s.library.publish('workflows', { name: '模型覆盖', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(seen, ['host', 'participant', 'host', base.id, 'host', 'host', 'design']);
});

test('群聊主持人超窗后压缩历史，重试的业务请求记录生效的压缩', async t => {
  const { s, workspaceId } = environment(t, [
    startAnalysis(),
    answer('明确取消按钮的行为。'.repeat(500)),
    { status: 'failed', code: 'CONTEXT_LENGTH_EXCEEDED', text: '', blocks: [] },
    answer('已建立议程，第一位成员确认取消行为。'),
    answer('', secondSelection()),
    answer('取消时保留笔记'),
    answer('', closeTopic(), finish()),
    answer(requirement),
    answer(design),
  ]);
  t.after(() => s.close());
  const graph = structuredClone(s.library.current('workflows', 'requirement-analysis').value.graph);
  graph.nodes[0].config.value = '删除笔记';
  const workflowId = s.library.publish('workflows', { name: '压缩群聊', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  const rows = s.trace(runId).entries;
  const compressed = rows.filter(row => row.type === 'business' && (row.detail as { compression?: unknown }).compression);
  assert.equal(compressed.length, 1);
  const { compression, instance } = compressed[0].detail as {
    compression: { before: number; after: number; messageCount: number }; instance: string;
  };
  assert.ok(compression.before > compression.after);
  assert.equal(compression.messageCount, 2);
  assert.ok(rows.some(row => row.type === 'summary' && (row.detail as { instance: string }).instance === instance));
});

test('群聊首条任务超出可用预算时主持人等待用户调整输出额度', async t => {
  const { s, workspaceId, requests } = environment(t, []);
  t.after(() => s.close());
  const graph = structuredClone(s.library.current('workflows', 'group-chat').value.graph);
  graph.nodes[0].config.value = '主题'.repeat(250000);
  const workflowId = s.library.publish('workflows', { name: '超限群聊', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'waiting', view.reason);
  assert.equal(view.interactions[0].kind, 'model_interrupted');
  assert.equal(requests.length, 0);
});
