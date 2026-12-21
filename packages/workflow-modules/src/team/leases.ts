import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { choose } from '@weave/tool';
import type { Execution, Outcome } from '@weave/workflow';
import {
  ancestor,
  changes,
  collect,
  createTree,
  git,
  journal,
  merge,
  repository,
  treeFor,
  verifyTree,
} from '../task-execution/git';
import { waiting } from '../shared';
import type { ExecutionBoard, Lease, TeamRuntime } from './plan';
import { settle, type Assignment, type Team } from './board';

export async function baseline(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
): Promise<Outcome | undefined> {
  if (b.base) return;
  const original = rt.job.repository;
  for (;;) {
    const info = await repository(rt.workspace());
    if (!original || !info.base || original.root !== info.base.root || info.base.common !== original.common)
      throw Error('GIT_STATE_CHANGED');
    const branch = await git(info.root, 'symbolic-ref', '-q', 'HEAD').catch(() => null);
    const state = ctx.slot.state;
    const prior = state.baseline as
      { sha: string; branch: string | null; prompt: ReturnType<typeof choose> } | undefined;
    if (!prior && !info.status && original.sha === info.base.sha && branch === original.branch) {
      b.base = info.base;
      break;
    }
    const id = ctx.slot.id + '-base-' + (state.attempt ?? 0);
    const nested = !prior && !(await git(info.root, 'ls-tree', '--name-only', info.base.sha))
      ? readdirSync(info.root, { withFileTypes: true }).filter((entry) =>
          entry.isDirectory() && !['.git', '.weave'].includes(entry.name) &&
          existsSync(join(info.root, entry.name, '.git'))).map((entry) => entry.name)
      : [];
    const prompt =
      prior?.prompt ??
      choose(
        'baseline',
        nested.length
          ? '当前 HEAD 为空，工作树不包含子仓库 ' + nested.join('、') +
            '。如要修改其中的代码，请取消并直接打开对应子仓库。'
          : '工作区或起点有变化，确认执行起点',
        ['仅使用已提交的 HEAD', '自行提交后重新检查', '取消'],
        { original: original.sha, branch, sha: info.base.sha, status: info.status },
      );
    state.baseline ??= { sha: info.base.sha, branch, prompt };
    const reply = rt.result(ctx.slot, id, prompt)?.[0][0];
    if (!reply) return waiting(id, 'baseline');
    if (reply === '取消') return { status: 'cancelled' };
    delete state.baseline;
    state.attempt = Number(state.attempt ?? 0) + 1;
    if (reply === '仅使用已提交的 HEAD' && prior?.sha === info.base.sha && prior.branch === branch) {
      b.base = info.base;
      break;
    }
  }
  ctx.save('team.baseline');
}
export async function acquire(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard, team: Team, a: Assignment) {
  const task = team.tasks.find((t) => t.assignment === a.id)!;
  const plan = b.plans.at(-1)!;
  let lease = b.leases.find(
    (l) => l.id === task.tree && (l.team === team.id || (!l.team && l.tree.version === team.version)),
  );
  const mutate = journal(rt, ctx);
  if (!lease) {
    const tree = treeFor(b.base!, ctx.run.id, plan.id, team.version, task.tree, rt.worktrees);
    lease = { tree, id: task.tree, team: team.id, generation: 0 };
    b.leases.push(lease);
  }
  const t = lease.tree;
  if (lease.writer) {
    if (lease.writer !== a.id) throw Error('WORKTREE_LEASE_CHANGED');
    const commit = rt.operation(ctx.slot.id + '-' + t.version + '-' + a.id + '-commit');
    if (!commit) await verifyTree(t, t.head);
    // A checkpoint may fall between Git commit and the assignment receipt.
    // Only finish() may reconcile that operation before another writer is admitted.
    return lease;
  }
  if (lease.reason) throw Error('WORKTREE_QUARANTINED');
  await createTree(t, mutate);
  const inputs = task.depends
    .slice()
    .sort()
    .map((id) => team.tasks.find((t) => t.id === id)!.sha!);
  if (plan.reuse) inputs.unshift(plan.reuse);
  if (
    !rt.canClean(t.path) &&
    !inputs.some(
      (sha) =>
        rt.operation(ctx.slot.id + '-' + t.version + '-' + t.task + '-merge-' + sha)?.status === 'unknown',
    )
  )
    throw Error('EFFECT_UNKNOWN');
  if (await merge(t, inputs, mutate)) throw Error('DEPENDENCY_CONFLICT');
  await verifyTree(t, t.head);
  for (const sha of inputs) if (!(await ancestor(t.repo, sha, t.head))) throw Error('DEPENDENCY_PENDING');
  if ((await changes(t.path)).length || !rt.canClean(t.path)) throw Error('DIRTY_WORKTREE');
  lease.writer = a.id;
  lease.generation++;
  ctx.save('worktree.assigned');
  return lease;
}
export function writable(lease: Lease, a: Assignment, generation: number) {
  return lease.writer === a.id && lease.generation === generation && !lease.reason && a.ended === undefined;
}
export async function finish(rt: TeamRuntime, ctx: Execution, lease: Lease, a: Assignment, files: string[]) {
  if (lease.writer !== a.id) throw Error('WORKTREE_LEASE_CHANGED');
  const t = lease.tree;
  const key = { ...t, task: a.id };
  const mutation = journal(rt, ctx);
  const op = rt.operation(ctx.slot.id + '-' + t.version + '-' + a.id + '-commit');
  if (!rt.canClean(t.path) && !op) throw Error('EFFECT_UNKNOWN');
  const proof = await collect(key, mutation, files);
  await verifyTree(t, key.head);
  if (!rt.canClean(t.path) || (await changes(t.path)).length) throw Error('DIRTY_WORKTREE');
  t.head = key.head;
  delete lease.writer;
  return { sha: t.head, unchanged: proof.noChange === true };
}

