import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import type { BridgeCommand, DirtyTab, RendererRequest } from '../src/shared/bridge';
import { DraftCoordinator, type DraftWindowInfo } from '../src/main/draft-coordinator';

// 生产代码对超时定时器调用 unref()，避免阻塞进程退出；node:test 在没有 ref 句柄时
// 会提前判定事件循环已结束。挂一个 ref 的保活定时器，让这些超时在测试里也能触发。
const keepAlive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepAlive));

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function harness(windows?: DraftWindowInfo[], sendResult = true) {
  const sent: { windowId: string; request: RendererRequest }[] = [];
  const list: DraftWindowInfo[] = windows ?? [
    { windowId: 'w1', role: 'project', projectId: 'p1', projectName: '工程甲' },
    { windowId: 'w2', role: 'project', projectId: 'p2' },
    { windowId: 'w3', role: 'welcome' },
  ];
  const coordinator = new DraftCoordinator({
    windows: () => list,
    send: (windowId, command: BridgeCommand) => {
      if (command.type === 'request') sent.push({ windowId, request: command.request });
      return sendResult;
    },
  });
  return { coordinator, sent };
}

const tabs: DirtyTab[] = [
  { windowId: 'w1', projectId: 'p1', projectName: '工程甲', workflowId: 'wf1', name: '工作流一' },
  { windowId: 'w2', projectId: 'p2', workflowId: 'wf2', name: '工作流二' },
];

test('查询脏标签聚合所有工程窗口（含隐藏窗口）并附带窗口与工程信息', async () => {
  const { coordinator, sent } = harness();
  const promise = coordinator.queryDirtyTabs();
  assert.equal(sent.length, 2, '欢迎页不查询草稿，两个工程窗口各发一次请求');
  assert.equal(sent[0]?.windowId, 'w1');
  assert.equal(sent[1]?.windowId, 'w2');
  assert.equal(sent[0]?.request.method, 'dirty-tabs');
  // 非发起窗口不能完成请求。
  assert.equal(
    coordinator.resolve('w2', sent[0]!.request.id, { ok: true, value: { tabs: [] } }),
    false,
  );
  assert.equal(
    coordinator.resolve('w1', sent[0]!.request.id, {
      ok: true,
      value: { tabs: [{ projectId: 'p1', workflowId: 'wf1', name: '工作流一' }] },
    }),
    true,
  );
  assert.equal(
    coordinator.resolve('w2', sent[1]!.request.id, { ok: true, value: { tabs: [] } }),
    true,
  );
  assert.deepEqual(await promise, {
    ok: true,
    tabs: [
      {
        windowId: 'w1',
        projectId: 'p1',
        projectName: '工程甲',
        workflowId: 'wf1',
        name: '工作流一',
      },
    ],
  });
});

test('查询超时或任一窗口失联返回 UNCONFIRMED，不当作没有草稿', async () => {
  const { coordinator } = harness();
  assert.deepEqual(await coordinator.queryDirtyTabs(15), { ok: false, code: 'UNCONFIRMED' });

  const { coordinator: failed, sent } = harness(undefined, false);
  await flush();
  const promise = failed.queryDirtyTabs(200);
  void sent;
  assert.deepEqual(await promise, { ok: false, code: 'FAILED' });
});

test('结果格式异常、工程不匹配或非对象回复按 FAILED 处理', async () => {
  const { coordinator, sent } = harness();
  const promise = coordinator.queryDirtyTabs();
  coordinator.resolve('w1', sent[0]!.request.id, {
    ok: true,
    value: { tabs: [{ projectId: 'p2', workflowId: 'wf1', name: '错误工程' }] },
  });
  coordinator.resolve('w2', sent[1]!.request.id, { ok: true, value: { tabs: [] } });
  assert.deepEqual(await promise, { ok: false, code: 'FAILED' });

  const second = harness();
  const pending = second.coordinator.queryDirtyTabs();
  second.coordinator.resolve('w1', second.sent[0]!.request.id, 'not-an-object');
  second.coordinator.resolve('w2', second.sent[1]!.request.id, { ok: true, value: { tabs: [] } });
  assert.deepEqual(await pending, { ok: false, code: 'FAILED' });
});

