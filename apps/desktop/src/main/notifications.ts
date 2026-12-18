import type { HostNoticeKind, NoticeMessage } from '../shared/control';

/**
 * 主进程侧通知协调：Host 提交业务状态后由 notice 控制消息触发，
 * 统一去重、判断聚焦、生成固定文案并调用系统通知。页面不各自根据 SSE 弹窗。
 * 模块不导入 Electron，系统通知与路由都可注入。
 */

export type NotificationNotice = Pick<
  NoticeMessage,
  | 'projectId'
  | 'projectName'
  | 'runId'
  | 'kind'
  | 'eventKey'
  | 'interactionId'
  | 'terminalSeq'
  | 'summary'
  | 'reasonCode'
>;

export type NotificationTarget = {
  projectId: string;
  runId: string;
  kind: HostNoticeKind;
  interactionId?: string;
  terminalSeq?: number;
};

export type NotificationContent = { title: string; body: string };

export type NotificationRouter = {
  /** 当前聚焦窗口正在查看的运行；未聚焦运行视图时返回 undefined。 */
  focusedRun(): { projectId: string; runId: string } | undefined;
  /**
   * 打开对应工程窗口并定位运行或待办；目标已处理时展示当前快照。
   * 返回 false 表示窗口或运行无法打开，由协调器回退到欢迎页。
   * 窗口路由可能异步打开或创建工程窗口；同步布尔与 Promise 都支持。
   */
  openRun(target: {
    projectId: string;
    runId: string;
    interactionId?: string;
    kind: HostNoticeKind;
  }): boolean | Promise<boolean>;
  showWelcome?(): void;
};

export type SystemNotificationInput = {
  title: string;
  body: string;
  onClick: () => void;
};

export type SystemNotifier = {
  isSupported?(): boolean;
  show(input: SystemNotificationInput): { delivered?: boolean; close?(): void } | void;
};

export type NotificationOutcome =
  | 'sent'
  | 'duplicate'
  | 'stale'
  | 'focused'
  | 'disabled'
  | 'unsupported'
  | 'failed';

export type NotificationResult = {
  outcome: NotificationOutcome;
  target?: NotificationTarget;
  pending: number;
};

export type NotificationCoordinatorOptions = {
  router: NotificationRouter;
  notifier: SystemNotifier;
  enabled?: boolean;
  /** 待处理审批数量变化或系统拒绝通知时回调；供托盘与欢迎页显示数量。 */
  onPendingCount?: (count: number) => void;
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
};

const NOTIFICATION_TITLE = '织序 Weave';
const FALLBACK_PROJECT = '当前工程';

function cleanText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 通知中的工程名只用于展示：折叠空白、截断，并丢弃看起来像路径或 URL 的值，
 * 避免命令、完整路径、密钥或模型输出进入系统通知。
 */
export function safeProjectLabel(name: string | undefined): string | undefined {
  if (typeof name !== 'string') return undefined;
  const text = cleanText(name);
  if (!text) return undefined;
  if (/[\\/]|^~|^[A-Za-z]:/.test(text)) return undefined;
  if (/^(?:https?|file|weave-app):/i.test(text)) return undefined;
  return text.slice(0, 60);
}

/** 固定文案，不拼接命令正文、运行标题、摘要、路径或模型输出。 */
export function buildNotificationContent(notice: NotificationNotice): NotificationContent {
  const label = safeProjectLabel(notice.projectName);
  const subject = label ? `工程“${label}”` : FALLBACK_PROJECT;
  const body =
    notice.kind === 'approval-pending'
      ? `${subject}有一项操作等待审批`
      : notice.kind === 'run-completed'
        ? `${subject}的工作流已完成`
        : `${subject}的工作流执行失败`;
  return { title: NOTIFICATION_TITLE, body };
}

function dedupKey(notice: NotificationNotice): string {
  if (notice.kind === 'approval-pending')
    return ['approval', notice.projectId, notice.runId, notice.interactionId ?? notice.eventKey].join(
      '\0',
    );
  return [
    'terminal',
    notice.projectId,
    notice.runId,
    notice.kind,
    notice.terminalSeq ?? notice.eventKey,
  ].join('\0');
}

function runKey(projectId: string, runId: string): string {
  return projectId + '\0' + runId;
}

function approvalKey(projectId: string, runId: string, interactionId: string): string {
  return [projectId, runId, interactionId].join('\0');
}

export type NotificationCoordinator = {
  /** 处理一条 Host 通知意图；重复、过期、聚焦与发送失败都不会抛出。 */
  accept(notice: NotificationNotice): NotificationResult;
  /** 显式标记某个待审批目标已处理；供主进程在用户回答后调用。 */
  markHandled(target: { projectId: string; runId: string; interactionId?: string }): number;
  pendingCount(): number;
};

