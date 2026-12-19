import test from 'node:test';
import assert from 'node:assert/strict';
import type { QuitSummary } from '../src/shared/control';
import {
  createQuitCoordinator,
  reconfirmationDiff,
  type DirtyQueryResult,
  type DirtySaveResult,
  type DirtyTab,
  type DraftProvider,
  type HostInspectResult,
  type HostQuitActions,
  type QuitCoordinator,
  type QuitDialogRequest,
} from '../src/main/quit';

function quietSummary(overrides: Partial<QuitSummary> = {}): QuitSummary {
  return {
    activeRuns: 0,
    pausedRuns: 0,
    pendingApprovals: 0,
    pendingInteractions: 0,
    backgroundProcesses: 0,
    projects: [],
    runs: [],
    revision: 1,
    ...overrides,
  };
}

function riskSummary(extraRuns: QuitSummary['runs'] = []): QuitSummary {
  return quietSummary({
    activeRuns: 2 + (extraRuns?.length ?? 0),
    pausedRuns: 1,
    pendingApprovals: 1,
    pendingInteractions: 2,
    backgroundProcesses: 1,
    projects: [
      { projectId: 'p1', name: '工程 A' },
      { projectId: 'p2', name: '工程 B' },
    ],
    runs: [
      {
        projectId: 'p1',
        runId: 'r1',
        status: 'paused',
        pendingApprovals: 1,
        pendingInteractions: 1,
        backgroundProcesses: 0,
      },
      {
        projectId: 'p2',
        runId: 'r2',
        status: 'waiting',
        pendingApprovals: 0,
        pendingInteractions: 1,
        backgroundProcesses: 1,
      },
      ...(extraRuns ?? []),
    ],
    revision: 5,
  });
}

const TABS: DirtyTab[] = [
  { windowId: 'w1', projectId: 'p1', projectName: '工程 A', workflowId: 'wf1', name: '工作流 A' },
  { windowId: 'w2', projectId: 'p2', projectName: '工程 B', workflowId: 'wf2', name: '工作流 B' },
];

type HarnessOptions = {
  tabs?: DirtyTab[];
  queryDirtyTabs?: DraftProvider['queryDirtyTabs'];
  saveDirtyTabs?: DraftProvider['saveDirtyTabs'];
  discardDirtyTabs?: DraftProvider['discardDirtyTabs'];
  inspect?: HostQuitActions['inspectQuit'];
  prepare?: HostQuitActions['prepareStop'];
  stop?: HostQuitActions['stop'];
  resume?: HostQuitActions['resume'];
  dialog?: (request: QuitDialogRequest) => number | Promise<number>;
  forceExit?: () => Promise<void> | void;
  inspectTimeoutMs?: number;
  draftTimeoutMs?: number;
  prepareTimeoutMs?: number;
  stopWaitNoticeMs?: number;
};

