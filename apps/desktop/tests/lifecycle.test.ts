import test from 'node:test';
import assert from 'node:assert/strict';
import { LifecycleGate, policyForPhase } from '../src/main/lifecycle';
import {
  classifyRecovery,
  createRecoveryCoordinator,
  mergeRecoveryFaults,
  type RecoveryPlan,
} from '../src/main/recovery';

function byId(plan: RecoveryPlan, id: string) {
  return plan.actions.find((action) => action.id === id);
}

test('界面限制模型：准备退出阻止新窗口与用户运行，停止后禁用自动恢复且不可回退', () => {
  assert.deepEqual(policyForPhase('ready'), {
    allowNewWindows: true,
    allowUserRuns: true,
    allowAutoRecovery: true,
    allowQuitEntry: true,
  });
  assert.deepEqual(policyForPhase('quitting'), {
    allowNewWindows: false,
    allowUserRuns: false,
    allowAutoRecovery: true,
    allowQuitEntry: true,
  });
  assert.deepEqual(policyForPhase('stopping'), {
    allowNewWindows: false,
    allowUserRuns: false,
    allowAutoRecovery: false,
    allowQuitEntry: false,
  });
  assert.deepEqual(policyForPhase('stopped'), {
    allowNewWindows: false,
    allowUserRuns: false,
    allowAutoRecovery: false,
    allowQuitEntry: false,
  });

  const gate = new LifecycleGate();
  assert.equal(gate.phase, 'ready');
  assert.equal(gate.allowNewWindows(), true);
  gate.set('quitting');
  assert.equal(gate.allowNewWindows(), false);
  assert.equal(gate.allowUserRuns(), false);
  assert.equal(gate.allowAutoRecovery(), true);
  gate.set('ready');
  assert.equal(gate.allowNewWindows(), true);
  gate.set('quitting');
  gate.set('stopping');
  assert.equal(gate.allowAutoRecovery(), false);
  assert.equal(gate.allowQuitEntry(), false);
  gate.set('stopped');
  assert.throws(() => gate.set('ready'), /LIFECYCLE_STOPPED/);
  assert.equal(gate.phase, 'stopped');
});

test('Host 意外退出合并为一次恢复提示并保留页面与草稿，要求确认旧进程退出后重试', () => {
  const plan = classifyRecovery({ kind: 'host-exit', code: 1, signal: null });
  assert.equal(plan.category, 'host-recovery');
  assert.equal(plan.scope, 'merged');
  assert.equal(plan.freezeWrites, true);
  assert.equal(plan.requiresHostRestart, true);
  assert.equal(plan.title, '桌面服务已中断');
  assert.match(plan.message, /保留当前页面/);
  assert.match(plan.detail, /保留页面与内存草稿/);
  assert.match(plan.detail, /业务写入已冻结/);
  assert.match(plan.detail, /旧进程/);
  assert.equal(plan.defaultAction, 'retry');
  assert.equal(plan.cancelAction, 'quit');
  assert.deepEqual(
    plan.actions.map((action) => [action.id, action.label, action.primary ?? false]),
    [
      ['retry', '重试', true],
      ['quit', '退出', false],
    ],
  );
  assert.equal(plan.dedupeKey, 'host-exit');

  const merged = mergeRecoveryFaults([
    { kind: 'host-exit', code: 1 },
    { kind: 'host-exit', code: 2 },
    { kind: 'host-exit', expected: true },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].category, 'host-recovery');
});

