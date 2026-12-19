import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import type { TerminalChild } from '@weave/terminal';
import { createHttp, type HttpRequestGate } from '../src/index';

const TEMPLATES = fileURLToPath(new URL('../../../templates', import.meta.url));

function codedError(code: string, status: number, detail?: string) {
  return Object.assign(new Error(detail ? code + ' ' + detail : code), { code, status });
}

class FakeChild implements TerminalChild {
  readonly pid: number;
  kind: 'pty' | 'pipe' = 'pty';
  exited = false;
  disposed = false;
  ignoreKill = false;
  writes: string[] = [];
  resizes: { cols: number; rows: number }[] = [];
  kills: string[] = [];
  cwd?: string;
  private dataListeners = new Set<(data: string) => void>();
  private exitListeners = new Set<(info: { exitCode: number; signal?: number }) => void>();
  private exitInfo: { exitCode: number; signal?: number } | undefined;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string) {
    if (this.exited) throw codedError('TERMINAL_EXITED', 409, '终端进程已结束');
    this.writes.push(data);
  }

  resize(cols: number, rows: number) {
    if (this.exited) throw codedError('TERMINAL_EXITED', 409, '终端进程已结束');
    this.resizes.push({ cols, rows });
  }

  kill(signal = 'SIGHUP') {
    this.kills.push(signal);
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

  onExit(listener: (info: { exitCode: number; signal?: number }) => void) {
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

type Frame = { event: string; data: unknown; id?: string };

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private frames: Frame[] = [];
  private closed = false;

  constructor(response: Response) {
    this.reader = response.body!.getReader();
  }

  private parse() {
    let index = this.buffer.indexOf('\n\n');
    while (index >= 0) {
      const block = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      let event = 'message';
      let id: string | undefined;
      const data: string[] = [];
      for (const raw of block.split('\n')) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (line.startsWith(':')) continue;
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data.push(line.slice(6));
        else if (line.startsWith('id: ')) id = line.slice(4);
      }
      if (data.length) {
        this.frames.push({
          event,
          data: JSON.parse(data.join('\n')) as unknown,
          ...(id !== undefined ? { id } : {}),
        });
      }
      index = this.buffer.indexOf('\n\n');
    }
  }

  async next(timeoutMs = 4000): Promise<Frame | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.frames.length) return this.frames.shift();
      if (this.closed) return undefined;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Error('SSE 读取超时');
      const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), remaining));
      const read = this.reader.read().then((result) => {
        if (result.done) {
          this.closed = true;
          this.parse();
          return 'done' as const;
        }
        this.buffer += this.decoder.decode(result.value, { stream: true });
        this.parse();
        return 'chunk' as const;
      });
      const outcome = await Promise.race([read, timeout]);
      if (outcome === 'timeout') throw Error('SSE 读取超时');
    }
  }

  async expectEnd(timeoutMs = 4000) {
    const frame = await this.next(timeoutMs);
    assert.equal(frame, undefined, '事件流应已结束，却收到 ' + JSON.stringify(frame));
  }

  async close() {
    try {
      await this.reader.cancel();
    } catch {
      // 已结束。
    }
  }
}

type HarnessOptions = {
  maxBufferBytes?: number;
  killGraceMs?: number;
  gate?: HttpRequestGate;
};

function sessionHeaders(cookie: string, csrf: string) {
  return { cookie, csrf };
}

