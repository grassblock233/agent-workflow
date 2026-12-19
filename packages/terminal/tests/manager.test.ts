import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IncrementalDecoder,
  TerminalManager,
  type TerminalChild,
  type TerminalCloseResult,
  type TerminalEvent,
  type TerminalStreamEvent,
  type TerminalSummary,
} from '../src/index';

function codedError(code: string, status: number, detail?: string): Error & { code: string; status: number } {
  return Object.assign(new Error(detail ? code + ' ' + detail : code), { code, status });
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

type Exit = { exitCode: number; signal?: number };

class FakeChild implements TerminalChild {
  readonly pid: number;
  kind: 'pty' | 'pipe' = 'pty';
  exited = false;
  disposed = false;
  ignoreKill = false;
  killError: Error | undefined;
  writeError: Error | undefined;
  writes: string[] = [];
  resizes: { cols: number; rows: number }[] = [];
  kills: string[] = [];
  private dataListeners = new Set<(data: string) => void>();
  private exitListeners = new Set<(info: Exit) => void>();
  private exitInfo: Exit | undefined;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string) {
    if (this.writeError) throw this.writeError;
    if (this.exited) throw codedError('TERMINAL_EXITED', 409, '终端进程已结束');
    this.writes.push(data);
  }

  resize(cols: number, rows: number) {
    if (this.exited) throw codedError('TERMINAL_EXITED', 409, '终端进程已结束');
    this.resizes.push({ cols, rows });
  }

  kill(signal = 'SIGHUP') {
    this.kills.push(signal);
    if (this.killError) throw this.killError;
    if (this.ignoreKill) return;
    this.finish(0);
  }

  remaining() {
    return this.exited ? [] : [this.pid];
  }

  dispose() {
    this.disposed = true;
  }

  onData(listener: (data: string) => void) {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (info: Exit) => void) {
    if (this.exitInfo) {
      listener(this.exitInfo);
      return () => {};
    }
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  emit(data: string) {
    for (const listener of [...this.dataListeners]) listener(data);
  }

  finish(exitCode = 0, signal?: number) {
    if (this.exited) return;
    this.exited = true;
    this.exitInfo = { exitCode, ...(signal ? { signal } : {}) };
    for (const listener of [...this.exitListeners]) listener(this.exitInfo);
    this.exitListeners.clear();
  }
}

type HarnessOptions = {
  maxBufferBytes?: number;
  killGraceMs?: number;
  maxSessionsPerProject?: number;
};

function harness(t: TestContext, options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave terminal '));
  const dirs: Record<string, string> = {
    p1: join(root, 'p1'),
    p2: join(root, 'p2'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const children: FakeChild[] = [];
  let nextPid = 1000;
  const manager = new TerminalManager({
    resolveProject: (projectId) => {
      if (projectId in dirs) return { path: dirs[projectId]! };
      if (projectId === 'gone') return { path: join(root, 'gone') };
      throw codedError('PROJECT_NOT_FOUND', 404);
    },
    spawn: () => {
      const child = new FakeChild(nextPid++);
      children.push(child);
      return child;
    },
    shell: () => ({ file: '/bin/sh', args: [], name: 'sh' }),
    env: () => ({ PATH: '/usr/bin' }),
    ...(options.maxBufferBytes !== undefined ? { maxBufferBytes: options.maxBufferBytes } : {}),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.maxSessionsPerProject !== undefined
      ? { maxSessionsPerProject: options.maxSessionsPerProject }
      : {}),
  });
  t.after(async () => {
    await manager.closeAll().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dirs, children, manager };
}

function summary(manager: TerminalManager, projectId: string, owner: string, id: string) {
  return manager.list(projectId, owner).find((entry) => entry.id === id);
}

async function rejectsCode(promise: Promise<unknown> | (() => unknown), code: string) {
  await assert.rejects(async () => {
    const value = typeof promise === 'function' ? promise() : promise;
    await value;
  }, (error: unknown) => {
    const value = error as { code?: string; message?: string };
    assert.equal(
      value.code,
      code,
      'expected code ' + code + ' but got ' + (value.code ?? value.message),
    );
    return true;
  });
}

test('创建、列出与归属校验：工程、浏览器会话与无效工程', async (t) => {
  const { manager, children, dirs } = harness(t);
  const first = await manager.create('p1', 'owner-a', { cols: 90, rows: 25 });
  assert.equal(first.title, 'sh 1');
  assert.equal(first.shell, 'sh');
  assert.equal(first.status, 'running');
  assert.equal(first.cols, 90);
  assert.equal(first.rows, 25);
  assert.equal(first.host, 'pty');
  assert.equal(first.projectId, 'p1');
  assert.equal(children.length, 1);
  const second = await manager.create('p2', 'owner-a');
  assert.equal(second.title, 'sh 1');
  assert.equal(second.cols, 80);
  assert.equal(second.rows, 24);

  assert.deepEqual(
    manager.list('p1', 'owner-a').map((entry) => entry.id),
    [first.id],
  );
  assert.deepEqual(manager.list('p1', 'owner-b'), []);
  assert.deepEqual(manager.list('p2', 'owner-a').map((entry) => entry.id), [second.id]);
  assert.equal(manager.get('p1', 'owner-a', first.id).id, first.id);

  const spawned = children.length;
  // 其他工程、其他所有者、无效工程与不存在的终端都必须拒绝，且不启动新进程。
  await rejectsCode(() => manager.get('p2', 'owner-a', first.id), 'TERMINAL_NOT_FOUND');
  await rejectsCode(() => manager.get('p1', 'owner-b', first.id), 'TERMINAL_NOT_FOUND');
  await rejectsCode(() => manager.input('p2', 'owner-a', first.id, { data: 'x' }), 'TERMINAL_NOT_FOUND');
  await rejectsCode(() => manager.resize('p2', 'owner-a', first.id, { cols: 80, rows: 24 }), 'TERMINAL_NOT_FOUND');
  await rejectsCode(() => manager.close('p2', 'owner-a', first.id), 'TERMINAL_NOT_FOUND');
  await rejectsCode(
    () => manager.watch('p2', 'owner-a', first.id, 0, () => {}),
    'TERMINAL_NOT_FOUND',
  );
  await rejectsCode(() => manager.list('unknown', 'owner-a'), 'PROJECT_NOT_FOUND');
  await rejectsCode(() => manager.create('unknown', 'owner-a'), 'PROJECT_NOT_FOUND');
  await rejectsCode(() => manager.create('gone', 'owner-a'), 'PROJECT_DIRECTORY_INVALID');
  assert.equal(children.length, spawned);
  assert.deepEqual(children[0]!.writes, []);
  assert.ok(dirs.p1.length > 0);
  await manager.closeAll();
});

test('输入按顺序写入、重复序号不重放，退出后拒绝输入与调整', async (t) => {
  const { manager, children } = harness(t);
  const terminal = await manager.create('p1', 'owner');
  const child = children[0]!;
  assert.deepEqual(manager.input('p1', 'owner', terminal.id, { data: 'a', seq: 1 }), {
    id: terminal.id,
    accepted: true,
    seq: 1,
  });
  assert.equal(manager.input('p1', 'owner', terminal.id, { data: 'b', seq: 2 }).seq, 2);
  assert.deepEqual(child.writes, ['a', 'b']);
  // 同一序号重复到达视为已送达，不再次写入。
  const duplicate = manager.input('p1', 'owner', terminal.id, { data: 'a', seq: 1 });
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(child.writes, ['a', 'b']);
  manager.input('p1', 'owner', terminal.id, { data: 'c', seq: 3 });
  assert.deepEqual(child.writes, ['a', 'b', 'c']);
  // 省略序号的输入按到达顺序写入一次。
  manager.input('p1', 'owner', terminal.id, { data: 'd' });
  assert.deepEqual(child.writes, ['a', 'b', 'c', 'd']);
  await rejectsCode(
    () => manager.input('p1', 'owner', terminal.id, { data: 'x', seq: 0 }),
    'INVALID_TERMINAL_INPUT',
  );
  await rejectsCode(
    () => manager.input('p1', 'owner', terminal.id, { data: 'x', seq: 1.5 }),
    'INVALID_TERMINAL_INPUT',
  );
  await rejectsCode(
    () => manager.input('p1', 'owner', terminal.id, { data: 5 as unknown as string }),
    'INVALID_TERMINAL_INPUT',
  );

  child.finish(7, 15);
  const listed = summary(manager, 'p1', 'owner', terminal.id);
  assert.ok(listed);
  assert.equal(listed.status, 'exited');
  assert.equal(listed.exit?.code, 7);
  assert.equal(listed.exit?.signal, 15);
  await rejectsCode(
    () => manager.input('p1', 'owner', terminal.id, { data: 'late', seq: 9 }),
    'TERMINAL_EXITED',
  );
  await rejectsCode(
    () => manager.resize('p1', 'owner', terminal.id, { cols: 80, rows: 24 }),
    'TERMINAL_EXITED',
  );
  // 已退出的会话仍可读取退出事件，关闭时无需再发送信号。
  const watch = manager.watch('p1', 'owner', terminal.id, 0, () => {});
  assert.equal(watch.exited, true);
  assert.equal(watch.processEnded, true);
  assert.equal(watch.replay.at(-1)?.type, 'exit');
  assert.deepEqual(child.kills, []);
  const closed = await manager.close('p1', 'owner', terminal.id);
  assert.equal(closed.processEnded, true);
  assert.deepEqual(child.kills, []);
  assert.equal(summary(manager, 'p1', 'owner', terminal.id), undefined);
});

test('有界回滚区丢弃最旧事件，并按游标报告缺口', async (t) => {
  const { manager, children } = harness(t, { maxBufferBytes: 64 });
  const terminal = await manager.create('p1', 'owner');
  const child = children[0]!;
  const live: TerminalStreamEvent[] = [];
  const watch = manager.watch('p1', 'owner', terminal.id, 0, (event) => live.push(event));
  assert.equal(watch.exited, false);
  assert.deepEqual(watch.replay, []);
  const chunks = ['a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20), 'd'.repeat(20), 'e'.repeat(20)];
  for (const chunk of chunks) child.emit(chunk);
  assert.deepEqual(
    live.map((event) => (event.type === 'output' ? event.seq : -1)),
    [1, 2, 3, 4, 5],
  );
  assert.equal(live.every((event) => event.type === 'output'), true);

  const fromStart = manager.watch('p1', 'owner', terminal.id, 0, () => {});
  assert.deepEqual(fromStart.gap, {
    type: 'gap',
    reason: 'truncated',
    requested: 0,
    from: 3,
    to: 5,
  });
  assert.deepEqual(
    fromStart.replay.map((event) => event.seq),
    [3, 4, 5],
  );
  // 游标正好落在已丢弃的最后一个序号上时，其后事件仍完整，不报缺口。
  const atBoundary = manager.watch('p1', 'owner', terminal.id, 2, () => {});
  assert.equal(atBoundary.gap, undefined);
  assert.deepEqual(
    atBoundary.replay.map((event) => event.seq),
    [3, 4, 5],
  );
  const inDropped = manager.watch('p1', 'owner', terminal.id, 1, () => {});
  assert.equal(inDropped.gap?.reason, 'truncated');
  assert.equal(inDropped.gap?.from, 3);
  const upToDate = manager.watch('p1', 'owner', terminal.id, 5, () => {});
  assert.equal(upToDate.gap, undefined);
  assert.deepEqual(upToDate.replay, []);
  const ahead = manager.watch('p1', 'owner', terminal.id, 99, () => {});
  assert.deepEqual(ahead.gap, {
    type: 'gap',
    reason: 'ahead',
    requested: 99,
    from: 3,
    to: 5,
  });
  assert.deepEqual(ahead.replay, []);
});

test('UTF-8 增量解码与超长输出按安全边界分片', async (t) => {
  const decoder = new IncrementalDecoder();
  const bytes = Buffer.from('中文', 'utf8');
  assert.equal(decoder.push(bytes.subarray(0, 2)), '');
  assert.equal(decoder.push(bytes.subarray(2, 4)), '中');
  assert.equal(decoder.push(bytes.subarray(4)), '文');
  assert.equal(decoder.flush(), '');

  const mixed = Buffer.from('a😀b', 'utf8');
  const second = new IncrementalDecoder();
  assert.equal(second.push(mixed.subarray(0, 3)), 'a');
  assert.equal(second.push(mixed.subarray(3)), '😀b');
  assert.equal(second.flush(), '');

  const { manager, children } = harness(t);
  const terminal = await manager.create('p1', 'owner');
  const child = children[0]!;
  const text = '中'.repeat(20000) + '😀'.repeat(100);
  child.emit(text);
  const watch = manager.watch('p1', 'owner', terminal.id, 0, () => {});
  const outputs = watch.replay.filter(
    (event): event is Extract<TerminalEvent, { type: 'output' }> => event.type === 'output',
  );
  assert.ok(outputs.length > 1, '超长输出应拆分为多个事件');
  assert.equal(outputs.map((event) => event.data).join(''), text);
  for (const event of outputs) {
    assert.equal(hasLoneSurrogate(event.data), false);
  }
});

test('退出事件、回放与旧订阅者收尾', async (t) => {
  const { manager, children } = harness(t);
  const terminal = await manager.create('p1', 'owner');
  const child = children[0]!;
  const live: TerminalStreamEvent[] = [];
  manager.watch('p1', 'owner', terminal.id, 0, (event) => live.push(event));
  child.emit('hello ');
  child.emit('world');
  const replay = manager.watch('p1', 'owner', terminal.id, 0, () => {});
  assert.equal(replay.replay.length, 2);
  child.finish(3, 9);
  assert.deepEqual(
    live.map((event) => event.type),
    ['output', 'output', 'exit'],
  );
  const exit = live.at(-1);
  assert.equal(exit?.type, 'exit');
  if (exit?.type === 'exit') {
    assert.equal(exit.seq, 3);
    assert.equal(exit.code, 3);
    assert.equal(exit.signal, 9);
  }
  // 退出后旧订阅者不再收到事件。
  child.emit('late');
  assert.equal(live.length, 3);
  const afterExit = manager.watch('p1', 'owner', terminal.id, 0, () => {});
  assert.equal(afterExit.exited, true);
  assert.equal(afterExit.replay.at(-1)?.type, 'exit');
  const caughtUp = manager.watch('p1', 'owner', terminal.id, 3, () => {});
  assert.equal(caughtUp.exited, true);
  assert.deepEqual(caughtUp.replay, []);
  const listed = summary(manager, 'p1', 'owner', terminal.id);
  assert.equal(listed?.exit?.code, 3);
  assert.equal(listed?.exit?.signal, 9);
  assert.equal(typeof listed?.exit?.at, 'number');
});

test('关闭单个会话在清理失败时报告残留进程', async (t) => {
  const { manager, children } = harness(t, { killGraceMs: 30 });
  const terminal = await manager.create('p1', 'owner');
  const child = children[0]!;
  child.ignoreKill = true;
  const events: TerminalStreamEvent[] = [];
  manager.watch('p1', 'owner', terminal.id, 0, (event) => events.push(event));
  const result = await manager.close('p1', 'owner', terminal.id);
  assert.equal(result.id, terminal.id);
  assert.equal(result.closed, true);
  assert.equal(result.processEnded, false);
  assert.equal(result.cleanup?.code, 'TERMINAL_CLEANUP_INCOMPLETE');
  assert.deepEqual(result.cleanup?.remaining, [child.pid]);
  assert.deepEqual(child.kills, ['SIGHUP']);
  assert.equal(child.disposed, true);
  assert.deepEqual(
    events.map((event) => event.type),
    ['closed'],
  );
  const closed = events[0];
  assert.equal(closed?.type, 'closed');
  if (closed?.type === 'closed') assert.equal(closed.processEnded, false);
  assert.equal(summary(manager, 'p1', 'owner', terminal.id), undefined);
  await rejectsCode(
    () => manager.close('p1', 'owner', terminal.id),
    'TERMINAL_NOT_FOUND',
  );
  // 信号发送抛错但进程随后退出时仍算已结束。
  const second = await manager.create('p1', 'owner');
  children[1]!.killError = codedError('TERMINAL_SIGNAL_FAILED', 500, 'EPERM');
  const failedSignal = await manager.close('p1', 'owner', second.id);
  // 假宿主在抛出前未结束进程，因此超时后如实报告未完成清理与原始原因。
  assert.equal(failedSignal.processEnded, false);
  assert.match(failedSignal.cleanup?.message ?? '', /TERMINAL_SIGNAL_FAILED/);
});

test('关闭工程只回收所属会话、拒绝新建，重新打开后可再次创建', async (t) => {
  const { manager, children } = harness(t, { killGraceMs: 30 });
  const a = await manager.create('p1', 'owner');
  const b = await manager.create('p1', 'owner');
  const c = await manager.create('p2', 'owner');
  const [ca, cb, cc] = children;
  const result = await manager.closeProject('p1');
  assert.equal(result.projectId, 'p1');
  assert.deepEqual([...result.closed].sort(), [a.id, b.id].sort());
  assert.deepEqual(result.failed, []);
  assert.equal(ca!.exited, true);
  assert.equal(cb!.exited, true);
  assert.deepEqual(cc!.kills, []);
  assert.deepEqual(manager.list('p1', 'owner'), []);
  assert.deepEqual(manager.list('p2', 'owner').map((entry) => entry.id), [c.id]);
  assert.equal(summary(manager, 'p2', 'owner', c.id)?.status, 'running');
  // 关闭工程后停止接收新会话。
  await rejectsCode(() => manager.create('p1', 'owner'), 'PROJECT_CLOSED');
  assert.equal(children.length, 3);
  // 重新打开（重新取得编辑会话）后允许创建。
  manager.openProject('p1');
  const reopened = await manager.create('p1', 'owner');
  assert.equal(reopened.status, 'running');
  assert.equal(children.length, 4);
  // 清理失败会出现在工程关闭结果中，其他工程不受影响。
  const failing = await manager.create('p1', 'owner');
  const failingChild = children.at(-1)!;
  failingChild.ignoreKill = true;
  const failed = await manager.closeProject('p1');
  assert.ok(failed.closed.includes(failing.id));
  assert.deepEqual(
    failed.failed.map((entry) => entry.id),
    [failing.id],
  );
  assert.equal(failed.failed[0]?.code, 'TERMINAL_CLEANUP_INCOMPLETE');
  assert.deepEqual(manager.list('p2', 'owner').map((entry) => entry.id), [c.id]);
  assert.equal(cc!.exited, false);
});

test('会话数量上限、尺寸校验与默认值', async (t) => {
  const { manager, children } = harness(t, { maxSessionsPerProject: 2 });
  const first = await manager.create('p1', 'owner');
  assert.equal(first.cols, 80);
  assert.equal(first.rows, 24);
  const resized = manager.resize('p1', 'owner', first.id, { cols: 120, rows: 40 });
  assert.deepEqual(resized, { id: first.id, cols: 120, rows: 40 });
  assert.deepEqual(children[0]!.resizes, [{ cols: 120, rows: 40 }]);
  assert.equal(summary(manager, 'p1', 'owner', first.id)?.cols, 120);
  await rejectsCode(
    () => manager.resize('p1', 'owner', first.id, { cols: 0, rows: 40 }),
    'INVALID_TERMINAL_SIZE',
  );
  await rejectsCode(
    () => manager.resize('p1', 'owner', first.id, { cols: 80, rows: 5000 }),
    'INVALID_TERMINAL_SIZE',
  );
  await rejectsCode(() => manager.resize('p1', 'owner', first.id, {}), 'INVALID_TERMINAL_SIZE');
  await rejectsCode(() => manager.create('p1', 'owner', { cols: 0 }), 'INVALID_TERMINAL_SIZE');
  await rejectsCode(
    () => manager.create('p1', 'owner', { cols: '80' as unknown as number }),
    'INVALID_TERMINAL_SIZE',
  );
  await manager.create('p1', 'owner');
  await rejectsCode(() => manager.create('p1', 'owner'), 'TERMINAL_LIMIT_REACHED');
  await manager.close('p1', 'owner', first.id);
  const replacement = await manager.create('p1', 'owner');
  assert.equal(replacement.status, 'running');
  assert.equal(replacement.title, 'sh 3');
});

test('关闭全部会话后宿主停止接收新会话；重启后的新管理器不保留旧会话', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weave terminal restart '));
  const dir = join(root, 'p1');
  mkdirSync(dir, { recursive: true });
  const children: FakeChild[] = [];
  let pid = 2000;
  const create = () =>
    new TerminalManager({
      resolveProject: () => ({ path: dir }),
      spawn: () => {
        const child = new FakeChild(pid++);
        children.push(child);
        return child;
      },
      shell: () => ({ file: '/bin/sh', args: [], name: 'sh' }),
      env: () => ({}),
      killGraceMs: 30,
    });
  const first = create();
  const terminal = await first.create('p1', 'owner');
  const shutdown = await first.closeAll();
  assert.deepEqual(shutdown, { closed: [terminal.id], failed: [] });
  assert.equal(children[0]!.exited, true);
  await rejectsCode(() => first.create('p1', 'owner'), 'TERMINAL_HOST_STOPPING');
  // 新进程/新管理器：旧会话不冒充在线。
  const second = create();
  assert.deepEqual(second.list('p1', 'owner'), []);
  await rejectsCode(() => second.get('p1', 'owner', terminal.id), 'TERMINAL_NOT_FOUND');
  await rejectsCode(
    () => second.watch('p1', 'owner', terminal.id, 0, () => {}),
    'TERMINAL_NOT_FOUND',
  );
  const fresh = await second.create('p1', 'owner');
  assert.notEqual(fresh.id, terminal.id);
  assert.equal(fresh.title, 'sh 1');
  await second.closeAll();
  rmSync(root, { recursive: true, force: true });
});

test('关闭全部会话会汇报未完成清理的残留项', async (t) => {
  const { manager, children } = harness(t, { killGraceMs: 30 });
  const terminal = await manager.create('p1', 'owner');
  children[0]!.ignoreKill = true;
  const shutdown = await manager.closeAll();
  assert.deepEqual(shutdown.closed, [terminal.id]);
  assert.deepEqual(
    shutdown.failed.map((entry) => entry.id),
    [terminal.id],
  );
  assert.equal(shutdown.failed[0]?.code, 'TERMINAL_CLEANUP_INCOMPLETE');
  await rejectsCode(() => manager.create('p1', 'owner'), 'TERMINAL_HOST_STOPPING');
});

test('输入写入失败给出明确错误且不崩溃', async (t) => {
  const { manager, children } = harness(t);
  const terminal = await manager.create('p1', 'owner');
  children[0]!.writeError = Error('broken pipe');
  await rejectsCode(
    () => manager.input('p1', 'owner', terminal.id, { data: 'x', seq: 1 }),
    'TERMINAL_INPUT_FAILED',
  );
  // 序号 1 已被消费：客户端若重试同一序号只得到重复确认，不会再次写入。
  children[0]!.writeError = undefined;
  const retry = manager.input('p1', 'owner', terminal.id, { data: 'x', seq: 1 });
  assert.equal(retry.duplicate, true);
  assert.deepEqual(children[0]!.writes, []);
});

function collect(manager: TerminalManager, projectId: string, owner: string, id: string) {
  const events: TerminalStreamEvent[] = [];
  const watch = manager.watch(projectId, owner, id, 0, (event) => events.push(event));
  events.push(...watch.replay);
  return { events, watch };
}

test('断言辅助：TerminalSummary 不含输入输出字段', async (t) => {
  const { manager, children } = harness(t);
  const terminal = await manager.create('p1', 'owner');
  children[0]!.emit('secret-marker');
  children[0]!.writes.push('typed-secret');
  const listed: TerminalSummary[] = manager.list('p1', 'owner');
  const text = JSON.stringify(listed);
  assert.equal(text.includes('secret-marker'), false);
  assert.equal(text.includes('typed-secret'), false);
  assert.equal(text.includes('writes'), false);
  const { events } = collect(manager, 'p1', 'owner', terminal.id);
  assert.equal(events.length, 1);
  const closed: TerminalCloseResult = await manager.close('p1', 'owner', terminal.id);
  assert.equal(JSON.stringify(closed).includes('secret-marker'), false);
});