test('渲染器崩溃只重载对应窗口，主进程失联回到重新启动检查', () => {
  const renderer = classifyRecovery({ kind: 'renderer-crash', windowId: 'w2' });
  assert.equal(renderer.category, 'renderer-reload');
  assert.equal(renderer.scope, 'window');
  assert.equal(renderer.freezeWrites, false);
  assert.equal(renderer.requiresHostRestart, false);
  assert.equal(renderer.windowId, 'w2');
  assert.equal(renderer.title, '页面已停止运行');
  assert.match(renderer.detail, /仅重新加载这个窗口/);
  assert.match(renderer.detail, /尚未保存的修改可能丢失/);
  assert.deepEqual(
    renderer.actions.map((action) => action.id),
    ['reload', 'close'],
  );
  assert.equal(byId(renderer, 'reload')?.primary, true);
  assert.equal(renderer.defaultAction, 'reload');
  assert.equal(renderer.cancelAction, 'close');
  assert.equal(renderer.dedupeKey, 'renderer:w2');

  const lost = classifyRecovery({ kind: 'main-process-lost' });
  assert.equal(lost.category, 'main-process-restart');
  assert.equal(lost.scope, 'application');
  assert.equal(lost.freezeWrites, true);
  assert.equal(lost.requiresHostRestart, true);
  assert.match(lost.detail, /单实例权/);
  assert.match(lost.detail, /两个 Host 并存/);
  assert.deepEqual(
    lost.actions.map((action) => action.label),
    ['重新启动', '退出'],
  );
});

test('工程被占用或移动时只列为需要处理的工程，其他工程继续', () => {
  const busy = classifyRecovery({
    kind: 'project-busy',
    projectId: 'p1',
    projectName: '工程 A',
    code: 'PROJECT_BUSY',
  });
  assert.equal(busy.category, 'project-busy');
  assert.equal(busy.scope, 'project');
  assert.equal(busy.freezeWrites, false);
  assert.equal(busy.requiresHostRestart, false);
  assert.equal(busy.projectId, 'p1');
  assert.equal(busy.title, '工程正被占用');
  assert.match(busy.message, /工程“工程 A”/);
  assert.match(busy.detail, /保留检查点/);
  assert.match(busy.detail, /其他工程不受影响/);
  assert.match(busy.detail, /手动重试/);
  assert.deepEqual(
    busy.actions.map((action) => action.id),
    ['retry', 'dismiss'],
  );
  assert.equal(busy.cancelAction, 'dismiss');

  const moved = classifyRecovery({
    kind: 'project-moved',
    projectId: 'p2',
    code: 'PROJECT_PATH_CHANGED',
  });
  assert.equal(moved.category, 'project-moved');
  assert.equal(moved.title, '工程目录已移动或失效');
  assert.match(moved.message, /工程 p2/);
  assert.match(moved.detail, /真实路径与身份/);
  assert.match(moved.detail, /不会自动改写工程 ID/);
  assert.equal(moved.dedupeKey, 'project-moved:p2');
});

test('恢复协调器合并同一 Host 故障与同一窗口/工程重复上报，解决后可再次提示', () => {
  const coordinator = createRecoveryCoordinator();
  const first = coordinator.report({ kind: 'host-exit', code: 1 });
  assert.ok(first);
  // 多个窗口报告同一 Host 故障只展示一次。
  assert.equal(coordinator.report({ kind: 'host-exit', code: 2 }), undefined);
  assert.equal(coordinator.active().length, 1);
  assert.equal(coordinator.report({ kind: 'host-exit', expected: true }), undefined);
  coordinator.resolve(first!);
  assert.equal(coordinator.active().length, 0);
  assert.ok(coordinator.report({ kind: 'host-exit', code: 3 }));

  coordinator.reset();
  const windowA = coordinator.report({ kind: 'renderer-crash', windowId: 'wa' });
  const windowB = coordinator.report({ kind: 'renderer-crash', windowId: 'wb' });
  assert.ok(windowA);
  assert.ok(windowB);
  assert.equal(coordinator.report({ kind: 'renderer-crash', windowId: 'wa' }), undefined);
  assert.equal(coordinator.active().length, 2);
  coordinator.resolve(windowA!);
  assert.ok(coordinator.report({ kind: 'renderer-crash', windowId: 'wa' }));

  const projectA = coordinator.report({ kind: 'project-busy', projectId: 'pa' });
  const projectB = coordinator.report({ kind: 'project-moved', projectId: 'pb' });
  assert.ok(projectA);
  assert.ok(projectB);
  assert.equal(coordinator.report({ kind: 'project-busy', projectId: 'pa' }), undefined);
});
