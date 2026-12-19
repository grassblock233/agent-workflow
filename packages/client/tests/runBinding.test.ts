import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectRun } from '@weave/contracts';
import {
  canControlRun,
  canStartRun,
  cancelLabel,
  findRun,
  isLocked,
  isActiveRunStatus,
  isRecordedLiveSnapshot,
  isTerminalRunStatus,
  modeOf,
  resolveRunLink,
  resolveWorkflowRun,
  runKindOf,
  runPhase,
  snapshotTarget,
  toolbarControls,
  workflowRunBadge,
  workflowRunBadgeText,
} from '../src/projects/runBinding';

const run = (over: Partial<ProjectRun> & { id: string; workflowId: string }): ProjectRun => ({
  version: 1,
  lastEventSeq: 1,
  status: 'completed',
  title: over.id,
  workspaceId: 'project-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
  pending: 0,
  live: true,
  ...over,
});

test('状态分组：未结束状态与终态', () => {
  for (const status of ['running', 'waiting', 'pausing', 'paused', 'cancelling'])
    assert.equal(isActiveRunStatus(status), true, status);
  for (const status of ['completed', 'failed', 'blocked', 'cancelled'])
    assert.equal(isTerminalRunStatus(status), true, status);
  assert.equal(isActiveRunStatus('completed'), false);
  assert.equal(isTerminalRunStatus('waiting'), false);
  // A mirror keeps a recorded running status but is never an active local root run.
  assert.equal(runKindOf(run({ id: 'mirror', workflowId: 'wf', status: 'running', live: false })), 'last');
  assert.equal(runKindOf(run({ id: 'local', workflowId: 'wf', status: 'running' })), 'active');
  // A terminal local run is still `live:true` from the server; it is not active.
  assert.equal(runKindOf(run({ id: 'done', workflowId: 'wf', status: 'completed', live: true })), 'last');
});

test('每个工作流独立绑定：活动运行优先，终态后保留上一轮，不回退到其他工作流', () => {
  const runs: ProjectRun[] = [
    run({ id: 'a-active', workflowId: 'A', status: 'running', updatedAt: '2026-12-18T00:00:01.000Z' }),
    run({ id: 'a-old', workflowId: 'A', status: 'completed', updatedAt: '2026-12-18T00:00:09.000Z' }),
    run({ id: 'b-active', workflowId: 'B', status: 'waiting', updatedAt: '2026-12-18T00:00:05.000Z' }),
    run({ id: 'b-done', workflowId: 'B', status: 'completed', updatedAt: '2026-12-18T00:00:06.000Z' }),
  ];
  const a = resolveWorkflowRun(runs, 'A');
  assert.equal(a.kind, 'active');
  assert.equal(a.kind === 'active' && a.run.id, 'a-active');
  // B's active run wins over its newer completed record.
  const b = resolveWorkflowRun(runs, 'B');
  assert.equal(b.kind === 'active' && b.run.id, 'b-active');
  // With no active run, a current terminal record is kept even if a newer terminal record
  // shows up for the same workflow.
  const terminalRuns: ProjectRun[] = [
    run({ id: 'a-old', workflowId: 'A', updatedAt: '2026-12-18T00:00:01.000Z' }),
    run({ id: 'a-new', workflowId: 'A', updatedAt: '2026-12-18T00:00:09.000Z' }),
  ];
  const kept = resolveWorkflowRun(terminalRuns, 'A', { runId: 'a-old' });
  assert.equal(kept.kind === 'last' && kept.run.id, 'a-old');
  // An active run still wins over a retained terminal record.
  assert.equal(resolveWorkflowRun(runs, 'A', { runId: 'a-old' }).kind, 'active');
  // Without a current binding the most recent record of that workflow is selected.
  const latest = resolveWorkflowRun(
    [run({ id: 'x1', workflowId: 'X', updatedAt: '2026-12-18T00:00:01.000Z' }), run({ id: 'x2', workflowId: 'X', updatedAt: '2026-12-18T00:00:02.000Z' })],
    'X',
  );
  assert.equal(latest.kind === 'last' && latest.run.id, 'x2');
  // A workflow with no runs never falls back to another workflow's latest record.
  assert.deepEqual(resolveWorkflowRun(runs, 'C'), { kind: 'none' });
  // An explicit deep link resolves only when the run belongs to that workflow.
  assert.equal(resolveWorkflowRun(runs, 'A', undefined, 'a-old').kind, 'last');
  assert.equal(resolveWorkflowRun(runs, 'A', undefined, 'b-done').kind, 'none');
  assert.equal(resolveWorkflowRun(runs, 'A', undefined, 'missing').kind, 'none');
  const missingRun = findRun(runs, 'missing');
  assert.equal(missingRun.kind, 'none');
  assert.equal(missingRun.kind === 'none' && missingRun.missing, true);
  assert.equal(findRun(runs, undefined).kind, 'none');
});

test('工作流标签角标：待处理数、执行中、等待、失败与结束状态', () => {
  const runs: ProjectRun[] = [
    run({ id: 'r1', workflowId: 'A', status: 'waiting', pending: 2 }),
    run({ id: 'r2', workflowId: 'B', status: 'failed' }),
    run({ id: 'r3', workflowId: 'C', status: 'completed' }),
  ];
  const a = workflowRunBadge(runs, 'A');
  assert.deepEqual(a, {
    runId: 'r1',
    status: 'waiting',
    active: true,
    pending: 2,
    waiting: true,
    failed: false,
  });
  assert.equal(workflowRunBadgeText(a), '2 项待处理');
  assert.equal(workflowRunBadgeText(workflowRunBadge(runs, 'B')), '失败');
  assert.equal(workflowRunBadgeText(workflowRunBadge(runs, 'C')), '已完成');
  assert.deepEqual(workflowRunBadge(runs, 'D'), { active: false, pending: 0, waiting: false, failed: false });
  assert.equal(workflowRunBadgeText(workflowRunBadge(runs, 'D')), '');
});