async function harness(t: TestContext, options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave http terminal '));
  const dir1 = join(root, 'p1');
  const dir2 = join(root, 'p2');
  mkdirSync(dir1, { recursive: true });
  mkdirSync(dir2, { recursive: true });
  const children: FakeChild[] = [];
  let nextPid = 3000;
  const service = new Service({
    filename: join(root, 'state.sqlite'),
    stateDir: join(root, 'local'),
    templates: TEMPLATES,
    terminal: {
      spawn: (spec) => {
        const child = new FakeChild(nextPid++);
        child.cwd = spec.cwd;
        children.push(child);
        return child;
      },
      shell: () => ({ file: '/bin/sh', args: [], name: 'sh' }),
      env: () => ({ PATH: '/usr/bin' }),
      ...(options.maxBufferBytes !== undefined ? { maxBufferBytes: options.maxBufferBytes } : {}),
      killGraceMs: options.killGraceMs ?? 50,
    },
  });
  const project1 = service.projects.create({ name: 'p1', path: dir1, templateId: 'blank' });
  const project2 = service.projects.create({ name: 'p2', path: dir2, templateId: 'blank' });
  const app = createHttp(service, {
    auth: 'web',
    ...(options.gate ? { gate: options.gate } : {}),
  });
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
  const sessionResponse = await fetch(base + 'session');
  const cookieHeader =
    sessionResponse.headers.getSetCookie?.()[0] ??
    sessionResponse.headers.get('set-cookie') ??
    '';
  const cookie = cookieHeader.split(';')[0]!;
  const csrf = ((await sessionResponse.json()) as { csrf: string }).csrf;
  assert.ok(cookie.startsWith('weave_session='));
  assert.ok(csrf.length > 0);
  t.after(async () => {
    await service.close().catch(() => undefined);
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    rmSync(root, { recursive: true, force: true });
  });

  type RequestOptions = {
    cookie?: string | null;
    csrf?: string | null;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  };
  async function request(
    method: string,
    path: string,
    body?: unknown,
    opts: RequestOptions = {},
  ) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.cookie !== null) headers.cookie = opts.cookie ?? cookie;
    if (method !== 'GET' && opts.csrf !== null) headers['x-weave-csrf'] = opts.csrf ?? csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(5000),
    });
    let json: any;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    return { status: response.status, json };
  }

  async function openSse(path: string, headers: Record<string, string> = {}) {
    const controller = new AbortController();
    const response = await fetch(base + path, {
      headers: { cookie, accept: 'text/event-stream', ...headers },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      const text = await response.text();
      return { status: response.status, error: text, reader: undefined, controller };
    }
    return { status: response.status, reader: new SseReader(response), controller };
  }

  return {
    root,
    dir1,
    dir2,
    p1: project1.id,
    p2: project2.id,
    service,
    children,
    base,
    server,
    session: sessionHeaders(cookie, csrf),
    request,
    openSse,
  };
}

test('缺少有效会话或 CSRF 的终端请求被拒绝且不启动进程', async (t) => {
  const h = await harness(t);
  const noCookie = await h.request('GET', 'projects/' + h.p1 + '/terminals', undefined, {
    cookie: null,
  });
  assert.equal(noCookie.status, 403);
  assert.equal(noCookie.json.code, 'SESSION_REQUIRED');
  const noCsrf = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 }, {
    csrf: null,
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.json.code, 'SESSION_REQUIRED');
  const wrongCookie = await h.request('GET', 'projects/' + h.p1 + '/terminals', undefined, {
    cookie: 'weave_session=bad',
  });
  assert.equal(wrongCookie.status, 403);
  const wrongCsrf = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 }, {
    csrf: 'not-the-csrf',
  });
  assert.equal(wrongCsrf.status, 403);
  assert.equal(h.children.length, 0, '被拒绝的请求不得启动终端进程');

  const invalidProject = await h.request('GET', 'projects/unknown-project/terminals');
  assert.equal(invalidProject.status, 404);
  assert.equal(invalidProject.json.code, 'PROJECT_NOT_FOUND');
  const invalidCreate = await h.request('POST', 'projects/unknown-project/terminals', {
    cols: 80,
    rows: 24,
  });
  assert.equal(invalidCreate.status, 404);
  assert.equal(h.children.length, 0);

  const created = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 90, rows: 25 });
  assert.equal(created.status, 200);
  assert.equal(created.json.status, 'running');
  assert.equal(created.json.cols, 90);
  assert.equal(created.json.rows, 25);
  assert.equal(typeof created.json.id, 'string');
  assert.equal(h.children.length, 1);
});

