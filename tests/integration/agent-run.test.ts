import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Service, defaultGrants } from '@weave/core';
import type { AgentDefinition, Graph } from '@weave/core/public';
import type { Model, Reply, Request } from '@weave/llm-api';
import { answer, call, model, scripted } from '../fixtures/model';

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
function harness(t: TestContext, ...responses: (Reply | ((r: Request) => Reply))[]) {
  const dir = mkdtempSync(join(tmpdir(), 'weave agent run '));
  emptyRepository(dir);
  writeFileSync(join(dir, 'a.txt'), 'alpha\nbeta\n');
  const { client, requests } = scripted(...responses);
  const service = new Service({
    filename: join(dir, 'state.db'),
    stateDir: join(dir, 'local'),
    defaults,
    client: (m: Model) => ({ ...client, model: m }),
  });
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = service.library.publish('workspaces', {
    name: '工作区',
    path: dir,
    grants: defaultGrants,
  });
  return { service, workspace, requests };
}
function taskText(request: Request) {
  let text = '';
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const item = block as { type?: string; text?: string };
      if (item.type === 'text' && typeof item.text === 'string') text += item.text + '\n';
    }
  }
  return text;
}

test('普通 Agent 串联文件工具和保存的材料，仅输出正文', async (t) => {
  const { service, workspace, requests } = harness(
    t,
    answer('读取文件', call('read_file', { path: 'a.txt' })),
    answer('审查完成'),
  );
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'input', config: { value: '检查 a.txt' } },
      {
        id: 'agent',
        type: 'agent',
        config: {
          mode: 'normal',
          definition: { name: '审查角色', systemPrompt: '检查文件', tools: ['read_file'] },
          inputs: [
            { id: 'task', label: '任务' },
            { id: 'count', label: '行数', default: '2' },
          ],
        },
      },
      { id: 'out', type: 'end', config: { inputs: [{ id: 'text', label: '正文' }] } },
    ],
    edges: [
      { id: 'a', kind: 'data', from: ['in', 'value'], to: ['agent', 'task'] },
      { id: 'b', kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
    ],
  };
  const flow = service.library.publish('workflows', { name: '审查流程', graph });
  const started = await service.start({ workflowId: flow.id, workspaceId: workspace.id });
  await service.idle();
  const view = service.snapshot(started.id);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { text: '审查完成' });
  assert.equal(requests.length, 2);
  assert.match(taskText(requests[0]), /检查 a\.txt[\s\S]*行数[\s\S]*2/);
  assert.match(JSON.stringify(requests[1].messages), /alpha/);
  graph.edges[1] = { id: 'b', kind: 'data', from: ['agent', 'verdict'], to: ['out', 'text'] };
  assert.throws(() => service.validate(graph), /INVALID_PORT/);
});

for (const keepContext of [false, true])
  test('普通 Agent 反馈轮次按实例设置保留对话 ' + keepContext, async (t) => {
    const { service, workspace, requests } = harness(t, answer('初稿'), answer('修订稿'));
    const graph = {
      nodes: [
        {
          id: 'author',
          type: 'agent',
          config: {
            mode: 'normal',
            keepContext,
            definition: { name: '作者', systemPrompt: '起草' },
            inputs: [{ id: 'feedback', label: '退回意见', required: false }],
          },
        },
        {
          id: 'gate',
          type: 'condition',
          config: {
            inputs: [{ id: 'text', label: '正文' }],
            predicate: { input: 'text', op: 'eq', value: '修订稿' },
          },
        },
        { id: 'end', type: 'end', config: { inputs: [{ id: 'text', label: '结果' }] } },
      ],
      edges: [
        { id: 'draft', kind: 'data', from: ['author', 'text'], to: ['gate', 'text'] },
        { id: 'retry', kind: 'feedback', from: ['gate', 'no'], to: ['author', 'feedback'], limit: 1 },
        { id: 'result', kind: 'data', from: ['gate', 'yes'], to: ['end', 'text'] },
      ],
    } as unknown as Graph;
    const workflowId = service.library.publish('workflows', { name: '对话', graph }).id;
    const started = await service.start({ workflowId, workspaceId: workspace.id });
    await service.idle();
    const view = service.snapshot(started.id);
    assert.equal(view.status, 'completed', view.reason);
    assert.equal(view.output?.text, '修订稿');
    assert.equal(requests.length, 2);
    assert.match(taskText(requests[1]), /退回意见[\s\S]*初稿/);
    assert.equal(
      requests[1].messages.some((m) => m.role === 'assistant'),
      keepContext,
    );
    if (keepContext) {
      graph.nodes[0].config.stage = 'review';
      assert.throws(() => service.validate(graph), /INVALID_CONTEXT/);
    }
  });
