import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Service } from '@weave/core';
import type { AgentDefinition, Graph } from '@weave/core/public';
import { model } from '../../../tests/fixtures/model';

const defaults = {
  provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' as const },
  model: {
    name: 'fixture',
    providerId: 'default',
    id: 'fixture',
    window: model.window,
    maxOutput: model.maxOutput,
  },
};
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave core agent '));
  const service = new Service({
    filename: join(root, 'state.db'),
    stateDir: join(root, 'local'),
    defaults,
  });
  t.after(async () => {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  return { service, dir };
}
function failure(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw Error('EXPECTED_FAILURE');
}

test('工程角色保留新字段并驱动动态端口、能力校验与缺失报告', async (t) => {
  const { service, dir } = setup(t);
  const info = service.projects.create({ name: '角色工程', path: dir('project'), templateId: 'blank' });
  const definition: AgentDefinition = {
    name: '审查角色',
    systemPrompt: '检查',
    tools: ['read_file'],
    model: 'default',
    inputs: [
      { name: 'task', type: 'String', required: true },
      { name: 'count', type: 'Number', required: false },
      { name: 'role', type: 'String', defaultValue: '审查者' },
    ],
    outputs: [
      { name: 'verdict', type: 'JSON', required: true },
      { name: 'report', type: 'String', required: false, kind: 'text' },
    ],
    agentManage: true,
  };
  const created = service.projects.createAgent(info.id, { id: 'role', value: definition });
  assert.equal(created.version, 1);
  const stored = service.projects.agent(info.id, 'role').value;
  assert.deepEqual(stored.inputs, definition.inputs);
  assert.deepEqual(stored.outputs, definition.outputs);
  assert.equal(stored.agentManage, true);

  const graph: Graph={nodes:[
    {id:'agent',type:'agent',config:{mode:'normal',template:'role',followRole:true,inputs:[{id:'task',label:'任务',default:'审查'}]}},
    {id:'out',type:'end',config:{inputs:[{id:'text',label:'正文'}]}}
  ],edges:[{id:'out-text',kind:'data',from:['agent','text'],to:['out','text']}]};
  service.projects.createWorkflow(info.id, { id: 'role-wf', value: { name: '角色流程', graph } });
  assert.deepEqual(service.validateProject(info.id, graph), { valid: true });
  const entry = service.projects.libraryAgents(info.id).agents.find((row) => row.id === 'role')!;
  assert.equal(entry.value.agentManage, true);
  assert.deepEqual(entry.value.outputs, definition.outputs);

  // 节点仅发布正文，角色中的命名输出不会成为画布端口。
  assert.equal(service.validateProject(info.id,graph).valid,true);
  service.library.publish(
    'models',
    { ...defaults.model, id: 'notools', name: '无工具模型', tools: false },
    'notools',
  );
  service.projects.updateAgent(info.id, 'role', {
    value: { ...stored, tools: ['read_file'], model: 'notools' },
    expectedVersion: 1,
  });
  assert.match(failure(() => service.validateProject(info.id, graph)).message, /TOOLS_NOT_SUPPORTED/);
  assert.ok(
    service.projects
      .info(info.id)
      .missing.some((row) => row.id === 'notools' && row.reason.includes('MODEL_TOOLS_UNSUPPORTED')),
  );

  // Definition validation covers ports, kinds and context access on save and publish.
  for (const bad of [
    { ...definition, outputs: [{ name: 'text', type: 'String' }] },
    { ...definition, outputs: [{ name: 'v', type: 'String', kind: 'other' }] },
    { ...definition, inputs: [{ name: 'x', type: 'String' }, { name: 'x', type: 'Number' }] },
    { ...definition, agentManage: 'yes' },
  ])
    assert.throws(
      () => service.projects.createAgent(info.id, { value: bad as unknown as AgentDefinition }),
      /INVALID_AGENT_TEMPLATE/,
    );
  assert.throws(
    () =>
      service.library.publish(
        'agent-templates',
        { ...definition, outputs: [{ name: 'data', type: 'JSON' }] } as AgentDefinition,
      ),
    /INVALID_AGENT_TEMPLATE/,
  );
  const global = service.library.publish('agent-templates', {
    ...definition,
    name: '全局审查角色',
  });
  const storedGlobal = service.library.current('agent-templates', global.id).value;
  assert.deepEqual(storedGlobal.inputs, definition.inputs);
  assert.deepEqual(storedGlobal.outputs, definition.outputs);
  assert.equal(storedGlobal.agentManage, true);
});
