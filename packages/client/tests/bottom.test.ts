import assert from 'node:assert/strict';
import { failureAdvice, monitorProgress } from '../src/run/diagnostics';
import test from 'node:test';
import type { Graph, ProjectInfo, PublicFrame, PublicSlot, Snapshot, Trace } from '@weave/contracts';
import {
  bottomPendingTotal,
  discussionItems,
  framesOf,
  issuesFor,
  nodeRefs,
  pendingItems,
  traceLevel,
  traceSummary,
} from '../src/projects/bottomLogic';
import type { RunSnapshot } from '../src/run/types';

test('模型问题展示受影响角色，MCP 目标变化引导核对工程授权', () => {
  const [model, service] = issuesFor({
    missing: [
      { kind: 'model', id: 'old', reason: 'MODEL_NOT_FOUND executor' },
      { kind: 'mcp', id: 'wiki', reason: 'TARGET_CHANGED' },
    ],
  });
  assert.match(model.repair!.detail, /角色「executor」/);
  assert.match(service.repair!.detail, /目标已变化/);
});

test('凭据、技能和 MCP 缺失分别定位模型、技能和服务，保留原始诊断', () => {
  const issues = issuesFor({
    missing: [
      { kind: 'credential', id: 'default', reason: 'MISSING_CREDENTIAL default' },
      { kind: 'skill', id: 'check', reason: 'SKILL_DISABLED', roleId: '校对' },
      { kind: 'credential', id: 'mcp:wiki', reason: 'MCP_CREDENTIALS_MISSING' },
      { kind: 'mcpTool', id: 'search', reason: 'MCP_TOOL_NOT_FOUND' },
      { kind: 'module', id: 'demo', reason: 'MODULE_NOT_FOUND' },
    ],
  });
  assert.match(issues[0].title, /默认供应商.*API 密钥/);
  assert.equal(issues[0].detail, 'MISSING_CREDENTIAL default');
  assert.match(issues[1].repair!.detail, /校对.*已停用/);
  assert.deepEqual(
    issues.map((i) => i.repair?.page),
    ['models', 'tools', 'tools', 'tools', 'modules'],
  );
  assert.deepEqual(
    issues.map((i) => i.repair?.target?.toolTab),
    [undefined, 'skills', 'mcp', 'mcp', undefined],
  );
  assert.doesNotMatch(issues[2].title, /API 密钥/);
});

const node = (id: string, label?: string) => ({
  id,
  type: 'agent' as const,
  ...(label ? { label } : {}),
  config: {},
});
const slot = (id: string, nodeId: string, status: PublicSlot['status']): PublicSlot => ({
  id,
  node: nodeId,
  status,
  round: 1,
});
const frame = (
  id: string,
  graph: Graph,
  slots: PublicSlot[],
  extra: Partial<PublicFrame> = {},
): PublicFrame => ({ id, graph, status: 'completed', slots, history: [], ...extra });
const minimal = frame('root', { nodes: [node('a', '起草'), node('b')], edges: [] }, [
  slot('slot-a', 'a', 'completed'),
  slot('slot-b', 'b', 'waiting'),
]);
const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  id: 'run-1',
  version: 3,
  lastEventSeq: 10,
  status: 'waiting',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: 1,
  usage: {
    input: 0,
    output: 0,
    cachedInput: 0,
    incomplete: false,
    cacheUnknown: false,
  },
  discussion: [],
  workflow: { name: '流程', graph: minimal.graph },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: minimal,
  interactions: [],
  operations: [],
  actions: [],
  ...over,
});

test('framesOf 递归收集当前子帧、历史槽与 past 旧帧', () => {
  const child = frame('child', { nodes: [node('inner')], edges: [] }, [
    slot('slot-inner', 'inner', 'completed'),
  ]);
  const past = frame('past', { nodes: [node('old')], edges: [] }, [slot('slot-old', 'old', 'superseded')]);
  const rich = frame(
    'root',
    { nodes: [node('mod', '模块')], edges: [] },
    [{ ...slot('slot-mod', 'mod', 'completed'), child, past: [past] }],
    { history: [{ ...slot('slot-history', 'mod', 'superseded'), child: past } as PublicSlot] },
  );
  const ids = framesOf(rich).map((item) => item.id);
  assert.deepEqual(ids, ['root', 'child', 'past', 'past']);
  const refs = nodeRefs({ ...snapshot(), graph: rich }, undefined);
  assert.equal(refs.get('slot-mod')?.label, '模块');
  assert.equal(refs.get('slot-inner')?.node, 'inner');
  assert.equal(refs.get('slot-old')?.status, 'superseded');
});