test('模式推导与锁定：snapshot > starting > active run > edit', () => {
  assert.equal(runPhase(undefined), 'idle');
  assert.equal(runPhase('running'), 'running');
  assert.equal(runPhase('pausing'), 'paused');
  assert.equal(runPhase('completed'), 'completed');
  assert.equal(runPhase('completed', true), 'starting');

  assert.equal(modeOf('idle', false, false), 'edit');
  assert.equal(modeOf('starting', false, false), 'starting');
  for (const phase of ['running', 'waiting', 'paused', 'cancelling'] as const)
    assert.equal(modeOf(phase, true, false), 'run', phase);
  for (const phase of ['completed', 'failed', 'blocked', 'cancelled'] as const)
    assert.equal(modeOf(phase, true, false), 'edit', phase);
  // A snapshot replaces everything, including an active run of the same workflow.
  assert.equal(modeOf('running', true, true), 'snapshot');
  assert.equal(modeOf('starting', false, true), 'snapshot');

  assert.equal(isLocked('edit'), false);
  assert.equal(isLocked('starting'), true);
  assert.equal(isLocked('run'), true);
  assert.equal(isLocked('snapshot'), true);
});

test('运行控制：只允许当前工作流的本机活动根运行；终止中禁用', () => {
  const healthy = { online: true, busy: false, activeWorkflow: true, live: true };
  assert.equal(canControlRun('running', healthy), true);
  assert.equal(canControlRun('waiting', healthy), true);
  assert.equal(canControlRun('paused', healthy), true);
  assert.equal(canControlRun('cancelling', healthy), false);
  assert.equal(canControlRun('cancelling', { ...healthy, busy: true }), false);
  assert.equal(canControlRun('completed', healthy), false);
  assert.equal(canControlRun('running', { ...healthy, online: false }), false);
  assert.equal(canControlRun('running', { ...healthy, activeWorkflow: false }), false);
  assert.equal(canControlRun('running', { ...healthy, live: false }), false);
  assert.equal(canControlRun('running', { ...healthy, busy: true }), false);
  assert.equal(cancelLabel('running'), '终止');
  assert.equal(cancelLabel('waiting'), '终止');
  assert.equal(cancelLabel('cancelling'), '终止中');
  // Toolbar sets: edit has undo/redo/save + run; run only terminate; snapshot neither.
  assert.deepEqual(toolbarControls('edit'), { edit: true, start: true, cancel: false, snapshot: false });
  assert.deepEqual(toolbarControls('starting'), { edit: false, start: true, cancel: false, snapshot: false });
  assert.deepEqual(toolbarControls('run'), { edit: false, start: false, cancel: true, snapshot: false });
  assert.deepEqual(toolbarControls('snapshot'), { edit: false, start: false, cancel: false, snapshot: true });
  assert.equal(canStartRun('edit'), true);
  assert.equal(canStartRun('edit', { busy: true }), false);
  assert.equal(canStartRun('starting'), false);
  assert.equal(canStartRun('run'), false);
  assert.equal(canStartRun('snapshot'), false);
});

test('只读快照判定：ended 本地与 mirror 均只读，记录中的活动状态标明为记录时状态', () => {
  assert.equal(snapshotTarget(run({ id: 'done', workflowId: 'A', status: 'completed' })), true);
  assert.equal(snapshotTarget(run({ id: 'mirror', workflowId: 'A', status: 'running', live: false })), true);
  assert.equal(snapshotTarget(run({ id: 'active', workflowId: 'A', status: 'running' })), false);
  assert.equal(isRecordedLiveSnapshot(run({ id: 'mirror', workflowId: 'A', status: 'running', live: false })), true);
  assert.equal(isRecordedLiveSnapshot(run({ id: 'done', workflowId: 'A', status: 'completed' })), false);
  assert.equal(isRecordedLiveSnapshot(run({ id: 'active', workflowId: 'A', status: 'running' })), false);
});

test('运行深链接解析：活动运行定位工作流标签，已结束/镜像进入只读快照，未知记录返回缺失', () => {
  const runs: ProjectRun[] = [
    run({ id: 'active', workflowId: 'A', status: 'running' }),
    run({ id: 'ended', workflowId: 'A', status: 'completed' }),
    run({ id: 'mirror', workflowId: 'B', status: 'running', live: false }),
  ];
  const active = resolveRunLink(runs, 'active');
  assert.equal(active.kind, 'active');
  assert.equal(active.kind === 'active' && active.workflowId, 'A');
  const ended = resolveRunLink(runs, 'ended');
  assert.equal(ended.kind, 'snapshot');
  assert.equal(ended.kind === 'snapshot' && ended.recordedLive, false);
  const mirror = resolveRunLink(runs, 'mirror');
  assert.equal(mirror.kind, 'snapshot');
  assert.equal(mirror.kind === 'snapshot' && mirror.recordedLive, true);
  assert.deepEqual(resolveRunLink(runs, 'missing'), { kind: 'missing' });
  assert.deepEqual(resolveRunLink(runs, undefined), { kind: 'missing' });
});
