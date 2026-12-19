import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answer, call } from '../fixtures/model';
import {
  candidate,
  review,
  design,
  environment,
  reply,
  selection,
  startDebate,
  startAnalysis,
  closeTopic,
  finishDiscussion,
  clarify,
  secondSelection,
} from '../fixtures/business';
import {
  checkSpec,
  importDesign,
  type DesignSpec,
  type RequirementSpec,
} from '@weave/workflow-modules/shared';
import type { Service } from '@weave/core';
import type { Request } from '@weave/llm-api';
const counterFixture = fileURLToPath(new URL('../fixtures/mcp-counter.mjs', import.meta.url));
const issue = { item: 'R-1', reason: '缺少空白行为', blocking: true };
function taskOf(request: Request) {
  const message = [...request.messages]
    .reverse()
    .find(
      (entry) => entry.role === 'user' && entry.content[0]?.type === 'text' && entry.content[0].text.startsWith('{'),
    );
  return message ? JSON.parse((message.content[0] as any).text) : undefined;
}
const memberTasks = (requests: Request[]) => {
  const seen = new Set<string>();
  return requests
    .map((request) => ({ request, task: taskOf(request) }))
    .filter(({ task }) => {
      if (!task || !('topic' in task) || !('question' in task) || 'limits' in task) return false;
      const key = JSON.stringify(task);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};
async function bindCapabilities(t: TestContext, s: Service, workspaceId: string, dir: string) {
  for (const [id, description, body] of [
    ['auto-skill', '自动技能', '自动技能正文'],
    ['always-skill', '固定技能', '固定技能正文-不得进入模块角色'],
  ] as const) {
    const folder = join(dir, '.agents', 'skills', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'SKILL.md'),
      `---\nname: ${id}\ndescription: ${description}\nwhenToUse: 测试\n---\n\n${body}\n`,
    );
  }
  const scratch = mkdtempSync(join(tmpdir(), 'weave-requirement-capability-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-requirement-cap',
    name: 'mock',
    transport: { type: 'stdio', command: process.execPath, args: [counterFixture] },
    toolLoading: 'on-demand',
    enabled: false,
  });
  const workspace = s.library.current('workspaces', workspaceId);
  s.library.publish(
    'workspaces',
    {
      ...workspace.value,
      mcpBindings: {
        mock: { connectionId: 'conn-requirement-cap', targetDigest: applied.fingerprint },
      },
      mcpGrants: { mock: { echo: 'allow' } },
    },
    workspace.id,
    workspace.version,
  );
  await s.capabilities.enableMcp('conn-requirement-cap', 1);
  return '固定技能正文-不得进入模块角色';
}
test('需求退回两次保持主持人，独立审查后只交付获准版本', async (t) => {
  const { s, input } = environment(t, [
    ...candidate(),
    ...review([issue]),
    ...candidate(true),
    ...review([issue]),
    ...candidate(true),
    ...review(),
    ...design(),
  ]);
  const id = (await s.start(input)).id;
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  const agents = Object.values(s.load(id).agents);
  const hosts = agents.filter((a) => a.definition.name === '需求主持人');
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].invocations.length, 3);
  assert.equal(agents.filter((a) => a.definition.name === '需求审查主持人').length, 3);
  assert.ok(agents.every((a) => a.state === 'disposed'));
  const reviewHost = agents.find((a) => a.definition.name === '需求审查主持人')!;
  assert.match(reviewHost.invocations[0].input, /"kind":"requirement"/);
  assert.ok(!reviewHost.invocations[0].input.includes('拒绝空白标题'));
  const req = view.output!.requirement as RequirementSpec,
    d = view.output!.design as DesignSpec;
  assert.equal(req.version, 3);
  assert.equal(d.requirementSpec!.version, 3);
  assert.equal(d.sections[0].markdown, '在保存前执行 trim()');
  assert.equal(view.interactions.length, 0);
  checkSpec(d, req);
  assert.throws(() => checkSpec({ ...d, acceptanceCriteria: [] }, req), /MISSING_ACCEPTANCE/);
  assert.throws(() => checkSpec(d, { ...req, version: 1 }), /WRONG_REQUIREMENT/);
  await s.close();
});
test('讨论忽略空白发言，重启时恢复原发言调用，末轮只裁决一次', async (t) => {
  const { s, create, workspaceId, requests } = environment(t, [
    startDebate(),
    answer('   '),
    answer('', selection()),
    { status: 'incomplete', code: 'INCOMPLETE', text: '部分', blocks: [] },
    answer('仍有争议'),
    answer('', call('finish_topic', { topic: 'T1', converged: false, conclusion: '是否拒绝？' })),
    answer('', closeTopic(), finishDiscussion()),
    answer('完成'),
  ]);
  const workflowId = s.library.publish('workflows', {
    name: '讨论',
    graph: {
      nodes: [
        { id: 'a', type: 'start', config: { outputs: { goal: 'String' } } },
        { id: 'b', type: 'module', config: { name: 'multi-agent-debate', rounds: 1 } },
        { id: 'c', type: 'end', config: { inputs: { discussion: 'JSON' } } },
      ],
      edges: [
        { kind: 'data', from: ['a', 'goal'], to: ['b', 'goal'] },
        { kind: 'data', from: ['b', 'discussion'], to: ['c', 'discussion'] },
      ],
    },
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '标题' } })).id;
  await s.idle();
  const v = s.snapshot(id);
  assert.equal(v.status, 'waiting', v.reason);
  assert.equal(v.interactions[0].kind, 'model_interrupted');
  assert.equal(requests.length, 4);
  await s.close();
  const next = create();
  next.recover();
  reply(next, v.interactions[0], '重新请求');
  await next.idle();
  const q = next.snapshot(id).interactions[1];
  assert.equal(q.kind, 'arbitration');
  assert.equal(requests.length, 6);
  reply(next, q, '拒绝保存');
  await next.idle();
  const final = next.snapshot(id);
  assert.equal(final.status, 'completed', final.reason);
  assert.equal(final.interactions.length, 2);
  const d = final.output!.discussion as any;
  assert.equal(d.speeches.length, 1);
  assert.equal(d.topics[0].round, 1);
  assert.equal(d.decisions[0].answerRef, q.id);
  assert.equal(next.load(id).trace.filter((e) => e.type === 'discussion.speech').length, 1);
  assert.equal(requests.length, 8);
  await next.close();
});
test('第三次退回有阻塞问题时不能直接接受，取消不调用设计者', async (t) => {
  const { s, input } = environment(t, [
    ...candidate(),
    ...review([issue]),
    ...candidate(true),
    ...review([issue]),
    ...candidate(true),
    ...review([issue]),
  ]);
  const id = (await s.start(input)).id;
  await s.idle();
  const q = s.snapshot(id).interactions[0];
  assert.equal(q.kind, 'revision');
  assert.ok(!q.questions[0].options.some((o) => o.label.includes('接受')));
  reply(s, q, '取消');
  await s.idle();
  assert.equal(s.snapshot(id).status, 'cancelled');
  assert.equal(
    Object.values(s.load(id).agents).filter((a) => a.invocations.some((i) => i.commits.design))
      .length,
    0,
  );
  await s.close();
});
test('导入外部设计要求正文与可验收条件，内部引用只能来自固定版本', () => {
  assert.throws(() => importDesign('空白', ' ', ['拒绝保存']));
  assert.throws(() => importDesign('空白', '设计', []));
  const spec = importDesign('标题', '保存前检查', ['输入全空白时拒绝']);
  assert.equal(spec.acceptanceCriteria[0].requirementIds.length, 0);
  spec.acceptanceCriteria[0].requirementIds.push('R-1');
  assert.throws(() => checkSpec(spec), /UNKNOWN_REQUIREMENT/);
});

