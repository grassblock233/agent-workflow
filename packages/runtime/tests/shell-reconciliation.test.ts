import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, writeFileSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest, WriteCoordinator } from '@weave/tool-file';
import { conflict, legacyFailure } from '../src/reconciliation';
import { Registry, batch, dispatch, submit, type Wait } from '@weave/tool';
import type { Operation } from '@weave/contracts';
import type { Execution } from '@weave/workflow';
import { Runtime, type Config, type Job } from '../src/runtime';

function fixture(overrides: Partial<Operation> = {}, agent = true) {
  const cwd = overrides.cwd ?? realpathSync('.');
  const locks = new WriteCoordinator();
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
    locks,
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
  return { op, prompt, resume, entry, job, runtime, locks };
}

test('重新核对仅记录备注，旧待办按失败继续只结算一次', async () => {
  const { op, prompt, resume, entry } = fixture();
  const first = prompt();
  const [choice, note] = first.questions;
  submit(first, first.revision, { [choice.id]: { selected: [choice.options[0].id] }, [note.id]: { text: '已检查' } });
  assert.equal(await resume(), 'waiting');
  assert.deepEqual(op.remarks, ['已检查']);
  const next = prompt();
  const q = next.questions[0];
  assert.match(JSON.stringify(next.details), /证据无变化/);
  next.details = structuredClone(op);
  const option = { id: 'legacy', label: legacyFailure };
  q.options = [option];
  submit(next, next.revision, { [q.id]: { selected: [option.id] } });
  assert.equal(await resume(), 'completed');
  assert.equal(entry.result?.status, 'error');
  assert.equal(entry.result.code, 'SHELL_RESULT_UNKNOWN');
  assert.match(entry.result.modelContent, /勿自动重试/);
  assert.equal(op.status, 'partial');
  assert.deepEqual(op.decisions?.map(d => d.action), ['recheck']);
  assert.equal(op.exit, undefined);
  assert.equal(next.status, 'Consumed');
  const version = op.version;
  assert.equal(await resume(), 'completed');
  assert.equal(op.version, version);
});

test('只公开符合证据条件的决定，独立工具维持旧语义', () => {
  for (const f of [
    fixture({ intent: { background: true } }), fixture({ exit: { confirmed: false } }),
    fixture({ kind: 'files' }), fixture({ kind: 'stop' }),
  ]) assert.deepEqual(f.prompt().questions[0].options.map(o => o.label), ['重新核对', '终止']);
  assert.deepEqual(fixture({}, false).prompt().questions[0].options.map(o => o.label), ['提交核对依据', '终止']);
  assert.deepEqual(fixture({kind:'mcp'}).prompt().questions[0].options.map(o => o.label), ['重新核对','跳过','终止']);
});

function decide(f: ReturnType<typeof fixture>, label: string) {
  const q = f.prompt();
  const [choice, note] = q.questions;
  const answer = { [choice.id]: { selected: [choice.options.find(o => o.label === label)!.id] },
    [note.id]: { text: '检查后改用脚本' } };
  submit(q, 1, answer);
  assert.throws(() => submit(q, 1, answer), /CONFLICT/);
}

for (const [label, code] of [['跳过','OPERATION_SKIPPED'], ['让 Agent 重试','AGENT_RETRY_REQUESTED']]) {
  test(label + '返回一次明确决定，实际影响仍未知', async () => {
    const f = fixture();
    decide(f, label);
    assert.equal(await f.resume(), 'completed');
    assert.equal(await f.resume(), 'completed');
    assert.equal(f.op.decisions?.length, 1);
    assert.equal(f.op.exit, undefined);
    assert.equal(f.entry.result?.status, 'error');
    assert.equal(f.entry.result.code, code);
    assert.match(f.entry.result.modelContent, /检查后改用脚本/);
    assert.equal(!!conflict([f.op], f.op.intent), label === '跳过');
  });
}

