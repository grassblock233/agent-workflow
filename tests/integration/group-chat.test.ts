import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Service } from '@weave/core';
import type { Graph, Values } from '@weave/core/public';
import type { GroupChatConclusion, GroupChatRecord } from '@weave/workflow-modules/group-chat';
import { environment, reply } from '../fixtures/business';
import { answer, call } from '../fixtures/model';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));

function chatGraph(config: Values = {}): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { goal: 'String', material: 'JSON?' } } },
      { id: 'chat', type: 'module', config: { name: 'group-chat', ...config } },
      { id: 'result', type: 'end', config: { inputs: { record: 'JSON', conclusion: 'JSON' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'goal'], to: ['chat', 'goal'] },
      { kind: 'data', from: ['chat', 'record'], to: ['result', 'record'] },
      { kind: 'data', from: ['chat', 'conclusion'], to: ['result', 'conclusion'] },
    ],
  };
}
async function startChat(
  s: Service,
  workspaceId: string,
  config: Values,
  inputs: Values = { goal: '讨论标题保存' },
) {
  const workflowId = s.library.publish('workflows', { name: '群聊测试', graph: chatGraph(config) }).id;
  return await s.start({ workspaceId, workflowId, inputs });
}
const requestText = (messages: unknown) => JSON.stringify(messages);

test('群聊预置议题：host 规则达轮次上限请求用户裁决，回答后交付记录与结论', async (t) => {
  const { s, workspaceId, requests } = environment(
    t,
    [
      answer(
        '',
        call('create_participant', { role: '产品' }),
        call('select_speaker', { topic: 'T1', member: 'P1', question: '全空格标题如何处理？' }),
      ),
      answer('拒绝保存'),
      answer(
        '',
        call('finish_topic', {
          topic: 'T1',
          converged: false,
          conclusion: '全空格标题是否拒绝保存？',
          options: ['拒绝保存', '保存为未命名'],
        }),
      ),
      answer(
        '',
        call('finish_topic', { topic: 'T1', converged: true, conclusion: '拒绝保存' }),
        call('finish_discussion', { summary: '已核对' }),
      ),
      answer('完成'),
    ],
    { templates: TEMPLATES },
  );
  t.after(() => s.close());
  const run = await startChat(s, workspaceId, {
    rounds: 1,
    agenda: ['标题保存'],
    participants: ['analyst'],
    speechRule: 'host',
    arbitration: true,
  });
  await s.idle();
  const waiting = s.snapshot(run.id);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  const interaction = waiting.interactions[0];
  assert.equal(interaction.kind, 'arbitration');
  assert.equal(interaction.questions[0].question, '全空格标题是否拒绝保存？');
  assert.deepEqual(
    interaction.questions[0].options.map((option) => option.label),
    ['拒绝保存', '保存为未命名'],
  );
  assert.equal(requests.length, 3);
  assert.match(requestText(requests[0].messages), /标题保存/);
  assert.match(requestText(requests[0].messages), /发言规则为 host/);
  assert.deepEqual(
    waiting.discussion
      .filter((entry) => entry.type === 'discussion.topic')
      .map((entry) => (entry.detail as Values).text),
    ['标题保存'],
  );
  reply(s, interaction, '拒绝保存');
  await s.idle();
  const view = s.snapshot(run.id);
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(view.interactions.length, 1);
  const record = view.output!.record as GroupChatRecord;
  const conclusion = view.output!.conclusion as GroupChatConclusion;
  assert.equal(record.topics.length, 1);
  assert.equal(record.topics[0].id, 'T1');
  assert.equal(record.topics[0].title, '标题保存');
  assert.equal(record.topics[0].round, 1);
  assert.match(record.topics[0].conclusion, /^用户裁决 .*拒绝保存/);
  assert.equal(record.speeches.length, 1);
  assert.equal(record.speeches[0].member, 'P1');
  assert.equal(record.speeches[0].role, '产品');
  assert.equal(record.speeches[0].round, 1);
  assert.equal(record.speeches[0].text, '拒绝保存');
  assert.equal(record.decisions.length, 1);
  assert.equal(record.decisions[0].answerRef, interaction.id);
  assert.match(record.decisions[0].text, /全空格标题是否拒绝保存？ 拒绝保存/);
  assert.equal(conclusion.summary, '已核对');
  assert.deepEqual(conclusion.topics, [
    { id: 'T1', title: '标题保存', conclusion: record.topics[0].conclusion },
  ]);
  assert.deepEqual(conclusion.decisions, record.decisions);
  assert.equal(requests.length, 5);
});