test('终端会话绑定工程：其他工程的读取、输入、调整与关闭均被拒绝且不泄露输出', async (t) => {
  const h = await harness(t);
  const created = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  const id = created.json.id as string;
  const child = h.children[0]!;
  child.emit('secret-output-marker');
  const listed = await h.request('GET', 'projects/' + h.p1 + '/terminals');
  assert.equal(listed.status, 200);
  assert.equal(listed.json.projectId, h.p1);
  assert.deepEqual(
    listed.json.terminals.map((entry: { id: string }) => entry.id),
    [id],
  );
  const otherList = await h.request('GET', 'projects/' + h.p2 + '/terminals');
  assert.equal(otherList.status, 200);
  assert.deepEqual(otherList.json.terminals, []);
  assert.equal(JSON.stringify(listed.json).includes('secret-output-marker'), false);

  const crossGet = await h.request('GET', 'projects/' + h.p2 + '/terminals/' + id);
  assert.equal(crossGet.status, 404);
  assert.equal(crossGet.json.code, 'TERMINAL_NOT_FOUND');
  const crossInput = await h.request('POST', 'projects/' + h.p2 + '/terminals/' + id + '/input', {
    data: 'should-not-send',
    seq: 1,
  });
  assert.equal(crossInput.status, 404);
  assert.equal(crossInput.json.code, 'TERMINAL_NOT_FOUND');
  const crossResize = await h.request('POST', 'projects/' + h.p2 + '/terminals/' + id + '/resize', {
    cols: 100,
    rows: 30,
  });
  assert.equal(crossResize.status, 404);
  const crossClose = await h.request('DELETE', 'projects/' + h.p2 + '/terminals/' + id);
  assert.equal(crossClose.status, 404);
  const crossEvents = await h.openSse('projects/' + h.p2 + '/terminals/' + id + '/events?after=0');
  assert.equal(crossEvents.status, 404);
  assert.equal(JSON.parse(crossEvents.error!).code, 'TERMINAL_NOT_FOUND');
  assert.equal(crossEvents.error!.includes('secret-output-marker'), false);
  assert.deepEqual(child.writes, []);
  assert.equal(child.exited, false);
  assert.equal(h.children.length, 1);

  // 本工程内的正常请求仍工作。
  const ownInput = await h.request('POST', 'projects/' + h.p1 + '/terminals/' + id + '/input', {
    data: 'ok',
    seq: 1,
  });
  assert.equal(ownInput.status, 200);
  assert.deepEqual(child.writes, ['ok']);
  const ownSse = await h.openSse('projects/' + h.p1 + '/terminals/' + id + '/events?after=0');
  assert.equal(ownSse.status, 200);
  const frame = await ownSse.reader!.next();
  assert.equal(frame?.event, 'output');
  assert.equal((frame?.data as { data: string }).data, 'secret-output-marker');
  await ownSse.reader!.close();
});

