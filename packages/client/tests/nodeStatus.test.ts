import assert from 'node:assert/strict';
import test from 'node:test';
import type { Interaction, Node, PublicFrame, PublicSlot, Snapshot } from '@weave/contracts';
import type { RunSnapshot } from '../src/run/types';
import {
  describeNodeStatus,
  isWaitingOverlay,
  lastRunStatuses,
  nodeStatuses,
  nodesWithoutLastRound,
} from '../src/workflow/nodeStatus';

const node = (id: string, type: Node['type'] = 'agent', label?: string, config: Record<string, unknown> = {}): Node => ({
  id,
  type,
  ...(label ? { label } : {}),
  config,
});

const slot = (
  id: string,
  nodeId: string,
  status: PublicSlot['status'],
  extra: Partial<PublicSlot> = {},
): PublicSlot => ({ id, node: nodeId, status, round: 1, ...extra });

const frame = (
  id: string,
  graph: PublicFrame['graph'],
  slots: PublicSlot[] = [],
  extra: Partial<PublicFrame> = {},
): PublicFrame => ({ id, status: 'running', graph, slots, history: [], ...extra });

const interaction = (id: string, source: string, kind = 'business', questions = 1): Interaction => ({
  id,
  source,
  kind,
  title: id,
  revision: 1,
  status: 'Pending',
  questions:
    questions > 0
      ? [
          {
            id: 'q-' + id,
            type: 'text',
            question: '问题',
            required: true,
            options: [],
          },
        ]
      : [],
});

const snapshot = (graph: PublicFrame, interactions: Interaction[] = []): RunSnapshot => ({
  id: 'run-1',
  version: 2,
  lastEventSeq: 2,
  status: 'waiting',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: interactions.length,
  usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
  discussion: [],
  specifications: [],
  workflow: { name: '流程', graph: graph.graph },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph,
  interactions,
  operations: [],
  actions: [],
  artifacts: [],
  live: true,
} as Snapshot & { live: boolean });

test('节点状态映射：未记录节点不显示，槽位状态带轮次与原因', () => {
  const root = frame('root', { nodes: [node('a'), node('b'), node('c')], edges: [] }, [
    slot('s-a', 'a', 'completed', { round: 2, reason: 'ok' }),
    slot('s-b', 'b', 'failed', { reason: 'BOOM' }),
  ]);
  root.slots.push(slot('s-c', 'c', 'superseded'));
  const overlays = nodeStatuses(root);
  assert.equal(overlays.get('a')?.status, 'completed');
  assert.equal(overlays.get('a')?.round, 2);
  assert.equal(overlays.get('b')?.status, 'failed');
  assert.equal(overlays.get('b')?.reason, 'BOOM');
  assert.equal(overlays.get('c')?.status, 'superseded');
  // A node with no current-round slot gets no badge / no fake queue.
  const withMissing = frame('root', { nodes: [node('a'), node('queued')], edges: [] }, [
    slot('s-a', 'a', 'completed'),
  ]);
  assert.equal(nodeStatuses(withMissing).has('queued'), false);
  // History slots are not overlaid onto current nodes.
  const withHistory = frame('root', { nodes: [node('a')], edges: [] }, [], {
    history: [slot('s-old', 'a', 'superseded')],
  });
  assert.equal(nodeStatuses(withHistory).has('a'), false);
});

test('等待提示：业务提问标注等待回答，审批标注等待审批，父节点保留子图等待入口', () => {
  const child = frame('child', { nodes: [node('inner')], edges: [] }, [slot('s-inner', 'inner', 'waiting')]);
  const root = frame('root', { nodes: [node('host'), node('work')], edges: [] }, [
    { ...slot('s-host', 'host', 'expanded'), child },
    slot('s-work', 'work', 'waiting'),
  ]);
  const question = nodeStatuses(root, [interaction('q1', 's-inner', 'business')]);
  assert.equal(question.get('inner')?.waiting, 'question');
  assert.equal(question.get('inner')?.status, 'waiting');
  // The parent keeps its subgraph entry and a waiting hint for the waiting child.
  assert.equal(question.get('host')?.childWaiting, true);
  assert.equal(question.get('host')?.waiting, 'other');
  assert.equal(isWaitingOverlay(question.get('host')), true);

  const approval = nodeStatuses(root, [interaction('q2', 's-work', 'shell_approval', 0)]);
  assert.equal(approval.get('work')?.waiting, 'approval');
  // A non-question business interaction without questions is not a question; it stays pending other.
  const emptyQuestion = nodeStatuses(root, [interaction('q3', 's-work', 'business', 0)]);
  assert.equal(emptyQuestion.get('work')?.waiting, 'other');
  // Pending interactions on removed slots do not mark anything.
  const idle = frame('root', { nodes: [node('work')], edges: [] }, [
    slot('s-work', 'work', 'completed'),
  ]);
  const gone = nodeStatuses(idle, [interaction('q4', 's-gone', 'business')]);
  assert.equal(gone.get('work')?.waiting, undefined);
});

