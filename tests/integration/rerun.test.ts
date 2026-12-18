import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { Conflict } from '@weave/dao';
import type { AgentDefinition, Graph, Node, Snapshot, Values } from '@weave/core/public';
import type { Request } from '@weave/llm-api';
import { answer, call, scripted } from '../fixtures/model';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));
const defaults = {
  provider: { name: 'fixture', baseURL: 'https://api.deepseek.com', protocol: 'chat' as const },
  model: {
    name: 'fixture',
    providerId: 'default',
    id: 'default',
    window: 128000,
    maxOutput: 8000,
  },
};
type Transport = ReturnType<typeof scripted>;
type Harness = {
  root: string;
  projectPath: string;
  project: ReturnType<Service['projects']['create']>;
  create(db?: string): Service;
  service: Service;
  use(next: Service): void;
};
function setup(t: TestContext, transport: Transport): Harness {
  const root = mkdtempSync(join(tmpdir(), 'weave rerun '));
  const projectPath = join(root, 'project');
  mkdirSync(projectPath, { recursive: true });
  const create = (db = 'state.db') =>
    new Service({
      filename: join(root, db),
      stateDir: join(root, 'local'),
      templates: TEMPLATES,
      defaults,
      client: (m) => ({ ...transport.client, model: m }),
    });
  let service = create();
  const project = service.projects.create({
    name: '局部重跑工程',
    path: projectPath,
    templateId: 'blank',
  });
  t.after(async () => {
    try {
      await service.close();
    } catch {
      // A fault-injection case may have intentionally closed the service already.
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    projectPath,
    project,
    create,
    get service() {
      return service;
    },
    use(next: Service) {
      service = next;
    },
  };
}
function node(id: string, type: Node['type'], config: Values, label?: string): Node {
  return { id, type, config, ...(label !== undefined ? { label } : {}) };
}
function role(name: string, extra: Partial<AgentDefinition> = {}): AgentDefinition {
  return { name, systemPrompt: name + ' 角色', tools: [], ...extra };
}
function agentNode(
  id: string,
  extra: Partial<AgentDefinition> = {},
  config: Values = {},
  label?: string,
): Node {
  return node(id, 'agent', { definition: role(id, extra), ...config }, label);
}
function chainGraph(labels: Record<string, string> = {}): Graph {
  return {
    nodes: [
      node('start', 'start', { outputs: { task: 'String' } }),
      agentNode('A', {}, {}, labels.A),
      agentNode('B', {}, {}, labels.B),
      agentNode('C', {}, {}, labels.C),
      node('end', 'end', { inputs: { text: 'String' } }),
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['A', 'task'] },
      { kind: 'data', from: ['A', 'text'], to: ['B', 'task'] },
      { kind: 'data', from: ['B', 'text'], to: ['C', 'task'] },
      { kind: 'data', from: ['C', 'text'], to: ['end', 'text'] },
    ],
  };
}
function createWorkflow(service: Service, projectId: string, id: string, graph: Graph, name = id) {
  return service.projects.createWorkflow(projectId, { id, value: { name, graph } });
}
function slot(view: Snapshot, nodeId: string) {
  const found = view.graph.slots.find((entry) => entry.node === nodeId);
  assert.ok(found, '缺少根帧槽 ' + nodeId);
  return found;
}
function requestText(request: Request): string {
  let text = '';
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const item = block as { type?: string; text?: string; content?: string };
      if (item.type === 'text' && typeof item.text === 'string') text += item.text + '\n';
      else if (item.type === 'tool-result' && typeof item.content === 'string') text += item.content + '\n';
    }
  }
  return text;
}
async function serve(t: TestContext, service: Service) {
  const server = createHttp(service).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('NO_ADDRESS');
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
  const auth = await fetch(base + 'session');
  const headers = {
    Cookie: auth.headers.get('set-cookie')!.split(';')[0],
    'X-Weave-CSRF': (await auth.json()).csrf,
    'Content-Type': 'application/json',
  };
  const request = async (method: string, route: string, body?: unknown) =>
    fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { request };
}

