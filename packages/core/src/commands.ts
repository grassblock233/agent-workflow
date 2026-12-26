import { isDeepStrictEqual } from 'node:util';
import { applyReview } from './runs/review';
import { Conflict, type Versioned } from '@weave/dao';
import { consume, ok, submit, type Finished } from '@weave/tool';
import { addPauseReason, frames, slots, terminal, type Slot, type Values } from '@weave/workflow';
import { inspectGit, verifyTree, type Tree } from '@weave/workflow-modules/task-execution';
import { allSlots, memberShellWaits, canReconcile, evidence, summary, type Job } from '@weave/runtime/host';
import type { Answer, ShellDecision, ShellPolicy, Summary, Workspace } from './public';

export type CommandSession = {
  job: Job;
  rt: {
    current(): Workspace;
    shellPolicy(): { override: ShellPolicy; effective: 'allow' | 'ask' | 'deny' };
  };
  engine: {
    command(run: Job['run'], action: 'pause' | 'resume' | 'cancel'): void;
    wake(run: Job['run'], id: string): void;
  };
};

export type ChangeDeps = {
  change<T>(id: string, fn: (session: CommandSession) => T): T;
};

export function control(
  id: string,
  expected: number,
  action: 'pause' | 'resume' | 'cancel',
  deps: ChangeDeps & { afterCommit(fn: () => void): void; schedule(id: string): void },
  reason?: string,
  validateResume?: (job: Job) => void,
): Summary {
  return deps.change(id, ({ job, engine }) => {
    if (job.version !== expected) throw new Conflict('VERSION_CONFLICT', job.version);
    const run = job.run;
    if (action === 'pause') {
      if (reason === undefined) run.manualHold = true;
      else addPauseReason(run, reason);
    } else if (action === 'resume' && run.status === 'paused') {
      validateResume?.(job);
      delete run.manualHold;
      delete run.pauseReasons;
      delete run.reason;
    }
    engine.command(job.run, action);
    deps.afterCommit(() => deps.schedule(id));
    return summary(job);
  });
}

export function setShellPolicy(
  id: string,
  expected: number,
  mode: ShellPolicy,
  deps: ChangeDeps & { persist(job: Job, event: string): void },
) {
  return deps.change(id, ({ job, rt }) => {
    if (job.version !== expected) throw new Conflict('VERSION_CONFLICT', job.version);
    if (!['ask', 'allow', 'workspace'].includes(mode)) throw Error('INVALID_SHELL_POLICY');
    if (terminal(job.run.status) || job.run.status === 'cancelling') throw Error('RUN_TERMINAL');
    if (mode === 'allow' && rt.current().grants.shell === 'deny') throw Error('SHELL_FORBIDDEN');
    job.shellPolicy = mode;
    deps.persist(job, 'run.updated');
    return { ...summary(job), shell: rt.shellPolicy() };
  });
}

export type AnswerDeps = ChangeDeps & {
  lookupInteraction(id: string): string | undefined;
  persist(job: Job, event: string, slot?: Slot): void;
  afterCommit(fn: () => void): void;
  schedule(id: string): void;
  clean<T>(value: T): T;
};