test('同次响应缺少正文或同时提交多章时保留草稿，单章成功后只发布一次', async (t) => {
  const [open, speech, pickSecond, secondSpeech, , finish] = candidate();
  const { s, input } = environment(t, [
    open,
    speech,
    pickSecond,
    secondSpeech,
    answer('旧正文', closeTopic(), finishDiscussion()),
    answer('', call('submit_section', { title: '空白' })),
    answer(
      '归属不明',
      call('submit_section', { title: '甲' }, 'a'),
      call('submit_section', { title: '乙' }, 'b'),
    ),
    answer(
      '唯一有效章节',
      call('submit_section', { title: '保存' }),
      call('add_requirement', { text: '拒绝空白标题', sectionId: 'S1' }),
      call('finalize_requirement_spec', { title: '笔记' }),
    ),
    finish,
    ...review(),
    ...design(),
  ]);
  t.after(() => s.close());
  const id = (await s.start(input)).id;
  await s.idle();
  const result = s.snapshot(id);
  assert.equal(result.status, 'completed', result.reason);
  const req = result.output!.requirement as RequirementSpec;
  assert.deepEqual(
    req.sections.map((x) => x.markdown),
    ['唯一有效章节'],
  );
  const calls = Object.values(s.load(id).agents)
    .find((a) => a.definition.name === '需求主持人')!
    .invocations[0].requests.flatMap((r) => r.batch?.entries ?? [])
    .filter((e) => e.call.name === 'submit_section');
  assert.deepEqual(
    calls.map((c) => (c.result?.status === 'error' ? c.result.code : c.result?.status)),
    ['EMPTY_SECTION_BODY', 'AMBIGUOUS_SECTION_BODY', 'AMBIGUOUS_SECTION_BODY', 'success'],
  );
  assert.match(calls[0].modelContent!, /同一条回复/);
});

test('无凭据仍可检查角色目录，拒绝未知模板及未声明模块字段', async (t) => {
  const { s } = environment(t, []);
  t.after(() => s.close());
  const g = s.library.current('workflows', 'requirement-analysis').value.graph;
  s.validate(g);
  const c = g.nodes[1].config;
  c.host = 'missing';
  assert.throws(() => s.validate(g), /RESOURCE_NOT_FOUND/);
  c.host = 'analyst';
  c.participants = ['missing'];
  assert.throws(() => s.validate(g), /RESOURCE_NOT_FOUND/);
  c.participants = [];
  c.runtime = { candidate: 'fake' };
  assert.throws(() => s.validate(g), /INVALID_MODULE_FIELD/);
});