test('完整运行从中间节点重跑：复用已完成上游，重跑目标与后代，原运行不变', async (t) => {
  const transport = scripted(
    answer('甲完成'),
    answer('乙完成'),
    answer('丙完成'),
    answer('乙完成二'),
    answer('丙完成二'),
  );
  const h = setup(t, transport);
  const { service, project } = h;
  createWorkflow(service, project.id, 'chain', chainGraph({ B: '汇总' }), '链路流程');
  const started = service.startProject(project.id, {
    workflowId: 'chain',
    inputs: { task: '起点' },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  assert.equal(beforeView.output!.text, '丙完成');
  const before = structuredClone(beforeView);
  const beforeJob = structuredClone(service.load(started.runId));
  const target = slot(beforeView, 'B');

  const preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.projectId, project.id);
  assert.equal(preview.runId, started.runId);
  assert.equal(preview.slotId, target.id);
  assert.equal(preview.node, 'B');
  assert.equal(preview.label, '汇总');
  assert.equal(preview.only, false);
  assert.equal(preview.executable, true);
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start', 'A'],
  );
  assert.deepEqual(
    preview.reset.map((entry) => entry.node),
    ['B', 'C', 'end'],
  );
  assert.deepEqual(preview.skipped, []);
  assert.deepEqual(
    preview.upstream.map((entry) => entry.node),
    ['start', 'A'],
  );
  assert.deepEqual(preview.inputs, [
    { port: 'task', type: 'String', required: true, supplied: true, source: 'original' },
  ]);
  assert.deepEqual(preview.input, { task: '甲完成' });
  assert.deepEqual(preview.issues, []);
  assert.deepEqual(preview.operations, { unresolved: [], repeated: [] });
  assert.deepEqual(preview.changes.workflowVersion, {
    original: 1,
    current: 1,
    changed: false,
  });
  assert.equal(preview.changes.workspace, undefined);
  assert.equal(preview.changes.grants, undefined);
  assert.equal(transport.requests.length, 3);
  assert.equal(service.projects.runs(project.id).length, 1);
  assert.deepEqual(service.snapshot(started.runId), before);

  assert.throws(
    () =>
      service.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        expectedVersion: before.version - 1,
      }),
    (error: unknown) =>
      error instanceof Conflict &&
      error.message === 'VERSION_CONFLICT' &&
      error.currentVersion === before.version,
  );
  assert.equal(service.projects.runs(project.id).length, 1);

  const result = service.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    expectedVersion: before.version,
  });
  assert.notEqual(result.runId, started.runId);
  await service.idle();
  const next = service.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, '丙完成二');
  assert.equal(transport.requests.length, 5);
  const beforeA = slot(beforeView, 'A');
  const nextA = slot(next, 'A');
  assert.equal(nextA.id, beforeA.id);
  assert.deepEqual(nextA.output, beforeA.output);
  assert.equal(nextA.status, 'completed');
  const nextB = slot(next, 'B');
  const nextC = slot(next, 'C');
  assert.notEqual(nextB.id, target.id);
  assert.equal(nextB.status, 'completed');
  assert.equal(nextB.round, 1);
  assert.equal(nextC.status, 'completed');
  assert.equal(nextC.round, 1);
  assert.deepEqual(next.rerunOf, {
    runId: started.runId,
    slotId: target.id,
    node: 'B',
    label: '汇总',
  });
  assert.equal(next.title, '起点 · 从「汇总」重跑');
  assert.equal(next.workflowVersion, 1);
  assert.match(requestText(transport.requests[3]), /甲完成/);
  assert.deepEqual(service.snapshot(started.runId), before);
  assert.deepEqual(service.load(started.runId), beforeJob);
  const nextJob = service.load(result.runId);
  const created = nextJob.trace.find((entry) => entry.type === 'rerun.created');
  assert.ok(created);
  assert.deepEqual(created.detail, {
    runId: started.runId,
    slotId: target.id,
    newSlotId: nextB.id,
    node: 'B',
    label: '汇总',
    only: false,
    reusable: ['start', 'A'],
    reset: ['B', 'C', 'end'],
    skipped: [],
  });
  assert.deepEqual(nextJob.rerunOf, next.rerunOf);
});

test('only 单节点试跑：只执行目标，后代保持 skipped 并让运行完成', async (t) => {
  const transport = scripted(answer('甲完成'), answer('乙完成'), answer('丙完成'), answer('乙试跑'));
  const h = setup(t, transport);
  const { service, project } = h;
  createWorkflow(service, project.id, 'chain', chainGraph({ B: '汇总' }), '链路流程');
  const started = service.startProject(project.id, {
    workflowId: 'chain',
    inputs: { task: '起点' },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  const target = slot(beforeView, 'B');
  const oldC = slot(beforeView, 'C');
  const oldEnd = slot(beforeView, 'end');

  const preview = service.rerunPreview(project.id, started.runId, {
    slotId: target.id,
    only: true,
  });
  assert.equal(preview.only, true);
  assert.equal(preview.executable, true);
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start', 'A'],
  );
  assert.deepEqual(
    preview.reset.map((entry) => entry.node),
    ['B'],
  );
  assert.deepEqual(
    preview.skipped.map((entry) => entry.node),
    ['C', 'end'],
  );
  assert.deepEqual(
    preview.upstream.map((entry) => entry.node),
    ['start', 'A'],
  );
  assert.deepEqual(preview.issues, []);

  const result = service.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    only: true,
    expectedVersion: beforeView.version,
  });
  await service.idle();
  const next = service.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output, undefined);
  assert.equal(transport.requests.length, 4);
  assert.deepEqual(next.rerunOf, {
    runId: started.runId,
    slotId: target.id,
    node: 'B',
    label: '汇总',
    only: true,
  });
  assert.equal(next.title, '起点 · 试跑「汇总」');
  const nextB = slot(next, 'B');
  const skippedC = slot(next, 'C');
  const skippedEnd = slot(next, 'end');
  assert.notEqual(nextB.id, target.id);
  assert.equal(nextB.status, 'completed');
  assert.equal(nextB.input!.task, '甲完成');
  assert.equal(skippedC.status, 'skipped');
  assert.notEqual(skippedC.id, oldC.id);
  assert.equal(skippedC.child, undefined);
  assert.equal(skippedC.past, undefined);
  assert.equal(service.load(result.runId).run.root.slots.C.waits, undefined);
  assert.equal(skippedEnd.status, 'skipped');
  assert.notEqual(skippedEnd.id, oldEnd.id);
  const created = service.load(result.runId).trace.find((entry) => entry.type === 'rerun.created');
  assert.ok(created);
  assert.deepEqual((created.detail as Values).skipped, ['C', 'end']);
  assert.deepEqual((created.detail as Values).reset, ['B']);
  assert.equal(service.projects.runs(project.id).length, 2);
});

