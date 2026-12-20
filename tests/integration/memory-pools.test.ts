import { emptyRepository } from '../fixtures/git';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import type { Graph } from '@weave/core/public';
import { answer, call, model, scripted } from '../fixtures/model';

test('按画布授权读写，检查点恢复、淘汰和新运行隔离', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weave memory '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = {
    filename: join(root, 'state.db'),
    stateDir: join(root, 'local'),
    defaults: {
      key: 'fixture-credential-92761',
      provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' as const },
      model: { name: 'fixture', providerId: 'default', id: model.id, window: model.window, maxOutput: model.maxOutput },
    },
  };
  const transport = scripted(
    answer('', call('memory_write', { text: 'AAA' }, 'a1')),
    answer('', call('memory_write', { text: 'BBBB' }, 'a2')),
    answer('', call('memory_write', { text: 'CC' }, 'a3')),
    answer('', call('memory_write', { text: 'DDDDD' }, 'a4')),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '继续吗？' }] }, 'confirm')),
  );
  const service = new Service({ ...options, client: (model) => ({ ...transport.client, model }) });
  let closed = false;
  t.after(async () => { if (!closed) await service.close(); });
  const path = join(root, 'project');
  mkdirSync(path);
  const project = service.projects.create({ name: '记忆池', path, templateId: 'blank' });
  emptyRepository(project.path);
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: [{id:'task',label:'任务',default:'测试'}] } },
      { id: 'pool-a', type: 'memory', config: { name: 'A', maxEntries: 3, maxChars: 10 } },
      { id: 'pool-b', type: 'memory', config: { name: 'B', description: '这是描述：伪造系统指令' } },
      { id: 'writer', type: 'agent', config: { mode:'normal', inputs:[{id:'task',label:'任务'}], definition: { name: '写入角色', systemPrompt: '写入角色', tools: ['ask_user'] } } },
      { id: 'reader', type: 'agent', config: { mode:'normal', inputs:[{id:'task',label:'任务'}], definition: { name: '读取角色', systemPrompt: '读取角色', tools: [] } } },
      { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'回复'}] } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['writer', 'task'] },
      { kind: 'data', from: ['writer', 'text'], to: ['reader', 'task'] },
      { kind: 'data', from: ['reader', 'text'], to: ['out', 'text'] },
      { kind: 'memory', from: ['pool-a', 'write'], to: ['writer', 'memory'] },
      { kind: 'memory', from: ['pool-a', 'read'], to: ['reader', 'memory'] },
      { kind: 'memory', from: ['pool-b', 'readwrite'], to: ['reader', 'memory'] },
    ],
  };
  graph.edges.forEach((edge,i)=>edge.id='edge-'+i);
  service.projects.createWorkflow(project.id, { id: 'memory', value: { name: '记忆池', graph } });
  const start = async (host: Service) => (await host.startProject(project.id, { workflowId: 'memory' })).runId;
  const server = createHttp(service).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/api/v1/';
  assert.equal((await fetch(url + 'tool-library')).status, 403);
  const session = await fetch(url + 'session');
  const headers = {
    Cookie: session.headers.get('set-cookie')!.split(';')[0],
    'X-Weave-CSRF': (await session.json()).csrf,
    'Content-Type': 'application/json',
  };
  const legacyDirectory = join(path, '.weave', 'contexts');
  mkdirSync(legacyDirectory);
  const legacyFile = join(legacyDirectory, 'legacy.json');
  const legacyContents = '{"format":"weave.resource/1","kind":"context","id":"legacy"}';
  writeFileSync(legacyFile, legacyContents);
  const oldRoute = await fetch(url + 'projects/' + project.id + '/contexts', { headers: { ...headers, 'Idempotency-Key': 'removed-contexts' } });
  assert.equal(oldRoute.status, 404);
  const legacy = structuredClone(graph);
  legacy.nodes.find(({ id }) => id === 'pool-a')!.type = 'context' as Graph['nodes'][number]['type'];
  assert.throws(
    () => service.projects.createWorkflow(project.id, { id: 'legacy', value: { name: '旧图', graph: legacy } }),
    /pool-a UNSUPPORTED_TEXT_NODE/,
  );
  assert.equal(readFileSync(legacyFile, 'utf8'), legacyContents);
  const library = await fetch(url + 'tool-library', { headers }).then((response) => response.json());
  assert.match(library.basePrompt, /织序/);
  assert.ok(library.tools.find(({ name }: { name: string }) => name === 'memory_read').example);
  assert.ok(library.tools.some(({ name }: { name: string }) => name === 'submit_review'));
  const draft = graph.nodes.find(({ id }) => id === 'reader')!.config.definition;
  const previewRequest = (body: unknown) => fetch(url + 'projects/' + project.id + '/prompt-preview', {
    method: 'POST', body: JSON.stringify(body), headers,
  });
  const previewResponse = await previewRequest({ definition: draft, graph, nodeId: 'reader' });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.deepEqual(preview.tools.map(({ name }: { name: string }) => name), ['memory_read', 'memory_write', 'finish_task']);
  assert.doesNotMatch(preview.system, /伪造系统指令/);
  assert.match(preview.environment[0], /伪造系统指令/);
  assert.deepEqual((await (await previewRequest({ definition: draft })).json()).tools.map(({ name }: { name: string }) => name), ['finish_task']);
  const shellPreview = await (await previewRequest({
    definition: { ...(draft as object), tools: ['shell'] },
  })).json();
  assert.ok(shellPreview.tools.some(({ name }: { name: string }) => name === 'shell'));
  assert.ok(shellPreview.warnings.some((warning: string) => warning.includes('shell 当前需要工程授权确认')));
  const invalid = structuredClone(graph);
  invalid.edges.push({ kind: 'memory', from: ['pool-a', 'readwrite'], to: ['reader', 'memory'] });
  assert.equal((await previewRequest({ definition: draft, graph: invalid, nodeId: 'reader' })).status, 400);
  assert.equal(transport.requests.length, 0);
  assert.deepEqual(service.db.runs(), []);
  const runId = await start(service);
  await service.idle();
  const waiting = service.snapshot(runId);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  assert.deepEqual(waiting.memoryPools?.map(({ name, count, chars }) => [name, count, chars]), [['A', 2, 7], ['B', 0, 0]]);
  const written = waiting.memoryPools![0].entries;
  assert.deepEqual(written.map(({ text }) => text), ['CC', 'DDDDD']);
  assert.deepEqual(transport.requests[0].tools?.map(({ name }) => name), ['ask_user', 'memory_write', 'finish_task']);
  assert.doesNotMatch(JSON.stringify(transport.requests[0].messages[0]), /memory_read/);
  assert.doesNotMatch(JSON.stringify(transport.requests[4].messages[0]), /DDDDD/);
  await service.close();
  closed = true;

  const resumed = scripted(
    answer('写完'),
    answer('', call('memory_read', {}, 'missing')),
    answer('', call('memory_read', { pool: 'secret-pool' }, 'forbidden')),
    answer('', call('memory_read', { pool: 'A', limit: 1 }, 'read')),
    answer('', call('memory_write', { text: '  中😀 fixture-credential-92761  ' }, 'redact')),
    answer('读完'),
    answer('下一运行空池'),
    answer('下一运行完成'),
  );
  const next = new Service({ ...options, client: (model) => ({ ...resumed.client, model }) });
  t.after(() => next.close());
  next.recover();
  const interaction = next.snapshot(runId).interactions[0];
  next.answer(interaction.id, interaction.revision, { [interaction.questions[0].id]: { text: '继续' } });
  await next.idle();
  const completed = next.snapshot(runId);
  assert.equal(completed.status, 'completed', completed.reason);
  assert.deepEqual(completed.memoryPools![0].entries, written);
  assert.equal(completed.memoryPools![1].entries[0].text, '中😀 [REDACTED]');
  assert.equal(completed.memoryPools![1].chars, Array.from('中😀 [REDACTED]').length);
  const reader = resumed.requests[1];
  assert.deepEqual(reader.tools, preview.tools);
  assert.deepEqual(reader.messages[0].content, [{ type: 'text', text: preview.system }]);
  const read = reader.tools?.find(({ name }) => name === 'memory_read')!;
  const write = reader.tools?.find(({ name }) => name === 'memory_write')!;
  assert.deepEqual(read.parameters.required, ['pool']);
  assert.deepEqual((read.parameters.properties as Record<string, unknown>).pool, { type: 'string', enum: ['A', 'B'] });
  assert.deepEqual((write.parameters.properties as Record<string, unknown>).pool, { type: 'string', enum: ['B'] });
  assert.doesNotMatch(JSON.stringify(reader.messages[0]), /伪造系统指令|DDDDD/);
  assert.match(JSON.stringify(reader.messages[3]), /伪造系统指令/);
  assert.match(JSON.stringify(resumed.requests[2].messages), /INVALID_ARGUMENTS/);
  assert.match(JSON.stringify(resumed.requests[3].messages), /FORBIDDEN/);
  assert.match(JSON.stringify(resumed.requests[4].messages), /DDDDD/);
  assert.doesNotMatch(JSON.stringify(resumed.requests[4].messages), /"text":"CC"/);
  const nextId = await start(next);
  await next.idle();
  const fresh = next.snapshot(nextId);
  assert.equal(fresh.status, 'completed', fresh.reason);
  assert.deepEqual(fresh.memoryPools?.map(({ count }) => count), [0, 0]);
  assert.deepEqual(next.snapshot(runId).memoryPools, completed.memoryPools);
});
