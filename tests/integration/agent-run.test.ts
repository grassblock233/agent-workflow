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

test('Agent 节点动态端口：任务拼装、工具调用与命名输出映射', async (t) => {
  const definition: AgentDefinition = {
    name: '审查角色',
    systemPrompt: '检查文件',
    tools: ['read_file'],
    inputs: [
      { name: 'task', type: 'String', required: true },
      { name: 'count', type: 'Number', required: false },
      { name: 'role', type: 'String', defaultValue: '审查者' },
    ],
    outputs: [
      { name: 'verdict', type: 'JSON', required: true },
      { name: 'report', type: 'String', required: false, kind: 'text' },
    ],
  };
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String', count: 'Number?' } } },
      { id: 'agent', type: 'agent', config: { definition } },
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
  const { service, workspace, requests } = harness(
    t,
    answer('读取文件', call('read_file', { path: 'a.txt' })),
    answer('审查完成', call('finish_task', { outputs: { verdict: { passed: true, issues: [] } } })),
  );
  const flow = service.library.publish('workflows', { name: '审查流程', graph });
  const started = await service.start({
    workflowId: flow.id,
    workspaceId: workspace.id,
    inputs: { task: '检查 a.txt', count: 2 },
  });
  await service.idle();
  const view = service.snapshot(started.id);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(view.output, { text: '审查完成', verdict: { passed: true, issues: [] } });
  assert.equal(requests.length, 2);
  const task = taskText(requests[0]);
  assert.match(task, /检查 a\.txt/);
  assert.match(task, /附加输入/);
  assert.match(task, /"count": 2/);
  assert.match(task, /"role": "审查者"/);
});

test('Agent 节点缺少必填输出时节点失败并可定位到节点', async (t) => {
  const definition: AgentDefinition = {
    name: '审查角色',
    systemPrompt: '检查文件',
    tools: [],
    inputs: [{ name: 'task', type: 'String', required: true }],
    outputs: [{ name: 'verdict', type: 'JSON', required: true }],
  };
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'agent', type: 'agent', config: { definition } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String', verdict: 'JSON' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['agent', 'text'], to: ['out', 'text'] },
      { kind: 'data', from: ['agent', 'verdict'], to: ['out', 'verdict'] },
    ],
  };
  const { service, workspace, requests } = harness(t, answer('审查完毕'));
  const flow = service.library.publish('workflows', { name: '缺输出流程', graph });
  const started = await service.start({
    workflowId: flow.id,
    workspaceId: workspace.id,
    inputs: { task: '检查' },
  });
  await service.idle();
  assert.equal(requests.length, 1);
  const view = service.snapshot(started.id);
  assert.equal(view.status, 'failed');
  assert.match(view.reason ?? '', /MISSING_REQUIRED_OUTPUT verdict/);
  const slot = view.graph.slots.find((row) => row.node === 'agent')!;
  assert.equal(slot.status, 'failed');
  assert.equal(slot.reason, 'MISSING_REQUIRED_OUTPUT verdict');
  assert.equal(slot.output, undefined);
  assert.equal(view.output, undefined);
});