test('缺失输入：上游失败后从待执行目标重跑需补充输入，失败槽在新运行转为 skipped', async (t) => {
  const transport = scripted(answer('B完成'));
  const h = setup(t, transport);
  const { service, project } = h;
  const graph: Graph = {
    nodes: [
      node('start', 'start', { outputs: { data: 'JSON' } }),
      node('A', 'extract', { path: 'missing' }, '提取字段'),
      agentNode('B', { inputs: [{ name: 'source', type: 'JSON', required: true }] }, {}, '处理数据'),
      node('end', 'end', { inputs: { text: 'String' } }),
    ],
    edges: [
      { kind: 'data', from: ['start', 'data'], to: ['A', 'value'] },
      { kind: 'data', from: ['A', 'value'], to: ['B', 'source'] },
      { kind: 'data', from: ['B', 'text'], to: ['end', 'text'] },
    ],
  };
  createWorkflow(service, project.id, 'missing-input', graph, '缺失输入');
  const started = service.startProject(project.id, {
    workflowId: 'missing-input',
    inputs: { data: { ok: true } },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'failed');
  assert.equal(transport.requests.length, 0);
  const target = slot(beforeView, 'B');
  const preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, false);
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start'],
  );
  assert.deepEqual(
    preview.reset.map((entry) => entry.node),
    ['B', 'end'],
  );
  assert.deepEqual(
    preview.skipped.map((entry) => entry.node),
    ['A'],
  );
  assert.deepEqual(
    preview.upstream.map((entry) => entry.node),
    ['start', 'A'],
  );
  assert.deepEqual(preview.inputs, [{ port: 'source', type: 'JSON', required: true, supplied: false }]);
  assert.deepEqual(preview.input, {});
  const missing = preview.issues.find((issue) => issue.code === 'MISSING_INPUT');
  assert.ok(missing);
  assert.equal(missing.node, 'B');
  assert.deepEqual(missing.ports, ['source']);
  assert.match(missing.message, /补充/);
  const beforeRuns = service.projects.runs(project.id).length;
  assert.throws(
    () =>
      service.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        expectedVersion: beforeView.version,
      }),
    /MISSING_INPUT/,
  );
  assert.equal(service.projects.runs(project.id).length, beforeRuns);
  const value = { ok: true };
  const invalid = service.rerunPreview(project.id, started.runId, {
    slotId: target.id,
    inputs: { source: value, extra: 1 },
  });
  assert.equal(invalid.executable, false);
  assert.ok(invalid.issues.some((issue) => issue.code === 'INVALID_INPUTS'));
  const fixed = service.rerunPreview(project.id, started.runId, {
    slotId: target.id,
    inputs: { source: value },
  });
  assert.equal(fixed.executable, true);
  assert.deepEqual(fixed.issues, []);
  assert.deepEqual(fixed.input, { source: value });
  assert.deepEqual(fixed.inputs, [
    { port: 'source', type: 'JSON', required: true, supplied: true, source: 'override' },
  ]);

  const result = service.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    inputs: { source: value },
    expectedVersion: beforeView.version,
  });
  await service.idle();
  const next = service.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, 'B完成');
  assert.equal(transport.requests.length, 1);
  assert.match(requestText(transport.requests[0]), /"ok": true/);
  const nextB = slot(next, 'B');
  assert.deepEqual(nextB.input, { source: value });
  const skippedA = slot(next, 'A');
  assert.equal(skippedA.status, 'skipped');
  assert.match(String(skippedA.reason), /JSON_PATH_NOT_FOUND/);
  assert.equal(skippedA.child, undefined);
  assert.equal(skippedA.past, undefined);
  assert.equal(service.load(result.runId).run.root.slots.A.waits, undefined);
  assert.deepEqual(next.rerunOf, {
    runId: started.runId,
    slotId: target.id,
    node: 'B',
    label: '处理数据',
  });
  assert.equal(next.title, '缺失输入 · 从「处理数据」重跑');
});

test('目标无原输入时按已完成上游重新计算输入，被控制边跳过的槽可单独重跑', async (t) => {
  const transport = scripted(answer('甲完成'), answer('乙重跑'));
  const h = setup(t, transport);
  const { service, project } = h;
  const graph: Graph = {
    nodes: [
      node('start', 'start', { outputs: { task: 'String', flag: 'Boolean' } }),
      agentNode('A'),
      node(
        'X',
        'condition',
        { inputs: { flag: 'Boolean' }, predicate: { op: 'eq', input: 'flag', value: true } },
        '闸门',
      ),
      agentNode('B'),
      node('end', 'end', { inputs: { text: 'String' } }),
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['A', 'task'] },
      { kind: 'data', from: ['start', 'flag'], to: ['X', 'flag'] },
      { kind: 'data', from: ['A', 'text'], to: ['B', 'task'] },
      { kind: 'control', from: 'X', to: 'B', when: true },
      { kind: 'data', from: ['B', 'text'], to: ['end', 'text'] },
    ],
  };
  createWorkflow(service, project.id, 'skipped-target', graph, '跳过目标');
  const started = service.startProject(project.id, {
    workflowId: 'skipped-target',
    inputs: { task: '起点', flag: false },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  assert.equal(beforeView.output, undefined);
  assert.equal(slot(beforeView, 'B').status, 'skipped');
  assert.equal(slot(beforeView, 'end').status, 'skipped');
  assert.equal(transport.requests.length, 1);
  const target = slot(beforeView, 'B');
  const preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, true);
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start', 'A', 'X'],
  );
  assert.deepEqual(
    preview.reset.map((entry) => entry.node),
    ['B', 'end'],
  );
  assert.deepEqual(preview.skipped, []);
  assert.deepEqual(
    preview.upstream.map((entry) => entry.node),
    ['start', 'A', 'X'],
  );
  assert.deepEqual(preview.inputs, [
    { port: 'task', type: 'String', required: true, supplied: true, source: 'upstream' },
  ]);
  assert.deepEqual(preview.input, { task: '甲完成' });
  const result = service.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    expectedVersion: beforeView.version,
  });
  await service.idle();
  const next = service.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, '乙重跑');
  assert.equal(transport.requests.length, 2);
  assert.deepEqual(slot(next, 'B').input, { task: '甲完成' });
  assert.equal(slot(next, 'B').status, 'completed');
  assert.equal(slot(next, 'end').status, 'completed');
});