test('保存脏标签按窗口顺序执行，首个失败返回标签信息并停止后续保存', async () => {
  const { coordinator, sent } = harness();
  const promise = coordinator.saveDirtyTabs(tabs, 1000);
  assert.equal(sent.length, 1, '先保存第一个窗口');
  assert.deepEqual(sent[0]?.request, {
    id: sent[0]?.request.id,
    method: 'save-dirty',
    workflowIds: ['wf1'],
  });
  coordinator.resolve('w1', sent[0]!.request.id, {
    ok: true,
    value: {
      saved: false,
      failedWorkflowId: 'wf1',
      failedName: '工作流一',
      code: 'SAVE_FAILED',
      message: '版本冲突',
    },
  });
  assert.deepEqual(await promise, {
    ok: false,
    failedWorkflowId: 'wf1',
    failedName: '工作流一',
    code: 'SAVE_FAILED',
    message: '版本冲突',
  });
  assert.equal(sent.length, 1, '失败后不再保存其他窗口');
});

test('保存全部成功与保存超时/窗口消失的失败形状', async () => {
  const { coordinator, sent } = harness();
  const promise = coordinator.saveDirtyTabs(tabs, 1000);
  coordinator.resolve('w1', sent[0]!.request.id, { ok: true, value: { saved: true } });
  await flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.windowId, 'w2');
  assert.deepEqual(
    sent[1]!.request.method === 'save-dirty' ? sent[1]!.request.workflowIds : undefined,
    ['wf2'],
  );
  coordinator.resolve('w2', sent[1]!.request.id, { ok: true, value: { saved: true } });
  assert.deepEqual(await promise, { ok: true });

  const timeout = harness();
  const timeoutCall = timeout.coordinator.saveDirtyTabs(tabs, 15);
  assert.deepEqual(await timeoutCall, {
    ok: false,
    failedWorkflowId: 'wf1',
    failedName: '工作流一',
    code: 'UNCONFIRMED',
  });

  const gone = harness([{ windowId: 'w2', role: 'project', projectId: 'p2' }]);
  assert.deepEqual(await gone.coordinator.saveDirtyTabs(tabs, 100), {
    ok: false,
    failedWorkflowId: 'wf1',
    failedName: '工作流一',
    code: 'WINDOW_GONE',
  });
  assert.equal(gone.sent.length, 0);

  // 保存请求成功后若窗口回传异常形状，也不能视为成功。
  const malformed = harness();
  const bad = malformed.coordinator.saveDirtyTabs([tabs[0]!], 100);
  malformed.coordinator.resolve('w1', malformed.sent[0]!.request.id, {
    ok: true,
    value: { saved: true },
  });
  const response = await bad;
  // `{saved:true}` 是合法值；用非对象值再验证。
  assert.deepEqual(response, { ok: true });
  const malformed2 = harness();
  const bad2 = malformed2.coordinator.saveDirtyTabs([tabs[0]!], 100);
  malformed2.coordinator.resolve('w1', malformed2.sent[0]!.request.id, { ok: true, value: { nope: 1 } });
  assert.deepEqual(await bad2, {
    ok: false,
    failedWorkflowId: 'wf1',
    failedName: '工作流一',
    code: 'FAILED',
  });
});

test('放弃脏标签按窗口分组发送；窗口销毁或处理中清理会以失败结束请求', async () => {
  const { coordinator, sent } = harness();
  const promise = coordinator.discardDirtyTabs(tabs, 1000);
  assert.equal(sent.length, 2);
  assert.deepEqual(
    sent[0]!.request.method === 'discard-dirty' ? sent[0]!.request.workflowIds : undefined,
    ['wf1'],
  );
  assert.deepEqual(
    sent[1]!.request.method === 'discard-dirty' ? sent[1]!.request.workflowIds : undefined,
    ['wf2'],
  );
  coordinator.resolve('w1', sent[0]!.request.id, { ok: true, value: { discarded: true } });
  coordinator.resolve('w2', sent[1]!.request.id, { ok: true, value: { discarded: true } });
  await promise;

  const disposed = harness();
  const pending = disposed.coordinator.queryDirtyTabs(1000);
  disposed.coordinator.disposeWindow('w1');
  disposed.coordinator.resolve('w2', disposed.sent[1]!.request.id, { ok: true, value: { tabs: [] } });
  assert.deepEqual(await pending, { ok: false, code: 'FAILED' });

  const all = harness();
  const waiting = all.coordinator.queryDirtyTabs(1000);
  all.coordinator.dispose();
  assert.deepEqual(await waiting, { ok: false, code: 'UNCONFIRMED' });
});
