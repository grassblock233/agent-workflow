import type { QuitProject, QuitRun, QuitSummary } from '../shared/control';
import {
  LIFECYCLE_COPY,
  LifecycleGate,
  QUIT_DRAFT_TIMEOUT_MS,
  QUIT_INSPECT_TIMEOUT_MS,
  QUIT_PREPARE_TIMEOUT_MS,
  QUIT_STOP_WAIT_NOTICE_MS,
  type LifecyclePhase,
} from './lifecycle';

/**
 * 统一退出协调状态机。所有退出入口汇入 requestQuit：查询窗口草稿 → 检查运行风险 →
 * prepareStop 冻结写入 → 再次检查新增任务 → 最终放弃草稿 → stop 等待 Host 收尾。
 * 依赖（草稿提供方、Host 控制、原生对话框、强制退出）全部可注入，不导入 Electron。
 */

export type DirtyTab = {
  windowId: string;
  projectId: string;
  projectName?: string;
  workflowId: string;
  name: string;
};

export type DirtyQueryResult =
  | { ok: true; tabs: DirtyTab[] }
  | { ok: false; code: 'UNCONFIRMED' | 'FAILED' };

export type DirtySaveResult =
  | { ok: true }
  | { ok: false; failedWorkflowId?: string; failedName?: string; code: string };

export type DraftProvider = {
  /** 查询各窗口未保存标签；超时或失联必须返回 UNCONFIRMED，不能当作空数组。 */
  queryDirtyTabs(timeoutMs: number): Promise<DirtyQueryResult>;
  saveDirtyTabs(tabs: DirtyTab[], timeoutMs: number): Promise<DirtySaveResult>;
  discardDirtyTabs(tabs: DirtyTab[]): Promise<void>;
};

export type HostInspectResult = { known: boolean; summary: QuitSummary };

/** Host 控制能力的抽象；第二阶段直接映射 HostSession 的 inspectQuit/prepareStop/resume/stop。 */
export type HostQuitActions = {
  inspectQuit(): Promise<HostInspectResult>;
  prepareStop(): Promise<{ token: string; summary: QuitSummary }>;
  resume(): Promise<void>;
  stop(token: string): Promise<void>;
};

export type QuitDialogKind =
  | 'draft-choice'
  | 'draft-unknown'
  | 'save-failure'
  | 'risk'
  | 'inspect-unknown'
  | 'new-risk'
  | 'stop-wait'
  | 'force-quit'
  | 'error';

/** 可直接传给 Electron dialog.showMessageBox 的原生对话框描述。 */
export type QuitDialogRequest = {
  kind: QuitDialogKind;
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink?: boolean;
};

export type QuitDialogs = {
  show(request: QuitDialogRequest): Promise<number>;
};

export type QuitWaitStage =
  | 'drafts'
  | 'save'
  | 'inspect'
  | 'prepare-stop'
  | 'reinspect'
  | 'discard'
  | 'stop';

export const QUIT_WAIT_STAGE_LABELS: Record<QuitWaitStage, string> = {
  drafts: '查询未保存修改',
  save: '保存未保存修改',
  inspect: '查询运行状态',
  'prepare-stop': '准备停止 Host',
  reinspect: '复核运行状态',
  discard: '放弃未保存修改',
  stop: '等待 Host 完成收尾',
};

export type QuitCancelReason =
  | 'user'
  | 'draft-unknown'
  | 'save-failed'
  | 'inspect-unknown'
  | 'new-risk';

export type QuitFailureReason = 'prepare-failed' | 'stop-failed' | 'force-failed';

export type QuitResult =
  | { status: 'done' }
  | {
      status: 'cancelled';
      reason: QuitCancelReason;
      failed?: { workflowId: string; name: string; code: string };
    }
  | { status: 'forced'; stage: QuitWaitStage }
  | { status: 'failed'; reason: QuitFailureReason; code?: string; stage?: QuitWaitStage };

export type QuitCoordinatorOptions = {
  drafts: DraftProvider;
  host: HostQuitActions;
  dialogs: QuitDialogs;
  gate?: LifecycleGate;
  inspectTimeoutMs?: number;
  draftTimeoutMs?: number;
  prepareTimeoutMs?: number;
  stopWaitNoticeMs?: number;
  /** 最终确认后、发送 stop 前调用；主进程据此禁用自动恢复入口。 */
  onFinalConfirm?: () => void;
  /** 仅在“继续等待”后的强制退出风险对话框被明确确认后调用。 */
  forceExit?: () => Promise<void> | void;
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
};