export function createNotificationCoordinator(
  options: NotificationCoordinatorOptions,
): NotificationCoordinator {
  const seen = new Set<string>();
  const settledRuns = new Set<string>();
  const pendingApprovals = new Map<string, NotificationTarget>();
  const enabled = options.enabled !== false;

  const log = (
    event: string,
    fields: Record<string, string | number | boolean> = {},
  ): void => {
    try {
      options.log?.(event, fields);
    } catch {
      // 通知日志失败不能影响通知路由或退出。
    }
  };

  const notifyPending = (): number => {
    const count = pendingApprovals.size;
    try {
      options.onPendingCount?.(count);
    } catch {
      // 托盘或欢迎页更新失败不能影响通知本身。
    }
    return count;
  };

  const removePendingForRun = (projectId: string, runId: string): void => {
    for (const [key, target] of [...pendingApprovals])
      if (target.projectId === projectId && target.runId === runId)
        pendingApprovals.delete(key);
  };

  const route = (target: NotificationTarget): void => {
    let result: boolean | Promise<boolean>;
    try {
      result = options.router.openRun({
        projectId: target.projectId,
        runId: target.runId,
        ...(target.interactionId ? { interactionId: target.interactionId } : {}),
        kind: target.kind,
      });
    } catch {
      result = false;
    }
    const finish = (opened: boolean): void => {
      if (!opened) {
        try {
          options.router.showWelcome?.();
        } catch {
          // 欢迎页不可用时只记录点击失败。
        }
      }
      log('notification.click', {
        kind: target.kind,
        opened,
        pending: pendingApprovals.size,
      });
    };
    if (typeof result === 'boolean') finish(result);
    else result.then(finish, () => finish(false));
  };

  const showSystem = (notice: NotificationNotice, target: NotificationTarget): NotificationOutcome => {
    let focused: { projectId: string; runId: string } | undefined;
    try {
      focused = options.router.focusedRun();
    } catch {
      focused = undefined;
    }
    if (focused && focused.projectId === notice.projectId && focused.runId === notice.runId) {
      log('notification.suppressed', { kind: notice.kind, reason: 'focused' });
      return 'focused';
    }
    if (!enabled) {
      log('notification.suppressed', { kind: notice.kind, reason: 'disabled' });
      return 'disabled';
    }
    let supported = true;
    try {
      if (options.notifier.isSupported) supported = options.notifier.isSupported();
    } catch {
      supported = false;
    }
    if (!supported) {
      log('notification.suppressed', { kind: notice.kind, reason: 'unsupported' });
      notifyPending();
      return 'unsupported';
    }
    const content = buildNotificationContent(notice);
    let delivered = true;
    try {
      const handle = options.notifier.show({
        ...content,
        onClick: () => route(target),
      });
      if (handle && handle.delivered === false) delivered = false;
    } catch {
      delivered = false;
    }
    if (!delivered) {
      log('notification.suppressed', { kind: notice.kind, reason: 'failed' });
      notifyPending();
      return 'failed';
    }
    log('notification.sent', { kind: notice.kind });
    return 'sent';
  };

  const accept = (notice: NotificationNotice): NotificationResult => {
    const key = dedupKey(notice);
    if (seen.has(key)) {
      log('notification.duplicate', { kind: notice.kind });
      return { outcome: 'duplicate', pending: pendingApprovals.size };
    }
    if (notice.kind === 'approval-pending') {
      if (settledRuns.has(runKey(notice.projectId, notice.runId))) {
        log('notification.stale', { kind: notice.kind });
        return { outcome: 'stale', pending: pendingApprovals.size };
      }
      seen.add(key);
      const interactionId = notice.interactionId ?? notice.eventKey;
      const target: NotificationTarget = {
        projectId: notice.projectId,
        runId: notice.runId,
        kind: notice.kind,
        interactionId,
      };
      pendingApprovals.set(
        approvalKey(notice.projectId, notice.runId, interactionId),
        target,
      );
      const pending = notifyPending();
      return { outcome: showSystem(notice, target), target, pending };
    }
    seen.add(key);
    settledRuns.add(runKey(notice.projectId, notice.runId));
    removePendingForRun(notice.projectId, notice.runId);
    const pending = notifyPending();
    const target: NotificationTarget = {
      projectId: notice.projectId,
      runId: notice.runId,
      kind: notice.kind,
      ...(notice.terminalSeq !== undefined ? { terminalSeq: notice.terminalSeq } : {}),
    };
    return { outcome: showSystem(notice, target), target, pending };
  };

  return {
    accept,
    markHandled(target) {
      if (target.interactionId) {
        pendingApprovals.delete(
          approvalKey(target.projectId, target.runId, target.interactionId),
        );
      } else {
        removePendingForRun(target.projectId, target.runId);
      }
      return notifyPending();
    },
    pendingCount: () => pendingApprovals.size,
  };
}
