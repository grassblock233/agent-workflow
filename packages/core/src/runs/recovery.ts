import { addPauseReason, terminal, type Values } from '@weave/workflow';
import type { Job } from '@weave/runtime/host';
import type { Summary } from '../public';

export type RecoveryDeps = {
  runs(): Summary[];
  load(id: string): Job;
  /** 本工程是否已取得恢复引用或属于旧版工作区；被占用、路径失效的工程被排除在恢复之外。 */
  allowed(workspaceId: string): boolean;
  /** 该运行是否已经完成过一次恢复；重试只处理尚未恢复的运行。 */
  processed(id: string): boolean;
  markProcessed(id: string): void;
  holdLocks(paths: string[]): void;
  session(id: string): {
    job: Job;
    engine: { wake(run: Job['run'], id: string): unknown };
  };
  persist(job: Job, event: string): void;
  schedule(id: string): void;
  /** 系统暂停原因已解除时由运行服务恢复原根运行。 */
  resume(id: string): void;
  /** 当前暂停原因是否已解除。 */
  pauseResolved(job: Job): boolean;
  /** 为非终态运行保留工程锁引用，直至终态、检查点与镜像写完。 */
  retainRun(id: string, workspaceId: string): void;
};

/**
 * Restore file locks and non-terminal runs while keeping one scheduler state holder.
 * Workspaces that are occupied, moved or have a mismatched manifest are left untouched by the
 * caller (`allowed` returns false), preserving their checkpoints for a later retry.
 */
export function recoverRuns(deps: RecoveryDeps): void {
  const rows = deps.runs();
  for (const row of rows) {
    if (!deps.allowed(row.workspaceId)) continue;
    const job = deps.load(row.id);
    for (const op of Object.values(job.operations))
      if (op.status === 'unknown' && op.kind === 'files')
        deps.holdLocks(op.intent.paths as string[]);
  }
  for (const row of rows) {
    if (terminal(row.status)) continue;
    if (!deps.allowed(row.workspaceId)) continue;
    if (deps.processed(row.id)) continue;
    try {
      const { job, engine } = deps.session(row.id);
      if (
        job.run.status !== 'cancelling' &&
        Object.values(job.operations).some(
          (o) =>
            o.kind === 'shell' &&
            o.intent.background &&
            o.status === 'unknown' &&
            (o.evidence as Values)?.status === 'success',
        )
      ) {
        const run = job.run;
        if (run.status !== 'paused' || run.reason !== 'BACKGROUND_EXIT_UNKNOWN') {
          run.status = 'paused';
          addPauseReason(run, 'BACKGROUND_EXIT_UNKNOWN');
          deps.persist(job, 'run.paused');
        }
      }
      for (const q of Object.values(job.interactions))
        if (q.status === 'Answered') engine.wake(job.run, q.id);
      if (job.run.status === 'paused' && deps.pauseResolved(job)) {
        try {
          deps.resume(row.id);
        } catch {
          // 并发控制已改变状态；下次恢复继续核对。
        }
      }
      if (job.run.status !== 'paused' && job.run.status !== 'waiting') deps.schedule(row.id);
      deps.markProcessed(row.id);
      if (!terminal(job.run.status)) deps.retainRun(row.id, row.workspaceId);
    } catch (e) {
      const job = deps.load(row.id);
      // Keep the last trusted checkpoint intact if this build cannot reopen it.
      if (job.run.failures?.length || job.run.recoveryInputs || (e as Error).message === 'INCOMPATIBLE_CHECKPOINT') {
        deps.retainRun(row.id, row.workspaceId);
        continue;
      }
      job.run.status = 'failed';
      const cause = (e as Error).message;
      job.run.reason = /REVOKED|MISSING_CREDENTIAL|RESOURCE_NOT_FOUND/.test(cause)
        ? cause
        : 'INCOMPATIBLE_CHECKPOINT ' + cause;
      deps.persist(job, 'run.failed');
      deps.markProcessed(row.id);
    }
  }
}