test('缺失文件：目标输入中的文件不存在时阻塞，可用 inputs 覆盖消除', async (t) => {
  const transport = scripted(answer('B完成'), answer('B重新完成'));
  const h = setup(t, transport);
  const { service, project, projectPath } = h;
  const missing = join(projectPath, '不存在.txt');
  const graph: Graph = {
    nodes: [
      node('start', 'start', { outputs: {} }),
      agentNode(
        'B',
        { inputs: [{ name: 'source', type: 'File', required: true }] },
        { constants: { source: missing } },
        '读取文件',
      ),
      node('end', 'end', { inputs: { text: 'String' } }),
    ],
    edges: [
      { kind: 'control', from: 'start', to: 'B' },
      { kind: 'data', from: ['B', 'text'], to: ['end', 'text'] },
    ],
  };
  createWorkflow(service, project.id, 'missing-file', graph, '缺失文件');
  const started = service.startProject(project.id, {
    workflowId: 'missing-file',
    inputs: {},
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  const target = slot(beforeView, 'B');
  const preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, false);
  assert.deepEqual(preview.input, { source: missing });
  assert.deepEqual(preview.inputs, [
    { port: 'source', type: 'File', required: true, supplied: true, source: 'original' },
  ]);
  const fileIssue = preview.issues.find((issue) => issue.code === 'MISSING_FILE');
  assert.ok(fileIssue);
  assert.equal(fileIssue.node, 'B');
  assert.equal(fileIssue.port, 'source');
  assert.equal(fileIssue.path, missing);
  assert.match(fileIssue.message, /inputs/);
  assert.match(fileIssue.message, /上游/);
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start'],
  );
  assert.deepEqual(
    preview.reset.map((entry) => entry.node),
    ['B', 'end'],
  );
  const beforeRuns = service.projects.runs(project.id).length;
  assert.throws(
    () =>
      service.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        expectedVersion: beforeView.version,
      }),
    /MISSING_FILE/,
  );
  assert.equal(service.projects.runs(project.id).length, beforeRuns);

  const existing = join(projectPath, '真实文件.txt');
  writeFileSync(existing, '真实内容');
  const fixed = service.rerunPreview(project.id, started.runId, {
    slotId: target.id,
    inputs: { source: existing },
  });
  assert.equal(fixed.executable, true);
  assert.deepEqual(fixed.issues, []);
  assert.deepEqual(fixed.input, { source: existing });
  assert.deepEqual(fixed.inputs, [
    { port: 'source', type: 'File', required: true, supplied: true, source: 'override' },
  ]);
  const result = service.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    inputs: { source: existing },
    expectedVersion: beforeView.version,
  });
  await service.idle();
  const next = service.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, 'B重新完成');
  assert.equal(transport.requests.length, 2);
  assert.match(requestText(transport.requests[1]), /真实文件\.txt/);
  assert.deepEqual(slot(next, 'B').input, { source: existing });
  assert.deepEqual(next.rerunOf, {
    runId: started.runId,
    slotId: target.id,
    node: 'B',
    label: '读取文件',
  });
});

test('缺失文件：复用上游槽输出中的文件缺失同样阻塞，覆盖目标输入后仍提示上游节点', async (t) => {
  const transport = scripted(answer('B完成'));
  const h = setup(t, transport);
  const { service, project, projectPath } = h;
  const missing = join(projectPath, '上游产物.txt');
  const graph: Graph = {
    nodes: [
      node('start', 'start', { outputs: {} }),
      node('F', 'file', { name: '源文件', required: false, value: missing }, '上游文件'),
      agentNode('B', { inputs: [{ name: 'source', type: 'File', required: true }] }, {}, '下游读取'),
      node('end', 'end', { inputs: { text: 'String' } }),
    ],
    edges: [
      { kind: 'control', from: 'start', to: 'F' },
      { kind: 'data', from: ['F', 'value'], to: ['B', 'source'] },
      { kind: 'data', from: ['B', 'text'], to: ['end', 'text'] },
    ],
  };
  createWorkflow(service, project.id, 'missing-reusable-file', graph, '上游缺失文件');
  const started = service.startProject(project.id, {
    workflowId: 'missing-reusable-file',
    inputs: {},
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  const target = slot(beforeView, 'B');
  const preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, false);
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start', 'F'],
  );
  assert.deepEqual(
    preview.issues.map((issue) => [issue.code, issue.node, issue.port, issue.path]),
    [
      ['MISSING_FILE', 'B', 'source', missing],
      ['MISSING_FILE', 'F', 'value', missing],
    ],
  );
  const existing = join(projectPath, '替代产物.txt');
  writeFileSync(existing, '替代内容');
  const overridden = service.rerunPreview(project.id, started.runId, {
    slotId: target.id,
    inputs: { source: existing },
  });
  assert.equal(overridden.executable, false);
  assert.deepEqual(overridden.input, { source: existing });
  assert.deepEqual(
    overridden.issues.map((issue) => [issue.code, issue.node, issue.path]),
    [['MISSING_FILE', 'F', missing]],
  );
  const beforeRuns = service.projects.runs(project.id).length;
  assert.throws(
    () =>
      service.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        inputs: { source: existing },
        expectedVersion: beforeView.version,
      }),
    /MISSING_FILE/,
  );
  assert.equal(service.projects.runs(project.id).length, beforeRuns);
  assert.equal(transport.requests.length, 1);
});