test('仅有非阻塞问题也不能直接通过，继续修订后重新审查', async (t) => {
  const { s, input } = environment(t, [
    ...candidate(),
    ...review([{ ...issue, blocking: false }]),
    ...candidate(true),
    ...review(),
    ...design(),
  ]);
  t.after(() => s.close());
  const flow = s.library.current('workflows', input.workflowId).value;
  flow.graph.nodes[1].config.returns = 1;
  const id = (await s.start({ ...input, workflowId: s.library.publish('workflows', flow).id })).id;
  await s.idle();
  const q = s.snapshot(id).interactions[0];
  assert.equal(q.kind, 'revision');
  assert.ok(!q.questions[0].options.some((o) => o.label.includes('接受')));
  reply(s, q, '继续修订', '补充空白规则');
  await s.idle();
  const v = s.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  const req = v.output!.requirement as RequirementSpec;
  assert.equal(req.version, 2);
  assert.equal(req.decisions.length, 1);
  assert.equal(req.decisions[0].answerRef, q.id);
  assert.match(req.decisions[0].text, /需求 v1.*补充空白规则/);
  assert.match(req.decisions[0].text, /R-1.*缺少空白行为/);
  const job = s.load(id);
  const original = (job.run.root.slots.analysis.state.analysis as any).reviews[0].candidate;
  assert.deepEqual(original.decisions, []);
  assert.match(s.documents.read(input.workspaceId, req).markdown, /补充空白规则/);
  const designer = Object.values(job.agents).find((a) => a.invocations.some((i) => i.commits.design))!;
  assert.deepEqual(JSON.parse(designer.invocations[0].input).decisions, req.decisions);
});

test('单名额下依次在点名、发言、回填、退回和修订调用创建后重启，每次只推进一次', async (t) => {
  const { s, input, create, requests } = environment(
    t,
    [...candidate(), ...review([issue]), ...candidate(true), ...review(), ...design()],
    { nodes: 1, active: 1, models: 1 },
  );
  let current = s;
  t.after(() => current.close());
  const id = (await s.start(input)).id;
  for (const point of ['selection', 'speech', 'settled', 'review', 'revision']) {
    let stop = false;
    const save = current.db.save.bind(current.db);
    current.db.save = (w) => {
      if (stop) throw Error('SIMULATED_RESTART');
      const result = save(w);
      const j = w.snapshot as ReturnType<typeof s.load>;
      const host = Object.values(j.agents).find((a) => a.definition.name === '需求主持人');
      const entry = host?.invocations[0].requests[0]?.batch?.entries.find(
        (e) => e.call.name === 'select_speaker',
      );
      stop =
        point === 'selection'
          ? entry?.result?.status === 'waiting'
          : point === 'speech'
            ? w.type === 'discussion.spoken'
            : point === 'settled'
              ? entry?.result?.status === 'success'
              : point === 'review'
                ? w.type === 'requirements.reviewed'
                : point === 'revision' && host?.invocations.length === 2 && w.type === 'agent.created';
      return result;
    };
    await current.idle();
    assert.ok(stop, point);
    const before = current.load(id);
    assert.equal(before.run.status, 'running', point);
    await current.close();
    current = create();
    current.recover();
  }
  await current.idle();
  const v = current.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  assert.equal(requests.length, 26);
  const j = current.load(id);
  const hosts = Object.values(j.agents).filter((a) => a.definition.name === '需求主持人');
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].invocations.length, 2);
  assert.equal((v.output!.requirement as RequirementSpec).version, 2);
  const speeches = j.trace.filter((x) => x.type === 'discussion.speech');
  assert.equal(speeches.length, 8);
  assert.equal(new Set(speeches.map((x) => (x.detail as any).invocationId)).size, 8);
  assert.equal(speeches.filter((x) => (x.detail as any).round === 1).length, 4);
  assert.equal(speeches.filter((x) => (x.detail as any).round === 2).length, 4);
  assert.equal(j.trace.filter((x) => x.type === 'review.result').length, 2);
  assert.equal(v.artifacts.length, 2);
});

const toolEntry = (agent: any, id: string) =>
  agent.invocations
    .flatMap((inv: any) => inv.requests.flatMap((req: any) => req.batch?.entries ?? []))
    .find((entry: any) => entry.call.id === id);
const toolCode = (entry: any) =>
  entry?.result?.status === 'error' ? entry.result.code : entry?.result?.status;
function debateWorkflow(config: Record<string, unknown>): any {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { goal: 'String' } } },
      { id: 'discuss', type: 'module', config: { name: 'multi-agent-debate', ...config } },
      { id: 'end', type: 'end', config: { inputs: { discussion: 'JSON' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'goal'], to: ['discuss', 'goal'] },
      { kind: 'data', from: ['discuss', 'discussion'], to: ['end', 'discussion'] },
    ],
  };
}
const strictStart = (prefix: string, withClarify = false) =>
  answer(
    '',
    ...(withClarify ? [clarify()] : []),
    call('create_topic', { title: '标题' }, prefix + '-topic'),
    call('create_participant', { role: '测试' }, prefix + '-p1'),
    call('create_participant', { role: ' 测试 ' }, prefix + '-dup'),
    call('create_participant', { role: '产品' }, prefix + '-p2'),
    call('select_speaker', { topic: 'T1', member: 'P1', question: '空白标题应如何处理？' }, prefix + '-s1'),
  );
const strictSecond = (prefix: string) =>
  answer(
    '',
    call('create_participant', { role: '第三人' }, prefix + '-late'),
    call('select_speaker', { topic: 'T1', member: 'P2', question: '空白标题应如何处理？' }, prefix + '-s2'),
  );
