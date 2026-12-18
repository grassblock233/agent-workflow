import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildNotificationContent,
  createNotificationCoordinator,
  safeProjectLabel,
  type NotificationNotice,
  type NotificationRouter,
  type NotificationTarget,
  type SystemNotificationInput,
  type SystemNotifier,
} from '../src/main/notifications';

function approval(overrides: Partial<NotificationNotice> = {}): NotificationNotice {
  return {
    projectId: 'project-a',
    projectName: '工程 A',
    runId: 'run-1',
    kind: 'approval-pending',
    eventKey: 'approval-pending:i-1',
    interactionId: 'i-1',
    summary: '需要执行终端命令',
    ...overrides,
  };
}

function terminal(
  kind: 'run-completed' | 'run-failed',
  overrides: Partial<NotificationNotice> = {},
): NotificationNotice {
  return {
    projectId: 'project-a',
    projectName: '工程 A',
    runId: 'run-1',
    kind,
    eventKey: kind + ':7',
    terminalSeq: 7,
    summary: '工作流验证',
    ...overrides,
  };
}

function harness(options: { supported?: boolean } = {}) {
  const sent: SystemNotificationInput[] = [];
  const notifier: SystemNotifier = {
    isSupported: () => options.supported !== false,
    show: (input) => {
      sent.push(input);
      return { delivered: true };
    },
  };
  const opened: NotificationTarget[] = [];
  let openResult = true;
  let welcome = 0;
  let focused: { projectId: string; runId: string } | undefined;
  const router: NotificationRouter = {
    focusedRun: () => focused,
    openRun: (target) => {
      opened.push({
        projectId: target.projectId,
        runId: target.runId,
        kind: target.kind,
        ...(target.interactionId ? { interactionId: target.interactionId } : {}),
      });
      return openResult;
    },
    showWelcome: () => {
      welcome++;
    },
  };
  const pendingCounts: number[] = [];
  const coordinator = createNotificationCoordinator({
    router,
    notifier,
    onPendingCount: (count) => pendingCounts.push(count),
  });
  return {
    coordinator,
    sent,
    opened,
    pendingCounts,
    setFocused: (value: { projectId: string; runId: string } | undefined) => {
      focused = value;
    },
    setOpenResult: (value: boolean) => {
      openResult = value;
    },
    welcome: () => welcome,
  };
}

test('通知按工程、运行、类型及交互 ID 或终态序号去重，聚焦与历史回放不重复发送', () => {
  const h = harness();
  assert.equal(h.coordinator.accept(approval()).outcome, 'sent');
  assert.equal(h.coordinator.accept(approval()).outcome, 'duplicate');
  assert.equal(h.sent.length, 1);
  assert.equal(h.coordinator.pendingCount(), 1);

  // 同一运行的另一项审批是不同目标。
  assert.equal(
    h.coordinator.accept(
      approval({ eventKey: 'approval-pending:i-2', interactionId: 'i-2' }),
    ).outcome,
    'sent',
  );
  assert.equal(h.coordinator.pendingCount(), 2);

  // 另一个工程的同名交互不视为重复。
  assert.equal(
    h.coordinator.accept(
      approval({
        projectId: 'project-b',
        projectName: '工程 B',
        interactionId: 'i-1',
        eventKey: 'approval-pending:i-1',
      }),
    ).outcome,
    'sent',
  );
  assert.equal(h.sent.length, 3);
  assert.equal(h.coordinator.pendingCount(), 3);

  // 用户正聚焦对应运行时保留页内提示：记录已见并保留待处理数，但不发系统通知。
  h.setFocused({ projectId: 'project-a', runId: 'run-1' });
  const focused = h.coordinator.accept(
    approval({ eventKey: 'approval-pending:i-3', interactionId: 'i-3' }),
  );
  assert.equal(focused.outcome, 'focused');
  assert.equal(h.sent.length, 3);
  assert.equal(h.coordinator.pendingCount(), 4);
  // 取消聚焦后同一条也不补发。
  h.setFocused(undefined);
  assert.equal(
    h.coordinator.accept(
      approval({ eventKey: 'approval-pending:i-3', interactionId: 'i-3' }),
    ).outcome,
    'duplicate',
  );
  assert.equal(h.sent.length, 3);

  // 根运行终态：清理该运行待处理审批，并只通知一次；历史回放或重连不补发。
  h.setFocused({ projectId: 'project-a', runId: 'run-2' });
  const completed = terminal('run-completed');
  assert.equal(h.coordinator.accept(completed).outcome, 'sent');
  assert.equal(h.coordinator.accept(completed).outcome, 'duplicate');
  assert.equal(h.sent.length, 4);
  assert.equal(h.coordinator.pendingCount(), 1, '只保留 project-b 的待审批');
  // 已终态运行之后迟到的审批属于过期历史，不再通知。
  assert.equal(
    h.coordinator.accept(
      approval({ eventKey: 'approval-pending:i-late', interactionId: 'i-late' }),
    ).outcome,
    'stale',
  );
  assert.equal(h.sent.length, 4);
  assert.equal(h.coordinator.pendingCount(), 1);
  // 再次回放整个历史也不产生新通知。
  for (const notice of [approval(), completed, completed]) {
    assert.notEqual(h.coordinator.accept(notice).outcome, 'sent');
  }
  assert.equal(h.sent.length, 4);

  // 另一工程的对话目标独立去重。
  assert.equal(
    h.coordinator.accept(
      terminal('run-completed', { projectId: 'project-b', projectName: '工程 B' }),
    ).outcome,
    'sent',
  );
  assert.equal(h.coordinator.pendingCount(), 0);
});

