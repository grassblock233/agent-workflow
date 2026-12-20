import { emptyRepository } from '../fixtures/git';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultGrants } from '@weave/core';
import type { Graph } from '@weave/core/public';
import { environment } from '../fixtures/business';
import { answer, call } from '../fixtures/model';

const graph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: [{ id: 'task', label: '任务', default: '去掉标题首尾空格' }] } },
    {
      id: 'a',
      type: 'agent',
      config: { mode:'normal',inputs:[{id:'task',label:'任务'}],
        definition: { name: '退出摘要验证', systemPrompt: '测试', tools: ['shell', 'ask_user'] },
      },
    },
    { id: 'out', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
  ],
  edges: [
    { id: 'e24', kind: 'data', from: ['in', 'task'], to: ['a', 'task'] },
    { id: 'e25', kind: 'data', from: ['a', 'text'], to: ['out', 'text'] },
  ],
};

test('退出摘要按非终态根运行统计，暂停、待审批、待办与后台进程与总数重叠', async (t) => {
  const { s, root, workspaceId } = environment(t, [
    answer('', call('shell', { command: 'echo wait-for-approval' })),
    answer(
      '',
      call('shell', { command: process.platform === 'win32' ? 'Start-Sleep 60' : 'sleep 60', background: true }),
      call('ask_user', { questions: [{ type: 'text', question: '继续？' }] }),
    ),
  ]);
  t.after(() => s.close().catch(() => undefined));
  const secondPath = join(root, '第二工程');
  mkdirSync(secondPath, { recursive: true });
  emptyRepository(secondPath);
  const second = s.library.publish('workspaces', {
    name: '第二工程',
    path: secondPath,
    grants: { ...defaultGrants, shell: 'allow' },
  });
  const flow = s.library.publish('workflows', { name: '退出摘要验证', graph });

  // 运行 A：等待 Shell 审批后暂停；暂停与待审批同时存在，属于同一根运行。
  const first = await s.start({ workspaceId, workflowId: flow.id });
  await s.idle();
  const waiting = s.snapshot(first.runId);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.interactions.find((item) => item.status === 'Pending')?.kind, 'shell_approval');
  s.control(first.runId, waiting.version, 'pause');
  await s.idle();
  const paused = s.snapshot(first.runId);
  assert.equal(paused.status, 'paused');

  // 运行 B：后台 Shell 未确认，另有待回答的普通问题。
  const secondRun = await s.start({
    workspaceId: second.id,
    workflowId: flow.id,
  });
  await s.idle();
  const background = s.snapshot(secondRun.runId);
  assert.equal(background.status, 'waiting');

  const summary = s.quitSummary();
  assert.equal(summary.activeRuns, 2);
  assert.equal(summary.pausedRuns, 1);
  assert.equal(summary.pendingApprovals, 1);
  assert.equal(summary.pendingInteractions, 2);
  assert.equal(summary.backgroundProcesses, 1);
  assert.equal(summary.projects.length, 2);
  assert.deepEqual(
    summary.projects.map((project) => project.name).sort(),
    ['测试', '第二工程'],
  );
  assert.equal(summary.runs.length, 2);
  const runA = summary.runs.find((run) => run.runId === first.runId);
  const runB = summary.runs.find((run) => run.runId === secondRun.runId);
  assert.equal(runA?.status, 'paused');
  assert.equal(runA?.pendingApprovals, 1);
  assert.equal(runA?.pendingInteractions, 1);
  assert.equal(runA?.backgroundProcesses, 0);
  assert.equal(runB?.status, 'waiting');
  assert.equal(runB?.pendingApprovals, 0);
  assert.equal(runB?.pendingInteractions, 1);
  assert.equal(runB?.backgroundProcesses, 1);
  // 分类与总数可重叠，不能把子项相加当作运行总数。
  assert.ok(
    summary.pausedRuns + summary.pendingApprovals + summary.backgroundProcesses >
      summary.activeRuns,
  );
  assert.ok(summary.pendingApprovals <= summary.pendingInteractions);
  assert.ok(summary.pausedRuns <= summary.activeRuns);
  assert.ok(Number.isSafeInteger(summary.revision));

  // 已终态运行不进入摘要。
  const revisionBefore = summary.revision;
  const completed = s.snapshot(secondRun.runId);
  s.control(secondRun.runId, completed.version, 'cancel');
  await s.idle();
  const afterCancel = s.quitSummary();
  assert.equal(afterCancel.activeRuns, 1);
  assert.equal(afterCancel.runs.some((run) => run.runId === secondRun.runId), false);
  assert.ok(afterCancel.revision > revisionBefore);
});