test('需求主持人与独立审查都要求先议程、角色不重复，开场后不再追加成员', async (t) => {
  const { s, input } = environment(t, [
    answer('', call('create_participant', { role: '测试' }, 'analysis-early')),
    strictStart('analysis', true),
    answer('拒绝保存'),
    strictSecond('analysis'),
    answer('也拒绝'),
    answer(
      '拒绝空白标题',
      closeTopic(),
      finishDiscussion(),
      call('submit_section', { title: '标题' }),
      call('add_requirement', { text: '去空格，拒绝全空白', sectionId: 'S1' }),
      call('finalize_requirement_spec', { title: '笔记' }),
    ),
    answer('已提交'),
    answer('', call('create_participant', { role: '审查角色' }, 'review-early')),
    strictStart('review'),
    answer('独立测试通过'),
    strictSecond('review'),
    answer('也通过'),
    answer('', closeTopic(), finishDiscussion()),
    answer('审查完成'),
    ...design(),
  ]);
  t.after(() => s.close());
  const id = (await s.start(input)).id;
  await s.idle();
  const v = s.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  const agents = Object.values(s.load(id).agents);
  for (const [name, prefix] of [
    ['需求主持人', 'analysis'],
    ['需求审查主持人', 'review'],
  ] as const) {
    const agent = agents.find((a) => a.definition.name === name)!;
    assert.equal(toolCode(toolEntry(agent, prefix + '-early')), 'AGENDA_REQUIRED', name);
    assert.equal(toolCode(toolEntry(agent, prefix + '-dup')), 'DUPLICATE_PARTICIPANT', name);
    assert.equal(toolCode(toolEntry(agent, prefix + '-late')), 'ROSTER_LOCKED', name);
    assert.equal(toolCode(toolEntry(agent, prefix + '-s1')), 'success', name);
    assert.equal(toolCode(toolEntry(agent, prefix + '-s2')), 'success', name);
  }
  const speeches = v.discussion.filter((e) => e.type === 'discussion.speech');
  assert.equal(speeches.length, 4);
});
test('模板角色按模板标识去重', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '标题' }),
      call('create_participant', { template: 'analyst' }, 'template-1'),
      call('create_participant', { template: 'analyst' }, 'template-2'),
      call('create_participant', { role: '另一职责' }, 'role-2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '议题' }),
    ),
    answer('观点'),
    answer('', selection('P2', 'second')),
    answer('另一观点'),
    answer('', closeTopic(), finishDiscussion()),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '严格讨论',
    graph: debateWorkflow({ minSpeakers: 2, participants: ['analyst'], rounds: 4 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '标题' } })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const host = Object.values(s.load(id).agents).find((a) => a.definition.name === '讨论主持人')!;
  assert.equal(toolCode(toolEntry(host, 'template-1')), 'success');
  assert.equal(toolCode(toolEntry(host, 'template-2')), 'DUPLICATE_PARTICIPANT');
});
test('单人重复发言消耗轮次但不增加人数，最后可用次数只允许未发言角色', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '标题' }, 't1'),
      call('create_participant', { role: '甲' }, 'p1'),
      call('create_participant', { role: '乙' }, 'p2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '议题' }, 's1'),
    ),
    answer('观点一'),
    answer('', selection('P1', 's2')),
    answer('补充'),
    answer('', selection('P1', 's3')),
    answer('', selection('P2', 's4')),
    answer('同意'),
    answer('', closeTopic(), finishDiscussion()),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '严格讨论',
    graph: debateWorkflow({ minSpeakers: 2, rounds: 3 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '标题' } })).id;
  await s.idle();
  const v = s.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  const host = Object.values(s.load(id).agents).find((a) => a.definition.name === '讨论主持人')!;
  assert.equal(toolCode(toolEntry(host, 's1')), 'success');
  assert.equal(toolCode(toolEntry(host, 's2')), 'success');
  assert.equal(toolCode(toolEntry(host, 's3')), 'NEW_SPEAKER_REQUIRED');
  assert.equal(toolCode(toolEntry(host, 's4')), 'success');
  const d = v.output!.discussion as any;
  assert.equal(d.speeches.length, 3);
  assert.equal(d.topics[0].round, 3);
});
test('只有一名发言角色时，重复发言后也不能总结或结束讨论', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '标题' }, 't1'),
      call('create_participant', { role: '甲' }, 'p1'),
      call('create_participant', { role: '乙' }, 'p2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '议题' }, 's1'),
    ),
    answer('观点一'),
    answer('', selection('P1', 's2')),
    answer('补充'),
    answer('', closeTopic()),
    answer('', finishDiscussion()),
    answer('结束'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '严格讨论',
    graph: debateWorkflow({ minSpeakers: 2, rounds: 3 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '标题' } })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'failed');
  const host = Object.values(s.load(id).agents).find((a) => a.definition.name === '讨论主持人')!;
  assert.equal(toolCode(toolEntry(host, 's1')), 'success');
  assert.equal(toolCode(toolEntry(host, 's2')), 'success');
  const entries = host.invocations.flatMap((inv) =>
    inv.requests.flatMap((req) => req.batch?.entries ?? []),
  );
  assert.equal(
    entries.find((e) => e.call.name === 'finish_topic')?.result?.status === 'error'
      ? (entries.find((e) => e.call.name === 'finish_topic')!.result as any).code
      : '',
    'PARTICIPATION_REQUIRED',
  );
  assert.equal(
    entries.find((e) => e.call.name === 'finish_discussion')?.result?.status === 'error'
      ? (entries.find((e) => e.call.name === 'finish_discussion')!.result as any).code
      : '',
    'UNFINISHED_TOPICS',
  );
});
test('参与门槛超过人数或发言上限时在启动前拒绝', async (t) => {
  const { s, input } = environment(t, []);
  t.after(() => s.close());
  const flow = s.library.current('workflows', input.workflowId).value;
  const config = flow.graph.nodes.find((n: any) => n.id === 'analysis')!.config;
  config.minSpeakers = 13;
  assert.throws(() => s.validate(flow.graph), /INVALID_PARTICIPATION_LIMIT/);
  config.minSpeakers = 3;
  config.rounds = 2;
  assert.throws(() => s.validate(flow.graph), /INVALID_PARTICIPATION_LIMIT/);
  config.rounds = 12;
  config.members = 2;
  config.minSpeakers = 3;
  assert.throws(() => s.validate(flow.graph), /INVALID_PARTICIPATION_LIMIT/);
});
test('末轮收敛直接总结，末轮分歧只裁决一次并在重启后沿用回答', async (t) => {
  const converging = environment(t, [
    answer(
      '',
      call('create_topic', { title: '标题' }, 't1'),
      call('create_participant', { role: '甲' }, 'p1'),
      call('create_participant', { role: '乙' }, 'p2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '议题' }, 's1'),
    ),
    answer('同意'),
    answer('', selection('P2', 's2')),
    answer('也同意'),
    answer('', closeTopic(), finishDiscussion()),
    answer('完成'),
  ]);
  t.after(() => converging.s.close());
  const wf1 = converging.s.library.publish('workflows', {
    name: '收敛讨论',
    graph: debateWorkflow({ minSpeakers: 2, rounds: 2 }),
  }).id;
  const run1 = (await converging.s.start({
    workspaceId: converging.workspaceId,
    workflowId: wf1,
    inputs: { goal: '标题' },
  })).id;
  await converging.s.idle();
  const v1 = converging.s.snapshot(run1);
  assert.equal(v1.status, 'completed', v1.reason);
  assert.equal(v1.interactions.length, 0);
  assert.equal((v1.output!.discussion as any).topics[0].round, 2);

  const { s, create, workspaceId } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '标题' }, 't1'),
      call('create_participant', { role: '甲' }, 'p1'),
      call('create_participant', { role: '乙' }, 'p2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '议题' }, 's1'),
    ),
    answer('同意'),
    answer('', selection('P2', 's2')),
    answer('反对'),
    answer(
      '',
      call('finish_topic', {
        topic: 'T1',
        converged: false,
        conclusion: '是否拒绝？',
        options: ['拒绝保存', '使用默认标题'],
      }),
    ),
    answer(
      '',
      call('finish_topic', { topic: 'T1', converged: false, conclusion: '按裁决执行' }),
      call('finish_discussion', { summary: '已核对' }),
    ),
    answer('完成'),
  ]);
  const workflowId = s.library.publish('workflows', {
    name: '分歧讨论',
    graph: debateWorkflow({ minSpeakers: 2, rounds: 2 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '标题' } })).id;
  await s.idle();
  const pending = s.snapshot(id);
  assert.equal(pending.status, 'waiting');
  const q = pending.interactions[0];
  assert.equal(q.kind, 'arbitration');
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  reply(next, q, '拒绝保存');
  await next.idle();
  const done = next.snapshot(id);
  assert.equal(done.status, 'completed', done.reason);
  assert.equal(done.interactions.length, 1);
  const d = done.output!.discussion as any;
  assert.equal(d.decisions.length, 1);
  assert.match(d.topics[0].conclusion, /用户裁决.*拒绝保存/);
  assert.equal(d.speeches.length, 2);
  assert.throws(() => reply(next, q, '使用默认标题'), /CONFLICT|ANSWERED|INVALID/);
});
test('需求主持人与审查主持人的末轮分歧各只裁决一次，重启后沿用回答', async (t) => {
  const { s, create, input, workspaceId } = environment(t, [
    strictStart('analysis', true),
    answer('同意'),
    strictSecond('analysis'),
    answer('反对'),
    answer(
      '',
      call(
        'finish_topic',
        { topic: 'T1', converged: false, conclusion: '是否拒绝？', options: ['拒绝保存', '使用默认标题'] },
        'analysis-arb',
      ),
    ),
    answer(
      '按裁决执行',
      call('finish_topic', { topic: 'T1', converged: false, conclusion: '按裁决执行' }, 'analysis-finish'),
      finishDiscussion(),
      call('submit_section', { title: '标题' }),
      call('add_requirement', { text: '去空格，拒绝全空白', sectionId: 'S1' }),
      call('finalize_requirement_spec', { title: '笔记' }),
    ),
    answer('已提交'),
    strictStart('review'),
    answer('通过'),
    strictSecond('review'),
    answer('反对'),
    answer(
      '',
      call(
        'finish_topic',
        { topic: 'T1', converged: false, conclusion: '是否通过？', options: ['通过', '驳回'] },
        'review-arb',
      ),
    ),
    answer(
      '按裁决通过',
      call('finish_topic', { topic: 'T1', converged: false, conclusion: '按裁决通过' }, 'review-finish'),
      finishDiscussion(),
    ),
    answer('审查完成'),
    ...design(),
  ]);
  let current = s;
  t.after(() => current.close());
  const flow = s.library.current('workflows', input.workflowId).value;
  flow.graph.nodes.find((n: any) => n.id === 'analysis')!.config.rounds = 2;
  const workflowId = s.library.publish('workflows', flow).id;
  const id = (await s.start({ ...input, workflowId })).id;
  const answers: string[] = [];
  for (const label of ['拒绝保存', '通过']) {
    await current.idle();
    const q = current.snapshot(id).interactions.find((x) => x.status === 'Pending');
    assert.equal(q?.kind, 'arbitration');
    answers.push(q!.id);
    await current.close();
    current = create();
    current.recover();
    reply(current, q!, label);
  }
  await current.idle();
  const v = current.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  assert.equal(v.interactions.length, 2);
  assert.ok(v.interactions.every((q) => q.kind === 'arbitration'));
  const req = v.output!.requirement as RequirementSpec;
  assert.equal(req.decisions.filter((d) => answers.includes(d.answerRef)).length, 2);
  assert.equal(v.discussion.filter((e) => e.type === 'discussion.speech').length, 4);
  assert.equal(v.discussion.filter((e) => e.type === 'discussion.decision').length, 2);
});
test('需求主持人先澄清再讨论，有缺口时提问并在重启后沿用回答，仅信息充分后才能建议程', async (t) => {
  const { s, create, input } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '标题' }, 'early-topic'),
      call('clarify_requirement', { sufficient: false, summary: '仍缺少边界' }, 'clarify-empty'),
      call(
        'clarify_requirement',
        { sufficient: false, summary: '仍缺少边界', gaps: ['空白标题如何处理'] },
        'clarify-1',
      ),
      call('clarify_requirement', { sufficient: true, summary: '直接充分' }, 'clarify-cheat'),
      call(
        'ask_user',
        { questions: [{ type: 'text', question: '全空白标题应如何处理？' }] },
        'ask-1',
      ),
    ),
    answer(
      '',
      clarify(true),
      call('create_topic', { title: '标题' }, 'create_topic'),
      call('create_participant', { role: '产品' }, 'create_participant_1'),
      call('create_participant', { role: '测试' }, 'create_participant_2'),
      selection(),
    ),
    answer('拒绝保存'),
    answer('', secondSelection()),
    answer('测试角色也认为应当拒绝'),
    answer(
      '拒绝空白标题',
      closeTopic(),
      finishDiscussion(),
      call('submit_section', { title: '标题' }),
      call('add_requirement', { text: '去空格，拒绝全空白', sectionId: 'S1' }),
      call('finalize_requirement_spec', { title: '笔记' }),
    ),
    answer('已提交'),
    ...review(),
    ...design(),
  ]);
  let current = s;
  t.after(() => current.close());
  const id = (await s.start(input)).id;
  await current.idle();
  const waiting = current.snapshot(id);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.interactions.length, 1);
  assert.equal(waiting.interactions[0].kind, 'business');
  const q = waiting.interactions[0];
  const host = Object.values(current.load(id).agents).find((a) => a.definition.name === '需求主持人')!;
  assert.equal(toolCode(toolEntry(host, 'early-topic')), 'CLARIFICATION_REQUIRED');
  assert.equal(toolCode(toolEntry(host, 'clarify-empty')), 'MISSING_CLARIFICATION_GAPS');
  assert.equal(toolCode(toolEntry(host, 'clarify-1')), 'success');
  assert.equal(toolCode(toolEntry(host, 'clarify-cheat')), 'USER_ANSWER_REQUIRED');
  await current.close();
  current = create();
  current.recover();
  reply(current, q, '拒绝保存');
  await current.idle();
  const done = current.snapshot(id);
  assert.equal(done.status, 'completed', done.reason);
  assert.equal(done.interactions.length, 1);
  assert.equal(
    current.load(id).trace.filter((e) => e.type === 'requirements.clarification').length,
    2,
  );
  assert.equal(done.discussion.filter((e) => e.type === 'discussion.speech').length, 4);
  const after = Object.values(current.load(id).agents).find(
    (a) => a.definition.name === '需求主持人',
  )!;
  assert.equal(toolCode(toolEntry(after, 'clarify-1')), 'success');
  assert.ok(after.invocations.some((inv) =>
    inv.requests.some((r) => r.batch?.entries.some((e) => e.call.name === 'ask_user' && e.result?.status === 'success')),
  ));
});

