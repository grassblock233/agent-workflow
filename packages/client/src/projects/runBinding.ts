import type { ProjectRun } from '@weave/contracts';

/** Run statuses whose root run is still unfinished. Mirrors the backend run lifecycle. */
export const RUN_ACTIVE_STATUSES = ['running', 'waiting', 'pausing', 'paused', 'cancelling'] as const;
export const RUN_TERMINAL_STATUSES = ['completed', 'failed', 'blocked', 'cancelled'] as const;

export type RunPhase =
  | 'idle'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'paused'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled';

/** Single canvas mode: edit draft, submitting start inputs, live run, or read-only snapshot. */
export type WorkbenchMode = 'edit' | 'starting' | 'run' | 'snapshot';

export type ResolvedRun =
  | { kind: 'active'; run: ProjectRun }
  | { kind: 'last'; run: ProjectRun }
  | { kind: 'none'; missing?: boolean };

export type WorkflowRunBadge = {
  /** Best matching run for the workflow, if any. */
  runId?: string;
  status?: ProjectRun['status'];
  active: boolean;
  pending: number;
  waiting: boolean;
  failed: boolean;
};

export type ControlOptions = {
  online?: boolean;
  busy?: boolean;
  /** True only for the workflow tab currently shown on the canvas. */
  activeWorkflow?: boolean;
  /** A terminal state never offers cancel, even when `live` is true. */
  live?: boolean;
};

export function isActiveRunStatus(status: string | undefined | null): boolean {
  return !!status && (RUN_ACTIVE_STATUSES as readonly string[]).includes(status);
}

export function isTerminalRunStatus(status: string | undefined | null): boolean {
  return !!status && (RUN_TERMINAL_STATUSES as readonly string[]).includes(status);
}

/**
 * A local in-flight root run. Mirrors may keep a non-terminal status in the project's run list
 * (`live:false`); they are never treated as active and never controlled from this client.
 */
export function isLiveRootRun(run: Pick<ProjectRun, 'status' | 'live'>): boolean {
  return run.live !== false && isActiveRunStatus(run.status);
}

export function runKindOf(run: ProjectRun): 'active' | 'last' {
  return isLiveRootRun(run) ? 'active' : 'last';
}

function recency(run: ProjectRun): number {
  const updated = Date.parse(run.updatedAt);
  const created = Date.parse(run.createdAt);
  return Number.isFinite(updated) ? updated : Number.isFinite(created) ? created : 0;
}

function newest(runs: readonly ProjectRun[]): ProjectRun | undefined {
  let best: ProjectRun | undefined;
  for (const run of runs) {
    if (!best || recency(run) >= recency(best)) best = run;
  }
  return best;
}

/** Resolve an explicit run id (deep link, pending jump, focus request) to its run record. */
export function findRun(runs: readonly ProjectRun[], runId: string | undefined): ResolvedRun {
  if (!runId) return { kind: 'none' };
  const run = runs.find((item) => item.id === runId);
  if (!run) return { kind: 'none', missing: true };
  return { kind: runKindOf(run), run };
}

/**
 * Per-workflow run association.
 *
 * 1. A local active root run for the workflow always wins (new runs switch atomically).
 * 2. Otherwise keep the previously confirmed run when it still exists, so the last round and
 *    its process stay visible after termination and are not replaced by an older record.
 * 3. Otherwise pick the most recent record that belongs to this workflow.
 * A run belonging to another workflow is never selected; there is no project-level fallback.
 */
export function resolveWorkflowRun(
  runs: readonly ProjectRun[],
  workflowId: string,
  current?: { runId: string } | string,
  explicitRunId?: string,
): ResolvedRun {
  if (explicitRunId) {
    const explicit = findRun(runs, explicitRunId);
    if (explicit.kind === 'none') return explicit;
    if (explicit.run.workflowId !== workflowId) return { kind: 'none', missing: true };
    return explicit;
  }
  const own = runs.filter((run) => run.workflowId === workflowId);
  if (!own.length) return { kind: 'none' };
  const active = newest(own.filter((run) => isLiveRootRun(run)));
  if (active) return { kind: 'active', run: active };
  const currentId = typeof current === 'string' ? current : current?.runId;
  const kept = currentId ? own.find((run) => run.id === currentId) : undefined;
  if (kept) return { kind: 'last', run: kept };
  const latest = newest(own);
  return latest ? { kind: 'last', run: latest } : { kind: 'none' };
}

/**
 * Derive the workbench mode. A read-only snapshot replaces everything; an active run (or a
 * pending start) locks the canvas; terminal runs keep the canvas editable with the last round
 * overlaid. A terminal local run is always `edit`, even when the summary still says `live:true`.
 */
