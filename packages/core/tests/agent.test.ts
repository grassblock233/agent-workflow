import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Service } from '@weave/core';
import type { AgentDefinition, Graph } from '@weave/core/public';
import { agentTask } from '../src/agent-helpers';
import { contextGrants } from '../src/contexts';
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

test('agentTask 按定义拼装任务文本并校验输入', () => {
  const plain: AgentDefinition = { name: '普通', systemPrompt: '回答' };
  assert.deepEqual(agentTask(plain, { task: '  检查文件  ' }), {
    task: '  检查文件  ',
    values: { task: '  检查文件  ' },
  });
  assert.throws(() => agentTask(plain, {}), /MISSING_REQUIRED_INPUT task/);
  assert.throws(() => agentTask(plain, { task: '' }), /MISSING_REQUIRED_INPUT task/);
  assert.throws(() => agentTask(plain, { task: '   ' }), /MISSING_REQUIRED_INPUT task/);

  const custom: AgentDefinition = {
    name: '自定义',
    systemPrompt: '执行',
    inputs: [
      { name: 'task', type: 'String' },
      { name: 'count', type: 'Number', required: false },
      { name: 'role', type: 'String', defaultValue: '实现者' },
    ],
  };
  assert.deepEqual(agentTask(custom, { task: '实现功能', count: 3 }), {
    task:
      '实现功能\n\n附加输入：\n' +
      JSON.stringify({ count: 3, role: '实现者' }, null, 2),
    values: { task: '实现功能', count: 3, role: '实现者' },
  });
  assert.deepEqual(agentTask(custom, { task: '实现功能' }), {
    task: '实现功能\n\n附加输入：\n' + JSON.stringify({ role: '实现者' }, null, 2),
    values: { task: '实现功能', role: '实现者' },
  });
  assert.throws(() => agentTask(custom, {}), /MISSING_REQUIRED_INPUT task/);
  assert.throws(() => agentTask(custom, { task: '实现功能', count: 'x' }), /PORT_TYPE count Number/);

  const noTask: AgentDefinition = {
    name: '无任务输入',
    systemPrompt: '执行',
    inputs: [
      { name: 'name', type: 'String' },
      { name: 'size', type: 'Number', defaultValue: 2 },
      { name: 'note', type: 'String', required: false },
    ],
  };
  assert.deepEqual(agentTask(noTask, { name: '甲' }), {
    task: JSON.stringify({ name: '甲', size: 2 }, null, 2),
    values: { name: '甲', size: 2 },
  });
  assert.throws(() => agentTask(noTask, {}), /MISSING_REQUIRED_INPUT name/);

  const file: AgentDefinition = {
    name: '文件输入',
    systemPrompt: '执行',
    inputs: [{ name: 'source', type: 'File' }, { name: 'target', type: 'Directory', required: false }],
  };
  assert.deepEqual(agentTask(file, { source: '/tmp/a.txt' }), {
    task: JSON.stringify({ source: '/tmp/a.txt' }, null, 2),
    values: { source: '/tmp/a.txt' },
  });
  assert.throws(() => agentTask(file, { source: '' }), /MISSING_REQUIRED_INPUT source/);
  assert.throws(() => agentTask(file, { source: 4 }), /PORT_TYPE source File/);
});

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
    contexts: [{ name: 'memory', access: 'read' }],
    agentManage: true,
  };
  const created = service.projects.createAgent(info.id, { id: 'role', value: definition });
  assert.equal(created.version, 1);
  const stored = service.projects.agent(info.id, 'role').value;
  assert.deepEqual(stored.inputs, definition.inputs);
  assert.deepEqual(stored.outputs, definition.outputs);
  assert.deepEqual(stored.contexts, definition.contexts);
  assert.equal(stored.agentManage, true);

  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String', count: 'Number?' } } },
      { id: 'agent', type: 'agent', config: { template: 'role' } },
      {
        id: 'out',
        type: 'end',
        config: { inputs: { text: 'String', verdict: 'JSON', report: 'String?' } },
      },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['in', 'count'], to: ['agent', 'count'] },
      { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
      { kind: 'data', from: ['agent', 'verdict'], to: ['out', 'verdict'] },
      { kind: 'data', from: ['agent', 'report'], to: ['out', 'report'] },
    ],
  };
  service.projects.createWorkflow(info.id, { id: 'role-wf', value: { name: '角色流程', graph } });
  assert.deepEqual(service.validateProject(info.id, graph), { valid: true });
  const entry = service.projects.libraryAgents(info.id).agents.find((row) => row.id === 'role')!;
  assert.equal(entry.value.agentManage, true);
  assert.deepEqual(entry.value.outputs, definition.outputs);

  // Required outputs need finish_task at validation time.
  service.projects.updateAgent(info.id, 'role', {
    value: { ...stored, enableFinishTask: false },
    expectedVersion: 1,
  });
  assert.match(failure(() => service.validateProject(info.id, graph)).message, /OUTPUTS_REQUIRE_FINISH_TASK/);
  service.projects.updateAgent(info.id, 'role', {
    value: { ...stored, enableFinishTask: true },
    expectedVersion: 2,
  });

  // A model without tool support cannot deliver named outputs even without explicit tools.
  service.library.publish(
    'models',
    { ...defaults.model, id: 'notools', name: '无工具模型', tools: false },
    'notools',
  );
  service.projects.updateAgent(info.id, 'role', {
    value: { ...stored, tools: [], model: 'notools' },
    expectedVersion: 3,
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
    { ...definition, contexts: [{ name: 'role' }] },
    { ...definition, contexts: [{ name: 'memory', access: 'all' }] },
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
  assert.deepEqual(storedGlobal.contexts, definition.contexts);
  assert.equal(storedGlobal.agentManage, true);
});

test('contextGrants 校验接口 access 兼容并折叠有效权限', () => {
  const def: AgentDefinition = {
    name: '权限角色',
    systemPrompt: '检查',
    contexts: [
      { name: 'ro', access: 'read' },
      { name: 'wo', access: 'write' },
      { name: 'rw', access: 'readwrite' },
    ],
  };
  assert.throws(
    () => contextGrants(def, { ro: { pool: 'p', access: 'write', scope: 'run' } }),
    /CONTEXT_ACCESS_DENIED ro/,
  );
  assert.throws(
    () => contextGrants(def, { wo: { pool: 'p', access: 'read', scope: 'run' } }),
    /CONTEXT_ACCESS_DENIED wo/,
  );
  assert.throws(
    () => contextGrants(def, { ro: { pool: '', access: 'read', scope: 'run' } }),
    /INVALID_CONTEXT_REF ro/,
  );
  assert.deepEqual(
    contextGrants(def, {
      ro: { pool: 'p', access: 'readwrite', scope: 'run' },
      wo: { pool: 'p', access: 'readwrite', scope: 'project' },
      rw: { pool: 'q', access: 'write', scope: 'workflow' },
    }),
    [
      { name: 'ro', pool: 'p', access: 'read', scope: 'run' },
      { name: 'wo', pool: 'p', access: 'write', scope: 'project' },
      { name: 'rw', pool: 'q', access: 'write', scope: 'workflow' },
    ],
  );
});