const legacyAnalysisRound = () => [
  startDebate(),
  answer('拒绝保存'),
  answer('', secondSelection()),
  answer('测试角色也认为应当拒绝'),
  answer(
    '拒绝空白标题',
    closeTopic(),
    finishDiscussion(),
    call('update_section', { id: 'S1' }),
    call('add_requirement', { text: '去空格，拒绝全空白', sectionId: 'S1', id: 'R-1' }),
    call('finalize_requirement_spec', { title: '笔记' }),
  ),
  answer('已提交'),
];

for (const mode of ['issues', 'mismatch', 'version'] as const) {
  test(
    '旧版批准检查点未经复核不得交付：' +
      (mode === 'issues' ? '非阻塞问题' : mode === 'mismatch' ? '候选不匹配' : '版本不匹配'),
    async (t) => {
      const { s, create, input } = environment(t, [
        ...candidate(),
        ...review(),
        ...legacyAnalysisRound(),
        ...review(),
        ...design(),
      ]);
      let mutated = false,
        cut = false;
      const original = s.db.save.bind(s.db);
      s.db.save = (w) => {
        const state = (w.snapshot as any).run.root.slots.analysis.state.analysis;
        if (!mutated && w.type === 'requirements.decision' && state?.approved) {
          mutated = true;
          if (mode === 'issues') {
            state.reviews.at(-1).report.issues = [{ ...issue, blocking: false }];
            state.attempt = 1;
          } else if (mode === 'mismatch') {
            state.approved.title = '旧版批准但未经审查的标题';
          } else {
            state.approved.version = 99;
          }
          delete state.format;
          delete state.clarification;
          return original(w);
        }
        if (mutated && !cut) {
          cut = true;
          throw Error('SIMULATED_RESTART');
        }
        return original(w);
      };
      const id = (await s.start(input)).id;
      await s.idle();
      assert.ok(mutated && cut, mode);
      assert.equal(s.snapshot(id).status, 'running');
      await s.close();
      const next = create();
      t.after(() => next.close());
      next.recover();
      await next.idle();
      const v = next.snapshot(id);
      assert.equal(v.status, 'completed', v.reason);
      const req = v.output!.requirement as RequirementSpec;
      assert.equal(req.version, mode === 'version' ? 100 : 2, mode);
      assert.notEqual(req.title, '旧版批准但未经审查的标题');
      assert.equal((v.output!.design as DesignSpec).requirementSpec!.version, req.version);
      const job = next.load(id);
      const revoked = job.trace.filter((e) => e.type === 'requirements.approval.revoked');
      assert.equal(revoked.length, 1);
      assert.equal(
        (revoked[0].detail as any).reason,
        mode === 'issues'
          ? 'ISSUES_PRESENT'
          : mode === 'mismatch'
            ? 'CANDIDATE_MISMATCH'
            : 'VERSION_MISMATCH',
      );
      assert.equal(job.trace.filter((e) => e.type === 'review.result').length, 2);
      const hosts = Object.values(job.agents).filter((a) => a.definition.name === '需求主持人');
      assert.equal(hosts.length, 2, '旧批准回收的主持人由新实例接替修订轮');
      assert.ok(job.trace.some((e) => e.type === 'requirements.host.replaced'));
      const revision = hosts.find(
        (agent) => JSON.parse(agent.invocations[0].input).material.version === req.version,
      )!;
      assert.ok(revision);
      assert.equal(revision.invocations.length, 1);
      const material = JSON.parse(revision.invocations[0].input).material;
      assert.ok(material.draft.sections.some((x: any) => x.id === 'S1'));
      assert.ok(material.draft.requirements.some((r: any) => r.id === 'R-1'));
    },
  );
}

