import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answer, call } from '../fixtures/model';
import { environment } from '../fixtures/business';
import type { Request } from '@weave/llm-api';
import type { Service } from '@weave/core';
import type { TestContext } from 'node:test';

const counterFixture = fileURLToPath(new URL('../fixtures/mcp-counter.mjs', import.meta.url));

function debateWorkflow(config: Record<string, unknown>): any {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { goal: 'String', material: 'JSON?' } } },
      { id: 'discuss', type: 'module', config: { name: 'multi-agent-debate', ...config } },
      { id: 'end', type: 'end', config: { inputs: { discussion: 'JSON' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'goal'], to: ['discuss', 'goal'] },
      { kind: 'data', from: ['start', 'material'], to: ['discuss', 'material'] },
      { kind: 'data', from: ['discuss', 'discussion'], to: ['end', 'discussion'] },
    ],
  };
}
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
  const scratch = mkdtempSync(join(tmpdir(), 'weave-debate-capability-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-debate-cap',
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
      mcpBindings: { mock: { connectionId: 'conn-debate-cap', targetDigest: applied.fingerprint } },
      mcpGrants: { mock: { echo: 'allow' } },
    },
    workspace.id,
    workspace.version,
  );
  await s.capabilities.enableMcp('conn-debate-cap', 1);
  return '固定技能正文-不得进入模块角色';
}
const script = [
  answer(
    '',
    call('create_topic', { title: '第一题' }, 't1'),
    call('create_participant', { role: '甲' }, 'p1'),
    call('create_participant', { role: '乙' }, 'p2'),
    call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's1'),
  ),
  answer('T1原始发言甲'),
  answer('', call('select_speaker', { topic: 'T1', member: 'P2', question: '问题一' }, 's2')),
  answer('T1原始发言乙'),
  answer('', call('finish_topic', { topic: 'T1', converged: true, conclusion: 'T1结论' }, 'f1')),
  answer(
    '',
    call('create_topic', { title: '第二题' }, 't2'),
    call('select_speaker', { topic: 'T2', member: 'P1', question: '问题二' }, 's3'),
  ),
  answer('T2发言'),
  answer('', call('finish_topic', { topic: 'T2', converged: true, conclusion: 'T2结论' }, 'f2'), call('finish_discussion', { summary: '完成' })),
  answer('结束'),
];
test('跨议题只交付当前议题的公开发言与已结束议题结论', async (t) => {
  const { s, workspaceId, requests } = environment(t, script);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '跨议题讨论',
    graph: debateWorkflow({ rounds: 12 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '讨论' } })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const task = taskOf(requests[6]);
  assert.equal(task.topic.id, 'T2');
  assert.equal(task.question, '问题二');
  assert.deepEqual(task.messages, []);
  assert.match(JSON.stringify(task.conclusions), /T1结论/);
  assert.ok(!JSON.stringify(task).includes('T1原始发言'));
});
test('同一成员再次发言只补游标后的当前议题公开发言', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '第一题' }, 't1'),
      call('create_participant', { role: '甲' }, 'p1'),
      call('create_participant', { role: '乙' }, 'p2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's1'),
    ),
    answer('甲第一次发言'),
    answer('', call('select_speaker', { topic: 'T1', member: 'P2', question: '问题一' }, 's2')),
    answer('乙的发言'),
    answer('', call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's3')),
    answer('甲第二次发言'),
    answer('', call('finish_topic', { topic: 'T1', converged: true, conclusion: '结论' }, 'f1'), call('finish_discussion', { summary: '完成' })),
    answer('结束'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '连续发言',
    graph: debateWorkflow({ rounds: 12 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '讨论' } })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const task = taskOf(requests[5]);
  assert.equal(task.topic.id, 'T1');
  assert.deepEqual(
    task.messages.map((message: any) => message.text),
    ['乙的发言'],
  );
});
test('长 material 只交付紧凑索引，重复点名与跨议题不重复注入原文', async (t) => {
  const long = '长材料正文'.repeat(3000);
  const requirementText = '需求细节条目'.repeat(500);
  const material = {
    brief: long,
    candidate: {
      kind: 'requirement',
      id: 'req-1',
      version: 1,
      title: '标题',
      sections: [{ id: 'S1', title: '正文', markdown: long }],
      requirements: [{ id: 'R-1', text: requirementText, sectionId: 'S1' }],
      decisions: [],
    },
  };
  const { s, workspaceId, requests } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '第一题' }, 't1'),
      call('create_participant', { role: '甲' }, 'p1'),
      call('create_participant', { role: '乙' }, 'p2'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's1'),
    ),
    answer('T1甲第一次'),
    answer('', call('select_speaker', { topic: 'T1', member: 'P2', question: '问题一' }, 's2')),
    answer('T1乙'),
    answer('', call('select_speaker', { topic: 'T1', member: 'P1', question: '问题一' }, 's3')),
    answer('T1甲第二次'),
    answer('', call('finish_topic', { topic: 'T1', converged: true, conclusion: 'T1结论' }, 'f1')),
    answer(
      '',
      call('create_topic', { title: '第二题' }, 't2'),
      call('select_speaker', { topic: 'T2', member: 'P1', question: '问题二' }, 's4'),
    ),
    answer('T2甲'),
    answer(
      '',
      call('finish_topic', { topic: 'T2', converged: true, conclusion: 'T2结论' }, 'f2'),
      call('finish_discussion', { summary: '完成' }),
    ),
    answer('结束'),
  ]);
  t.after(() => s.close());
  const workflowId = s.library.publish('workflows', {
    name: '长材料讨论',
    graph: debateWorkflow({ rounds: 12 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '讨论', material } })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const members = memberTasks(requests);
  assert.equal(members.length, 4);
  for (const { task } of members) {
    const text = JSON.stringify(task);
    assert.ok(!text.includes(long), '完整长材料不应进入成员输入');
    assert.ok(!text.includes(requirementText), '完整需求条目不应进入成员输入');
    assert.deepEqual(task.material.material.brief, {
      omitted: true,
      length: long.length,
      preview: task.material.material.brief.preview,
    });
    assert.deepEqual(task.material.material.candidate.requirements, ['R-1']);
    assert.deepEqual(task.material.material.candidate.sections, [
      { id: 'S1', title: '正文', length: long.length },
    ]);
  }
  const repeated = members[2].task;
  assert.equal(repeated.topic.id, 'T1');
  assert.deepEqual(
    repeated.messages.map((message: any) => message.text),
    ['T1乙'],
  );
  const crossTopic = members[3].task;
  assert.equal(crossTopic.topic.id, 'T2');
  assert.deepEqual(crossTopic.messages, []);
  assert.match(JSON.stringify(crossTopic.conclusions), /T1结论/);
  assert.ok(!JSON.stringify(crossTopic).includes('T1甲第一次'));
});
test('讨论主持人与模板成员均不继承角色技能/MCP 绑定', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer(
      '',
      call('create_topic', { title: '标题' }, 't1'),
      call('create_participant', { template: 'bound-member' }, 'p1'),
      call('select_speaker', { topic: 'T1', member: 'P1', question: '议题' }, 's1'),
    ),
    answer('成员发言'),
    answer('', call('finish_topic', { topic: 'T1', converged: true, conclusion: '结论' }), call('finish_discussion', { summary: '完成' })),
    answer('结束'),
  ]);
  t.after(() => s.close());
  const marker = await bindCapabilities(t, s, workspaceId, dir);
  const binding = {
    systemPrompt: '按当前材料与工具完成工作。',
    tools: ['ask_user'],
    skills: [
      { id: 'auto-skill', source: 'project-agents', mode: 'auto' as const, required: true },
      { id: 'always-skill', source: 'project-agents', mode: 'always' as const, required: true },
    ],
    mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand' as const, required: true }],
  };
  s.library.publish('agent-templates', { ...binding, name: '绑定主持人' }, 'bound-host');
  s.library.publish('agent-templates', { ...binding, name: '绑定成员' }, 'bound-member');
  const workflowId = s.library.publish('workflows', {
    name: '绑定讨论',
    graph: debateWorkflow({ host: 'bound-host', participants: ['bound-member'], rounds: 4 }),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { goal: '讨论' } })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  assert.ok(requests.length >= 3);
  for (const request of requests) {
    const names = request.tools?.map((tool) => tool.name) ?? [];
    assert.ok(!names.includes('skill'), JSON.stringify(names));
    assert.ok(!names.includes('read_skill_resource'), JSON.stringify(names));
    assert.ok(!names.some((name) => name.startsWith('mcp__')), JSON.stringify(names));
    assert.ok(!JSON.stringify(request.messages).includes(marker));
    assert.ok(!JSON.stringify(request.messages).includes('可用技能目录'));
  }
});