export function modeOf(phase: RunPhase, hasRun: boolean, snapshot: boolean): WorkbenchMode {
  if (snapshot) return 'snapshot';
  if (phase === 'starting') return 'starting';
  if (hasRun && isActivePhase(phase)) return 'run';
  return 'edit';
}

export function isActivePhase(phase: RunPhase): boolean {
  return phase === 'running' || phase === 'waiting' || phase === 'paused' || phase === 'cancelling';
}

export function isLocked(mode: WorkbenchMode): boolean {
  return mode !== 'edit';
}

export function runPhase(status: string | undefined, starting = false): RunPhase {
  if (starting) return 'starting';
  switch (status) {
    case 'running':
      return 'running';
    case 'waiting':
      return 'waiting';
    case 'pausing':
    case 'paused':
      return 'paused';
    case 'cancelling':
      return 'cancelling';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'blocked':
      return 'blocked';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'idle';
  }
}

/** Only the active workflow's local active root run can be controlled. */
export function canControlRun(phase: RunPhase, options: ControlOptions = {}): boolean {
  if (options.busy) return false;
  if (options.online === false) return false;
  if (options.activeWorkflow === false) return false;
  if (options.live === false) return false;
  return phase === 'running' || phase === 'waiting' || phase === 'paused';
}

export function canStartRun(mode: WorkbenchMode, options: { busy?: boolean } = {}): boolean {
  return mode === 'edit' && !options.busy;
}

export function cancelLabel(phase: RunPhase): '终止' | '终止中' {
  return phase === 'cancelling' ? '终止中' : '终止';
}

/** Toolbar controls shown for a mode; only edit exposes undo/redo/save, only run exposes cancel. */
export function toolbarControls(mode: WorkbenchMode): {
  edit: boolean;
  start: boolean;
  cancel: boolean;
  snapshot: boolean;
} {
  return {
    edit: mode === 'edit',
    start: mode === 'edit' || mode === 'starting',
    cancel: mode === 'run',
    snapshot: mode === 'snapshot',
  };
}

export function workflowRunBadge(
  runs: readonly ProjectRun[],
  workflowId: string,
  current?: { runId: string } | string,
): WorkflowRunBadge {
  const resolved = resolveWorkflowRun(runs, workflowId, current);
  if (resolved.kind === 'none') return { active: false, pending: 0, waiting: false, failed: false };
  const { run } = resolved;
  return {
    runId: run.id,
    status: run.status,
    active: resolved.kind === 'active',
    pending: Math.max(0, run.pending ?? 0),
    waiting: run.status === 'waiting' || run.status === 'paused' || run.status === 'pausing',
    failed: run.status === 'failed' || run.status === 'blocked',
  };
}

export function workflowRunBadgeText(badge: WorkflowRunBadge): string {
  if (badge.pending > 0) return badge.pending + ' 项待处理';
  if (badge.active) {
    switch (badge.status) {
      case 'waiting':
        return '等待回答';
      case 'paused':
      case 'pausing':
        return '已暂停';
      case 'cancelling':
        return '终止中';
      default:
        return '执行中';
    }
  }
  if (badge.status === 'failed') return '失败';
  if (badge.status === 'blocked') return '阻塞';
  if (badge.status === 'cancelled') return '已终止';
  if (badge.status === 'completed') return '已完成';
  return '';
}

/**
 * Read-only snapshot eligibility for deep links. A run is opened as a snapshot whenever it is
 * not a local active root run; mirrors never get a live subscription even if they say running.
 */
export function snapshotTarget(run: Pick<ProjectRun, 'status' | 'live'>): boolean {
  return !isLiveRootRun(run);
}

/** True when a snapshot is a mirror / ended local run with a recorded non-terminal status. */
export function isRecordedLiveSnapshot(run: Pick<ProjectRun, 'status' | 'live'>): boolean {
  return !isLiveRootRun(run) && isActiveRunStatus(run.status);
}

export type RunLinkResolution =
  | { kind: 'active'; run: ProjectRun; workflowId: string }
  | { kind: 'snapshot'; run: ProjectRun; recordedLive: boolean }
  | { kind: 'missing' };

/**
 * Resolve a `/run/:runId` deep link (history entry, desktop focus, pending jump) without a
 * project-level fallback: an active local root run locates its workflow tab; anything else
 * (ended local run or project mirror) opens the read-only snapshot; an unknown id is missing
 * and the caller returns to the history list with a notice.
 */
export function resolveRunLink(runs: readonly ProjectRun[], runId: string | undefined): RunLinkResolution {
  const resolved = findRun(runs, runId);
  if (resolved.kind === 'none') return { kind: 'missing' };
  if (resolved.kind === 'active')
    return { kind: 'active', run: resolved.run, workflowId: resolved.run.workflowId };
  return { kind: 'snapshot', run: resolved.run, recordedLive: isRecordedLiveSnapshot(resolved.run) };
}