test('旧版未批准运行缺少澄清状态时退回修订并继续，不因新门槛崩溃', async (t) => {
  const { s, create, input } = environment(t, [
    ...candidate(),
    ...review([issue]),
    ...legacyAnalysisRound(),
    ...review(),
    ...design(),
  ]);
  let mutated = false,
    cut = false;
  const original = s.db.save.bind(s.db);
  s.db.save = (w) => {
    const state = (w.snapshot as any).run.root.slots.analysis.state.analysis;
    if (!mutated && w.type === 'requirements.reviewed' && state?.reviews?.length) {
      mutated = true;
      delete state.format;
      delete state.clarification;
      return original(w);
    }
    if (mutated && !cut) {
      cut = true;
      throw Error('SIMULATED_RESTART');
    }
    return original(w);
  };
  const id = (await s.start(input)).id;
  await s.idle();
  assert.ok(mutated && cut);
  assert.equal(s.snapshot(id).status, 'running');
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  const req = v.output!.requirement as RequirementSpec;
  assert.equal(req.version, 2);
  const job = next.load(id);
  assert.ok(job.trace.some((e) => e.type === 'requirements.compat.legacy'));
  assert.equal(job.trace.filter((e) => e.type === 'review.result').length, 2);
  const hosts = Object.values(job.agents).filter((a) => a.definition.name === '需求主持人');
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].invocations.length, 2);
});

