import { reviewPrompt } from './review';
import { endBoard } from '@weave/workflow-modules';
import type { Event, Write } from '@weave/dao';
import { invalidate } from '@weave/tool';
import { terminal, type Slot } from '@weave/workflow';
import { allSlots, summary, type Job } from '@weave/runtime/host';
import type { Summary } from '../public';

export type PersistenceDeps = {
  isBroken(job: Job): boolean;
  promptFeedback(runId: string, slot: Slot): void;
  clean<T>(value: T): T;
  transaction<T>(fn: () => T): T;
  save(write: Write<Job>): { version: number; event: Event };
  afterCommit(fn: () => void): void;
  publish(event: Event): void;
  log(event: string, fields: Record<string, string | number>): void;
  writeMirror(job: Job, summary: Summary): void;
};

/** Commit one checkpoint snapshot and schedule its post-commit notifications and mirror write. */
export function persistCheckpoint(
  job: Job,
  event: string,
  slot: Slot | undefined,
  deps: PersistenceDeps,
): void {
  if (deps.isBroken(job)) throw Error('CHECKPOINT_FAILED');
  const { run } = job;
  if (slot?.reason === 'review_confirmation' && slot.status === 'waiting' && !job.interactions[slot.waits![0]]) {
    const item = reviewPrompt(job, slot);
    job.interactions[item.id] = deps.clean(item);
  }
  if (slot?.reason === 'feedback_limit' && slot.status === 'waiting' && !job.interactions[slot.id])
    deps.promptFeedback(run.id, slot);
  if (terminal(run.status)) {
    for (const board of job.boards ?? []) endBoard(board, run.status, run.reason);
    for (const item of Object.values(job.interactions)) invalidate(item, run.status === 'cancelled');
  }
  const before = job.version;
  const updatedAt = new Date().toISOString();
  const next = { ...job, version: before + 1, seq: job.seq + 1, updatedAt };
  const ready = terminal(run.status)
    ? []
    : allSlots(job)
        .filter((s) => s.status === 'pending' || s.status === 'running')
        .map((s) => s.id + '/' + s.revision);
  if (['running', 'pausing', 'cancelling'].includes(run.status)) ready.push('root');
  for (const item of Object.values(job.interactions)) if (item.status === 'Answered') ready.push(item.id);
  const links: [string, string][] = [
    ...Object.keys(job.interactions).map((id) => ['interaction', id] as [string, string]),
    ...Object.keys(job.operations).map((id) => ['operation', id] as [string, string]),
  ];
  const savedSummary = deps.clean(summary(next));
  const result = deps.transaction(() => {
    return deps.save({
      id: run.id,
      expectedVersion: before,
      status: run.status,
      summary: savedSummary,
      snapshot: next,
      links,
      ready,
      type: event,
      payload: { nodeInvocationId: slot?.id, version: next.version, status: run.status },
    });
  });
  job.version = result.version;
  job.seq = result.event.seq;
  job.updatedAt = updatedAt;
  deps.afterCommit(() => {
    deps.publish(result.event);
    deps.log(event, { run: run.id, seq: job.seq, status: run.status });
    // One answer can commit node.ready and interaction.answered together.
    deps.writeMirror(next, savedSummary);
  });
}