test('事件流按游标补读、报告缺口、优先 Last-Event-ID 并拒绝越界游标', async (t) => {
  const h = await harness(t, { maxBufferBytes: 64 });
  const created = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  const id = created.json.id as string;
  const basePath = 'projects/' + h.p1 + '/terminals/' + id + '/events';

  const live = await h.openSse(basePath + '?after=0');
  assert.equal(live.status, 200);
  t.after(() => live.controller.abort());
  const child = h.children[0]!;
  for (const ch of ['a', 'b', 'c', 'd', 'e']) child.emit(ch.repeat(20));
  const received: Frame[] = [];
  for (let index = 0; index < 5; index += 1) {
    const frame = await live.reader!.next();
    assert.ok(frame);
    received.push(frame);
  }
  assert.deepEqual(
    received.map((frame) => frame.id),
    ['1', '2', '3', '4', '5'],
  );
  assert.deepEqual(
    received.map((frame) => (frame.data as { seq: number }).seq),
    [1, 2, 3, 4, 5],
  );
  await live.reader!.close();

  // 游标恰好在保留范围边界：不报缺口，只回放其后事件。
  const boundary = await h.openSse(basePath + '?after=2');
  t.after(() => boundary.controller.abort());
  const boundaryFrames: Frame[] = [];
  for (let index = 0; index < 3; index += 1) boundaryFrames.push((await boundary.reader!.next())!);
  assert.deepEqual(
    boundaryFrames.map((frame) => (frame.data as { seq: number }).seq),
    [3, 4, 5],
  );
  assert.equal(boundaryFrames.every((frame) => (frame.data as { type: string }).type === 'output'), true);
  await boundary.reader!.close();

  // 游标早于保留范围：先报告缺口，再回放仍保留的事件。
  const truncated = await h.openSse(basePath + '?after=0');
  t.after(() => truncated.controller.abort());
  const gapFrame = await truncated.reader!.next();
  assert.ok(gapFrame);
  assert.equal(gapFrame.event, 'gap');
  assert.equal(gapFrame.id, undefined);
  assert.deepEqual(gapFrame.data, {
    type: 'gap',
    reason: 'truncated',
    requested: 0,
    from: 3,
    to: 5,
  });
  const afterGap: number[] = [];
  for (let index = 0; index < 3; index += 1)
    afterGap.push(((await truncated.reader!.next())!.data as { seq: number }).seq);
  assert.deepEqual(afterGap, [3, 4, 5]);
  await truncated.reader!.close();

  // Last-Event-ID 优先于查询参数，用于 EventSource 自动重连。
  const resumed = await h.openSse(basePath + '?after=0', { 'last-event-id': '4' });
  t.after(() => resumed.controller.abort());
  const resumedFrame = await resumed.reader!.next();
  assert.equal(resumedFrame?.event, 'output');
  assert.equal((resumedFrame?.data as { seq: number }).seq, 5);
  await resumed.reader!.close();

  // 越界游标：报告 ahead 缺口并结束流，客户端可从头重新同步。
  const ahead = await h.openSse(basePath + '?after=999');
  t.after(() => ahead.controller.abort());
  const aheadFrame = await ahead.reader!.next();
  assert.ok(aheadFrame);
  assert.equal(aheadFrame.event, 'gap');
  assert.deepEqual(aheadFrame.data, {
    type: 'gap',
    reason: 'ahead',
    requested: 999,
    from: 3,
    to: 5,
  });
  await ahead.reader!.expectEnd();
  await ahead.reader!.close();

  const badCursor = await h.openSse(basePath + '?after=-1');
  assert.equal(badCursor.status, 400);
  assert.equal(JSON.parse(badCursor.error!).code, 'INVALID_NUMBER');
});

test('输入顺序与序号去重：重复请求不重放；退出后返回退出事件并拒绝输入', async (t) => {
  const h = await harness(t);
  const created = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  const id = created.json.id as string;
  const child = h.children[0]!;
  const inputPath = 'projects/' + h.p1 + '/terminals/' + id + '/input';
  const first = await h.request('POST', inputPath, { data: 'a', seq: 1 });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { id, accepted: true, seq: 1 });
  const second = await h.request('POST', inputPath, { data: 'b', seq: 2 });
  assert.equal(second.json.seq, 2);
  assert.deepEqual(child.writes, ['a', 'b']);
  // 响应丢失后的同序号重试被去重，不再次写入。
  const duplicate = await h.request('POST', inputPath, { data: 'a', seq: 1 });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.duplicate, true);
  assert.deepEqual(child.writes, ['a', 'b']);
  const invalidSeq = await h.request('POST', inputPath, { data: 'x', seq: 0 });
  assert.equal(invalidSeq.status, 400);
  assert.equal(invalidSeq.json.code, 'INVALID_TERMINAL_INPUT');
  const invalidData = await h.request('POST', inputPath, { data: 42, seq: 3 });
  assert.equal(invalidData.status, 400);
  const invalidResize = await h.request('POST', 'projects/' + h.p1 + '/terminals/' + id + '/resize', {
    cols: 0,
    rows: 24,
  });
  assert.equal(invalidResize.status, 400);
  assert.equal(invalidResize.json.code, 'INVALID_TERMINAL_SIZE');
  const resized = await h.request('POST', 'projects/' + h.p1 + '/terminals/' + id + '/resize', {
    cols: 111,
    rows: 33,
  });
  assert.equal(resized.status, 200);
  assert.deepEqual(resized.json, { id, cols: 111, rows: 33 });
  assert.deepEqual(child.resizes, [{ cols: 111, rows: 33 }]);

  child.emit('bye');
  child.finish(4);
  const events = await h.openSse('projects/' + h.p1 + '/terminals/' + id + '/events?after=0');
  t.after(() => events.controller.abort());
  const output = await events.reader!.next();
  assert.equal(output?.event, 'output');
  assert.equal((output?.data as { data: string }).data, 'bye');
  const exit = await events.reader!.next();
  assert.equal(exit?.event, 'exit');
  assert.equal((exit?.data as { code: number }).code, 4);
  await events.reader!.expectEnd();
  await events.reader!.close();

  const listed = await h.request('GET', 'projects/' + h.p1 + '/terminals');
  assert.equal(listed.json.terminals[0].status, 'exited');
  assert.equal(listed.json.terminals[0].exit.code, 4);
  const afterExit = await h.request('POST', inputPath, { data: 'late', seq: 9 });
  assert.equal(afterExit.status, 409);
  assert.equal(afterExit.json.code, 'TERMINAL_EXITED');
  assert.deepEqual(child.writes, ['a', 'b']);
  // 已结束会话补读：游标在退出事件之后时收到 closed 并结束。
  const caughtUp = await h.openSse(
    'projects/' + h.p1 + '/terminals/' + id + '/events?after=' + (exit?.id ?? '0'),
  );
  t.after(() => caughtUp.controller.abort());
  const closed = await caughtUp.reader!.next();
  assert.equal(closed?.event, 'closed');
  assert.equal((closed?.data as { processEnded: boolean }).processEnded, true);
  await caughtUp.reader!.expectEnd();
  await caughtUp.reader!.close();
});