test('仅填写备注不能代替决定，空白不触发跳过，指导脱敏保存', async () => {
  const f = fixture();
  const item = f.prompt();
  const [choice,note] = item.questions;
  assert.throws(() => submit(item, 1, { [note.id]: {text:'  '} }), /ANSWER_REQUIRED/);
  submit(item, 1, {
    [choice.id]:{selected:[choice.options[0].id]}, [note.id]:{text:'password=topSecret'},
  });
  assert.equal(await f.resume(),'waiting');
  assert.doesNotMatch(JSON.stringify(f.op), /topSecret/);
  assert.equal(f.op.status,'unknown');
});

test('凭证晚到优先采用，未确认退出则收回重试', async () => {
  for (const confirmed of [true,false]) {
    const f = fixture();
    decide(f, '让 Agent 重试');
    f.op.exit = { process_id:'p', confirmed, reason:'exit', code:0 };
    assert.equal(await f.resume(), confirmed ? 'completed' : 'waiting');
    assert.equal(f.op.decisions?.[0].outcome, confirmed ? 'verified' : 'restricted');
    if (!confirmed) assert.equal(f.prompt().questions[0].options.length, 2);
  }
});

test('停止仅接受同一后台进程退出记录，保留退出原因', async () => {
  const f = fixture({ kind:'stop', intent:{ process_id:'p', owner:'a' } });
  const shell = f.job.operations.shell = { ...f.op, id:'shell', kind:'shell',
    intent:{ ...f.op.intent, background:true }, exit:{ process_id:'other', confirmed:true, reason:'timeout' } };
  assert.equal(await f.resume(), 'waiting');
  shell.exit.process_id = 'p';
  assert.equal(await f.resume(), 'completed');
  assert.equal(f.entry.result?.status, 'success');
  assert.match(f.entry.result.modelContent, /timeout/);
});

test('移动中断的两份文件保持原样和锁，现场修复后才放行', async t => {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), 'move-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const path = join(cwd,'src'), dest = join(cwd,'dst');
  writeFileSync(path,'old');
  writeFileSync(dest,'new');
  const f = fixture({ cwd, kind:'files', intent:{ paths:[path,dest],
    changes:[{ path,dest,before:digest('old'),after:digest('new') }] } });
  f.locks.hold([path,dest]);
  assert.match(JSON.stringify(f.prompt().details), /已复制到目标，源文件仍在/);
  decide(f,'重新核对');
  assert.equal(await f.resume(),'waiting');
  await assert.rejects(f.locks.acquire([dest]), /PENDING_RECONCILIATION/);
  assert.equal(readFileSync(path,'utf8'),'old');
  assert.equal(readFileSync(dest,'utf8'),'new');
  unlinkSync(path);
  decide(f,'重新核对');
  assert.equal(await f.resume(),'completed');
  (await f.locks.acquire([path,dest]))();
});

test('取消成员只撤销对应版本的核对待办，不处理未知操作', async () => {
  const f = fixture();
  decide(f, '重新核对');
  await f.resume();
  const item = f.prompt();
  f.job.agents = { a: { scope:'s', invocations:[{
    status:'waiting', pending:{requestId:'r'}, requests:[{requestId:'r',batch:{entries:[f.entry]}}],
  }] } } as unknown as Job['agents'];
  await f.runtime.stopCall('a','s');
  assert.equal(item.status, 'Cancelled');
  assert.equal(f.job.interactions['op-1'].status, 'Consumed');
  assert.equal(f.op.status,'unknown');
});

test('后台命令未退出时拒绝重复启动，退出后允许新调用', () => {
  const f = fixture({intent:{kind:'shell', command:'serve', cwd:'work', background:true}});
  assert.ok(conflict([f.op], f.op.intent));
  f.op.exit = {confirmed:true};
  f.op.status = 'confirmed';
  assert.equal(conflict([f.op], f.op.intent), undefined);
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
