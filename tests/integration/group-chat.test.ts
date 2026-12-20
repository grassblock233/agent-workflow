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
