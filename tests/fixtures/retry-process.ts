import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Service, defaultGrants } from '@weave/core';
import type { Graph, Handler } from '@weave/workflow';
import { model, scripted } from './model';

const [, , root, stage, id] = process.argv;
const handler: Handler = {
  version: stage === 'incompatible' ? 2 : 1,
  recovery: 'pure',
  executorVersion: stage,
  ports: () => ({ inputs: { topic: 'String', material: 'String?' }, outputs: { text: 'String' } }),
  execute({ slot, input }) {
    appendFileSync(join(root, 'calls'), slot.node);
    if (slot.node === 'C' && stage === 'broken') {
      slot.state.dirty = 'PRIVATE_STATE';
      input.topic = '污染';
      throw Error('PRIVATE_ERROR');
    }
    if (slot.state.dirty) throw Error('dirty state');
    return { status: 'completed', output: { text: slot.node + input.topic + (input.material ?? '') } };
  },
};
const service = new Service({
  client: m => ({ ...scripted().client, model: m }),
  filename: join(root, 'db'),
  extensions: { modules: () => ({ 'group-chat': handler }) },
  defaults: {
    provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' },
    model: { name: 'fixture', providerId: 'default', id: 'fixture', window: model.window, maxOutput: model.maxOutput },
  },
});

async function main() {
  let runId = id;
  if (stage === 'broken') {
    const workspaceId = service.library.publish('workspaces', {
      name: '测试', path: join(root, 'project'), grants: defaultGrants,
    }).id;
    const host = service.library.publish('agent-templates', { name: '测试', systemPrompt: '测试', tools: [] }).id;
    const graph: Graph = {
      nodes: [
        { id: 'start', type: 'input', config: { value: 'x' } },
        ...['A','B','C','D'].map(id => ({ id, type: 'module' as const, config: { kind: 'atomic', name: 'group-chat', host } })),
        { id: 'end', type: 'end', config: { inputs: [{ id: 'text', label: '正文' }] } },
      ],
      edges: [
        { id: 'a', kind: 'data', from: ['start','value'], to: ['A','topic'] },
        { id: 'b', kind: 'data', from: ['start','value'], to: ['B','topic'] },
        { id: 'c', kind: 'data', from: ['A','text'], to: ['C','topic'] },
        { id: 'd', kind: 'data', from: ['B','text'], to: ['C','material'] },
        { id: 'e', kind: 'data', from: ['C','text'], to: ['D','topic'] },
        { id: 'f', kind: 'data', from: ['D','text'], to: ['end','text'] },
      ],
    };
    const workflowId = service.library.publish('workflows', { name: '重试', graph }).id;
    runId = (await service.start({ workspaceId, workflowId })).runId;
  } else if (stage !== 'archive') service.recover();
  await service.idle();
  if (stage === 'incompatible') {
    const preview = await service.recovery(runId);
    assert.deepEqual(preview.failures[0].blockers, ['INCOMPATIBLE_CHECKPOINT']);
    assert.deepEqual(preview.failures[0].actions, []);
  }
  if (stage === 'history') {
    const preview = await service.recovery(runId);
    assert.ok(preview.failures.every(f => !f.actions.length));
  }
  if (stage === 'archive') {
    const old = service.load(runId);
    const slot = old.run.root.slots.C;
    old.run.status = old.run.root.status = 'failed';
    old.run.reason = old.run.root.reason = 'EXECUTION_FAILED';
    delete old.run.failures;
    delete old.run.attempts;
    delete old.run.recoveryInputs;
    delete old.run.pauseReasons;
    old.privateReleased = true;
    old.version++;
    old.seq++;
    service.db.save({ id: runId, expectedVersion: old.version - 1, snapshot: old, ready: [],
      status: 'failed', type: 'run.failed', summary: { ...service.snapshot(runId), version: old.version, status: 'failed' } });
    const preview = await service.recovery(runId);
    assert.deepEqual(preview.failures[0].blockers, []);
    assert.equal(preview.failures[0].slotId, slot.id);
    const originalId = runId;
    const send = () => service.legacyCommand({
      method: 'POST', name: 'runs', id: originalId, verb: 'retry', command: 'POST runs/retry',
      target: originalId, key: 'archive-retry',
      body: { expectedVersion: preview.version, failureId: preview.failures[0].failureId, mode: 'retry-node' },
    });
    const next = await send() as { runId: string };
    assert.notEqual(next.runId, originalId);
    assert.deepEqual(await send(), next);
    runId = next.runId;
    await service.idle();
    assert.deepEqual(service.load(originalId), old);
    assert.deepEqual(service.load(runId).run.root.slots.A, old.run.root.slots.A);
  }
  if (stage === 'retry') {
    const preview = await service.recovery(runId);
    assert.deepEqual(preview.failures[0].actions, ['retry-node']);
    assert.throws(() => service.control(runId, preview.version, 'resume'), /NODE_FAILURE/);
    const body = { expectedVersion: preview.version, mode: 'retry-node', failureId: preview.failures[0].failureId };
    const send = (key: string) => service.legacyCommand({
      method: 'POST', name: 'runs', id: runId, verb: 'retry', command: 'POST runs/retry',
      target: runId, body, key,
    });
    await assert.rejects(service.prepareRetry(runId, { ...body, input: {} }), /INVALID_RETRY/);
    const project = join(root, 'project');
    const moved = join(root, 'detached-project');
    const preparedBeforeMove = await service.prepareRetry(runId, body);
    renameSync(project, moved);
    try {
      assert.deepEqual((await service.recovery(runId)).failures[0].blockers, ['PROJECT_RECOVERY_PENDING']);
      await assert.rejects(service.prepareRetry(runId, body), /PROJECT_RECOVERY_PENDING/);
      assert.throws(() => service.db.transaction(preparedBeforeMove), /WORKSPACE_REVOKED/);
    } finally { renameSync(moved, project); }
    const prepared = await service.prepareRetry(runId, body);
    assert.throws(() => service.db.transaction(() => {
      prepared();
      throw Error('ROLLBACK');
    }), /ROLLBACK/);
    await service.idle();
    assert.deepEqual(await service.recovery(runId), preview);
    const [a, b] = await Promise.all([send('same'), send('same')]);
    assert.deepEqual(a,b);
    await assert.rejects(send('other'), /VERSION_CONFLICT/);
    await service.idle();
  }
  const view = service.snapshot(runId);
  const { run } = service.load(runId);
  writeFileSync(join(root, stage), JSON.stringify({ view, run }));
}
main().finally(() => service.close());