/**
 * 停止旧工作调用并核对现场，再撤销写入权。现场有未提交文件或未知操作时保留隔离并禁止交接。
 * 调用方只能在确认成功后再变更任务归属。
 */
export async function quiesceAssignment(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
  a: Assignment,
  reason: string,
): Promise<{ ok: boolean; code?: string; task?: string }> {
  const m = t.members.find((member) => member.id === a.member);
  if (m) await rt.stopCall(m.instance, b.slot).catch(() => undefined);
  const lease = b.leases.find((l) => l.writer === a.id);
  let clean = true;
  if (lease) {
    clean =
      rt.canClean(lease.tree.path) &&
      (await changes(lease.tree.path)).length === 0 &&
      (await git(lease.tree.path, 'status', '--porcelain=v1', '--untracked-files=all')
        .then((text) => !text.trim())
        .catch(() => false));
    delete lease.writer;
    if (!clean) lease.reason = '改派或释放前现场待核对';
  }
  if (!clean) {
    settle(t, a, '现场待核对', { blocked: '现场待核对' });
    return { ok: false, code: 'EFFECT_UNKNOWN', ...(a.task ? { task: a.task } : {}) };
  }
  settle(t, a, reason, { released: reason });
  return { ok: true };
}

export async function quiesceTeam(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
  reason: string,
): Promise<{ ok: boolean; code?: string; task?: string }> {
  let first: { ok: boolean; code?: string; task?: string } | undefined;
  for (const a of t.assignments) {
    if (a.ended !== undefined) continue;
    const result = await quiesceAssignment(rt, ctx, b, t, a, reason);
    // Stop and verify every open assignment; a dirty site must not leave other calls running.
    if (!result.ok && !first) first = result;
  }
  return first ?? { ok: true };
}

// Closing membership revokes future calls. It does not prove that an in-flight write succeeded.
export function endBoard(board: ExecutionBoard, status: string, reason?: string) {
  const cause =
    status === 'completed'
      ? '运行结束，保留未回收的工作树'
      : status === 'cancelled'
        ? '运行已取消'
        : '运行中止' + (reason ? ' · ' + reason : '');
  for (const row of board.gitActivities ?? []) {
    if (row.status !== 'running' && row.status !== 'conflict') continue;
    row.status = 'failed';
    row.reason = cause;
  }
  for (const team of board.teams) {
    if (team.status === 'closed') continue;
    team.status = 'closed';
    for (const member of team.members) member.status = 'released';
    for (const assignment of team.assignments) {
      if (assignment.ended !== undefined) continue;
      assignment.blocked = cause;
      assignment.ended = Date.now();
    }
  }
  for (const lease of board.leases) {
    if (lease.tree.removed) continue;
    lease.reason ??= lease.writer ? cause + '，分派 ' + lease.writer + ' 的写入需核对' : cause;
    delete lease.writer;
  }
}
