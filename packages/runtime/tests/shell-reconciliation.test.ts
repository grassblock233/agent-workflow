import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { Registry, batch, dispatch, submit, type Wait } from '@weave/tool';
import type { Operation } from '@weave/contracts';
import type { Execution } from '@weave/workflow';
import { Runtime, type Config, type Job } from '../src/runtime';

function fixture(overrides: Partial<Operation> = {}, agent = true) {
  const cwd = realpathSync('.');
  const op: Operation = {
    id: 'op', kind: 'shell', status: 'unknown', version: 1, cwd,
    intent: { kind: 'shell', process_id: 'p', background: false }, ...overrides,
  };
  const job = {
    workspaceId: 'w', catalog: { workspaces: [{ id: 'w', value: { path: cwd } }] },
    interactions: {}, operations: { op },
  } as unknown as Job;
  const runtime = new Runtime(job, {
    library: { secrets: () => [], workspace: () => ({ value: { path: cwd } }) },
    locks: { clear() {} },
  } as unknown as Config);
  const ctx = { slot: { id: 's' }, save() {} } as unknown as Execution;
  const wait: Wait = { kind: 'reconciliation', id: op.id, next: 'settle', operation: op.intent };
  const prompt = () => {
    runtime.waiting(ctx, [wait], agent ? '执行者' : undefined);
    return job.interactions[op.id + '-' + op.version];
  };
  // 空注册表保证恢复时没有可重放的 Shell 实现。
  const registry = new Registry();
  const b = batch(registry, [{ id: 'call', name: 'shell', arguments: {} }]);
  const entry = b.entries[0];
  Object.assign(entry, { key: op.id, intent: op.intent, result: { status: 'waiting', wait } });
  const resume = () => dispatch(b, registry, runtime['host'](ctx, cwd, 'inv'));
  return { op, prompt, resume, entry };
}

test('旧待办提交备注后仍缺退出凭证，可明确按失败继续，结果只结算一次', async () => {
  const { op, prompt, resume, entry } = fixture();
  const first = prompt();
  const [choice, note] = first.questions;
  submit(first, first.revision, { [choice.id]: { selected: [choice.options[0].id] }, [note.id]: { text: '已检查' } });
  assert.equal(await resume(), 'waiting');
  assert.deepEqual(op.remarks, ['已检查']);
  const next = prompt();
  const q = next.questions[0];
  const option = q.options.find(o => o.label.includes('按工具失败继续'));
  assert.ok(option);
  submit(next, next.revision, { [q.id]: { selected: [option.id] } });
  assert.equal(await resume(), 'completed');
  assert.equal(entry.result?.status, 'error');
  assert.equal(entry.result.code, 'SHELL_RESULT_UNKNOWN');
  assert.match(entry.result.modelContent, /勿自动重试/);
  assert.equal(op.status, 'partial');
  assert.equal(op.exit, undefined);
  assert.equal(next.status, 'Consumed');
  const version = op.version;
  assert.equal(await resume(), 'completed');
  assert.equal(op.version, version);
});

test('后台、清理未确认、非 Shell 和独立工具节点不提供人工失败选项', () => {
  for (const f of [
    fixture({ intent: { background: true } }), fixture({ exit: { confirmed: false } }),
    fixture({ kind: 'files' }), fixture({ kind: 'mcp' }), fixture({}, false),
  ]) assert.deepEqual(f.prompt().questions[0].options.map(o => o.label), ['提交核对依据', '终止']);
});

test('已有退出凭证按实测结果结算', async () => {
  const { op, resume } = fixture({ exit: { process_id: 'p', confirmed: true, reason: 'exit', code: 0 } });
  assert.equal(await resume(), 'completed');
  assert.equal(op.status, 'confirmed');
});

test('明确终止仍中止核对', async () => {
  const { prompt, resume } = fixture();
  const item = prompt();
  const q = item.questions[0];
  submit(item, item.revision, { [q.id]: { selected: [q.options.find(o => o.label === '终止')!.id] } });
  await assert.rejects(resume(), /UNRESOLVED_EFFECT/);
});
