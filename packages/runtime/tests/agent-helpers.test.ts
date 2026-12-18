import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentDefinition } from '@weave/contracts';
import { agentTask } from '../src/agent-helpers';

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