test('关闭单会话与关闭工程：清理失败明确报告残留，其他工程不受影响，重新打开后可再建', async (t) => {
  const h = await harness(t, { killGraceMs: 30 });
  const a = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  const b = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  const c = await h.request('POST', 'projects/' + h.p2 + '/terminals', { cols: 80, rows: 24 });
  const [childA, childB, childC] = h.children;
  childA!.ignoreKill = true;

  const failedClose = await h.request('DELETE', 'projects/' + h.p1 + '/terminals/' + a.json.id);
  assert.equal(failedClose.status, 200);
  assert.equal(failedClose.json.closed, true);
  assert.equal(failedClose.json.processEnded, false);
  assert.equal(failedClose.json.cleanup.code, 'TERMINAL_CLEANUP_INCOMPLETE');
  assert.deepEqual(failedClose.json.cleanup.remaining, [childA!.pid]);
  const afterClose = await h.request('GET', 'projects/' + h.p1 + '/terminals');
  assert.deepEqual(
    afterClose.json.terminals.map((entry: { id: string }) => entry.id),
    [b.json.id],
  );
  const gone = await h.request('GET', 'projects/' + h.p1 + '/terminals/' + a.json.id);
  assert.equal(gone.status, 404);
  const goneEvents = await h.openSse(
    'projects/' + h.p1 + '/terminals/' + a.json.id + '/events?after=0',
  );
  assert.equal(goneEvents.status, 404);

  // 关闭工程：回收所属会话并返回终端清理结果。
  const closedProject = await h.request('POST', 'projects/' + h.p1 + '/close', {});
  assert.equal(closedProject.status, 200);
  assert.equal(closedProject.json.closed, true);
  assert.equal(closedProject.json.terminals.projectId, h.p1);
  assert.ok(closedProject.json.terminals.closed.includes(b.json.id));
  assert.deepEqual(closedProject.json.terminals.failed, []);
  assert.equal(childB!.exited, true);
  assert.deepEqual(childC!.kills, []);
  assert.equal(childC!.exited, false);
  const p1List = await h.request('GET', 'projects/' + h.p1 + '/terminals');
  assert.deepEqual(p1List.json.terminals, []);
  const p2List = await h.request('GET', 'projects/' + h.p2 + '/terminals');
  assert.deepEqual(
    p2List.json.terminals.map((entry: { id: string }) => entry.id),
    [c.json.id],
  );
  const rejectedCreate = await h.request('POST', 'projects/' + h.p1 + '/terminals', {
    cols: 80,
    rows: 24,
  });
  assert.equal(rejectedCreate.status, 409);
  assert.equal(rejectedCreate.json.code, 'PROJECT_CLOSED');
  assert.equal(h.children.length, 3, '关闭工程后不得启动新终端进程');

  // 重新取得编辑会话后允许再次创建。
  const lease = await h.request('POST', 'projects/' + h.p1 + '/lease', { owner: 'browser-test' });
  assert.equal(lease.status, 200);
  assert.equal(typeof lease.json.leaseId, 'string');
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  const recreated = await h.request('POST', 'projects/' + h.p1 + '/terminals', {
    cols: 80,
    rows: 24,
  });
  assert.equal(recreated.status, 200);
  assert.equal(recreated.json.status, 'running');

  // 工程关闭时仍有未完成清理：响应报告 failed，其他工程保持正常。
  const failing = h.children.at(-1)!;
  failing.ignoreKill = true;
  const closedWithFailure = await h.request('POST', 'projects/' + h.p1 + '/close', {});
  assert.equal(closedWithFailure.status, 200);
  assert.ok(closedWithFailure.json.terminals.closed.includes(recreated.json.id));
  assert.deepEqual(
    closedWithFailure.json.terminals.failed.map((entry: { id: string }) => entry.id),
    [recreated.json.id],
  );
  assert.equal(
    closedWithFailure.json.terminals.failed[0].code,
    'TERMINAL_CLEANUP_INCOMPLETE',
  );

  // 另一个工程仍可独立关闭。
  const closeP2 = await h.request('POST', 'projects/' + h.p2 + '/close', {});
  assert.equal(closeP2.status, 200);
  assert.deepEqual(closeP2.json.terminals.closed, [c.json.id]);
  assert.equal(closeP2.json.terminals.failed.length, 0);
  assert.equal(childC!.exited, true);
});