export type QuitCoordinator = {
  requestQuit(source?: string): Promise<QuitResult>;
  phase(): LifecyclePhase;
  waitStage(): QuitWaitStage | undefined;
  inProgress(): boolean;
  confirmedSummary(): QuitSummary | undefined;
  readonly gate: LifecycleGate;
};

export type RiskConfirmation =
  | { known: true; summary: QuitSummary }
  | { known: false };

export type ReconfirmationDiff =
  | { kind: 'none' }
  | { kind: 'unknown' }
  | { kind: 'new-tasks'; runs: QuitRun[] };

const COPY = LIFECYCLE_COPY.quit;
const TERMINAL_REASON_CODES = /^[A-Z][A-Z0-9_]{2,63}/;

function errorCodeOf(error: unknown): string | undefined {
  const record = error as { code?: unknown; message?: unknown } | null;
  if (typeof record?.code === 'string' && TERMINAL_REASON_CODES.test(record.code))
    return /^[A-Z][A-Z0-9_]{2,63}/.exec(record.code)?.[0];
  if (typeof record?.message === 'string') {
    const match = TERMINAL_REASON_CODES.exec(record.message);
    if (match) return match[0];
  }
  return undefined;
}

function isKnownSummary(summary: QuitSummary): boolean {
  return (
    typeof summary.activeRuns === 'number' &&
    typeof summary.pausedRuns === 'number' &&
    typeof summary.pendingApprovals === 'number' &&
    typeof summary.pendingInteractions === 'number' &&
    typeof summary.backgroundProcesses === 'number' &&
    Array.isArray(summary.projects) &&
    Array.isArray(summary.runs)
  );
}

export function hasQuitRisk(summary: QuitSummary): boolean {
  return (
    (summary.activeRuns ?? 0) > 0 ||
    (summary.pausedRuns ?? 0) > 0 ||
    (summary.pendingApprovals ?? 0) > 0 ||
    (summary.pendingInteractions ?? 0) > 0 ||
    (summary.backgroundProcesses ?? 0) > 0
  );
}

function projectLabel(projectId: string, name?: string): string {
  return name ? `工程“${name}”` : `工程 ${projectId}`;
}

function projectNames(summary: QuitSummary): string[] {
  return (summary.projects ?? []).map((project: QuitProject) =>
    projectLabel(project.projectId, project.name),
  );
}

/** 有风险时展示工程、运行数与中断后果；未知状态不使用这个描述。 */
export function describeQuitRisk(summary: QuitSummary): { message: string; detail: string } {
  const names = projectNames(summary);
  const lines = [
    `涉及的工程：${names.length ? names.join('、') : '未知'}`,
    `未结束的运行：${summary.activeRuns ?? 0} 个`,
    `其中：暂停 ${summary.pausedRuns ?? 0} 个、待审批 ${summary.pendingApprovals ?? 0} 项、待处理交互 ${summary.pendingInteractions ?? 0} 项、后台进程 ${summary.backgroundProcesses ?? 0} 个`,
    '中断后果：退出会先冻结新的写入并请求 Host 收尾；正在执行的任务会被中断，未完成的外部操作会在下次启动时核对，已经写入检查点的进度会保留。',
  ];
  return {
    message: `仍有 ${summary.activeRuns ?? 0} 个运行未结束`,
    detail: lines.join('\n'),
  };
}

export function describeDirtyTabs(tabs: DirtyTab[]): { message: string; detail: string } {
  return {
    message: `有 ${tabs.length} 个未保存的工作流修改`,
    detail: tabs
      .map(
        (tab) =>
          `工程“${tab.projectName || tab.projectId}” · 工作流“${tab.name || tab.workflowId}”`,
      )
      .join('\n'),
  };
}