test('群聊关闭末轮裁决时，主持人在轮次上限直接给出结论', async (t) => {
  const { s, workspaceId, requests } = environment(
    t,
    [
      answer(
        '',
        call('create_topic', { title: '发布节奏' }),
        call('create_participant', { role: '产品' }),
        call('select_speaker', { topic: 'T1', member: 'P1', question: '如何发布？' }),
      ),
      answer('先灰度'),
      answer(
        '',
        call('finish_topic', { topic: 'T1', converged: false, conclusion: '先灰度再全量' }),
        call('finish_discussion', { summary: '按主持人结论' }),
      ),
      answer('完成'),
    ],
    { templates: TEMPLATES },
  );
  t.after(() => s.close());
  const run = await startChat(s, workspaceId, { rounds: 1, arbitration: false });
  await s.idle();
  const view = s.snapshot(run.id);
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(view.interactions.length, 0);
  assert.match(requestText(requests[0].messages), /不要等待用户裁决/);
  const record = view.output!.record as GroupChatRecord;
  const conclusion = view.output!.conclusion as GroupChatConclusion;
  assert.deepEqual(record.topics, [{ id: 'T1', title: '发布节奏', round: 1, conclusion: '先灰度再全量' }]);
  assert.equal(record.speeches.length, 1);
  assert.equal(record.speeches[0].text, '先灰度');
  assert.equal(record.decisions.length, 0);
  assert.equal(conclusion.summary, '按主持人结论');
  assert.deepEqual(conclusion.topics, [{ id: 'T1', title: '发布节奏', conclusion: '先灰度再全量' }]);
  assert.equal(requests.length, 4);
});

test('群聊 round 规则：run_round 依次发言，轮次上限后直接总结；中途重启不重复发言和计轮', async (t) => {
  const { s, create, workspaceId, requests } = environment(
    t,
    [
      answer(
        '',
        call('create_participant', { role: '产品' }, 'product'),
        call('create_participant', { role: '测试' }, 'tester'),
        call('run_round', { topic: 'T1', question: '各自给出方案' }),
      ),
      answer('方案甲'),
      answer('方案乙'),
      answer('', call('run_round', { topic: 'T1', question: '补充意见' })),
      answer('补充甲'),
      answer('补充乙'),
      answer(
        '',
        call('finish_topic', { topic: 'T1', converged: true, conclusion: '采用方案甲' }),
        call('finish_discussion', { summary: '两轮讨论完成' }),
      ),
      answer('完成'),
    ],
    { templates: TEMPLATES },
  );
  let current = s;
  t.after(() => current.close());
  const save = s.db.save.bind(s.db);
  let stop = false;
  s.db.save = (change) => {
    if (stop) throw Error('SIMULATED_RESTART');
    const result = save(change);
    if (change.type === 'discussion.round.progress') stop = true;
    return result;
  };
  const run = await startChat(s, workspaceId, {
    rounds: 2,
    agenda: ['方案选择'],
    speechRule: 'round',
    arbitration: false,
    participants: ['analyst', 'designer'],
  });
  await s.idle();
  assert.ok(stop, '应在第一轮首位成员发言后中断');
  assert.equal(requests.length, 2);
  assert.equal(s.load(run.id).run.status, 'running');
  await s.close();
  current = create();
  current.recover();
  await current.idle();
  const view = current.snapshot(run.id);
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(requests.length, 8);
  assert.match(requestText(requests[0].messages), /发言规则为 round/);
  const record = view.output!.record as GroupChatRecord;
  assert.deepEqual(
    record.speeches.map((speech) => [speech.member, speech.role, speech.round, speech.text]),
    [
      ['P1', '产品', 1, '方案甲'],
      ['P2', '测试', 1, '方案乙'],
      ['P1', '产品', 2, '补充甲'],
      ['P2', '测试', 2, '补充乙'],
    ],
  );
  assert.deepEqual(record.topics, [{ id: 'T1', title: '方案选择', round: 2, conclusion: '采用方案甲' }]);
  assert.equal(record.decisions.length, 0);
  assert.equal((view.output!.conclusion as GroupChatConclusion).summary, '两轮讨论完成');
  // 同一轮内后发言的成员能看到先发言成员的公开发言。
  assert.match(requestText(requests[2].messages), /方案甲/);
  const job = current.load(run.id);
  const speeches = job.trace.filter((entry) => entry.type === 'discussion.speech');
  assert.equal(speeches.length, 4);
  assert.equal(new Set(speeches.map((entry) => (entry.detail as Values).invocationId)).size, 4);
  assert.deepEqual(
    speeches.map((entry) => (entry.detail as Values).round),
    [1, 1, 2, 2],
  );
});

