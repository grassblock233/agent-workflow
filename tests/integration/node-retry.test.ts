import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serviceDirectory } from '../fixtures/service-directory';

test('旧失败记录缺失尝试信息时创建新运行，保留上游和原记录', t => {
  const { root } = serviceDirectory(t, 'archive-retry-');
  mkdirSync(join(root, 'project'));
  function start(stage: string, id = '') {
    execFileSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/retry-process.ts', root, stage, id]);
    return JSON.parse(readFileSync(join(root, stage), 'utf8'));
  }
  const first = start('broken');
  const next = start('archive', first.view.id);
  assert.equal(next.view.status, 'completed');
  assert.deepEqual(next.view.output, { text: 'DCAxBx' });
  assert.equal(readFileSync(join(root, 'calls'), 'utf8'), 'ABCCD');
});

test('修复后重启保留失败槽位、原输入和上游提交，不自动重试', t => {
  const { root } = serviceDirectory(t, 'node-retry-');
  mkdirSync(join(root, 'project'));
  function start(stage: string, id = '') {
    execFileSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/retry-process.ts', root, stage, id]);
    return JSON.parse(readFileSync(join(root, stage), 'utf8'));
  }
  const first = start('broken');
  assert.equal(first.view.status, 'paused');
  const incompatible = start('incompatible', first.view.id);
  assert.deepEqual(incompatible.run, first.run);
  const next = start('fixed', first.view.id);
  assert.equal(next.view.status, 'paused');
  assert.equal(next.view.actions.includes('resume'), false);
  assert.equal(next.run.root.status, 'running');
  assert.equal(next.run.root.slots.C.output, undefined);
  assert.deepEqual(next.run.root.slots.A, first.run.root.slots.A);
  assert.deepEqual(next.run.root.slots.B, first.run.root.slots.B);
  assert.deepEqual(next.view.failures, first.view.failures);
  assert.equal(next.view.failures[0].slotId, first.run.root.slots.C.id);
  assert.deepEqual(next.run.recoveryInputs[next.run.root.slots.C.id].input, { topic: 'Ax', material: 'Bx' });
  assert.deepEqual(next.run.recoveryInputs[next.run.root.slots.C.id].initialState, {});
  assert.doesNotMatch(JSON.stringify(next.view), /PRIVATE_/);
  assert.equal(readFileSync(join(root, 'calls'), 'utf8'), 'ABC');
  const done = start('retry', first.view.id);
  assert.equal(done.view.id, first.view.id);
  assert.equal(done.view.status, 'completed');
  assert.deepEqual(done.view.output, { text: 'DCAxBx' });
  assert.equal(done.view.failures[0].status, 'resolved');
  const attempts = done.view.attempts.filter((a: { nodeId: string }) => a.nodeId === 'C');
  assert.deepEqual(attempts.map((a: { status: string }) => a.status), ['failed', 'completed']);
  assert.equal(attempts[1].retryOf, attempts[0].id);
  assert.equal(attempts[1].executorVersion, 'retry');
  assert.equal(done.run.recoveryInputs, undefined);
  const last = start('history', first.view.id);
  assert.deepEqual(last.view.attempts, done.view.attempts);
  assert.equal(readFileSync(join(root, 'calls'), 'utf8'), 'ABCCD');
});
