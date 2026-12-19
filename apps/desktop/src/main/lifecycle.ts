/**
 * 退出与恢复共用的界面限制模型与超时常量。
 * 退出准备期间阻止新窗口和新的用户运行；最终停止后禁用自动恢复入口。
 */

export const QUIT_INSPECT_TIMEOUT_MS = 2_000;
export const QUIT_DRAFT_TIMEOUT_MS = 2_000;
export const QUIT_PREPARE_TIMEOUT_MS = 10_000;
export const QUIT_STOP_WAIT_NOTICE_MS = 15_000;

export type LifecyclePhase = 'ready' | 'quitting' | 'stopping' | 'stopped';

export type LifecyclePolicy = {
  allowNewWindows: boolean;
  allowUserRuns: boolean;
  allowAutoRecovery: boolean;
  allowQuitEntry: boolean;
};

export function policyForPhase(phase: LifecyclePhase): LifecyclePolicy {
  switch (phase) {
    case 'ready':
      return {
        allowNewWindows: true,
        allowUserRuns: true,
        allowAutoRecovery: true,
        allowQuitEntry: true,
      };
    case 'quitting':
      return {
        allowNewWindows: false,
        allowUserRuns: false,
        allowAutoRecovery: true,
        allowQuitEntry: true,
      };
    case 'stopping':
      return {
        allowNewWindows: false,
        allowUserRuns: false,
        allowAutoRecovery: false,
        allowQuitEntry: false,
      };
    case 'stopped':
      return {
        allowNewWindows: false,
        allowUserRuns: false,
        allowAutoRecovery: false,
        allowQuitEntry: false,
      };
  }
}

/** 主进程在窗口创建、运行启动与自动恢复入口复用的限制门。 */
export class LifecycleGate {
  private current: LifecyclePhase = 'ready';

  get phase(): LifecyclePhase {
    return this.current;
  }

  set(phase: LifecyclePhase): void {
    if (this.current === 'stopped' && phase !== 'stopped')
      throw Error('LIFECYCLE_STOPPED');
    this.current = phase;
  }

  policy(): LifecyclePolicy {
    return policyForPhase(this.current);
  }

  allowNewWindows(): boolean {
    return this.policy().allowNewWindows;
  }

  allowUserRuns(): boolean {
    return this.policy().allowUserRuns;
  }

  allowAutoRecovery(): boolean {
    return this.policy().allowAutoRecovery;
  }

  allowQuitEntry(): boolean {
    return this.policy().allowQuitEntry;
  }
}

export const LIFECYCLE_COPY = {
  appName: '织序 Weave',
  quit: {
    title: '退出织序',
    draftTitle: '有未保存的工作流修改',
    draftButtons: ['全部保存', '放弃修改', '取消'] as const,
    draftUnknownTitle: '无法确定未保存修改',
    draftUnknownMessage: '无法确认所有窗口的编辑状态',
    draftUnknownButtons: ['取消退出', '仍然退出'] as const,
    saveFailedTitle: '保存失败，已取消退出',
    riskTitle: '确认退出织序',
    riskButtons: ['取消', '退出'] as const,
    inspectUnknownTitle: '无法确定运行状态',
    inspectUnknownMessage: '查询任务状态超时或失败',
    inspectUnknownButtons: ['取消', '仍然退出'] as const,
    newRiskTitle: '退出准备期间出现新的任务',
    newRiskUnknownTitle: '退出准备期间无法确定任务状态',
    newRiskButtons: ['取消', '仍然退出'] as const,
    stopWaitTitle: '正在等待 Host 完成收尾',
    stopWaitMessage: '退出仍在进行中',
    stopWaitButtons: ['继续等待', '强制退出'] as const,
    forceQuitTitle: '确认强制退出',
    forceQuitMessage: 'Host 仍在收尾',
    forceQuitButtons: ['取消', '强制退出'] as const,
    errorTitle: '退出未完成',
    errorButton: '返回',
  },
} as const;
