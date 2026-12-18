import assert from 'node:assert/strict';
import test from 'node:test';
import { ProjectLeaseKeeper, clientSessionId } from '../src/projects/lease';

function failure(code: string, status = 409, message = code) {
  return Object.assign(new Error(message), { code, status });
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

test('会话标识在同一标签页存储中保持稳定', () => {
  const storage = memoryStorage();
  const first = clientSessionId(storage);
  assert.ok(first);
  assert.equal(clientSessionId(storage), first);
  assert.notEqual(clientSessionId(memoryStorage()), first);
});

test('页面持有编辑会话并每 20 秒续约，休眠恢复先重新取得锁并通知核对版本', async () => {
  let now = 0;
  let timer: (() => void) | undefined;
  let timerMs = 0;
  let acquireCalls = 0;
  let renewCalls = 0;
  let renewImpl: (projectId: string, leaseId: string) => Promise<{ leaseId: string; expiresAt: number }> =
    async (projectId, leaseId) => {
      renewCalls++;
      assert.equal(leaseId, 'lease-1');
      return { leaseId, expiresAt: now + 120_000 };
    };
  const events: string[] = [];
  const keeper = new ProjectLeaseKeeper({
    projectId: 'p1',
    owner: 'page-1',
    renewIntervalMs: 20_000,
    timers: {
      setInterval: (fn, ms) => {
        timer = fn;
        timerMs = ms;
        return 1;
      },
      clearInterval: () => {
        timer = undefined;
      },
    },
    transport: {
      acquire: async () => {
        acquireCalls++;
        return { leaseId: 'lease-' + acquireCalls, expiresAt: now + 120_000 };
      },
      renew: (projectId, leaseId) => renewImpl(projectId, leaseId),
      release: async (_projectId, leaseId) => {
        events.push('release:' + leaseId);
      },
    },
    onNeedsReload: () => events.push('reload'),
  });
  assert.equal(await keeper.start(), true);
  assert.equal(keeper.state, 'active');
  assert.equal(keeper.leaseId, 'lease-1');
  assert.equal(timerMs, 20_000);
  assert.ok(timer);
  timer?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(renewCalls, 1);

  // 浏览器休眠恢复：续约失败后重新取得锁，并要求界面复核版本。
  keeper.leaseId = 'stale-lease';
  renewImpl = async () => {
    throw failure('PROJECT_LEASE_INVALID');
  };
  assert.equal(await keeper.resume(), true);
  assert.equal(acquireCalls, 2);
  assert.equal(keeper.leaseId, 'lease-2');
  assert.deepEqual(events, ['reload']);
  renewImpl = async (_projectId, leaseId) => ({ leaseId, expiresAt: now + 120_000 });
  await keeper.close();
  assert.equal(keeper.state, 'idle');
  assert.deepEqual(events, ['reload', 'release:lease-2']);
});

test('续约过期且重新取得锁失败时进入不可写状态，保留错误供界面禁止保存', async () => {
  let timer: (() => void) | undefined;
  let acquireCalls = 0;
  const keeper = new ProjectLeaseKeeper({
    projectId: 'p1',
    owner: 'page-1',
    timers: {
      setInterval: (fn) => {
        timer = fn;
        return 1;
      },
      clearInterval: () => {
        timer = undefined;
      },
    },
    transport: {
      acquire: async () => {
        acquireCalls++;
        if (acquireCalls === 1) return { leaseId: 'lease-1' };
        throw failure('PROJECT_BUSY');
      },
      renew: async () => {
        throw failure('PROJECT_LEASE_EXPIRED');
      },
    },
  });
  assert.equal(await keeper.start(), true);
  assert.equal(keeper.writable, true);
  timer?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(keeper.state, 'lost');
  assert.equal(keeper.writable, false);
  assert.equal(keeper.blocked, true);
  assert.match((keeper.error as Error).message, /PROJECT_BUSY/);
  assert.equal(await keeper.resume(), false);
  assert.equal(keeper.blocked, true);
});

test('旧服务缺少租约接口时降级为无锁客户端', async () => {
  const keeper = new ProjectLeaseKeeper({
    projectId: 'p1',
    owner: 'page-1',
    renewIntervalMs: 0,
    transport: {
      acquire: async () => {
        throw failure('ENDPOINT_NOT_FOUND', 400);
      },
      renew: async () => {
        throw Error('unreachable');
      },
    },
  });
  assert.equal(await keeper.start(), true);
  assert.equal(keeper.state, 'unsupported');
  assert.equal(keeper.writable, true);
  assert.equal(await keeper.resume(), true);
  await keeper.close();
});