test('反馈环：only 试跑反馈源触发 FEEDBACK_PARTIAL_RERUN，整环重跑允许并清空根帧历史', async (t) => {
  const reply = (request: Request) => answer(requestText(request).includes('retry') ? 'ok' : 'retry');
  const transport = scripted(reply, reply, reply);
  const h = setup(t, transport);
  const { service, project } = h;
  const graph: Graph = {
    nodes: [
      node('start', 'start', { outputs: { task: 'String' } }),
      agentNode('A'),
      node(
        'B',
        'condition',
        {
          inputs: { text: 'String' },
          predicate: { op: 'contains', input: 'text', value: 'ok' },
        },
        '条件',
      ),
      node('end', 'end', { inputs: { text: 'String' } }),
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['A', 'task'] },
      { kind: 'data', from: ['A', 'text'], to: ['B', 'text'] },
      { kind: 'feedback', from: 'B', to: 'A', when: false, map: { task: 'text' }, limit: 3 },
      { kind: 'data', from: ['B', 'text'], to: ['end', 'text'], when: true },
    ],
  };
  createWorkflow(service, project.id, 'loop', graph, '反馈环');
  const started = service.startProject(project.id, {
    workflowId: 'loop',
    inputs: { task: '起点' },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  assert.equal(beforeView.output!.text, 'ok');
  assert.equal(transport.requests.length, 2);
  assert.ok(service.load(started.runId).run.root.history.length > 0);
  const target = slot(beforeView, 'B');

  const partial = service.rerunPreview(project.id, started.runId, {
    slotId: target.id,
    only: true,
  });
  assert.equal(partial.executable, false);
  assert.deepEqual(
    partial.reset.map((entry) => entry.node),
    ['B'],
  );
  assert.deepEqual(
    partial.skipped.map((entry) => entry.node),
    ['A', 'end'],
  );
  assert.deepEqual(
    partial.reusable.map((entry) => entry.node),
    ['start'],
  );
  assert.deepEqual(
    partial.upstream.map((entry) => entry.node),
    ['start', 'A'],
  );
  const feedbackIssue = partial.issues.find((issue) => issue.code === 'FEEDBACK_PARTIAL_RERUN');
  assert.ok(feedbackIssue);
  assert.equal(feedbackIssue.node, 'B');
  assert.match(feedbackIssue.message, /A/);
  const beforeRuns = service.projects.runs(project.id).length;
  assert.throws(
    () =>
      service.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        only: true,
        expectedVersion: beforeView.version,
      }),
    /FEEDBACK_PARTIAL_RERUN/,
  );
  assert.equal(service.projects.runs(project.id).length, beforeRuns);

  const whole = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(whole.executable, true);
  assert.deepEqual(whole.issues, []);
  assert.deepEqual(
    whole.reset.map((entry) => entry.node),
    ['A', 'B', 'end'],
  );
  assert.deepEqual(
    whole.reusable.map((entry) => entry.node),
    ['start'],
  );
  assert.deepEqual(whole.skipped, []);
  const result = service.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    expectedVersion: beforeView.version,
  });
  await service.idle();
  const next = service.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, 'ok');
  assert.equal(transport.requests.length, 3);
  assert.notEqual(slot(next, 'A').id, slot(beforeView, 'A').id);
  assert.notEqual(slot(next, 'B').id, target.id);
  const nextJob = service.load(result.runId);
  assert.equal(nextJob.run.root.history.length, 0);
  assert.equal(nextJob.run.root.iteration, 0);
  assert.equal(nextJob.run.root.draining, undefined);
  assert.equal(nextJob.run.root.policy, beforeView.graph.policy);
  assert.deepEqual(next.rerunOf, {
    runId: started.runId,
    slotId: target.id,
    node: 'B',
    label: '条件',
  });
});