function setup(options: HarnessOptions = {}) {
  const calls: string[] = [];
  const dialogs: QuitDialogRequest[] = [];
  const saved: DirtyTab[][] = [];
  const discarded: DirtyTab[][] = [];
  let forceCalls = 0;
  const inspect =
    options.inspect ?? (async () => ({ known: true, summary: quietSummary() }));
  const prepare =
    options.prepare ??
    (async () => ({ token: 'a'.repeat(64), summary: quietSummary() }));
  const stop = options.stop ?? (async () => undefined);
  const resume = options.resume ?? (async () => undefined);
  const host: HostQuitActions = {
    inspectQuit: async () => {
      calls.push('inspect');
      return inspect();
    },
    prepareStop: async () => {
      calls.push('prepare');
      return prepare();
    },
    resume: async () => {
      calls.push('resume');
      await resume();
    },
    stop: async (token) => {
      calls.push('stop');
      await stop(token);
    },
  };
  const drafts: DraftProvider = {
    queryDirtyTabs: async (timeout) => {
      calls.push('query');
      return options.queryDirtyTabs ? options.queryDirtyTabs(timeout) : { ok: true, tabs: options.tabs ?? [] };
    },
    saveDirtyTabs: async (tabs, timeout) => {
      calls.push('save');
      if (options.saveDirtyTabs) return options.saveDirtyTabs(tabs, timeout);
      saved.push(tabs);
      return { ok: true };
    },
    discardDirtyTabs: async (tabs) => {
      calls.push('discard');
      if (options.discardDirtyTabs) return options.discardDirtyTabs(tabs);
      discarded.push(tabs);
    },
  };
  const coordinator: QuitCoordinator = createQuitCoordinator({
    drafts,
    host,
    dialogs: {
      show: async (request) => {
        dialogs.push(request);
        if (options.dialog) return options.dialog(request);
        return request.cancelId;
      },
    },
    inspectTimeoutMs: options.inspectTimeoutMs ?? 100,
    draftTimeoutMs: options.draftTimeoutMs ?? 100,
    prepareTimeoutMs: options.prepareTimeoutMs ?? 100,
    stopWaitNoticeMs: options.stopWaitNoticeMs ?? 100,
    onFinalConfirm: () => {
      calls.push('final');
    },
    forceExit: async () => {
      forceCalls++;
      await options.forceExit?.();
    },
    log: () => undefined,
  });
  return {
    coordinator,
    calls,
    dialogs,
    saved,
    discarded,
    forceCalls: () => forceCalls,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test('无草稿且无风险时直接准备并停止 Host，不弹对话框', async () => {
  const h = setup();
  const result = await h.coordinator.requestQuit('test');
  assert.deepEqual(result, { status: 'done' });
  assert.deepEqual(h.dialogs, []);
  assert.deepEqual(h.calls, ['query', 'inspect', 'prepare', 'inspect', 'final', 'stop']);
  assert.equal(h.coordinator.phase(), 'stopped');
  assert.equal(h.coordinator.confirmedSummary()?.activeRuns, 0);
  assert.equal(h.coordinator.gate.policy().allowNewWindows, false);
  assert.equal(h.coordinator.gate.policy().allowAutoRecovery, false);
  assert.equal(h.coordinator.gate.policy().allowQuitEntry, false);
  // 重复入口在完成后返回成功，不再触发 Host 控制。
  assert.deepEqual(await h.coordinator.requestQuit('again'), { status: 'done' });
  assert.equal(h.calls.filter((call) => call === 'stop').length, 1);
});

test('有草稿时列出工程与工作流，选择保存后才查询风险并停止', async () => {
  const h = setup({
    tabs: TABS,
    dialog: (request) => (request.kind === 'draft-choice' ? 0 : request.cancelId),
  });
  const result = await h.coordinator.requestQuit('menu');
  assert.deepEqual(result, { status: 'done' });
  const draft = h.dialogs[0];
  assert.equal(draft.kind, 'draft-choice');
  assert.equal(draft.title, '退出织序');
  assert.equal(draft.message, '有 2 个未保存的工作流修改');
  assert.deepEqual(draft.buttons, ['全部保存', '放弃修改', '取消']);
  assert.equal(draft.defaultId, 0);
  assert.equal(draft.cancelId, 2);
  assert.match(draft.detail, /工程“工程 A” · 工作流“工作流 A”/);
  assert.match(draft.detail, /工程“工程 B” · 工作流“工作流 B”/);
  assert.deepEqual(h.saved, [TABS]);
  assert.deepEqual(h.discarded, []);
  assert.deepEqual(h.calls, ['query', 'save', 'inspect', 'prepare', 'inspect', 'final', 'stop']);
});

test('保存失败或版本冲突时定位首个失败项并取消退出，不冻结也不放弃其他草稿', async () => {
  const h = setup({
    tabs: TABS,
    saveDirtyTabs: async () => ({
      ok: false,
      failedWorkflowId: 'wf2',
      failedName: '工作流 B',
      code: 'VERSION_CONFLICT',
    }),
    dialog: (request) => (request.kind === 'draft-choice' ? 0 : request.cancelId),
  });
  const result = await h.coordinator.requestQuit('menu');
  assert.equal(result.status, 'cancelled');
  if (result.status === 'cancelled') {
    assert.equal(result.reason, 'save-failed');
    assert.deepEqual(result.failed, {
      workflowId: 'wf2',
      name: '工作流 B',
      code: 'VERSION_CONFLICT',
    });
  }
  assert.deepEqual(h.calls, ['query', 'save']);
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.dialogs[1].kind, 'save-failure');
  assert.match(h.dialogs[1].message, /工作流 B/);
  assert.match(h.dialogs[1].detail, /工程：工程 B/);
  assert.match(h.dialogs[1].detail, /VERSION_CONFLICT/);
  assert.equal(h.coordinator.phase(), 'ready');
  assert.equal(h.coordinator.gate.allowNewWindows(), true);
  assert.equal(h.coordinator.gate.allowUserRuns(), true);
  assert.deepEqual(h.discarded, []);
});

test('有风险时展示工程、运行数与中断后果并默认取消；取消解除限制且不改变运行', async () => {
  const h = setup({
    inspect: async () => ({ known: true, summary: riskSummary() }),
    dialog: (request) => request.cancelId,
  });
  const result = await h.coordinator.requestQuit('tray');
  assert.deepEqual(result, { status: 'cancelled', reason: 'user' });
  const risk = h.dialogs.find((request) => request.kind === 'risk');
  assert.ok(risk);
  assert.equal(risk?.title, '确认退出织序');
  assert.equal(risk?.message, '仍有 2 个运行未结束');
  assert.deepEqual(risk?.buttons, ['取消', '退出']);
  assert.equal(risk?.defaultId, 0);
  assert.equal(risk?.cancelId, 0);
  assert.match(risk?.detail ?? '', /工程“工程 A”、工程“工程 B”/);
  assert.match(risk?.detail ?? '', /未结束的运行：2 个/);
  assert.match(risk?.detail ?? '', /待审批 1 项/);
  assert.match(risk?.detail ?? '', /后台进程 1 个/);
  assert.match(risk?.detail ?? '', /中断后果/);
  assert.deepEqual(h.calls, ['query', 'inspect']);
  assert.equal(h.coordinator.phase(), 'ready');
  assert.equal(h.coordinator.gate.allowNewWindows(), true);
  assert.equal(h.coordinator.gate.allowUserRuns(), true);
});

test('放弃修改推迟到最终确认；后续取消时不丢草稿', async () => {
  const cancelled = setup({
    tabs: TABS,
    inspect: async () => ({ known: true, summary: riskSummary() }),
    dialog: (request) => {
      if (request.kind === 'draft-choice') return 1;
      if (request.kind === 'risk') return 0;
      return request.cancelId;
    },
  });
  assert.deepEqual(await cancelled.coordinator.requestQuit('menu'), {
    status: 'cancelled',
    reason: 'user',
  });
  assert.deepEqual(cancelled.discarded, []);
  assert.deepEqual(cancelled.calls, ['query', 'inspect']);
  assert.equal(cancelled.coordinator.phase(), 'ready');

  const confirmed = setup({
    tabs: TABS,
    inspect: async () => ({ known: true, summary: riskSummary() }),
    dialog: (request) => {
      if (request.kind === 'draft-choice') return 1;
      if (request.kind === 'risk') return 1;
      return request.cancelId;
    },
  });
  assert.deepEqual(await confirmed.coordinator.requestQuit('menu'), { status: 'done' });
  assert.deepEqual(confirmed.discarded, [TABS]);
  assert.deepEqual(confirmed.calls, [
    'query',
    'inspect',
    'prepare',
    'inspect',
    'discard',
    'final',
    'stop',
  ]);
});

test('查询超时、失败或 known:false 时提示无法确定运行状态，不当作零任务', async () => {
  const variants: HostQuitActions['inspectQuit'][] = [
    () => new Promise<HostInspectResult>(() => undefined),
    async () => ({ known: false, summary: quietSummary() }),
    async () => {
      throw Error('HOST_REQUEST_TIMEOUT');
    },
  ];
  for (const inspect of variants) {
    const h = setup({
      inspect,
      inspectTimeoutMs: 20,
      dialog: (request) => request.cancelId,
    });
    const result = await h.coordinator.requestQuit('tray');
    assert.deepEqual(result, { status: 'cancelled', reason: 'inspect-unknown' });
    assert.equal(h.dialogs[0].kind, 'inspect-unknown');
    assert.equal(h.dialogs[0].title, '无法确定运行状态');
    assert.deepEqual(h.dialogs[0].buttons, ['取消', '仍然退出']);
    assert.equal(h.dialogs[0].defaultId, 0);
    assert.match(h.dialogs[0].detail, /无法确认/);
    assert.deepEqual(h.calls, ['query', 'inspect']);
    assert.equal(h.coordinator.phase(), 'ready');
  }

  // 用户明确确认未知后继续；再次查询仍未知时不再重复询问（同属已确认的未知状态）。
  const h = setup({
    inspect: async () => ({ known: false, summary: quietSummary() }),
    dialog: (request) => (request.kind === 'inspect-unknown' ? 1 : request.cancelId),
  });
  assert.deepEqual(await h.coordinator.requestQuit('tray'), { status: 'done' });
  assert.deepEqual(h.calls, ['query', 'inspect', 'prepare', 'inspect', 'final', 'stop']);
  assert.equal(h.dialogs.filter((request) => request.kind === 'inspect-unknown').length, 1);
});

test('prepareStop 后再次检查发现新运行或既有运行风险增加时重新询问，取消发送 resume', async () => {
  const newRun = {
    projectId: 'p2',
    runId: 'r3',
    status: 'waiting' as const,
    pendingApprovals: 0,
    pendingInteractions: 1,
    backgroundProcesses: 0,
  };
  const base = riskSummary();
  const increased = {
    ...base,
    runs: base.runs!.map((run) =>
      run.runId === 'r1' ? { ...run, pendingInteractions: 2 } : run,
    ),
  };
  for (const second of [riskSummary([newRun]), increased]) {
    let inspections = 0;
    const h = setup({
      inspect: async () => {
        inspections++;
        return { known: true, summary: inspections === 1 ? riskSummary() : second };
      },
      dialog: (request) => {
        if (request.kind === 'risk') return 1;
        if (request.kind === 'new-risk') return 0;
        return request.cancelId;
      },
    });
    const result = await h.coordinator.requestQuit('menu');
    assert.deepEqual(result, { status: 'cancelled', reason: 'new-risk' });
    const again = h.dialogs.find((request) => request.kind === 'new-risk');
    assert.ok(again);
    assert.equal(again?.title, '退出准备期间出现新的任务');
    assert.deepEqual(again?.buttons, ['取消', '仍然退出']);
    assert.equal(again?.defaultId, 0);
    assert.match(again?.detail ?? '', /新增或增加风险的运行：1 个/);
    assert.deepEqual(h.calls, ['query', 'inspect', 'prepare', 'inspect', 'resume']);
    assert.equal(h.coordinator.phase(), 'ready');
    assert.equal(h.coordinator.gate.allowUserRuns(), true);
  }
});

test('prepareStop 后风险减少不重新询问；确认新任务后才执行推迟的放弃并停止', async () => {
  // 风险减少：首次有两个运行，复核只剩一个。
  let inspections = 0;
  const reduced = setup({
    inspect: async () => {
      inspections++;
      return {
        known: true,
        summary:
          inspections === 1
            ? riskSummary()
            : riskSummary().runs
              ? quietSummary({
                  activeRuns: 1,
                  pausedRuns: 1,
                  pendingApprovals: 1,
                  pendingInteractions: 1,
                  projects: [{ projectId: 'p1', name: '工程 A' }],
                  runs: [riskSummary().runs![0]],
                })
              : quietSummary(),
      };
    },
    dialog: (request) => (request.kind === 'risk' ? 1 : request.cancelId),
  });
  assert.deepEqual(await reduced.coordinator.requestQuit('menu'), { status: 'done' });
  assert.deepEqual(
    reduced.dialogs.map((request) => request.kind),
    ['risk'],
  );

  // 确认新任务后：放弃动作在此刻才执行，然后 stop。
  let again = 0;
  const confirmed = setup({
    tabs: TABS,
    inspect: async () => {
      again++;
      return {
        known: true,
        summary:
          again === 1
            ? riskSummary()
            : riskSummary([
                {
                  projectId: 'p2',
                  runId: 'r3',
                  status: 'waiting',
                  pendingApprovals: 0,
                  pendingInteractions: 1,
                  backgroundProcesses: 0,
                },
              ]),
      };
    },
    dialog: (request) => {
      if (request.kind === 'draft-choice') return 1;
      if (request.kind === 'risk') return 1;
      if (request.kind === 'new-risk') return 1;
      return request.cancelId;
    },
  });
  assert.deepEqual(await confirmed.coordinator.requestQuit('menu'), { status: 'done' });
  assert.deepEqual(confirmed.calls, [
    'query',
    'inspect',
    'prepare',
    'inspect',
    'discard',
    'final',
    'stop',
  ]);
  assert.deepEqual(confirmed.discarded, [TABS]);
  assert.equal(confirmed.dialogs.filter((request) => request.kind === 'new-risk').length, 1);
});

test('查询草稿失败或超时不能当作没有草稿；确认后继续且不保存不放弃', async () => {
  for (const query of [
    async (): Promise<DirtyQueryResult> => ({ ok: false, code: 'UNCONFIRMED' }),
    () => new Promise<DirtyQueryResult>(() => undefined),
  ]) {
    const cancelled = setup({
      queryDirtyTabs: query,
      draftTimeoutMs: 20,
      dialog: (request) => request.cancelId,
    });
    assert.deepEqual(await cancelled.coordinator.requestQuit('menu'), {
      status: 'cancelled',
      reason: 'draft-unknown',
    });
    assert.equal(cancelled.dialogs[0].kind, 'draft-unknown');
    assert.deepEqual(cancelled.dialogs[0].buttons, ['取消退出', '仍然退出']);
    assert.equal(cancelled.dialogs[0].defaultId, 0);
    assert.deepEqual(cancelled.calls, ['query']);
    assert.deepEqual(cancelled.saved, []);
    assert.deepEqual(cancelled.discarded, []);
  }

  const proceed = setup({
    queryDirtyTabs: async () => ({ ok: false, code: 'UNCONFIRMED' }),
    dialog: (request) => (request.kind === 'draft-unknown' ? 1 : request.cancelId),
  });
  assert.deepEqual(await proceed.coordinator.requestQuit('menu'), { status: 'done' });
  assert.deepEqual(proceed.calls, ['query', 'inspect', 'prepare', 'inspect', 'final', 'stop']);
  assert.deepEqual(proceed.saved, []);
  assert.deepEqual(proceed.discarded, []);
});

test('保存超时同样取消退出并保留草稿', async () => {
  const h = setup({
    tabs: TABS,
    saveDirtyTabs: () => new Promise<DirtySaveResult>(() => undefined),
    draftTimeoutMs: 20,
    dialog: (request) => (request.kind === 'draft-choice' ? 0 : request.cancelId),
  });
  const result = await h.coordinator.requestQuit('menu');
  assert.equal(result.status, 'cancelled');
  if (result.status === 'cancelled') {
    assert.equal(result.reason, 'save-failed');
    assert.equal(result.failed?.code, 'SAVE_TIMEOUT');
  }
  assert.deepEqual(h.calls, ['query', 'save']);
  assert.equal(h.dialogs.at(-1)?.kind, 'save-failure');
  assert.match(h.dialogs.at(-1)?.detail ?? '', /SAVE_TIMEOUT/);
  assert.deepEqual(h.discarded, []);
});

test('重复退出入口合并为同一个流程，准备期间阻止新窗口与用户运行', async () => {
  const answer = deferred<number>();
  const h = setup({
    tabs: TABS,
    dialog: (request) => (request.kind === 'draft-choice' ? answer.promise : request.cancelId),
  });
  const first = h.coordinator.requestQuit('tray');
  await waitFor(() => h.dialogs.length === 1);
  const second = h.coordinator.requestQuit('bridge');
  assert.equal(second, first);
  assert.equal(h.dialogs.length, 1);
  assert.equal(h.coordinator.inProgress(), true);
  assert.equal(h.coordinator.phase(), 'quitting');
  assert.equal(h.coordinator.gate.allowNewWindows(), false);
  assert.equal(h.coordinator.gate.allowUserRuns(), false);
  assert.equal(h.coordinator.gate.allowQuitEntry(), true);
  answer.resolve(2);
  assert.deepEqual(await first, { status: 'cancelled', reason: 'user' });
  assert.equal(h.coordinator.inProgress(), false);
  assert.equal(h.coordinator.phase(), 'ready');
  assert.equal(h.coordinator.gate.allowNewWindows(), true);
  assert.equal(h.coordinator.gate.allowUserRuns(), true);
  assert.deepEqual(h.calls, ['query']);
});

test('停止超过等待窗口时提示继续等待；强制退出必须再次确认风险', async () => {
  // 继续等待：停止在对话框内完成，不强制退出。
  const stop = deferred<void>();
  const waiting = setup({
    stop: () => stop.promise,
    stopWaitNoticeMs: 15,
    dialog: (request) => {
      if (request.kind === 'stop-wait') {
        stop.resolve();
        return 0;
      }
      return request.cancelId;
    },
  });
  assert.deepEqual(await waiting.coordinator.requestQuit('menu'), { status: 'done' });
  const waitDialog = waiting.dialogs.find((request) => request.kind === 'stop-wait');
  assert.ok(waitDialog);
  assert.equal(waitDialog?.title, '正在等待 Host 完成收尾');
  assert.deepEqual(waitDialog?.buttons, ['继续等待', '强制退出']);
  assert.equal(waitDialog?.defaultId, 0);
  assert.match(waitDialog?.detail ?? '', /当前阶段：等待 Host 完成收尾/);
  assert.equal(waiting.forceCalls(), 0);
  assert.equal(waiting.calls.filter((call) => call === 'stop').length, 1);

  // 强制退出：先取消风险确认不会调用 forceExit，再次确认后才执行。
  const never = new Promise<void>(() => undefined);
  let forceDialogs = 0;
  const forced = setup({
    stop: () => never,
    stopWaitNoticeMs: 10,
    dialog: (request) => {
      if (request.kind === 'stop-wait') return 1;
      if (request.kind === 'force-quit') {
        forceDialogs++;
        return forceDialogs === 1 ? 0 : 1;
      }
      return request.cancelId;
    },
  });
  const result = await forced.coordinator.requestQuit('menu');
  assert.deepEqual(result, { status: 'forced', stage: 'stop' });
  assert.equal(forced.forceCalls(), 1);
  assert.equal(forced.dialogs.filter((request) => request.kind === 'stop-wait').length, 2);
  const forceRequest = forced.dialogs.find((request) => request.kind === 'force-quit');
  assert.ok(forceRequest);
  assert.equal(forceRequest?.title, '确认强制退出');
  assert.deepEqual(forceRequest?.buttons, ['取消', '强制退出']);
  assert.equal(forceRequest?.defaultId, 0);
  assert.match(forceRequest?.detail ?? '', /检查点/);
  assert.match(forceRequest?.detail ?? '', /外部进程/);
  assert.equal(forced.coordinator.phase(), 'stopped');
});

test('prepareStop 失败时取消并尝试恢复写入，不发送 stop', async () => {
  const h = setup({
    prepare: async () => {
      throw Error('HOST_REQUEST_TIMEOUT');
    },
    dialog: (request) => request.cancelId,
  });
  const result = await h.coordinator.requestQuit('menu');
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.reason, 'prepare-failed');
    assert.equal(result.code, 'HOST_REQUEST_TIMEOUT');
  }
  assert.deepEqual(h.calls, ['query', 'inspect', 'prepare', 'resume']);
  assert.equal(h.dialogs.at(-1)?.kind, 'error');
  assert.equal(h.coordinator.phase(), 'ready');
  assert.equal(h.coordinator.gate.allowUserRuns(), true);
});