test('上一轮状态投影：改名/移动保留关联，内容变化提示来自上次运行，新/替换节点不继承', () => {
  const runtimeRoot = frame(
    'root',
    {
      nodes: [
        node('keep', 'agent', '旧名称', { prompt: 'old' }),
        node('renamed', 'agent', '旧名称', { prompt: 'same' }),
        node('moved', 'agent', '移动节点', { prompt: 'same' }),
        node('replaced', 'agent', '旧实体', { prompt: 'same' }),
        node('deleted', 'agent', '已删除', {}),
      ],
      edges: [],
    },
    [
      slot('s-keep', 'keep', 'completed'),
      slot('s-renamed', 'renamed', 'completed'),
      slot('s-moved', 'moved', 'completed'),
      slot('s-replaced', 'replaced', 'completed'),
      slot('s-deleted', 'deleted', 'completed'),
    ],
  );
  const view = snapshot(runtimeRoot);
  const draft = {
    nodes: [
      node('keep', 'agent', '旧名称', { prompt: 'changed' }),
      node('renamed', 'agent', '新名称', { prompt: 'same' }),
      node('moved', 'agent', '移动节点', { prompt: 'same' }),
      // Same id but a different entity type: no old state.
      node('replaced', 'tool', '新实体', {}),
      node('added', 'agent', '新增节点', {}),
    ],
    edges: [],
  };
  const overlays = lastRunStatuses(view, draft);
  assert.equal(overlays.get('keep')?.status, 'completed');
  assert.equal(overlays.get('keep')?.fromLastRun, true);
  assert.equal(overlays.get('keep')?.changed, true);
  assert.equal(overlays.get('keep')?.runName, '旧名称');
  // Rename and move keep the association; unchanged content is not flagged.
  assert.equal(overlays.get('renamed')?.status, 'completed');
  assert.equal(overlays.get('renamed')?.changed, false);
  assert.equal(overlays.get('renamed')?.runName, '旧名称');
  assert.equal(overlays.get('moved')?.status, 'completed');
  assert.equal(overlays.get('moved')?.changed, false);
  // Replaced with a different entity type, deleted, and new nodes get no previous-round state.
  assert.equal(overlays.has('replaced'), false);
  assert.equal(overlays.has('deleted'), false);
  assert.equal(overlays.has('added'), false);
  assert.deepEqual(nodesWithoutLastRound(view, draft).sort(), ['added', 'replaced']);
});

test('上一轮状态来自子图槽时按稳定身份匹配，且等待提示随交互保留', () => {
  const child = frame('child', { nodes: [node('inner')], edges: [] }, [slot('s-inner', 'inner', 'completed')]);
  const root = frame('root', { nodes: [node('host')], edges: [] }, [
    { ...slot('s-host', 'host', 'expanded'), child },
  ]);
  const view = snapshot(root, [interaction('pending', 's-inner', 'business')]);
  const overlays = lastRunStatuses(view, { nodes: [node('inner')], edges: [] });
  assert.equal(overlays.get('inner')?.status, 'completed');
  assert.equal(overlays.get('inner')?.waiting, 'question');
  assert.equal(overlays.get('inner')?.fromLastRun, true);
});

test('状态文案与图标不依赖颜色，覆盖全部执行状态', () => {
  assert.match(describeNodeStatus({ status: 'pending' }).label, /未开始/);
  assert.equal(describeNodeStatus({ status: 'running' }).tone, 'active');
  assert.equal(describeNodeStatus({ status: 'expanded' }).label, '子图执行中');
  assert.equal(describeNodeStatus({ status: 'waiting', waiting: 'question' }).label, '等待回答');
  assert.equal(describeNodeStatus({ status: 'waiting', waiting: 'approval' }).label, '等待审批');
  assert.equal(describeNodeStatus({ status: 'waiting', childWaiting: true }).label, '子图等待中');
  assert.equal(describeNodeStatus({ status: 'paused' }).label, '已暂停');
  assert.equal(describeNodeStatus({ status: 'completed' }).label, '已完成');
  assert.equal(describeNodeStatus({ status: 'failed' }).label, '失败');
  assert.equal(describeNodeStatus({ status: 'blocked' }).label, '已阻塞');
  assert.equal(describeNodeStatus({ status: 'skipped' }).label, '已跳过');
  assert.equal(describeNodeStatus({ status: 'cancelled' }).label, '已终止');
  assert.equal(describeNodeStatus({ status: 'superseded' }).label, '已替换');
  for (const status of ['pending', 'running', 'expanded', 'waiting', 'paused', 'completed', 'failed', 'blocked', 'skipped', 'cancelled', 'superseded'] as const)
    assert.ok(describeNodeStatus({ status }).icon.length > 0, status);
});
