import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, createInstance, invoke } from '@weave/agent-node';
import { estimate } from '@weave/context';
import { message } from '@weave/llm-api';
import { basePrompt } from '@weave/system-prompt';
import { define, ok, Registry, schema } from '@weave/tool';
import { answer, model, scripted } from '../../../tests/fixtures/model';

test('业务请求以最终工具集合组装系统词并纳入估算，角色和环境历史保持原样', async () => {
  const role = '  角色原文 {{literal}} \n';
  const instance = createInstance('test', {
    name: '检查者',
    systemPrompt: role,
    tools: ['fixture_read'],
    optionalTools: ['fixture_write', 'fixture_missing'],
    outputs: [{ name: 'report', type: 'String', required: false }],
  }, model, ['环境材料']);
  const guide = {
    id: 'fixture',
    order: 300,
    render: (available: ReadonlySet<string>) =>
      available.has('fixture_write') ? '读写指导' : '只读指导',
  };
  const add = (name: string) => define(name, name, schema({}), () => ok({}), { guidance: guide });
  const first = invoke(instance, '本次任务');
  const { client, requests } = scripted(answer('完成'), answer('再次完成'));
  await advance(instance, first.id, {
    client,
    tools: new Registry([add('fixture_read'), add('fixture_write')]),
  });
  const request = requests[0];
  assert.deepEqual(request.tools?.map(({ name }) => name), ['fixture_read', 'fixture_write', 'finish_task']);
  assert.deepEqual(Object.keys(request.tools![0]).sort(), ['description', 'name', 'parameters']);
  assert.deepEqual(request.messages.slice(0, 3), [
    message([
      basePrompt,
      role,
      '读写指导',
      '使用 finish_task 结束任务时，将它作为本响应唯一的工具调用。可在同一响应中发送正文。若提交失败，按返回的问题修正后再提交。 在 outputs 中按名称提交：report（可选）。',
    ].join('\n\n'), 'system'),
    message('环境材料'),
    message('本次任务'),
  ]);
  assert.deepEqual(first.requests[0].promptSections, ['base', 'role', 'fixture', 'delivery']);
  assert.equal(first.requests[0].estimate?.local, estimate(model, request.messages, request.tools!, model.maxOutput, {}).local);

  const second = invoke(instance, '下一次任务');
  await advance(instance, second.id, { client, tools: new Registry([add('fixture_read')]) });
  const system = JSON.stringify(requests[1].messages[0]);
  assert.match(system, /只读指导/);
  assert.doesNotMatch(system, /读写指导/);
  assert.deepEqual(instance.memory.base, [message(role, 'system'), message('环境材料')]);
  assert.equal(instance.definition.systemPrompt, role);
});

test('不支持工具的模型按可见能力组装基础段和角色段', async () => {
  const textModel = { ...model, tools: false };
  const instance = createInstance('test', {
    name: '写作者', systemPrompt: '写正文', optionalTools: ['fixture'],
  }, textModel);
  const invocation = invoke(instance, '撰写');
  const { client, requests } = scripted(answer('完成'));
  const tool = define('fixture', '测试工具', schema({}), () => ok({}), {
    guidance: { id: 'fixture', order: 300, render: () => '不可见工具指导' },
  });
  await advance(instance, invocation.id, { client: { ...client, model: textModel }, tools: new Registry([tool]) });
  assert.deepEqual(requests[0].tools, []);
  assert.deepEqual(requests[0].messages[0], message(basePrompt + '\n\n写正文', 'system'));
  assert.deepEqual(invocation.requests[0].promptSections, ['base', 'role']);
});