test('旧版已批准且审查干净的检查点在重启后仍直接交付', async (t) => {
  const { s, create, input } = environment(t, [...candidate(), ...review(), ...design()]);
  let mutated = false,
    cut = false;
  const original = s.db.save.bind(s.db);
  s.db.save = (w) => {
    const state = (w.snapshot as any).run.root.slots.analysis.state.analysis;
    if (!mutated && w.type === 'requirements.decision' && state?.approved) {
      mutated = true;
      delete state.format;
      delete state.clarification;
      return original(w);
    }
    if (mutated && !cut) {
      cut = true;
      throw Error('SIMULATED_RESTART');
    }
    return original(w);
  };
  const id = (await s.start(input)).id;
  await s.idle();
  assert.ok(mutated && cut);
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  const req = v.output!.requirement as RequirementSpec;
  assert.equal(req.version, 1);
  assert.equal((v.output!.design as DesignSpec).requirementSpec!.version, 1);
  const job = next.load(id);
  assert.ok(job.trace.some((e) => e.type === 'requirements.compat.legacy'));
  assert.equal(job.trace.filter((e) => e.type === 'requirements.approval.revoked').length, 0);
  const hosts = Object.values(job.agents).filter((a) => a.definition.name === '需求主持人');
  assert.equal(hosts.length, 1);
});