test('通知文案只使用固定模板与安全工程名，不包含命令正文、密钥、路径或模型输出', () => {
  assert.deepEqual(buildNotificationContent(approval()), {
    title: '织序 Weave',
    body: '工程“工程 A”有一项操作等待审批',
  });
  assert.equal(
    buildNotificationContent(terminal('run-completed')).body,
    '工程“工程 A”的工作流已完成',
  );
  assert.equal(
    buildNotificationContent(terminal('run-failed')).body,
    '工程“工程 A”的工作流执行失败',
  );

  // 摘要、命令、密钥、完整路径与模型输出不进入通知文案。
  const risky = approval({
    projectName: '工程 /home/alice/secret-project',
    summary: 'rm -rf /home/alice/secret && echo sk-live-secret',
    eventKey: 'approval-pending:/home/alice/secret',
  });
  assert.equal(safeProjectLabel(risky.projectName), undefined);
  const content = buildNotificationContent(risky);
  assert.equal(content.body, '当前工程有一项操作等待审批');
  const serialized = JSON.stringify(content);
  for (const forbidden of [
    '/home/alice',
    'rm -rf',
    'sk-live-secret',
    'secret-project',
    'requires',
    '模型',
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
  assert.equal(buildNotificationContent(approval({ projectName: undefined })).body, '当前工程有一项操作等待审批');
  assert.equal(
    buildNotificationContent(approval({ projectName: '  工程\n A  ' })).body,
    '工程“工程 A”有一项操作等待审批',
  );
  assert.equal(safeProjectLabel('C:\\Users\\alice\\secret'), undefined);
  assert.equal(safeProjectLabel('https://example.invalid/secret'), undefined);
  assert.equal(safeProjectLabel('x'.repeat(100))?.length, 60);
});

test('发送系统通知可注入，失败或不受支持时回落待处理数量而不是抛出', () => {
  const sent: SystemNotificationInput[] = [];
  let supported = false;
  let mode: 'ok' | 'throw' | 'refuse' = 'ok';
  const pendingCounts: number[] = [];
  const coordinator = createNotificationCoordinator({
    router: {
      focusedRun: () => undefined,
      openRun: () => true,
    },
    notifier: {
      isSupported: () => supported,
      show: (input) => {
        if (mode === 'throw') throw Error('NOTIFICATION_DENIED');
        if (mode === 'refuse') return { delivered: false };
        sent.push(input);
        return { delivered: true };
      },
    },
    onPendingCount: (count) => pendingCounts.push(count),
  });
  assert.equal(coordinator.accept(approval()).outcome, 'unsupported');
  assert.equal(sent.length, 0);
  assert.equal(coordinator.pendingCount(), 1);
  assert.deepEqual(pendingCounts, [1, 1], '进入待处理与系统拒绝都要更新待处理数量');

  supported = true;
  mode = 'throw';
  assert.equal(
    coordinator.accept(approval({ interactionId: 'i-2', eventKey: 'approval-pending:i-2' }))
      .outcome,
    'failed',
  );
  mode = 'refuse';
  assert.equal(
    coordinator.accept(approval({ interactionId: 'i-3', eventKey: 'approval-pending:i-3' }))
      .outcome,
    'failed',
  );
  assert.equal(coordinator.pendingCount(), 3);

  // 用户处理后显式标记，或运行终态时清理。
  assert.equal(
    coordinator.markHandled({
      projectId: 'project-a',
      runId: 'run-1',
      interactionId: 'i-2',
    }),
    2,
  );
  assert.equal(coordinator.pendingCount(), 2);
  coordinator.accept(terminal('run-completed'));
  assert.equal(coordinator.pendingCount(), 0);
  assert.equal(pendingCounts.at(-1), 0);

  // 独立模式：不调用系统通知，但仍记录待处理数量。
  const disabled: SystemNotificationInput[] = [];
  const quiet = createNotificationCoordinator({
    enabled: false,
    router: { focusedRun: () => undefined, openRun: () => true },
    notifier: {
      isSupported: () => true,
      show: (input) => {
        disabled.push(input);
      },
    },
  });
  assert.equal(quiet.accept(approval()).outcome, 'disabled');
  assert.equal(disabled.length, 0);
  assert.equal(quiet.pendingCount(), 1);
});

test('点击通知只路由到对应运行或待办，不执行审批；目标不可打开时回退欢迎页', () => {
  const h = harness();
  assert.equal(h.coordinator.accept(approval()).outcome, 'sent');
  assert.equal(h.sent.length, 1);
  const click = h.sent[0].onClick;
  assert.equal(typeof click, 'function');
  click();
  assert.deepEqual(h.opened, [
    {
      projectId: 'project-a',
      runId: 'run-1',
      kind: 'approval-pending',
      interactionId: 'i-1',
    },
  ]);
  assert.equal(h.welcome(), 0);
  // 点击只打开待办，不改变待处理状态，也不执行审批。
  assert.equal(h.coordinator.pendingCount(), 1);

  // 目标已处理：仍打开当前快照，路由参数不变，不直接提交审批。
  h.opened.length = 0;
  click();
  assert.equal(h.opened[0].interactionId, 'i-1');
  assert.equal(h.opened[0].runId, 'run-1');

  // 无法打开窗口或运行：回退到欢迎页。
  h.setOpenResult(false);
  h.opened.length = 0;
  click();
  assert.equal(h.opened.length, 1);
  assert.equal(h.welcome(), 1);

  // 终态通知点击打开对应运行，不携带交互 ID。
  h.setOpenResult(true);
  h.coordinator.accept(terminal('run-failed', { runId: 'run-2', terminalSeq: 9, eventKey: 'run-failed:9' }));
  h.sent.at(-1)!.onClick();
  assert.deepEqual(h.opened.at(-1), {
    projectId: 'project-a',
    runId: 'run-2',
    kind: 'run-failed',
  });
});

test('异步打开运行（创建工程窗口）失败时也回退欢迎页', async () => {
  let welcome = 0;
  let click: (() => void) | undefined;
  let resolveOpen!: (opened: boolean) => void;
  const openPromise = new Promise<boolean>((resolve) => {
    resolveOpen = resolve;
  });
  const coordinator = createNotificationCoordinator({
    router: {
      focusedRun: () => undefined,
      openRun: () => openPromise,
      showWelcome: () => {
        welcome++;
      },
    },
    notifier: {
      isSupported: () => true,
      show: (input) => {
        click = input.onClick;
        return { delivered: true };
      },
    },
  });
  assert.equal(coordinator.accept(approval()).outcome, 'sent');
  click?.();
  resolveOpen(false);
  await openPromise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(welcome, 1);
});