function describeNewRisks(
  diff: ReconfirmationDiff,
  summary: QuitSummary | undefined,
): { message: string; detail: string } {
  if (diff.kind === 'unknown') {
    return {
      message: '再次查询任务状态失败或超时',
      detail:
        'Host 已完成写入冻结，但无法确认退出准备期间是否出现新的任务。取消会发送 resume 并返回编辑；继续退出可能中断尚未确认的任务。',
    };
  }
  const runs = diff.kind === 'new-tasks' ? diff.runs : [];
  const names = new Map<string, string>();
  for (const project of summary?.projects ?? [])
    if (project.name) names.set(project.projectId, project.name);
  const lines = [
    `新增或增加风险的运行：${runs.length} 个`,
    ...runs.map(
      (run) =>
        `- 工程“${names.get(run.projectId) ?? run.projectId}” · 运行 ${run.runId}（${run.status}；待审批 ${run.pendingApprovals}、待办 ${run.pendingInteractions}、后台进程 ${run.backgroundProcesses}）`,
    ),
    '这些任务不在你刚才确认的摘要中。取消会发送 resume 并恢复接收写请求；继续退出会中断它们。',
  ];
  return {
    message: `退出准备期间出现 ${runs.length} 个未经确认的运行`,
    detail: lines.join('\n'),
  };
}

/**
 * 对比已确认摘要与 prepareStop 后再次检查的摘要。
 * 只把新增运行或既有运行中增加的待审批/待办/后台进程视为新风险；风险减少不重新询问。
 */
export function reconfirmationDiff(
  previous: RiskConfirmation | undefined,
  current: RiskConfirmation,
): ReconfirmationDiff {
  if (!current.known) {
    if (previous && !previous.known) return { kind: 'none' };
    return { kind: 'unknown' };
  }
  const currentRuns = current.summary.runs ?? [];
  if (!previous) return currentRuns.length ? { kind: 'new-tasks', runs: currentRuns } : { kind: 'none' };
  if (!previous.known)
    return currentRuns.length ? { kind: 'new-tasks', runs: currentRuns } : { kind: 'none' };
  const before = new Map((previous.summary.runs ?? []).map((run) => [run.runId, run]));
  const changed = currentRuns.filter((run) => {
    const old = before.get(run.runId);
    if (!old) return true;
    return (
      run.pendingApprovals > old.pendingApprovals ||
      run.pendingInteractions > old.pendingInteractions ||
      run.backgroundProcesses > old.backgroundProcesses
    );
  });
  return changed.length ? { kind: 'new-tasks', runs: changed } : { kind: 'none' };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, Math.max(0, timeoutMs));
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function raceWithTimer<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ kind: 'settled'; value: T } | { kind: 'timeout' }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'timeout' });
    }, Math.max(0, timeoutMs));
    promise.then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ kind: 'settled', value });
    });
  });
}