test('群聊工程模板复用既有角色模板，内置工作流通过校验且拒绝非法配置', async (t) => {
  const { s, root } = environment(t, [], { templates: TEMPLATES });
  t.after(() => s.close());
  const summary = s.projects.templatesSummary().find((row) => row.id === 'group-chat');
  assert.ok(summary);
  assert.equal(summary.defaultWorkflow, 'group-chat');
  assert.deepEqual(summary.prerequisites, ['model', 'credential']);
  assert.deepEqual(
    summary.agents.map((row) => row.id),
    ['facilitator', 'analyst', 'designer'],
  );
  assert.deepEqual(
    summary.workflows.map((row) => [row.id, row.name, row.nodes]),
    [['group-chat', '群聊', 3]],
  );
  const builtIn = s.library.current('workflows', 'group-chat').value;
  assert.match(JSON.stringify(builtIn.graph), /"speechRule":"host"/);
  const projectPath = join(root, '群聊工程');
  mkdirSync(projectPath);
  const project = s.projects.create({
    name: '群聊工程',
    path: projectPath,
    templateId: 'group-chat',
  });
  assert.deepEqual(project.missing, []);
  const workflow = project.workflows.find((row) => row.id === 'group-chat')!;
  const nodes = workflow.value.graph.nodes;
  assert.deepEqual(nodes.find((node) => node.type === 'start')?.config.outputs, {
    goal: 'String',
    material: 'JSON?',
  });
  assert.deepEqual(nodes.find((node) => node.type === 'end')?.config.inputs, {
    record: 'JSON',
    conclusion: 'JSON',
  });
  s.validateProject(project.id, workflow.value.graph, 'run', 'group-chat');
  const invalid = (config: Values) => {
    const graph = structuredClone(workflow.value.graph);
    graph.nodes.find((node) => node.id === 'chat')!.config = {
      name: 'group-chat',
      ...config,
    };
    return graph;
  };
  const check = (config: Values, code: RegExp) =>
    assert.throws(() => s.validateProject(project.id, invalid(config), 'run', 'group-chat'), code);
  check({ agenda: [''] }, /INVALID_AGENDA/);
  check({ agenda: ['甲', '乙'], maxTopics: 1 }, /AGENDA_LIMIT/);
  check({ speechRule: 'round-robin' }, /INVALID_SPEECH_RULE/);
  check({ arbitration: 'yes' }, /INVALID_ARBITRATION/);
  check({ rounds: 0 }, /INVALID_LIMIT/);
  check({ maxTopics: 1.5 }, /INVALID_LIMIT/);
  check({ participants: ['missing'] }, /RESOURCE_NOT_FOUND/);
  check({ host: 'missing' }, /RESOURCE_NOT_FOUND/);
  check({ rounds: 1, unexpected: true }, /INVALID_MODULE_FIELD/);
});