export function answer(
  id: string,
  expected: number,
  input: Answer,
  draft: boolean,
  decision: ShellDecision | undefined,
  deps: AnswerDeps,
) {
  const runId = deps.lookupInteraction(id);
  if (!runId) throw Error('INTERACTION_NOT_FOUND');
  return deps.change(runId, ({ job, engine, rt }) => {
    const item = job.interactions[id];
    if (item?.kind === 'review_confirmation' && !draft && decision === undefined &&
        item.status === 'Consumed' && expected === item.revision - 2 &&
        isDeepStrictEqual(item.answer, deps.clean(input))) return deps.clean(item);
    if (
      !item ||
      item.status !== 'Pending' ||
      item.revision !== expected ||
      terminal(job.run.status) ||
      job.run.status === 'cancelling'
    )
      throw new Conflict('INTERACTION_CONFLICT', item?.revision);
    const slot = allSlots(job).find((s) => s.id === item.source);
    const frame = [...frames(job.run.root)].find((f) => slots(f).includes(slot!));
    if (
      !slot ||
      !frame ||
      frame.status !== 'running' ||
      (frame.draining && !frame.draining.includes(slot.node)) ||
      ((slot.status !== 'waiting' || !slot.waits?.includes(id)) && !memberShellWaits(job, slot).includes(id))
    )
      throw new Conflict('STALE_INTERACTION');
    let value = item.kind === 'reconciliation' ? deps.clean(input) : input;
    if (item.kind === 'reconciliation') {
      const details = item.details as Values | undefined;
      if (typeof details?.operationId === 'string') {
        const op = job.operations[details.operationId];
        if (!op || op.source !== item.source || op.version !== details.version ||
            id !== op.id + '-' + op.version) throw new Conflict('STALE_INTERACTION');
      }
    }
    if (decision !== undefined) {
      if (
        draft ||
        item.kind !== 'shell_approval' ||
        !['approve', 'reject', 'approve_run'].includes(decision)
      )
        throw Error('INVALID_SHELL_DECISION');
      if (decision !== 'reject' && rt.current().grants.shell === 'deny') throw Error('SHELL_FORBIDDEN');
      const question = item.questions[0];
      const option = question.options.find(
        (o) => o.label === (decision === 'reject' ? '拒绝' : '允许'),
      )!;
      value = { [question.id]: { selected: [option.id] } };
      if (decision === 'approve_run') job.shellPolicy = 'allow';
    } else if (item.kind === 'shell_approval') throw Error('SHELL_DECISION_REQUIRED');
    if (item.kind === 'model_interrupted' && item.questions[1]) {
      const raw = value?.[item.questions[1].id]?.text?.trim();
      const maximum = Number((item.details as Values)?.maxOutput);
      if (raw && (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > maximum))
        throw Error('INVALID_OUTPUT_LIMIT 1-' + maximum);
    }
    const review = item.kind === 'review_confirmation';
    if (review) value = deps.clean(input);
    submit(item, expected, value, draft);
    if (!draft) {
      if (review) {
        const action = applyReview(job, slot, item.details as import('@weave/tool').ReviewDetails, consume(item)[0][0]);
        if (action === 'cancel') engine.command(job.run, 'cancel');
        else engine.wake(job.run, id);
      } else if (item.kind === 'feedback_limit' && consume(item)[0][0] === '终止')
        engine.command(job.run, 'cancel');
      else engine.wake(job.run, id);
    }
    deps.persist(job, draft ? 'interaction.draft' : 'interaction.answered', slot);
    if (!draft) deps.afterCommit(() => deps.schedule(runId));
    return deps.clean(item);
  });
}

export type ReconcileDeps = ChangeDeps & {
  load(id: string): Job;
  sanitize(text: string): string;
  workspace(workspaceId: string): Versioned<Workspace>;
  current(job: Job): Workspace;
  afterCommit(fn: () => void): void;
  clearLocks(paths: string[]): void;
  liveDelete(id: string): void;
  persist(job: Job, event: string): void;
};

export async function prepareReconciliation(
  id: string,
  opId: string,
  expected: number,
  remark: unknown,
  deps: ReconcileDeps,
) {
  const job = deps.load(id);
  const op = job.operations[opId];
  if (!op || op.version !== expected || !canReconcile(job, op)) throw new Conflict('INVALID_STATE');
  if (remark !== undefined && (typeof remark !== 'string' || remark.length > 4096))
    throw Error('INVALID_REMARK');
  const note = typeof remark === 'string' ? deps.sanitize(remark.trim()) : '';
  const ws = deps.workspace(job.workspaceId);
  const current = deps.current(job);
  let proof: Finished | undefined;
  try {
    if (op.kind === 'git') {
      const result = await inspectGit(op.intent, current.path);
      if (result) proof = ok(result);
    } else if (op.kind === 'files' && op.cwd && op.cwd !== current.path) {
      const creation = Object.values(job.operations).find(
        (x) =>
          x.kind === 'git' &&
          x.status === 'confirmed' &&
          x.intent.step === 'create' &&
          (x.intent.tree as Tree)?.path === op.cwd,
      );
      const tree = creation?.intent.tree as Tree | undefined;
      if (tree && tree.repo.root === current.path) {
        await verifyTree(tree);
        proof = evidence(op, { ...current, path: tree.path });
      }
    } else proof = evidence(op, current);
  } catch {
    // Missing or replaced worktrees cannot supply evidence.
  }
  return () =>
    deps.change(id, ({ job, rt }) => {
      const next = structuredClone(job.operations[opId]);
      if (!next || next.version !== expected || !canReconcile(job, next))
        throw new Conflict('INVALID_STATE');
      if (deps.workspace(job.workspaceId).version !== ws.version)
        throw new Conflict('VERSION_CONFLICT');
      rt.current();
      if (!proof && !note) throw Error('INSUFFICIENT_EVIDENCE');
      if (note) (next.remarks ??= []).push(note);
      if (proof) {
        next.status =
          proof.status === 'success'
            ? 'confirmed'
            : proof.code === 'NOT_APPLIED'
              ? 'absent'
              : 'partial';
        next.evidence = proof;
        if (next.kind === 'files' && Array.isArray(next.intent.paths))
          deps.afterCommit(() => deps.clearLocks(next.intent.paths as string[]));
      }
      next.version++;
      job.operations[opId] = next;
      deps.persist(job, 'operation.reconciled');
      if (terminal(job.run.status)) deps.afterCommit(() => deps.liveDelete(id));
      return { ...next, canReconcile: canReconcile(job, next) };
    });
}