test('退出准备后取消再重入可重新完成退出', async () => {
  let risks = 0;
  const h = setup({
    inspect: async () => ({ known: true, summary: riskSummary() }),
    dialog: (request) => {
      if (request.kind === 'risk') {
        risks++;
        return risks === 1 ? 0 : 1;
      }
      return request.cancelId;
    },
  });
  assert.deepEqual(await h.coordinator.requestQuit('tray'), {
    status: 'cancelled',
    reason: 'user',
  });
  assert.equal(h.coordinator.phase(), 'ready');
  assert.deepEqual(await h.coordinator.requestQuit('menu'), { status: 'done' });
  assert.equal(h.dialogs.filter((request) => request.kind === 'risk').length, 2);
});

test('reconfirmationDiff 只报告新增运行或既有运行增加的待办/后台进程', () => {
  const base = { known: true as const, summary: riskSummary() };
  assert.deepEqual(reconfirmationDiff(base, base), { kind: 'none' });
  assert.deepEqual(reconfirmationDiff({ known: false }, { known: false }), { kind: 'none' });
  assert.deepEqual(reconfirmationDiff(base, { known: false }), { kind: 'unknown' });
  const increased = riskSummary().runs!.map((run) =>
    run.runId === 'r1' ? { ...run, backgroundProcesses: 1 } : run,
  );
  assert.equal(
    reconfirmationDiff(base, { known: true, summary: quietSummary({ runs: increased }) }).kind,
    'new-tasks',
  );
  const reduced = riskSummary().runs!.slice(0, 1);
  assert.deepEqual(
    reconfirmationDiff(base, { known: true, summary: quietSummary({ activeRuns: 1, runs: reduced }) }),
    { kind: 'none' },
  );
});