test('pendingItems 解析来源节点与运行标题，nodeRefs 提供兜底标签', () => {
  const run: RunSnapshot = {
    ...snapshot(),
    interactions: [
      {
        id: 'q-1',
        source: 'slot-b',
        kind: 'question',
        title: '需要你的回答',
        revision: 2,
        status: 'Pending',
        questions: [],
      },
      {
        id: 'q-done',
        source: 'slot-a',
        kind: 'approval',
        title: '已处理',
        revision: 1,
        status: 'Answered',
        questions: [],
      },
    ],
  };
  const items = pendingItems(run);
  assert.deepEqual(items, [
    {
      runId: 'run-1',
      workflowId: 'wf-1',
      workflowName: '流程',
      runTitle: '一次运行',
      interactionId: 'q-1',
      title: '需要你的回答',
      kind: 'question',
      revision: 2,
      node: 'b',
      nodeLabel: 'b',
      slotId: 'slot-b',
    },
  ]);
  assert.equal(nodeRefs(run).get('slot-a')?.label, '起草');
});

test('discussionItems 保留顺序并标出角色与节点', () => {
  const entries: Trace[] = [
    {
      id: 't-1',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:01.000Z',
      type: 'discussion.topic',
      detail: { text: '标题保存' },
    },
    {
      id: 't-2',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:02.000Z',
      type: 'discussion.speech',
      detail: { role: '产品', text: '先去掉空白' },
    },
    {
      id: 't-3',
      nodeInvocationId: 'slot-b',
      time: '2026-12-18T00:00:03.000Z',
      type: 'review.result',
      detail: { summary: '通过' },
    },
  ];
  const items = discussionItems(snapshot({ discussion: entries }));
  assert.deepEqual(
    items.map((item) => [item.kind, item.label, item.text, item.nodeLabel]),
    [
      ['discussion.topic', '主持人 · 议题', '标题保存', '起草'],
      ['discussion.speech', '公开发言', '产品：先去掉空白', '起草'],
      ['review.result', '独立审查', '通过', 'b'],
    ],
  );
});

test('无进度提醒仅监测正在执行且没有待办的本机运行', () => {
  const active = { live: true, status: 'running', pending: 0 } as const;
  assert.equal(monitorProgress(active), true);
  assert.equal(monitorProgress({ ...active, live: false }), false);
  assert.equal(monitorProgress({ ...active, pending: 1 }), false);
  for (const status of ['waiting', 'paused', 'cancelling', 'cancelled', 'failed', 'completed'] as const)
    assert.equal(monitorProgress({ ...active, status }), false);
});

test('失败建议按错误码分类，保留未知原因且取消不显示修复建议', () => {
  assert.match(failureAdvice('HTTP_429: provider'), /限流/);
  assert.match(failureAdvice('MCP_TIMEOUT'), /MCP/);
  assert.match(failureAdvice('TIMEOUT'), /网络/);
  assert.match(failureAdvice('AUTH_FAILED'), /密钥/);
  const diagnose = (status: Snapshot['status'], reason?: string) =>
    issuesFor({ missing: [] }, snapshot({ status, reason }))[0];
  assert.match(diagnose('failed').advice!, /工具调用/);
  assert.equal(diagnose('blocked', 'UNRECOGNIZED').detail, 'UNRECOGNIZED');
  assert.equal(diagnose('cancelled', '用户取消').advice, undefined);
});

