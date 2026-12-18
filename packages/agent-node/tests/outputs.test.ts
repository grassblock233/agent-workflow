import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advance,
  agentOutputs,
  agentPorts,
  binding,
  createInstance,
  invoke,
  validateAgentDefinition,
  type AgentDefinition,
} from '@weave/agent-node';
import { Registry } from '@weave/tool';
import { answer, call, model, scripted } from '../../../tests/fixtures/model';

const base: AgentDefinition = {
  name: '审查',
  systemPrompt: '检查文件',
  outputs: [{ name: 'verdict', type: 'JSON', required: true }],
};
const noTools = { ...model, tools: false };
const empty = () => new Registry();

test('AgentDefinition 新字段校验与端口/输出纯函数', () => {
  const def: AgentDefinition = {
    name: '组合角色',
    systemPrompt: '检查',
    inputs: [
      { name: 'task', type: 'String', required: true },
      { name: 'count', type: 'Number', required: false },
      { name: 'role', type: 'String', defaultValue: '实现者' },
    ],
    outputs: [
      { name: 'verdict', type: 'JSON' },
      { name: 'report', type: 'String', required: false, kind: 'text' },
    ],
    agentManage: true,
  };
  assert.doesNotThrow(() => validateAgentDefinition(def));
  assert.deepEqual(agentPorts({ name: 'a', systemPrompt: 'b' }), {
    inputs: { task: 'String' },
    outputs: { text: 'String', data: 'JSON' },
  });
  assert.deepEqual(agentPorts(def), {
    inputs: {
      task: 'String',
      count: 'Number?',
      role: 'String?',
    },
    outputs: { text: 'String', verdict: 'JSON', report: 'String?' },
  });
  const bad: Partial<AgentDefinition>[] = [
    { inputs: [{ name: 'a', type: 'Unknown' }] },
    { inputs: [{ name: 'a', type: 'String' }, { name: 'a', type: 'Number' }] },
    { inputs: [{ name: 'bad name', type: 'String' }] },
    { inputs: [{ name: 'a', type: 'String', required: 'yes' as unknown as boolean }] },
    { inputs: [{ name: 'a', type: 'String', defaultValue: Number.NaN }] },
    { inputs: [{ name: 'a', type: 'String', defaultValue: () => 1 }] },
    { outputs: [{ name: 'text', type: 'String' }] },
    { outputs: [{ name: 'data', type: 'JSON' }] },
    { outputs: [{ name: 'out', type: 'String', kind: 'other' as never }] },
    { outputs: [{ name: 'out', type: 'String' }, { name: 'out', type: 'Number' }] },
    { agentManage: 'yes' as unknown as boolean },
  ];
  for (const patch of bad)
    assert.throws(() => validateAgentDefinition({ ...def, ...patch }), /INVALID_AGENT/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(
    () =>
      validateAgentDefinition({
        ...def,
        inputs: [{ name: 'a', type: 'JSON', defaultValue: cyclic }],
      }),
    /INVALID_AGENT/,
  );
});

test('agentOutputs 区分最终回复与命名输出，未提交输出不补空值', () => {
  const plain: AgentDefinition = { name: 'a', systemPrompt: 'b' };
  assert.deepEqual(agentOutputs(plain, '回复', { foo: 1 }), { text: '回复', data: { foo: 1 } });
  const custom: AgentDefinition = {
    name: 'a',
    systemPrompt: 'b',
    outputs: [
      { name: 'verdict', type: 'JSON' },
      { name: 'report', type: 'String', required: false },
    ],
  };
  assert.deepEqual(
    agentOutputs(custom, '完成', {
      'output:verdict': { passed: true },
      'output:report': '说明',
      other: 2,
    }),
    { text: '完成', verdict: { passed: true }, report: '说明' },
  );
  assert.deepEqual(agentOutputs(custom, undefined, { 'output:verdict': { passed: true } }), {
    text: '',
    verdict: { passed: true },
  });
  assert.deepEqual(agentOutputs(custom, '完成', {}), { text: '完成' });
});

test('binding 保留旧校验并拦截输出所需能力', () => {
  assert.throws(
    () => binding({ ...base, enableFinishTask: false }, model, empty()),
    /OUTPUTS_REQUIRE_FINISH_TASK/,
  );
  assert.doesNotThrow(() =>
    binding(
      {
        name: '可选输出',
        systemPrompt: 'x',
        enableFinishTask: false,
        outputs: [{ name: 'note', type: 'String', required: false }],
      },
      model,
      empty(),
    ),
  );
  assert.throws(() => binding(base, noTools, empty()), /TOOLS_NOT_SUPPORTED/);
  assert.throws(
    () => binding({ ...base, tools: ['read_file'] }, noTools, empty()),
    /TOOLS_NOT_SUPPORTED/,
  );
  assert.throws(
    () => binding({ ...base, parallel: 0 }, model, empty()),
    /INVALID_AGENT/,
  );
  assert.throws(
    () => binding({ ...base, maxSteps: 0 }, model, empty()),
    /INVALID_AGENT/,
  );
});

test('finish_task 提交命名输出、未知输出与缺必填输出', async () => {
  const a = createInstance('test', base, model);
  const i = invoke(a, '检查');
  const { client } = scripted(
    answer('完成', call('finish_task', { outputs: { verdict: { passed: true, issues: [] } } })),
  );
  await advance(a, i.id, { client, tools: empty() });
  assert.equal(i.status, 'completed');
  assert.equal(i.completion, 'explicit');
  assert.deepEqual(i.output?.data, { 'output:verdict': { passed: true, issues: [] } });
  assert.deepEqual(i.requests[0].batch!.entries[0].result, {
    status: 'success',
    data: { finished: true },
    modelContent: '{"finished":true}',
  });

  const unknown = createInstance('test', base, model);
  const u = invoke(unknown, '检查');
  const first = scripted(
    answer('尝试', call('finish_task', { outputs: { verdict: { passed: false }, extra: 1 } })),
    answer('结束'),
  );
  await advance(unknown, u.id, { client: first.client, tools: empty() });
  const failed = u.requests[0].batch!.entries[0].result!;
  assert.equal(failed.status, 'error');
  if (failed.status === 'error') assert.equal(failed.code, 'UNKNOWN_OUTPUT extra');
  assert.equal(u.commits['output:verdict'], undefined, '未知输出时不写入部分成果');
  assert.equal(u.status, 'completed');
  assert.equal(u.completion, 'natural');

  const missing: AgentDefinition = {
    name: '审查',
    systemPrompt: '检查',
    outputs: [
      { name: 'verdict', type: 'JSON' },
      { name: 'report', type: 'String' },
    ],
  };
  const b = createInstance('test', missing, model);
  const m = invoke(b, '检查');
  const second = scripted(
    answer('', call('finish_task', { outputs: { verdict: { passed: false } } })),
    answer('', call('finish_task', { outputs: { report: '补交' } })),
  );
  await advance(b, m.id, { client: second.client, tools: empty() });
  const miss = m.requests[0].batch!.entries[0].result!;
  assert.equal(miss.status, 'error');
  if (miss.status === 'error') assert.equal(miss.code, 'MISSING_REQUIRED_OUTPUT report');
  assert.equal(m.status, 'completed');
  assert.equal(m.completion, 'explicit');
  assert.deepEqual(m.output?.data, {
    'output:verdict': { passed: false },
    'output:report': '补交',
  });

  const retry = createInstance('test', missing, model);
  const r = invoke(retry, '检查');
  const third = scripted(
    answer('', call('finish_task', { outputs: { verdict: { passed: false } } })),
    answer(
      '',
      call('finish_task', { outputs: { verdict: { passed: false }, report: '完整重试' } }),
    ),
  );
  await advance(retry, r.id, { client: third.client, tools: empty() });
  assert.equal(r.status, 'completed');
  assert.equal(r.completion, 'explicit');
  assert.deepEqual(r.output?.data, {
    'output:verdict': { passed: false },
    'output:report': '完整重试',
  });
});

test('无自定义 outputs 的定义仍保留旧 finish_task({}) 并拒绝非空 outputs', async () => {
  const plain: AgentDefinition = { name: '普通', systemPrompt: '回答' };
  const a = createInstance('test', plain, model);
  const i = invoke(a, '回答');
  const { client } = scripted(answer('好了', call('finish_task', {})));
  await advance(a, i.id, { client, tools: empty() });
  assert.equal(i.status, 'completed');
  assert.equal(i.completion, 'explicit');
  assert.deepEqual(i.output, { text: '好了', data: {} });

  const b = createInstance('test', plain, model);
  const j = invoke(b, '回答');
  const extra = scripted(
    answer('', call('finish_task', { outputs: { note: 'x' } })),
    answer('结束'),
  );
  await advance(b, j.id, { client: extra.client, tools: empty() });
  const failed = j.requests[0].batch!.entries[0].result!;
  assert.equal(failed.status, 'error');
  if (failed.status === 'error') assert.equal(failed.code, 'UNKNOWN_OUTPUT note');
  assert.equal(j.commits['output:note'], undefined);
  assert.equal(j.status, 'completed');
  assert.equal(j.completion, 'natural');
});

test('finish_task 仍要求唯一工具调用', async () => {
  const a = createInstance('test', base, model);
  const i = invoke(a, '检查');
  const { client } = scripted(
    answer(
      '',
      call('finish_task', { outputs: { verdict: { passed: true } } }),
      call('read_file', { path: 'a.txt' }),
    ),
    answer('结束'),
  );
  // The second call is not bound; both entries exist, so finish_task rejects mixed batches.
  await advance(a, i.id, { client, tools: empty() });
  const entries = i.requests[0].batch!.entries;
  assert.equal(entries.length, 2);
  const result = entries[0].result!;
  assert.equal(result.status, 'error');
  if (result.status === 'error') assert.equal(result.code, 'FINISH_MUST_BE_ONLY_CALL');
  assert.equal(i.commits['output:verdict'], undefined);
  assert.equal(i.status, 'completed');
  assert.equal(i.completion, 'natural');
});
