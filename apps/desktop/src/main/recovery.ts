/**
 * 异常恢复分类与合并提示。纯逻辑，不导入 Electron；主进程据 RecoveryPlan 选择
 * 重试、重载窗口或手动处理工程，并按 scope 合并 Host 意外退出的重复提示。
 */

export type RecoveryFault =
  | {
      kind: 'host-exit';
      /** 进程退出码或 Host 故障码；仅用于日志，不进入提示正文。 */
      code?: number | string | null;
      signal?: string | null;
      /** 正常退出（用户确认停止）不触发恢复提示。 */
      expected?: boolean;
    }
  | { kind: 'renderer-crash'; windowId: string; reason?: string }
  | { kind: 'main-process-lost' }
  | { kind: 'project-busy'; projectId: string; projectName?: string; code?: string }
  | { kind: 'project-moved'; projectId: string; projectName?: string; code?: string };

export type RecoveryCategory =
  | 'host-recovery'
  | 'renderer-reload'
  | 'main-process-restart'
  | 'project-busy'
  | 'project-moved';

export type RecoveryScope = 'merged' | 'window' | 'application' | 'project';

export type RecoveryActionId = 'retry' | 'quit' | 'reload' | 'close' | 'dismiss';

export type RecoveryAction = {
  id: RecoveryActionId;
  label: string;
  primary?: boolean;
};

export type RecoveryPlan = {
  category: RecoveryCategory;
  scope: RecoveryScope;
  title: string;
  message: string;
  detail: string;
  actions: RecoveryAction[];
  /** 默认按钮；取消/关闭按钮同样是安全的默认动作。 */
  defaultAction: RecoveryActionId;
  cancelAction?: RecoveryActionId;
  /** Host 意外退出后先冻结业务写入，确认旧进程退出并重新握手后恢复。 */
  freezeWrites: boolean;
  requiresHostRestart: boolean;
  dedupeKey: string;
  windowId?: string;
  projectId?: string;
  projectName?: string;
};

function projectSubject(projectId: string, name?: string): string {
  return name ? `工程“${name}”` : `工程 ${projectId}`;
}

/** 把单类故障映射为可展示的恢复计划与动作。 */
export function classifyRecovery(fault: RecoveryFault): RecoveryPlan {
  switch (fault.kind) {
    case 'host-exit':
      return {
        category: 'host-recovery',
        scope: 'merged',
        title: '桌面服务已中断',
        message: '本机服务意外退出，所有窗口会保留当前页面',
        detail:
          '所有窗口保留页面与内存草稿，业务写入已冻结。请确认旧进程已经退出后重试：重试会建立新的服务世代，并重新核对工程锁、会话与快照。选择退出则进入统一退出确认。',
        actions: [
          { id: 'retry', label: '重试', primary: true },
          { id: 'quit', label: '退出' },
        ],
        defaultAction: 'retry',
        cancelAction: 'quit',
        freezeWrites: true,
        requiresHostRestart: true,
        dedupeKey: 'host-exit',
      };
    case 'renderer-crash':
      return {
        category: 'renderer-reload',
        scope: 'window',
        title: '页面已停止运行',
        message: '当前窗口的页面进程异常退出',
        detail:
          '仅重新加载这个窗口，Host 与其他窗口继续运行。重新加载会重新关联工程与路由；内存中尚未保存的修改可能丢失，请核对当前内容后再继续。',
        actions: [
          { id: 'reload', label: '重新加载', primary: true },
          { id: 'close', label: '关闭窗口' },
        ],
        defaultAction: 'reload',
        cancelAction: 'close',
        freezeWrites: false,
        requiresHostRestart: false,
        dedupeKey: 'renderer:' + fault.windowId,
        windowId: fault.windowId,
      };
    case 'main-process-lost':
      return {
        category: 'main-process-restart',
        scope: 'application',
        title: '桌面进程已退出',
        message: '主进程失联后 Host 已停止监听并收尾',
        detail:
          '请重新启动织序。新实例会先确认数据目录可用并取得单实例权，再建立新的 Host；不会让两个 Host 并存，也不会自动重放未确认的外部操作。',
        actions: [
          { id: 'retry', label: '重新启动', primary: true },
          { id: 'quit', label: '退出' },
        ],
        defaultAction: 'retry',
        cancelAction: 'quit',
        freezeWrites: true,
        requiresHostRestart: true,
        dedupeKey: 'main-lost',
      };
    case 'project-busy':
      return {
        category: 'project-busy',
        scope: 'project',
        title: '工程正被占用',
        message: `${projectSubject(fault.projectId, fault.projectName)}当前无法写入`,
        detail:
          '该工程保留检查点并暂停调度与恢复写入，其他工程不受影响。请关闭占用它的窗口或进程，然后手动重试；不会自动绕过锁或重放外部操作。',
        actions: [
          { id: 'retry', label: '重试', primary: true },
          { id: 'dismiss', label: '稍后处理' },
        ],
        defaultAction: 'retry',
        cancelAction: 'dismiss',
        freezeWrites: false,
        requiresHostRestart: false,
        dedupeKey: 'project-busy:' + fault.projectId,
        projectId: fault.projectId,
        ...(fault.projectName ? { projectName: fault.projectName } : {}),
      };
    case 'project-moved':
      return {
        category: 'project-moved',
        scope: 'project',
        title: '工程目录已移动或失效',
        message: `${projectSubject(fault.projectId, fault.projectName)}的路径或身份需要核对`,
        detail:
          '请核对工程真实路径与身份后重新打开并手动重试。不会自动改写工程 ID、移动工程目录或恢复写入；其他工程不受影响。',
        actions: [
          { id: 'retry', label: '重试', primary: true },
          { id: 'dismiss', label: '稍后处理' },
        ],
        defaultAction: 'retry',
        cancelAction: 'dismiss',
        freezeWrites: false,
        requiresHostRestart: false,
        dedupeKey: 'project-moved:' + fault.projectId,
        projectId: fault.projectId,
        ...(fault.projectName ? { projectName: fault.projectName } : {}),
      };
  }
}

/** 正常退出导致的 Host 退出不是故障；其余故障按 dedupeKey 合并，顺序保留首次出现。 */
export function mergeRecoveryFaults(faults: readonly RecoveryFault[]): RecoveryPlan[] {
  const seen = new Set<string>();
  const plans: RecoveryPlan[] = [];
  for (const fault of faults) {
    if (fault.kind === 'host-exit' && fault.expected === true) continue;
    const plan = classifyRecovery(fault);
    if (seen.has(plan.dedupeKey)) continue;
    seen.add(plan.dedupeKey);
    plans.push(plan);
  }
  return plans;
}

export type RecoveryCoordinator = {
  /**
   * 上报故障。相同 dedupeKey 的提示仍在展示时返回 undefined，避免多窗口重复弹框；
   * resolve 之后同类故障可再次提示。
   */
  report(fault: RecoveryFault): RecoveryPlan | undefined;
  active(): RecoveryPlan[];
  resolve(plan: RecoveryPlan): void;
  reset(): void;
};

export function createRecoveryCoordinator(): RecoveryCoordinator {
  const open = new Map<string, RecoveryPlan>();
  return {
    report(fault) {
      if (fault.kind === 'host-exit' && fault.expected === true) return undefined;
      const plan = classifyRecovery(fault);
      if (open.has(plan.dedupeKey)) return undefined;
      open.set(plan.dedupeKey, plan);
      return plan;
    },
    active: () => [...open.values()],
    resolve(plan) {
      open.delete(plan.dedupeKey);
    },
    reset() {
      open.clear();
    },
  };
}
