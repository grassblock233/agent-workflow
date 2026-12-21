import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Service } from '@weave/core';
import type { Graph, Values } from '@weave/core/public';
import { environment, reply, selection, secondSelection, closeTopic } from '../fixtures/business';
import { answer, call } from '../fixtures/model';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));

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
  assert.equal(builtIn.graph.nodes.find(n=>n.id==="chat")?.config.kind,"atomic");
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
  assert.equal(nodes.find(node=>node.type==='input')?.config.value,'');
  assert.deepEqual(nodes.find(node=>node.type==='end')?.config.inputs,[{id:'text',label:'讨论结论'}]);
  s.validateProject(project.id, workflow.value.graph, 'run', 'group-chat');
  const invalid = (config: Values) => {
    const graph = structuredClone(workflow.value.graph);
    graph.nodes.find((node) => node.id === 'chat')!.config = {kind:'atomic',
      name: 'group-chat',
      ...config,
    };
    return graph;
  };
  const check = (config: Values, code: RegExp) =>
    assert.throws(() => s.validateProject(project.id, invalid(config), 'run', 'group-chat'), code);
  check({agenda:['']}, /INVALID_FIELD/);
  check({speechRule:'round-robin'}, /INVALID_DISCUSSION/);
  check({arbitration:'yes'}, /INVALID_DISCUSSION/);
  check({ rounds: 0 }, /INVALID_LIMIT/);
  check({ maxTopics: 1.5 }, /INVALID_LIMIT/);
  check({ participants: ['missing'] }, /RESOURCE_NOT_FOUND/);
  check({ host: 'missing' }, /RESOURCE_NOT_FOUND/);
  check({ rounds: 1, unexpected: true }, /INVALID_FIELD/);
});

test('群聊主持人、受邀成员和临时成员独立使用文件工具，只有最终发言共享', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer('', call('glob', { pattern: '*.md' })),
    answer('',
      call('create_topic', { title: '重试策略' }),
      call('create_participant', { template: 'analyst' }, 'invite'),
      call('create_participant', { role: '测试' }, 'temporary'),
      selection(),
    ),
    answer('', call('grep', { pattern: 'retry', include: '*.md' })),
    answer('找到配置'),
    answer('', secondSelection()),
    answer('', call('read_file', { path: 'policy.md' })),
    answer('重试三次'),
    answer('', closeTopic(), call('finish_discussion', { summary: '已核实' })),
    answer('完成'),
  ]);
  t.after(() => s.close());
  writeFileSync(join(dir, 'policy.md'), 'retry=3\ninternal-marker');
  const graph = structuredClone(s.library.current('workflows', 'group-chat').value.graph);
  graph.nodes[0].config.value = '确认重试策略';
  const workflowId = s.library.publish('workflows', { name: '查阅工程', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  for (const index of [0, 2, 5]) {
    const tools = requests[index].tools?.map(tool => tool.name) ?? [];
    for (const name of ['glob', 'grep', 'read_file'])
      assert.equal(tools.filter(tool => tool === name).length, 1);
    assert.ok(!tools.some(name => ['write_file', 'apply_patch', 'shell'].includes(name)));
    assert.equal(tools.includes('ask_user'), index === 0);
  }
  assert.match(JSON.stringify(requests[1].messages), /policy.md/);
  assert.match(JSON.stringify(requests[3].messages), /retry=3/);
  assert.match(JSON.stringify(requests[6].messages), /internal-marker/);
  assert.doesNotMatch(JSON.stringify(requests[7].messages), /internal-marker/);
  assert.doesNotMatch(JSON.stringify(view.discussion), /internal-marker/);
});

test('群聊新增工具遵守工程读取禁令，拒绝后仍可继续讨论', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer('', call('create_topic', { title: '配置' }),
      call('create_participant', { role: '核对者' }), selection()),
    answer('', call('read_file', { path: 'private.md' })),
    answer('无法核实'),
    answer('', closeTopic(), call('finish_discussion', { summary: '缺少依据' })),
    answer('待核实'),
  ]);
  t.after(() => s.close());
  writeFileSync(join(dir, 'private.md'), 'forbidden-marker');
  const { value: workspace, version } = s.library.current('workspaces', workspaceId);
  s.library.publish('workspaces', {
    ...workspace, grants: { ...workspace.grants, read_file: 'deny' },
  }, workspaceId, version);
  const graph = structuredClone(s.library.current('workflows', 'group-chat').value.graph);
  graph.nodes[0].config.value = '核实配置';
  graph.nodes[1].config.minSpeakers = 1;
  const workflowId = s.library.publish('workflows', { name: '读取受限', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.match(JSON.stringify(requests[2].messages), /FORBIDDEN/);
  assert.doesNotMatch(JSON.stringify(requests), /forbidden-marker/);
});

test('群聊成员只交付发言正文，空白时原调用无工具补写一次', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer('', call('create_topic', { title: '范围' }),
      call('create_participant', { role: '测试' }), selection()),
    answer('  '),
    answer('核验边界'),
    answer('', closeTopic(), call('finish_discussion', { summary: '已核实' })),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const graph = structuredClone(s.library.current('workflows', 'group-chat').value.graph);
  graph.nodes[0].config.value = '确认范围';
  const workflowId = s.library.publish('workflows', { name: '补写发言', graph }).id;
  const { runId } = await s.start({ workspaceId, workflowId });
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.ok(!requests[1].tools?.some((tool) => tool.name === 'finish_task'));
  assert.deepEqual(requests[2].tools ?? [], []);
  const speeches = view.discussion.filter((row) => row.type === 'discussion.speech');
  assert.equal(speeches.length, 1);
  assert.equal((speeches[0].detail as Values).text, '核验边界');
});