test('迁移工程前结束所属终端，迁移后新会话从新目录启动；清理失败取消迁移', async (t) => {
  const h = await harness(t, { killGraceMs: 30 });
  const created = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  const first = h.children[0]!;
  assert.equal(first.cwd, realpathSync(h.dir1));

  const target = join(h.root, 'moved-project');
  mkdirSync(target, { recursive: true });
  const version = h.service.projects.info(h.p1).workspaceVersion;
  const moved = await h.request('POST', 'projects/' + h.p1 + '/move', {
    path: target,
    expectedVersion: version,
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.path, realpathSync(target));
  assert.equal(first.exited, true);
  assert.equal(first.cwd, realpathSync(h.dir1), '既有会话不会被悄悄切到新目录');

  // 旧会话已结束，不可再读写；新会话从迁移后的目录启动。
  const listAfterMove = await h.request('GET', 'projects/' + h.p1 + '/terminals');
  assert.deepEqual(listAfterMove.json.terminals, []);
  const oldGet = await h.request('GET', 'projects/' + h.p1 + '/terminals/' + created.json.id);
  assert.equal(oldGet.status, 404);
  const second = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  assert.equal(second.status, 200);
  assert.equal(h.children.at(-1)!.cwd, realpathSync(target));

  // 清理失败：取消迁移并报告残留，工程留在原目录，可重新创建终端。
  h.children.at(-1)!.ignoreKill = true;
  const target2 = join(h.root, 'move-target-2');
  mkdirSync(target2, { recursive: true });
  const currentVersion = h.service.projects.info(h.p1).workspaceVersion;
  const blocked = await h.request('POST', 'projects/' + h.p1 + '/move', {
    path: target2,
    expectedVersion: currentVersion,
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'TERMINAL_CLEANUP_INCOMPLETE');
  assert.equal(h.service.projects.info(h.p1).path, realpathSync(target));
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  const afterFailure = await h.request('POST', 'projects/' + h.p1 + '/terminals', {
    cols: 80,
    rows: 24,
  });
  assert.equal(afterFailure.status, 200);
});

test('终端事件流属于长连接且服务关闭时结束流并回收进程', async (t) => {
  const started: boolean[] = [];
  const gate: HttpRequestGate = {
    acceptsWrites: () => true,
    started: (longLived) => {
      started.push(longLived);
      return undefined;
    },
    finished: () => {},
  };
  const h = await harness(t, { gate });
  const created = await h.request('POST', 'projects/' + h.p1 + '/terminals', { cols: 80, rows: 24 });
  const id = created.json.id as string;
  started.length = 0;
  const events = await h.openSse('projects/' + h.p1 + '/terminals/' + id + '/events?after=0');
  assert.equal(events.status, 200);
  t.after(() => events.controller.abort());
  await new Promise<void>((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(started, [true], '终端事件流应作为长连接登记');

  const child = h.children[0]!;
  child.emit('last-words');
  const frame = await events.reader!.next();
  assert.equal(frame?.event, 'output');

  // 服务关闭：进行中的 SSE 收到退出/关闭后结束，终端进程被回收。
  await h.service.close();
  const tail = await events.reader!.next();
  assert.ok(tail, '服务关闭时应通知并结束终端事件流');
  assert.ok(tail.event === 'exit' || tail.event === 'closed');
  await events.reader!.expectEnd();
  assert.equal(child.exited, true);
  assert.ok(child.kills.length > 0);
  await events.reader!.close();
});

test('服务重启后旧终端会话列表为空，不冒充在线', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'weave http restart '));
  const dir = join(root, 'p');
  mkdirSync(dir, { recursive: true });
  const children: FakeChild[] = [];
  let nextPid = 5000;
  const opened: { service: Service; server: Server; base: string; cookie: string; csrf: string; projectId: string }[] = [];
  const start = async (projectId?: string) => {
    const service = new Service({
      filename: join(root, 'state.sqlite'),
      stateDir: join(root, 'local'),
      templates: TEMPLATES,
      terminal: {
        spawn: () => {
          const child = new FakeChild(nextPid++);
          children.push(child);
          return child;
        },
        shell: () => ({ file: '/bin/sh', args: [], name: 'sh' }),
        env: () => ({ PATH: '/usr/bin' }),
        killGraceMs: 40,
      },
    });
    const projectIdValue =
      projectId ?? service.projects.create({ name: 'p', path: dir, templateId: 'blank' }).id;
    const app = createHttp(service, { auth: 'web' });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/v1/';
    const sessionResponse = await fetch(base + 'session');
    const cookieHeader =
      sessionResponse.headers.getSetCookie?.()[0] ??
      sessionResponse.headers.get('set-cookie') ??
      '';
    const cookie = cookieHeader.split(';')[0]!;
    const csrf = ((await sessionResponse.json()) as { csrf: string }).csrf;
    const handle = { service, server, base, cookie, csrf, projectId: projectIdValue };
    opened.push(handle);
    return handle;
  };
  const close = async (handle: { service: Service; server: Server }) => {
    await handle.service.close().catch(() => undefined);
    await new Promise<void>((resolve) => {
      handle.server.closeAllConnections?.();
      handle.server.close(() => resolve());
    });
  };
  t.after(async () => {
    for (const handle of opened) await close(handle);
    rmSync(root, { recursive: true, force: true });
  });

  const first = await start();
  const createResponse = await fetch(first.base + 'projects/' + first.projectId + '/terminals', {
    method: 'POST',
    headers: { cookie: first.cookie, 'x-weave-csrf': first.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ cols: 80, rows: 24 }),
  });
  assert.equal(createResponse.status, 200);
  const oldSession = (await createResponse.json()) as { id: string };
  assert.equal(children.length, 1);
  await close(first);

  const second = await start(first.projectId);
  const listResponse = await fetch(second.base + 'projects/' + second.projectId + '/terminals', {
    headers: { cookie: second.cookie },
  });
  assert.equal(listResponse.status, 200);
  const listed = (await listResponse.json()) as { terminals: unknown[] };
  assert.deepEqual(listed.terminals, []);
  const oldResponse = await fetch(
    second.base + 'projects/' + second.projectId + '/terminals/' + oldSession.id,
    { headers: { cookie: second.cookie } },
  );
  assert.equal(oldResponse.status, 404);
  // 新会话从新的宿主进程创建，编号重新开始，不复用旧会话。
  const freshResponse = await fetch(second.base + 'projects/' + second.projectId + '/terminals', {
    method: 'POST',
    headers: { cookie: second.cookie, 'x-weave-csrf': second.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ cols: 80, rows: 24 }),
  });
  assert.equal(freshResponse.status, 200);
  const fresh = (await freshResponse.json()) as { id: string; title: string };
  assert.notEqual(fresh.id, oldSession.id);
  assert.equal(fresh.title, 'sh 1');
  assert.equal(children.length, 2);
});