test('工作流与工作区变化只作提示：重跑沿用原图并按当前目录、授权执行；目录失效时阻塞', async (t) => {
  const transport = scripted(
    answer('甲完成'),
    answer('乙完成'),
    answer('丙完成'),
    answer('乙完成二'),
    answer('丙完成二'),
  );
  const h = setup(t, transport);
  const { service, project } = h;
  createWorkflow(service, project.id, 'chain', chainGraph({ B: '汇总' }), '链路流程');
  const started = service.startProject(project.id, {
    workflowId: 'chain',
    inputs: { task: '起点' },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  const target = slot(beforeView, 'B');
  service.projects.updateWorkflow(project.id, 'chain', {
    value: { name: '链路流程二', graph: chainGraph({ B: '汇总二' }) },
    expectedVersion: 1,
  });
  let preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, true);
  assert.deepEqual(preview.changes.workflowVersion, {
    original: 1,
    current: 2,
    changed: true,
  });
  assert.equal(preview.changes.workspace, undefined);
  assert.equal(preview.changes.grants, undefined);

  const workspace = service.library.current('workspaces', project.id);
  service.library.publish(
    'workspaces',
    { ...workspace.value, grants: { ...workspace.value.grants, shell: 'allow' as const } },
    project.id,
    workspace.version,
  );
  preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, true);
  assert.deepEqual(preview.changes.workspace, ['grants']);
  assert.deepEqual(preview.changes.grants, ['shell']);
  const moved = join(h.root, '新的工作区');
  mkdirSync(moved);
  const grantedRow = service.library.current('workspaces', project.id);
  const relocated = service.library.publish(
    'workspaces',
    { ...grantedRow.value, path: moved },
    project.id,
    grantedRow.version,
  );
  preview = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, true);
  assert.deepEqual(preview.changes.workspace, ['path', 'grants']);
  assert.deepEqual(preview.changes.grants, ['shell']);
  assert.equal(service.projects.runs(project.id).length, 1);
  assert.equal(transport.requests.length, 3);

  const result = service.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    expectedVersion: beforeView.version,
  });
  await service.idle();
  const next = service.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, '丙完成二');
  assert.equal(next.workspace.path, moved);
  assert.equal(next.workflowVersion, 1);
  assert.equal(transport.requests.length, 5);
  const nextJob = service.load(result.runId);
  const catalogWorkspace = nextJob.catalog.workspaces.find((entry) => entry.id === project.id)!;
  assert.equal(catalogWorkspace.value.path, moved);
  assert.equal(catalogWorkspace.value.grants.shell, 'allow');
  assert.equal(catalogWorkspace.version, relocated.version);
  assert.deepEqual(
    nextJob.workflow.graph.nodes.map((entry) => entry.id),
    beforeView.workflow.graph.nodes.map((entry) => entry.id),
  );

  rmSync(moved, { recursive: true, force: true });
  const broken = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(broken.executable, false);
  const directoryIssue = broken.issues.find((issue) => issue.code === 'INVALID_DIRECTORY');
  assert.ok(directoryIssue);
  assert.deepEqual(
    broken.issues.map((issue) => issue.code),
    ['INVALID_DIRECTORY'],
  );
  const runsBefore = service.projects.runs(project.id).length;
  assert.throws(
    () =>
      service.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        expectedVersion: beforeView.version,
      }),
    /INVALID_DIRECTORY/,
  );
  assert.equal(service.projects.runs(project.id).length, runsBefore);
  const staleWorkspace = service.library.current('workspaces', project.id);
  service.db.publish('workspaces', project.id, staleWorkspace.version, staleWorkspace.value, true);
  const revoked = service.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(revoked.executable, false);
  assert.deepEqual(
    revoked.issues.map((issue) => issue.code),
    ['WORKSPACE_REVOKED'],
  );
  assert.throws(
    () =>
      service.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        expectedVersion: beforeView.version,
      }),
    /WORKSPACE_REVOKED/,
  );
});

test('活动运行与根帧定位：非终态槽触发 RUN_ACTIVE，子帧槽与未知槽有明确错误码', async (t) => {
  const h = setup(t, scripted());
  const { service, project } = h;
  const waitingGraph: Graph = {
    nodes: [
      node('start', 'start', { outputs: {} }),
      node('Q', 'question', { question: '继续？', type: 'text' }, '等待确认'),
      node('end', 'end', { inputs: { answer: 'String' } }),
    ],
    edges: [
      { kind: 'control', from: 'start', to: 'Q' },
      { kind: 'data', from: ['Q', 'answer'], to: ['end', 'answer'] },
    ],
  };
  createWorkflow(service, project.id, 'waiting', waitingGraph, '等待流程');
  const waiting = service.startProject(project.id, { workflowId: 'waiting', inputs: {} });
  await service.idle();
  const waitingView = service.snapshot(waiting.runId);
  assert.equal(waitingView.status, 'waiting', waitingView.reason);
  assert.equal(waitingView.interactions[0].kind, 'question');
  const endSlot = slot(waitingView, 'end');
  const preview = service.rerunPreview(project.id, waiting.runId, { slotId: endSlot.id });
  assert.equal(preview.executable, false);
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start'],
  );
  assert.deepEqual(
    preview.reset.map((entry) => entry.node),
    ['end'],
  );
  const active = preview.issues.find((issue) => issue.code === 'RUN_ACTIVE');
  assert.ok(active);
  assert.equal(active.node, 'Q');
  assert.match(active.message, /Q/);
  const beforeRuns = service.projects.runs(project.id).length;
  assert.throws(
    () =>
      service.rerunFrom(project.id, waiting.runId, {
        slotId: endSlot.id,
        expectedVersion: waitingView.version,
      }),
    /RUN_ACTIVE/,
  );
  assert.equal(service.projects.runs(project.id).length, beforeRuns);
  service.control(waiting.runId, waitingView.version, 'cancel');
  await service.idle();
  assert.equal(service.snapshot(waiting.runId).status, 'cancelled');

  const inner: Graph = {
    nodes: [node('start', 'start', { outputs: {} }), node('end', 'end', { inputs: {} })],
    edges: [{ kind: 'control', from: 'start', to: 'end' }],
  };
  const outer: Graph = {
    nodes: [
      node('start', 'start', { outputs: {} }),
      node('sub', 'subgraph', { graph: inner }, '子图'),
      node('end', 'end', { inputs: {} }),
    ],
    edges: [
      { kind: 'control', from: 'start', to: 'sub' },
      { kind: 'control', from: 'sub', to: 'end' },
    ],
  };
  createWorkflow(service, project.id, 'subgraph', outer, '子图流程');
  const nested = service.startProject(project.id, { workflowId: 'subgraph', inputs: {} });
  await service.idle();
  const nestedView = service.snapshot(nested.runId);
  assert.equal(nestedView.status, 'completed', nestedView.reason);
  const subSlot = slot(nestedView, 'sub');
  const childSlot = subSlot.child?.slots.find((entry) => entry.node === 'end');
  assert.ok(childSlot);
  assert.throws(
    () => service.rerunPreview(project.id, nested.runId, { slotId: childSlot.id }),
    /SLOT_NOT_IN_ROOT/,
  );
  assert.throws(
    () => service.rerunPreview(project.id, nested.runId, { slotId: 'not-a-slot' }),
    /SLOT_NOT_FOUND/,
  );
});