test('长简报与长需求只向成员交付紧凑索引，成员仍可通过 read_spec 取得正文', async (t) => {
  const longBrief = '需求简报长文。'.repeat(2000);
  const longSection = '章节正文长文。'.repeat(2000);
  const longRequirement = '需求条目长文。'.repeat(2000);
  const { s, input, requests } = environment(t, [
    startAnalysis(),
    answer('拒绝保存'),
    answer('', secondSelection()),
    answer('测试角色也认为应当拒绝'),
    answer(
      longSection,
      closeTopic(),
      finishDiscussion(),
      call('submit_section', { title: '标题' }),
      call('add_requirement', { text: longRequirement, sectionId: 'S1' }),
      call('finalize_requirement_spec', { title: '笔记' }),
    ),
    answer('已提交'),
    startDebate(),
    answer('', call('read_spec', { kind: 'requirement', section: 'S1' }, 'read-s1')),
    answer('独立测试'),
    answer('', secondSelection()),
    answer('测试角色认为通过'),
    answer('', closeTopic(), finishDiscussion()),
    answer('审查完成'),
    ...design(),
  ]);
  t.after(() => s.close());
  const id = (await s.start({ ...input, inputs: { brief: longBrief } })).id;
  await s.idle();
  const v = s.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  const req = v.output!.requirement as RequirementSpec;
  assert.equal(req.sections[0].markdown, longSection);
  assert.equal(req.requirements[0].text, longRequirement);
  // 主持人材料保持完整结构。
  assert.ok(requests.some((request) => JSON.stringify(request.messages).includes(longBrief)));
  assert.ok(requests.some((request) => JSON.stringify(request.messages).includes(longRequirement)));
  const members = memberTasks(requests);
  assert.equal(members.length, 4);
  const candidateMembers = members.filter(({ task }) => task.material?.draft);
  assert.equal(candidateMembers.length, 2);
  for (const { task } of candidateMembers) {
    assert.equal(task.material.brief.omitted, true);
    assert.equal(task.material.brief.length, longBrief.length);
    assert.ok(!JSON.stringify(task).includes(longBrief));
  }
  const reviewMembers = members.filter(({ task }) => task.material?.candidate);
  assert.equal(reviewMembers.length, 2);
  for (const { request, task } of reviewMembers) {
    assert.ok((request.tools ?? []).some((tool) => tool.name === 'read_spec'));
    assert.ok(!JSON.stringify(task).includes(longBrief));
    assert.ok(!JSON.stringify(task).includes(longRequirement));
    assert.ok(!JSON.stringify(task).includes(longSection));
    assert.deepEqual(task.material.candidate.requirements, ['R-1']);
    assert.deepEqual(task.material.candidate.sections, [
      { id: 'S1', title: '标题', length: longSection.length },
    ]);
  }
  assert.ok(
    requests.some(
      (request) =>
        JSON.stringify(request.messages).includes('read-s1') &&
        JSON.stringify(request.messages).includes(longSection),
    ),
    '成员可通过 read_spec 取得固定版本章节正文',
  );
});

test('模块内需求主持人与审查角色不继承角色技能/MCP 绑定', async (t) => {
  const { s, input, dir, workspaceId, requests } = environment(t, [
    ...candidate(),
    ...review(),
    ...design(),
  ]);
  t.after(() => s.close());
  const marker = await bindCapabilities(t, s, workspaceId, dir);
  s.library.publish(
    'agent-templates',
    {
      name: '绑定能力角色',
      systemPrompt: '按当前材料与工具完成工作。',
      tools: ['ask_user'],
      maxSteps: 60,
      skills: [
        { id: 'auto-skill', source: 'project-agents', mode: 'auto', required: true },
        { id: 'always-skill', source: 'project-agents', mode: 'always', required: true },
      ],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    'bound-role',
  );
  const flow = s.library.current('workflows', input.workflowId).value;
  const analysis = flow.graph.nodes.find((node: any) => node.id === 'analysis')!;
  analysis.config.host = 'bound-role';
  analysis.config.reviewer = 'bound-role';
  flow.graph.nodes.find((node: any) => node.id === 'design')!.config.author = 'bound-role';
  const workflowId = s.library.publish('workflows', flow).id;
  const id = (await s.start({ ...input, workflowId })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  assert.ok(requests.length > 0);
  for (const request of requests) {
    const names = request.tools?.map((tool) => tool.name) ?? [];
    assert.ok(!names.includes('skill'), JSON.stringify(names));
    assert.ok(!names.includes('read_skill_resource'), JSON.stringify(names));
    assert.ok(!names.some((name) => name.startsWith('mcp__')), JSON.stringify(names));
    assert.ok(!JSON.stringify(request.messages).includes(marker));
    assert.ok(!JSON.stringify(request.messages).includes('可用技能目录'));
  }
});