export function createQuitCoordinator(options: QuitCoordinatorOptions): QuitCoordinator {
  const gate = options.gate ?? new LifecycleGate();
  const inspectTimeoutMs = options.inspectTimeoutMs ?? QUIT_INSPECT_TIMEOUT_MS;
  const draftTimeoutMs = options.draftTimeoutMs ?? QUIT_DRAFT_TIMEOUT_MS;
  const prepareTimeoutMs = options.prepareTimeoutMs ?? QUIT_PREPARE_TIMEOUT_MS;
  const stopWaitNoticeMs = options.stopWaitNoticeMs ?? QUIT_STOP_WAIT_NOTICE_MS;
  let inFlight: Promise<QuitResult> | undefined;
  let waitStage: QuitWaitStage | undefined;
  let lastConfirmedSummary: QuitSummary | undefined;

  const log = (
    event: string,
    fields: Record<string, string | number | boolean> = {},
  ): void => {
    try {
      options.log?.(event, fields);
    } catch {
      // 退出流程的日志失败不能影响取消/确认结果。
    }
  };

  const setStage = (stage: QuitWaitStage | undefined): void => {
    waitStage = stage;
  };

  const ask = async (request: QuitDialogRequest): Promise<number> => {
    let response: number;
    try {
      response = await options.dialogs.show(request);
    } catch {
      response = request.cancelId;
    }
    if (
      !Number.isInteger(response) ||
      response < 0 ||
      response >= request.buttons.length
    )
      response = request.cancelId;
    return response;
  };

  const resumableCancel = async (reason: QuitCancelReason): Promise<QuitResult> => {
    try {
      await options.host.resume();
    } catch {
      log('quit.resume.failed', { reason });
    }
    setStage(undefined);
    try {
      gate.set('ready');
    } catch {
      // 已进入停止阶段时不再解除限制。
    }
    log('quit.cancelled', { reason });
    return { status: 'cancelled', reason };
  };

  const cancelled = (
    reason: QuitCancelReason,
    failed?: { workflowId: string; name: string; code: string },
  ): QuitResult => {
    setStage(undefined);
    try {
      gate.set('ready');
    } catch {
      // 已进入停止阶段。
    }
    log('quit.cancelled', { reason });
    return { status: 'cancelled', reason, ...(failed ? { failed } : {}) };
  };

  const inspect = async (): Promise<RiskConfirmation> => {
    try {
      const result = await withTimeout(options.host.inspectQuit(), inspectTimeoutMs);
      if (result.timedOut || !result.value.known || !isKnownSummary(result.value.summary))
        return { known: false };
      return { known: true, summary: result.value.summary };
    } catch {
      return { known: false };
    }
  };

  const runQuit = async (source: string): Promise<QuitResult> => {
    gate.set('quitting');
    setStage('drafts');
    lastConfirmedSummary = undefined;
    let confirmed: RiskConfirmation | undefined;
    let discardPending = false;
    let discardTabs: DirtyTab[] = [];
    let stopSent = false;
    log('quit.begin', { source });
    try {
      // 1. 查询所有窗口的未保存标签；未知/失联不能当作没有草稿。
      let tabs: DirtyTab[] = [];
      let query: DirtyQueryResult;
      try {
        const result = await withTimeout(options.drafts.queryDirtyTabs(draftTimeoutMs), draftTimeoutMs);
        query = result.timedOut ? { ok: false, code: 'UNCONFIRMED' } : result.value;
      } catch {
        query = { ok: false, code: 'FAILED' };
      }
      if (!query.ok) {
        log('quit.drafts.unknown', { code: query.code });
        const choice = await ask({
          kind: 'draft-unknown',
          title: COPY.draftUnknownTitle,
          message: COPY.draftUnknownMessage,
          detail: `原因码：${query.code}。无法确认是否还有未保存的修改；直接退出可能丢失草稿。取消后各窗口保持原样，可稍后重试退出。`,
          buttons: [...COPY.draftUnknownButtons],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (choice === 0) return cancelled('draft-unknown');
      } else {
        tabs = query.tabs;
        log('quit.drafts.found', { tabs: tabs.length });
      }

      // 2. 有草稿时选择全部保存、放弃修改或取消；放弃推迟到最终确认之后。
      if (tabs.length) {
        const described = describeDirtyTabs(tabs);
        const choice = await ask({
          kind: 'draft-choice',
          title: COPY.title,
          message: described.message,
          detail: described.detail,
          buttons: [...COPY.draftButtons],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });
        if (choice === 2) return cancelled('user');
        if (choice === 0) {
          setStage('save');
          let saved: DirtySaveResult;
          try {
            const result = await withTimeout(
              options.drafts.saveDirtyTabs(tabs, draftTimeoutMs),
              draftTimeoutMs,
            );
            saved = result.timedOut ? { ok: false, code: 'SAVE_TIMEOUT' } : result.value;
          } catch {
            saved = { ok: false, code: 'SAVE_FAILED' };
          }
          if (!saved.ok) {
            const failedTab =
              tabs.find(
                (tab) =>
                  tab.workflowId === saved.failedWorkflowId &&
                  (!saved.failedName || tab.name === saved.failedName),
              ) ?? tabs[0];
            const failed = {
              workflowId: failedTab.workflowId,
              name: failedTab.name,
              code: saved.code,
            };
            log('quit.save.failed', { code: failed.code });
            await ask({
              kind: 'save-failure',
              title: COPY.saveFailedTitle,
              message: `保存“${failed.name}”失败`,
              detail: `工程：${failedTab.projectName || failedTab.projectId}；工作流：${failed.name}；原因码：${failed.code}。已取消退出，其他窗口的草稿保持原样；请处理后再退出。`,
              buttons: [COPY.errorButton],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            });
            return cancelled('save-failed', failed);
          }
          log('quit.save.done', { tabs: tabs.length });
        } else {
          discardPending = true;
          discardTabs = tabs;
          log('quit.discard.deferred', { tabs: tabs.length });
        }
      }

      // 3. 查询退出风险；超时/失败/未知不当作零任务。
      setStage('inspect');
      const initial = await inspect();
      if (!initial.known) {
        log('quit.inspect.unknown', { stage: 'inspect' });
        const choice = await ask({
          kind: 'inspect-unknown',
          title: COPY.inspectUnknownTitle,
          message: COPY.inspectUnknownMessage,
          detail:
            '无法确认是否有运行中的任务、待审批、待处理交互或后台进程。退出可能中断任务；选择取消可返回继续编辑，取消后不改变运行状态。',
          buttons: [...COPY.inspectUnknownButtons],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (choice === 0) return cancelled('inspect-unknown');
        confirmed = { known: false };
      } else if (hasQuitRisk(initial.summary)) {
        const risk = describeQuitRisk(initial.summary);
        log('quit.risk.prompt', {
          activeRuns: initial.summary.activeRuns ?? 0,
          pendingApprovals: initial.summary.pendingApprovals ?? 0,
          backgroundProcesses: initial.summary.backgroundProcesses ?? 0,
        });
        const choice = await ask({
          kind: 'risk',
          title: COPY.riskTitle,
          message: risk.message,
          detail: risk.detail,
          buttons: [...COPY.riskButtons],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (choice === 0) return cancelled('user');
        confirmed = { known: true, summary: initial.summary };
        lastConfirmedSummary = initial.summary;
      } else {
        confirmed = { known: true, summary: initial.summary };
        lastConfirmedSummary = initial.summary;
      }

      // 4. prepareStop：冻结新写入并等待已接收的有限请求。
      setStage('prepare-stop');
      log('quit.prepare.begin', {});
      let token: string;
      try {
        const prepared = await withTimeout(options.host.prepareStop(), prepareTimeoutMs);
        if (prepared.timedOut || !prepared.value.token)
          throw Error('PREPARE_TIMEOUT');
        token = prepared.value.token;
      } catch (error) {
        const code = errorCodeOf(error) ?? 'PREPARE_FAILED';
        log('quit.prepare.failed', { code });
        try {
          await options.host.resume();
        } catch {
          log('quit.resume.failed', { reason: 'prepare-failed' });
        }
        await ask({
          kind: 'error',
          title: COPY.errorTitle,
          message: '退出准备未能完成',
          detail: `阶段：${QUIT_WAIT_STAGE_LABELS['prepare-stop']}；原因码：${code}。已尝试恢复接收写请求；可返回后重试退出。`,
          buttons: [COPY.errorButton],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        setStage(undefined);
        try {
          gate.set('ready');
        } catch {
          // 已经处于停止阶段。
        }
        return { status: 'failed', reason: 'prepare-failed', code };
      }
      log('quit.prepare.done', {});

      // 5. prepareStop 后再次检查；出现未经确认的新任务时重新询问。
      setStage('reinspect');
      const again = await inspect();
      const diff = reconfirmationDiff(confirmed, again);
      if (diff.kind !== 'none') {
        const described = describeNewRisks(diff, again.known ? again.summary : undefined);
        log('quit.risk.new', {
          kind: diff.kind,
          runs: diff.kind === 'new-tasks' ? diff.runs.length : -1,
        });
        const choice = await ask({
          kind: 'new-risk',
          title: diff.kind === 'unknown' ? COPY.newRiskUnknownTitle : COPY.newRiskTitle,
          message: described.message,
          detail: described.detail,
          buttons: [...COPY.newRiskButtons],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (choice === 0) {
          return await resumableCancel('new-risk');
        }
        confirmed = again;
        lastConfirmedSummary = again.known ? again.summary : undefined;
      }

      // 6. 最终确认后执行推迟的放弃动作；失败只记录，不阻止停止。
      if (discardPending && discardTabs.length) {
        setStage('discard');
        try {
          await options.drafts.discardDirtyTabs(discardTabs);
          log('quit.discard.done', { tabs: discardTabs.length });
        } catch (error) {
          log('quit.discard.failed', { code: errorCodeOf(error) ?? 'DISCARD_FAILED' });
        }
        discardPending = false;
      }
      // 7. 发送 stop，等待 Host 完成一次 Service.close；15 秒未完成时提供继续等待或强制退出。
      stopSent = true;
      gate.set('stopping');
      setStage('stop');
      try {
        options.onFinalConfirm?.();
      } catch {
        log('quit.final.failed', {});
      }
      log('quit.stop.begin', {});
      let stopTask: Promise<{ error: unknown }>;
      try {
        stopTask = Promise.resolve(options.host.stop(token)).then(
          () => ({ error: undefined as unknown }),
          (error: unknown) => ({ error }),
        );
      } catch (error) {
        stopTask = Promise.resolve({ error });
      }
      let settled = false;
      void stopTask.then(() => {
        settled = true;
      });
      for (;;) {
        const raced = await raceWithTimer(stopTask, stopWaitNoticeMs);
        if (raced.kind === 'settled') break;
        if (settled) break;
        log('quit.stop.wait', { stage: 'stop', elapsedMs: stopWaitNoticeMs });
        const seconds = Math.max(1, Math.round(stopWaitNoticeMs / 1000));
        const choice = await ask({
          kind: 'stop-wait',
          title: COPY.stopWaitTitle,
          message: COPY.stopWaitMessage,
          detail: `当前阶段：${QUIT_WAIT_STAGE_LABELS.stop}；已等待约 ${seconds} 秒。继续等待不会强制结束正在收尾的任务；强制退出会另行提示检查点、外部进程与未保存内容的风险。`,
          buttons: [...COPY.stopWaitButtons],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (settled) break;
        if (choice !== 1) continue;
        const forceChoice = await ask({
          kind: 'force-quit',
          title: COPY.forceQuitTitle,
          message: COPY.forceQuitMessage,
          detail:
            '强制退出不会等待检查点、文档与数据库写入完成，可能中断外部进程或留下未确认的操作。不会自动结束仍在收尾的 Host；只有在这里再次确认后才会结束进程。请尽量继续等待。',
          buttons: [...COPY.forceQuitButtons],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (settled) break;
        if (forceChoice !== 1) continue;
        if (!options.forceExit) {
          await ask({
            kind: 'error',
            title: COPY.errorTitle,
            message: '无法强制退出',
            detail: '主进程未提供强制退出动作；Host 仍在收尾，请继续等待或检查日志。',
            buttons: [COPY.errorButton],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          setStage(undefined);
          return {
            status: 'failed',
            reason: 'force-failed',
            code: 'FORCE_EXIT_UNAVAILABLE',
            stage: 'stop',
          };
        }
        try {
          await options.forceExit();
        } catch (error) {
          const code = errorCodeOf(error) ?? 'FORCE_EXIT_FAILED';
          log('quit.force.failed', { code });
          await ask({
            kind: 'error',
            title: COPY.errorTitle,
            message: '强制退出未完成',
            detail: `原因码：${code}。Host 可能仍在收尾，请检查日志后重试。`,
            buttons: [COPY.errorButton],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          setStage(undefined);
          return { status: 'failed', reason: 'force-failed', code, stage: 'stop' };
        }
        setStage(undefined);
        try {
          gate.set('stopped');
        } catch {
          // 已停止。
        }
        log('quit.forced', { stage: 'stop' });
        return { status: 'forced', stage: 'stop' };
      }
      const outcome = await stopTask;
      if (outcome.error) {
        const code = errorCodeOf(outcome.error) ?? 'STOP_FAILED';
        log('quit.stop.failed', { code });
        setStage(undefined);
        await ask({
          kind: 'error',
          title: COPY.errorTitle,
          message: 'Host 未能确认完成收尾',
          detail: `阶段：${QUIT_WAIT_STAGE_LABELS.stop}；原因码：${code}。Host 可能仍在收尾，不会自动结束进程；请查看日志后重试或强制退出。`,
          buttons: [COPY.errorButton],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        return { status: 'failed', reason: 'stop-failed', code, stage: 'stop' };
      }
      setStage(undefined);
      gate.set('stopped');
      log('quit.done', {});
      return { status: 'done' };
    } catch (error) {
      const code = errorCodeOf(error) ?? 'QUIT_FAILED';
      log('quit.error', { code, stopSent });
      setStage(undefined);
      if (!stopSent) {
        try {
          gate.set('ready');
        } catch {
          // 已停止。
        }
      }
      return { status: 'failed', reason: 'prepare-failed', code };
    }
  };

  const requestQuit = (source = 'unknown'): Promise<QuitResult> => {
    if (inFlight) {
      log('quit.entry.merged', { source });
      return inFlight;
    }
    if (gate.phase === 'stopped') return Promise.resolve({ status: 'done' });
    if (gate.phase === 'stopping') {
      log('quit.entry.merged', { source });
      return Promise.resolve({
        status: 'failed',
        reason: 'stop-failed',
        code: 'QUIT_IN_PROGRESS',
        stage: 'stop',
      });
    }
    log('quit.entry', { source });
    const run = runQuit(source);
    inFlight = run;
    const clear = () => {
      if (inFlight === run) inFlight = undefined;
    };
    void run.then(clear, clear);
    return run;
  };

  return {
    requestQuit,
    phase: () => gate.phase,
    waitStage: () => waitStage,
    inProgress: () => inFlight !== undefined,
    confirmedSummary: () => lastConfirmedSummary,
    gate,
  };
}