test('HTTP：rerun-preview 与 rerun 路由返回预览、版本冲突和可追踪的新运行', async (t) => {
  const transport = scripted(
    answer('甲完成'),
    answer('乙完成'),
    answer('丙完成'),
    answer('乙完成二'),
    answer('丙完成二'),
  );
  const h = setup(t, transport);
  const { service, project } = h;
  createWorkflow(service, project.id, 'chain', chainGraph({ B: '汇总' }), '链路流程');
  const started = service.startProject(project.id, {
    workflowId: 'chain',
    inputs: { task: '起点' },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  const target = slot(beforeView, 'B');
  const { request } = await serve(t, service);
  const previewRes = await request('POST', `projects/${project.id}/runs/${started.runId}/rerun-preview`, {
    slotId: target.id,
  });
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as Values;
  assert.equal(preview.executable, true);
  assert.equal(preview.node, 'B');
  assert.deepEqual(preview.reset, [
    { node: 'B', label: '汇总', status: 'completed' },
    { node: 'C', status: 'completed' },
    { node: 'end', status: 'completed' },
  ]);
  assert.equal(transport.requests.length, 3);
  const conflictRes = await request('POST', `projects/${project.id}/runs/${started.runId}/rerun`, {
    slotId: target.id,
    expectedVersion: beforeView.version - 1,
  });
  assert.equal(conflictRes.status, 409);
  const conflict = (await conflictRes.json()) as Values;
  assert.equal(conflict.code, 'VERSION_CONFLICT');
  assert.equal(conflict.currentVersion, beforeView.version);
  const rerunRes = await request('POST', `projects/${project.id}/runs/${started.runId}/rerun`, {
    slotId: target.id,
    expectedVersion: beforeView.version,
  });
  assert.equal(rerunRes.status, 200);
  const rerun = (await rerunRes.json()) as Values;
  assert.notEqual(rerun.runId, started.runId);
  assert.equal((rerun.rerunOf as Values).runId, started.runId);
  await service.idle();
  const next = service.snapshot(String(rerun.runId));
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, '丙完成二');
  assert.equal(transport.requests.length, 5);
  const missingRes = await request('POST', `projects/${project.id}/runs/${started.runId}/rerun-preview`, {
    slotId: 'not-a-slot',
  });
  assert.equal(missingRes.status, 404);
  assert.equal(((await missingRes.json()) as Values).code, 'SLOT_NOT_FOUND');
});

test('未核对外部操作：未知文件操作阻塞重跑，核对为 confirmed 后作为 repeated 提示放行', async (t) => {
  const transport = scripted(
    answer('写文件', call('write_file', { path: 'out.txt', content: '完成' })),
    answer('完成'),
    answer('B完成'),
  );
  const h = setup(t, transport);
  const { service, project, projectPath } = h;
  const graph: Graph = {
    nodes: [
      node('start', 'start', { outputs: { task: 'String' } }),
      agentNode('A', { tools: ['write_file'] }, {}, '写手'),
      agentNode('B', {}, {}, '后续'),
      node('end', 'end', { inputs: { text: 'String' } }),
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['A', 'task'] },
      { kind: 'data', from: ['A', 'text'], to: ['B', 'task'] },
      { kind: 'data', from: ['B', 'text'], to: ['end', 'text'] },
    ],
  };
  createWorkflow(service, project.id, 'write', graph, '写文件流程');
  const outFile = join(projectPath, 'out.txt');
  const save = service.db.save.bind(service.db);
  let interrupted = false;
  service.db.save = (change) => {
    let content: string | undefined;
    try {
      content = readFileSync(outFile, 'utf8');
    } catch {
      // The file is created during the operation.
    }
    if (content === '完成') {
      interrupted = true;
      throw Error('POWER_LOSS');
    }
    return save(change);
  };
  const started = service.startProject(project.id, {
    workflowId: 'write',
    inputs: { task: '起点' },
  });
  await service.idle();
  assert.equal(interrupted, true);
  assert.equal(service.load(started.runId).run.status, 'running');
  assert.equal(existsSync(outFile), true);
  writeFileSync(outFile, '用户修改');
  await service.close();

  const next = h.create();
  h.use(next);
  next.recover();
  await next.idle();
  const waiting = next.snapshot(started.runId);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  assert.equal(waiting.interactions[0].kind, 'reconciliation');
  assert.equal(next.projects.runs(project.id).length, 1);
  next.control(started.runId, waiting.version, 'cancel');
  await next.idle();
  const cancelled = next.snapshot(started.runId);
  assert.equal(cancelled.status, 'cancelled');
  const target = slot(cancelled, 'A');
  assert.equal(target.status, 'cancelled');
  const operation = cancelled.operations.find((entry) => entry.kind === 'files');
  assert.ok(operation);
  assert.equal(operation.status, 'unknown');
  assert.equal(operation.canReconcile, true);
  assert.equal(transport.requests.length, 1);

  const blocked = next.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(blocked.executable, false);
  assert.deepEqual(
    blocked.issues.map((issue) => issue.code),
    ['UNRESOLVED_OPERATION'],
  );
  const unresolvedIssue = blocked.issues[0];
  assert.equal(unresolvedIssue.node, 'A');
  assert.equal(unresolvedIssue.operation, operation.id);
  assert.equal(unresolvedIssue.kind, 'files');
  assert.equal(unresolvedIssue.status, 'unknown');
  assert.deepEqual(blocked.operations.unresolved, [
    { id: operation.id, kind: 'files', node: 'A', status: 'unknown' },
  ]);
  assert.deepEqual(blocked.operations.repeated, []);
  const beforeRuns = next.projects.runs(project.id).length;
  assert.throws(
    () =>
      next.rerunFrom(project.id, started.runId, {
        slotId: target.id,
        expectedVersion: cancelled.version,
      }),
    /UNRESOLVED_OPERATION/,
  );
  assert.equal(next.projects.runs(project.id).length, beforeRuns);

  writeFileSync(outFile, '完成');
  const apply = await next.prepareReconciliation(started.runId, operation.id, operation.version);
  apply();
  const reconciled = next.snapshot(started.runId);
  assert.equal(reconciled.operations.find((entry) => entry.id === operation.id)?.status, 'confirmed');
  const allowed = next.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(allowed.executable, true);
  assert.deepEqual(allowed.issues, []);
  assert.deepEqual(allowed.operations.unresolved, []);
  assert.deepEqual(allowed.operations.repeated, [
    { id: operation.id, kind: 'files', node: 'A', status: 'confirmed' },
  ]);
  const result = next.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    expectedVersion: reconciled.version,
  });
  await next.idle();
  const rerun = next.snapshot(result.runId);
  assert.equal(rerun.status, 'completed', rerun.reason);
  assert.equal(rerun.output!.text, 'B完成');
  assert.equal(transport.requests.length, 3);
  assert.notEqual(slot(rerun, 'A').id, target.id);
  assert.deepEqual(next.load(result.runId).operations, {});
});