test('issuesFor 汇总缺失依赖、失败/阻塞节点、未核对操作、导出冲突与清理', () => {
  const graph: Graph = {
    nodes: [node('ok', '正常'), node('bad', '坏节点'), node('blocked', '阻塞节点')],
    edges: [],
  };
  const blockedGraph: Graph = { nodes: [node('nested', '子节点')], edges: [] };
  const root: PublicFrame = {
    id: 'root',
    status: 'failed',
    graph,
    history: [],
    slots: [
      slot('s-ok', 'ok', 'completed'),
      slot('s-bad', 'bad', 'failed'),
      { ...slot('s-blocked', 'blocked', 'blocked'), reason: 'WAITING_REVIEW' },
      {
        ...slot('s-child', 'bad', 'failed'),
        child: frame('child', blockedGraph, [slot('s-nested', 'nested', 'failed')]),
      },
    ],
  };
  const issues = issuesFor(
    { missing: [{ kind: 'credential', id: 'p1', reason: '缺少凭据' }] },
    snapshot({
      status: 'failed',
      reason: 'MISSING_REQUIRED_OUTPUT verdict',
      graph: root,
      operations: [{ id: 'op', kind: 'files', intent: {}, status: 'partial', version: 1 }],
      cleanup: ['EXIT_CHECKPOINT_FAILED'],
    }),
  );
  assert.deepEqual(
    issues.map((issue) => [issue.code, issue.severity, issue.action, issue.node]),
    [
      ['MISSING_DEPENDENCY', 'error', 'repair', undefined],
      ['RUN_FAILED', 'error', 'run', undefined],
      ['NODE_FAILED', 'error', 'node', 'bad'],
      ['NODE_BLOCKED', 'warn', 'node', 'blocked'],
      ['NODE_FAILED', 'error', 'node', 'bad'],
      ['NODE_FAILED', 'error', 'node', 'nested'],
      ['OPERATION_UNRESOLVED', 'error', undefined, undefined],
      ['CLEANUP_PENDING', 'warn', undefined, undefined],
    ],
  );
  assert.equal(issues[0].repair?.page, 'models');
  assert.equal(issues[0].repair?.target?.providerId, 'p1');
  assert.match(issues[1].title, /运行失败：MISSING_REQUIRED_OUTPUT/);
  assert.equal(issues[3].detail, 'WAITING_REVIEW');
  assert.match(issues[1].advice!, /必填输出/);
  assert.match(issues[3].advice!, /工具调用/);
});

test('traceLevel 区分错误、警告与信息，traceSummary 提取可读摘要', () => {
  const entry = (type: string, detail: unknown = {}): Trace => ({
    id: type,
    nodeInvocationId: 's',
    time: '',
    type,
    detail,
  });
  assert.equal(traceLevel(entry('node.failed')), 'error');
  assert.equal(traceLevel(entry('run.blocked')), 'error');
  assert.equal(traceLevel(entry('node.waiting')), 'warn');
  assert.equal(traceLevel(entry('node.paused')), 'warn');
  assert.equal(traceLevel(entry('operation.reconciled', { status: 'unknown' })), 'warn');
  assert.equal(traceLevel(entry('node.completed')), 'info');
  assert.equal(traceLevel(entry('business', { reply: { status: 'failed' } })), 'error');
  assert.equal(traceLevel(entry('business', { reply: { status: 'incomplete' } })), 'warn');
  assert.equal(traceLevel(entry('business', { reply: { status: 'completed' } })), 'info');
  assert.equal(traceLevel(entry('invocation', { status: 'blocked' })), 'error');
  assert.equal(
    traceSummary(entry('business', { reply: { status: 'completed', text: '完成说明' } })),
    '完成说明',
  );
  assert.equal(
    traceSummary(entry('invocation', { agent: '审查者', status: 'completed', steps: 3 })),
    '审查者 · completed · 3 步',
  );
  assert.equal(
    traceSummary(entry('tool', { entries: [{ call: { name: 'read_file' } }, { call: { name: 'grep' } }] })),
    'read_file、grep',
  );
});

test('bottomPendingTotal 合并当前运行与其他运行的待处理数，不重复计算', () => {
  const runs = [
    { id: 'a', pending: 2 },
    { id: 'b', pending: 1 },
    { id: 'c', pending: 0 },
  ];
  assert.equal(bottomPendingTotal(runs), 3);
  assert.equal(bottomPendingTotal(runs, { ...snapshot({ id: 'a', pending: 2 }) }), 3);
  assert.equal(bottomPendingTotal(runs, { ...snapshot({ id: 'a', pending: 5 }) }), 6);
});

export type { ProjectInfo };
