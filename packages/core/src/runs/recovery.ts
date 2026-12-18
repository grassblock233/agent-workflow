import { terminal, type Values } from '@weave/workflow';
import type { Job } from '@weave/runtime/host';
import type { Summary } from '../public';

export type RecoveryDeps = {
  runs(): Summary[];
  load(id: string): Job;
  holdLocks(paths: string[]): void;
  recoverDocuments(): void;
  session(id: string): {
    job: Job;
    engine: { wake(run: Job['run'], id: string): unknown };
  };
  persist(job: Job, event: string): void;
  liveDelete(id: string): void;
  schedule(id: string): void;
};

/** Restore file locks, documents and non-terminal runs while keeping one scheduler state holder. */
export function recoverRuns(deps: RecoveryDeps): void {
  const rows = deps.runs();
  for (const { id } of rows) {
    const job = deps.load(id);
    for (const op of Object.values(job.operations))
      if (op.status === 'unknown' && op.kind === 'files')
        deps.holdLocks(op.intent.paths as string[]);
  }
  deps.recoverDocuments();
  for (const row of rows) {
    if (terminal(row.status)) continue;
    try {
      const { job, engine } = deps.session(row.id);
      if (
        Object.values(job.operations).some(
          (o) =>
            o.kind === 'shell' &&
            o.intent.background &&
            o.status === 'unknown' &&
            (o.evidence as Values)?.status === 'success',
        )
      ) {
        job.run.status = 'failed';
        job.run.reason = 'BACKGROUND_EXIT_UNKNOWN';
        deps.persist(job, 'run.failed');
        deps.liveDelete(row.id);
        continue;
      }
      for (const q of Object.values(job.interactions))
        if (q.status === 'Answered') engine.wake(job.run, q.id);
      if (job.run.status !== 'paused' && job.run.status !== 'waiting') deps.schedule(row.id);
    } catch (e) {
      const job = deps.load(row.id);
      job.run.status = 'failed';
      const cause = (e as Error).message;
      job.run.reason = /REVOKED|MISSING_CREDENTIAL|RESOURCE_NOT_FOUND/.test(cause)
        ? cause
        : 'INCOMPATIBLE_CHECKPOINT ' + cause;
      deps.persist(job, 'run.failed');
    }
  }
}