test('文件回退：数据库无记录时从工程 .weave/runs 读取原运行，且只接受属于该工程的运行', async (t) => {
  const transport = scripted(
    answer('甲完成'),
    answer('乙完成'),
    answer('丙完成'),
    answer('乙完成二'),
    answer('丙完成二'),
  );
  const h = setup(t, transport);
  const { service, project } = h;
  createWorkflow(service, project.id, 'chain', chainGraph({ B: '汇总' }), '链路流程');
  const started = service.startProject(project.id, {
    workflowId: 'chain',
    inputs: { task: '起点' },
  });
  await service.idle();
  const beforeView = service.snapshot(started.runId);
  assert.equal(beforeView.status, 'completed', beforeView.reason);
  const target = slot(beforeView, 'B');
  const runFile = join(h.projectPath, '.weave', 'runs', started.runId + '.json');
  assert.equal(existsSync(runFile), true);
  const originalFile = readFileSync(runFile, 'utf8');
  await service.close();

  const other = h.create('file-fallback.db');
  h.use(other);
  const opened = other.projects.open({ path: h.projectPath });
  assert.equal(opened.id, project.id);
  assert.equal(other.projects.runs(project.id).length, 1);
  const preview = other.rerunPreview(project.id, started.runId, { slotId: target.id });
  assert.equal(preview.executable, true);
  assert.equal(preview.node, 'B');
  assert.deepEqual(
    preview.reusable.map((entry) => entry.node),
    ['start', 'A'],
  );
  assert.equal(other.projects.runs(project.id).length, 1);
  const result = other.rerunFrom(project.id, started.runId, {
    slotId: target.id,
    expectedVersion: beforeView.version,
  });
  await other.idle();
  const next = other.snapshot(result.runId);
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(next.output!.text, '丙完成二');
  assert.equal(transport.requests.length, 5);
  assert.deepEqual(next.rerunOf, {
    runId: started.runId,
    slotId: target.id,
    node: 'B',
    label: '汇总',
  });
  assert.equal(readFileSync(runFile, 'utf8'), originalFile);
  assert.equal(existsSync(join(h.projectPath, '.weave', 'runs', result.runId + '.json')), true);

  const forged = JSON.parse(originalFile) as Values;
  forged.id = 'other-project-run';
  forged.projectId = 'other-project';
  (forged.summary as Values).id = 'other-project-run';
  ((forged.snapshot as Values).run as Values).id = 'other-project-run';
  writeFileSync(join(h.projectPath, '.weave', 'runs', 'other-project-run.json'), JSON.stringify(forged));
  assert.throws(
    () => other.rerunPreview(project.id, 'other-project-run', { slotId: target.id }),
    /RUN_NOT_FOUND/,
  );
  const stale = JSON.parse(originalFile) as Values;
  stale.id = 'old-format-run';
  (stale.summary as Values).id = 'old-format-run';
  ((stale.snapshot as Values).run as Values).id = 'old-format-run';
  (stale.snapshot as Values).format = 'weave/0';
  writeFileSync(join(h.projectPath, '.weave', 'runs', 'old-format-run.json'), JSON.stringify(stale));
  assert.throws(
    () => other.rerunPreview(project.id, 'old-format-run', { slotId: target.id }),
    /INCOMPATIBLE_CHECKPOINT/,
  );
});
