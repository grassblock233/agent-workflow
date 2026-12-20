import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  Edge,
  Graph,
  Interaction,
  Node,
  PublicFrame,
  PublicSlot,
  Snapshot,
  Trace,
} from '@weave/contracts';
import {
  RUN_POLL_MS,
  RUN_STREAM_EVENTS,
  TRACE_PAGE_MAX,
  TRACE_PAGE_SIZE,
  describeEdge,
  findSlot,
  formatDuration,
  frameTrail,
  loadTraceMore,
  loadTraceRefresh,
  mergeTraceEntries,
  nodeTraceSummary,
  reconnectDelay,
  resolveRunFocus,
  runResultOutputs,
  runStreamPath,
  shortRunId,
  traceLabel,
  traceLevel,
  traceQueryString,
  traceSummary,
} from '../src/run/runLogic';

const node = (id: string, type: Node['type'] = 'agent', label?: string): Node => ({
  id,
  type,
  ...(label ? { label } : {}),
  config: {},
});

const slot = (
  id: string,
  nodeId: string,
  status: PublicSlot['status'],
  extra: Partial<PublicSlot> = {},
): PublicSlot => ({ id, node: nodeId, status, round: 1, ...extra });

const frame = (
  id: string,
  graph: Graph,
  slots: PublicSlot[] = [],
  extra: Partial<PublicFrame> = {},
): PublicFrame => ({ id, graph, status: 'completed', slots, history: [], ...extra });

const snapshot = (over: Partial<Snapshot> = {}): Snapshot => {
  const graph = frame('root', { nodes: [], edges: [] });
  return {
    id: 'run-1',
    version: 3,
    lastEventSeq: 10,
    status: 'completed',
    title: '一次运行',
    workspaceId: 'project-1',
    workflowId: 'wf-1',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:01:00.000Z',
    pending: 0,
    usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
    discussion: [],
    workflow: { name: '流程', graph: { nodes: [], edges: [] } },
      workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
    graph,
    interactions: [],
    operations: [],
    actions: [],
    ...over,
  };
};

const t0 = '2026-12-18T00:00:00.000Z';
const after = (ms: number) => new Date(Date.parse(t0) + ms).toISOString();

const trace = (id: string, type: string, detail: unknown, time = t0): Trace => ({
  id,
  nodeInvocationId: 'slot-a',
  time,
  type,
  detail,
});

test('trace 级别、类型标签与摘要与底部面板保持一致', () => {
  assert.equal(traceLevel(trace('a', 'run.created', {})), 'info');
  assert.equal(traceLevel(trace('b', 'team.failed', {})), 'error');
  assert.equal(traceLevel(trace('c', 'team.waiting', {})), 'warn');
  assert.equal(traceLevel(trace('d', 'business', { reply: { status: 'failed' } })), 'error');
  assert.equal(traceLevel(trace('e', 'business', { reply: { status: 'incomplete' } })), 'warn');
  assert.equal(traceLevel(trace('f', 'business', { reply: { status: 'completed' } })), 'info');
  assert.equal(traceLevel(trace('g', 'invocation', { status: 'waiting' })), 'warn');
  assert.equal(traceLevel(trace('h', 'invocation', { status: 'cancelled' })), 'error');
  assert.equal(traceLevel(trace('i', 'operation.intent', { status: 'unknown' })), 'warn');

  assert.equal(traceLabel(trace('j', 'business', {})), '模型回复');
  assert.equal(traceLabel(trace('k', 'graph.edit', {})), '运行时图编辑');
  assert.equal(traceLabel(trace('l', 'custom.event', {})), 'custom.event');

  assert.equal(
    traceSummary(trace('m', 'invocation', { agent: '编码者', status: 'completed', steps: 2 })),
    '编码者 · completed · 2 步',
  );
  assert.equal(
    traceSummary(trace('n', 'business', { reply: { status: 'completed', text: '完成' } })),
    '完成',
  );
  assert.equal(
    traceSummary(
      trace('o', 'tool', { entries: [{ call: { name: 'read_file' } }, { call: { name: 'grep' } }] }),
    ),
    'read_file、grep',
  );
  assert.equal(traceSummary(trace('p', 'agent-execution.plan', { summary: '计划已生成' })), '计划已生成');
});

test('节点调用汇总提取 invocation、请求耗时、工具与上下文来源', () => {
  const rows: Trace[] = [
    trace(
      'inv-1',
      'invocation',
      {
        agent: '编码者',
        status: 'completed',
        steps: 2,
        completion: 'natural',
        usage: { input: 100, output: 20, cachedInput: 5, incomplete: false, cacheUnknown: false },
        injections: [{ id: 'inj-1', source: 'project', text: '上下文 A', poolId: 'pool-1' }],
      },
      after(-100),
    ),
    trace('req-1', 'business', {
      invocationId: 'inv-1',
      step: 1,
      model: 'm1',
      startedAt: t0,
      endedAt: after(2000),
      estimate: { value: 50, window: 1000, occupancy: 0.05, input: 900 },
      reply: { status: 'completed', text: '第一步', usage: { input: 60, output: 10, cachedInput: 2 } },
      tools: [
        {
          id: 'call-1',
          name: 'read_file',
          arguments: { path: 'a.txt' },
          status: 'success',
          result: { status: 'success', data: { ok: true } },
          modelContent: 'ok',
          evidenceRef: 'ev-1',
        },
        {
          id: 'call-2',
          name: 'memory_write',
          arguments: { query: '规范' },
          status: 'success',
          result: { status: 'success', data: { items: [] } },
          modelContent: '[]',
          evidenceRef: 'ev-2',
        },
      ],
      injections: [{ id: 'inj-1', source: 'project', text: '上下文 A', poolId: 'pool-1' }],
    }),
    trace('req-2', 'business', {
      invocationId: 'inv-1',
      step: 2,
      model: 'm1',
      startedAt: after(1000),
      endedAt: after(5000),
      reply: { status: 'failed', code: 'MODEL_ERROR' },
      tools: [
        {
          id: 'call-3',
          name: 'memory_read',
          arguments: { id: 'e-1' },
          status: 'error',
          result: { status: 'error', code: 'NOT_FOUND' },
          modelContent: 'NOT_FOUND',
          evidenceRef: 'ev-3',
        },
      ],
      injections: [{ id: 'inj-2', source: 'manual', text: '上下文 B' }],
    }),
    trace('batch-1', 'tool', {
      entries: [
        {
          call: { id: 'call-4', name: 'shell', arguments: { command: 'ls' } },
          result: { status: 'error', code: 'DENIED' },
          modelContent: 'DENIED',
          key: 'ev-4',
        },
      ],
    }),
  ];
  const summary = nodeTraceSummary(rows, Date.parse(after(5000)));
  assert.equal(summary.status, 'completed');
  assert.equal(summary.steps, 2);
  assert.equal(summary.durationMs, 5000);
  assert.equal(summary.invocations.length, 1);
  assert.equal(summary.invocations[0].agent, '编码者');
  assert.equal(summary.invocations[0].durationMs, 5000);
  assert.equal(summary.invocations[0].outputText, undefined);
  assert.equal(summary.invocations[0].completion, 'natural');
  assert.equal(summary.requests.length, 2);
  assert.equal(summary.requests[0].durationMs, 2000);
  assert.equal(summary.requests[0].model, 'm1');
  assert.equal(summary.requests[0].estimate?.value, 50);
  assert.equal(summary.requests[0].estimate?.window, 1000);
  assert.equal(summary.requests[0].status, 'completed');
  assert.equal(summary.requests[0].text, '第一步');
  assert.equal(summary.requests[1].durationMs, 4000);
  assert.equal(summary.requests[1].status, 'failed');
  assert.equal(summary.requests[1].error, 'MODEL_ERROR');
  assert.deepEqual(
    summary.tools.map((tool) => tool.name),
    ['read_file', 'memory_write', 'memory_read', 'shell'],
  );
  assert.deepEqual(summary.tools[0].arguments, { path: 'a.txt' });
  assert.equal(summary.tools[3].evidenceRef, 'ev-4');
  assert.deepEqual(
    summary.injections.map((item) => item.id),
    ['inj-1', 'inj-2'],
  );
  assert.equal(summary.usage.input, 100);
  assert.equal(summary.usage.output, 20);
  assert.equal(summary.usage.cachedInput, 5);
  assert.equal(summary.usage.incomplete, true);
  assert.deepEqual(summary.errors, ['模型回复：MODEL_ERROR']);
});

test('节点调用汇总：无 invocation 行时按请求汇总用量，进行中的请求计入当前耗时', () => {
  const rows: Trace[] = [
    trace('req-1', 'business', {
      startedAt: t0,
      endedAt: after(1500),
      reply: { status: 'completed', usage: { input: 30, output: 4, cachedInput: 1 } },
    }),
    trace('req-2', 'business', {
      startedAt: after(2000),
      reply: { status: 'running' },
    }),
  ];
  const now = Date.parse(after(3500));
  const summary = nodeTraceSummary(rows, now);
  assert.equal(summary.durationMs, 3500);
  assert.equal(summary.requests[1].durationMs, 1500);
  assert.equal(summary.usage.input, 30);
  assert.equal(summary.usage.output, 4);
  assert.equal(summary.usage.cachedInput, 1);
  assert.equal(summary.usage.incomplete, true);
  assert.equal(summary.invocations.length, 0);
});

test('连线传递值：数据边、控制边与反馈边', () => {
  const nodes = [node('a', 'agent', '编码'), node('b', 'agent', '审查'), node('c', 'condition', '条件')];
  const edges: Edge[] = [
    { kind: 'data', from: ['a', 'text'], to: ['b', 'task'] },
    { kind: 'control', from: 'a', to: 'b' },
    { kind: 'feedback', from: 'c', to: 'b', when: true, map: { task: 'result' }, limit: 3 },
  ];
  const root = frame('root', { nodes, edges }, [
    slot('s-a', 'a', 'completed', { round: 1, output: { text: '你好' } }),
    slot('s-b', 'b', 'completed', { round: 2, input: { task: '你好' } }),
    slot('s-c', 'c', 'completed', { round: 1, output: { result: true } }),
  ]);

  const data = describeEdge(root, 0)!;
  assert.equal(data.kind, 'data');
  assert.equal(data.source.title, '编码');
  assert.equal(data.target.title, '审查');
  assert.equal(data.source.port, 'text');
  assert.equal(data.target.port, 'task');
  assert.equal(data.source.round, 1);
  assert.equal(data.target.round, 2);
  assert.deepEqual(data.transfers, [
    { sourcePort: 'text', targetPort: 'task', sourceValue: '你好', targetValue: '你好', present: true },
  ]);
  assert.match(data.note, /数据边/);
  assert.equal(data.skipped, false);
  assert.equal(data.active, true);

  const control = describeEdge(root, 1)!;
  assert.equal(control.kind, 'control');
  assert.deepEqual(control.transfers, []);
  assert.match(control.note, /控制边/);
  assert.equal(control.source.round, 1);
  assert.equal(control.target.round, 2);

  const feedback = describeEdge(root, 2)!;
  assert.equal(feedback.kind, 'feedback');
  assert.deepEqual(feedback.map, { task: 'result' });
  assert.equal(feedback.limit, 3);
  assert.deepEqual(feedback.transfers, [
    { sourcePort: 'result', targetPort: 'task', sourceValue: true, targetValue: '你好', present: true },
  ]);
  assert.deepEqual(feedback.condition, { when: true, actual: true, matched: true });
  assert.match(feedback.note, /反馈边/);
  assert.match(feedback.note, /上限 3/);
  assert.equal(feedback.skipped, false);
  assert.equal(describeEdge(root, 99), undefined);
});

test('连线传递值：条件未命中与已跳过目标', () => {
  const nodes = [node('c', 'condition', '条件'), node('b', 'agent', '审查')];
  const edge: Edge = { kind: 'feedback', from: 'c', to: 'b', when: true, map: { task: 'result' } };
  const root = frame('root', { nodes, edges: [edge] }, [
    slot('s-c', 'c', 'completed', { output: { result: false } }),
    slot('s-b', 'b', 'skipped', { input: { task: '旧值' } }),
  ]);
  const feedback = describeEdge(root, 0)!;
  assert.equal(feedback.condition?.matched, false);
  assert.equal(feedback.skipped, true);
  assert.equal(feedback.active, false);
  assert.match(feedback.note, /未命中/);
  assert.equal(feedback.target.skipped, true);

  const skippedRoot = frame(
    'root',
    {
      nodes: [node('a', 'agent', '编码'), node('b', 'agent', '审查')],
      edges: [{ kind: 'data', from: ['a', 'text'], to: ['b', 'task'] }],
    },
    [
      slot('s-a', 'a', 'completed', { output: { text: 'x' } }),
      slot('s-b', 'b', 'skipped', { input: { task: 'x' } }),
    ],
  );
  const skipped = describeEdge(skippedRoot, 0)!;
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.target.skipped, true);
  assert.equal(skipped.source.skipped, false);
});

test('focus 目标解析：节点、节点槽、交互与 tab，以及缺失目标', () => {
  const child = frame('child', { nodes: [node('c1', 'agent', '子任务')], edges: [] }, [
    slot('s-child', 'c1', 'waiting', { round: 2 }),
  ]);
  const root = frame('root', { nodes: [node('n1', 'agent', '根任务')], edges: [] }, [
    slot('s-root', 'n1', 'completed'),
    { ...slot('s-mod', 'n1', 'expanded'), child },
  ]);
  const interactions: Interaction[] = [
    {
      id: 'q-1',
      source: 's-child',
      kind: 'question',
      title: '需要回答',
      revision: 1,
      status: 'Pending',
      questions: [],
    },
  ];
  assert.deepEqual(resolveRunFocus(root, { node: 'n1' }), {
    tab: 'run',
    frameId: 'root',
    slotId: 's-root',
    node: 'n1',
  });
  assert.deepEqual(resolveRunFocus(root, { slotId: 's-child' }), {
    tab: 'run',
    frameId: 'child',
    slotId: 's-child',
    node: 'c1',
  });
  assert.deepEqual(resolveRunFocus(root, { interactionId: 'q-1' }, interactions), {
    tab: 'run',
    interactionId: 'q-1',
    frameId: 'child',
    slotId: 's-child',
    node: 'c1',
  });
  assert.deepEqual(resolveRunFocus(root, { interactionId: 'missing' }, interactions), {
    tab: 'run',
    interactionId: 'missing',
    missing: 'interaction',
  });
  assert.deepEqual(resolveRunFocus(root, { tab: 'canvas' }), { tab: 'canvas' });
  assert.deepEqual(resolveRunFocus(root, { node: 'n1', tab: 'canvas' }), {
    tab: 'canvas',
    frameId: 'root',
    slotId: 's-root',
    node: 'n1',
  });
  assert.deepEqual(resolveRunFocus(root, { frameId: 'child' }), { frameId: 'child' });
  assert.deepEqual(resolveRunFocus(root, { node: 'n1', frameId: 'child' }), {
    tab: 'run',
    frameId: 'root',
    slotId: 's-root',
    node: 'n1',
  });
  assert.deepEqual(resolveRunFocus(root, { node: 'none' }), { tab: 'run', missing: 'node' });
  assert.deepEqual(resolveRunFocus(root, { slotId: 'none' }), { tab: 'run', missing: 'slot' });
  assert.deepEqual(resolveRunFocus(root, null), {});
});

test('帧面包屑与节点槽查找覆盖子帧和 past 旧帧', () => {
  const past = frame('past', { nodes: [node('old', 'agent', '旧节点')], edges: [] }, [
    slot('s-old', 'old', 'superseded'),
  ]);
  const child = frame('child', { nodes: [node('c1', 'agent', '子任务')], edges: [] }, [
    slot('s-child', 'c1', 'completed'),
  ]);
  const root = frame(
    'root',
    { nodes: [node('n1', 'agent', '根任务'), node('m1', 'module', '模块')], edges: [] },
    [
      { ...slot('s-mod', 'm1', 'completed'), child },
      { ...slot('s-past', 'm1', 'completed'), past: [past] },
    ],
  );
  assert.deepEqual(frameTrail(root, 'child', '根流程'), [
    { frameId: 'root', title: '根流程' },
    { frameId: 'child', title: '模块', nodeId: 'm1' },
  ]);
  assert.deepEqual(frameTrail(root, 'past', '根流程'), [
    { frameId: 'root', title: '根流程' },
    { frameId: 'past', title: '模块', nodeId: 'm1' },
  ]);
  assert.deepEqual(frameTrail(root, 'root', '根流程'), [{ frameId: 'root', title: '根流程' }]);
  assert.equal(frameTrail(root, 'missing', '根流程'), undefined);
  assert.equal(findSlot(root, 's-child')?.frame.id, 'child');
  assert.equal(findSlot(root, 's-old')?.frame.id, 'past');
  assert.equal(findSlot(root, 'missing'), undefined);
});

test('SSE 辅助：事件清单、流地址、重连延迟、轮询间隔与 trace 查询串', () => {
  const events: readonly string[] = RUN_STREAM_EVENTS;
  for (const name of [
    'snapshot.required',
    'stream.gap',
    'stream.delta',
    'delivery.changed',
    'workspace.policy',
    'run.completed',
    'node.waiting',
    'team.activated',
    'worktree.assigned',
    'judge.replied',
    'interaction.answered',
  ])
    assert.ok(events.includes(name), 'missing stream event ' + name);
  assert.equal(runStreamPath('run/1', 12), 'runs/run%2F1/events?after=12');
  assert.equal(reconnectDelay(1), 1200);
  assert.equal(reconnectDelay(2), 2400);
  assert.equal(reconnectDelay(3), 4800);
  assert.equal(reconnectDelay(4), 8000);
  assert.equal(reconnectDelay(20), 8000);
  assert.equal(RUN_POLL_MS, 3000);
  assert.equal(
    traceQueryString({ limit: 50, node: 'slot-1', invocation: 'inv-1', evidence: 'ev/1' }),
    'limit=50&node=slot-1&invocation=inv-1&evidence=ev%2F1',
  );
  assert.equal(traceQueryString({}), '');
  assert.equal(formatDuration(undefined), '—');
  assert.equal(formatDuration(350), '350 毫秒');
  assert.equal(formatDuration(1500), '1.5 秒');
  assert.equal(formatDuration(12_000), '12 秒');
  assert.equal(formatDuration(65_000), '1 分 5 秒');
  assert.equal(shortRunId('1234567890'), '12345678');
  assert.equal(shortRunId('abc'), 'abc');
});

test('trace 增量分页：after 递增，可加载超过 500 条且无重复', async () => {
  assert.equal(TRACE_PAGE_SIZE, 100);
  assert.equal(TRACE_PAGE_MAX, 500);
  const total = 650;
  const rows: Trace[] = Array.from({ length: total }, (_, index) => ({
    id: 't-' + index,
    nodeInvocationId: 'slot-a',
    time: t0,
    type: 'business',
    detail: { text: 'row ' + index },
  }));
  const calls: { after: number; limit: number }[] = [];
  const fetchPage = async (after: number, limit: number) => {
    calls.push({ after, limit });
    const entries = rows.slice(after, after + limit);
    return { entries, more: after + entries.length < rows.length, next: after + entries.length };
  };
  let slice = await loadTraceRefresh(fetchPage, 0, false);
  assert.equal(slice.entries.length, 100);
  assert.equal(slice.more, true);
  assert.equal(slice.next, 100);
  while (slice.more) {
    slice = await loadTraceMore(fetchPage, { entries: slice.entries, next: slice.next });
  }
  assert.equal(slice.entries.length, 650);
  assert.equal(new Set(slice.entries.map((row) => row.id)).size, 650);
  assert.equal(slice.more, false);
  assert.equal(slice.next, 650);
  assert.deepEqual(
    calls.map((call) => call.after),
    [0, 100, 200, 300, 400, 500, 600],
  );
  assert.ok(calls.every((call) => call.limit > 0 && call.limit <= TRACE_PAGE_MAX));
  assert.deepEqual(
    mergeTraceEntries([{ ...rows[0] }, { ...rows[1] }], [{ ...rows[1] }, { ...rows[2] }]).map(
      (row) => row.id,
    ),
    ['t-0', 't-1', 't-2'],
  );
});

test('trace 刷新保留已加载窗口；全部加载后自动追加新行', async () => {
  const rows: Trace[] = Array.from({ length: 720 }, (_, index) => ({
    id: 't-' + index,
    nodeInvocationId: 'slot-a',
    time: t0,
    type: 'business',
    detail: {},
  }));
  let calls: { after: number; limit: number }[] = [];
  const fetchPage = async (after: number, limit: number) => {
    calls.push({ after, limit });
    const entries = rows.slice(after, after + limit);
    return { entries, more: after + entries.length < rows.length, next: after + entries.length };
  };

  // 650 rows were loaded before a live refresh; they are reloaded in pages of at most 500.
  let slice = await loadTraceRefresh(fetchPage, 650, false);
  assert.deepEqual(calls, [
    { after: 0, limit: 500 },
    { after: 500, limit: 150 },
  ]);
  assert.equal(slice.entries.length, 650);
  assert.equal(slice.more, true);
  assert.equal(slice.next, 650);

  // If all rows had been loaded, the refresh also fetches rows appended since then.
  calls = [];
  slice = await loadTraceRefresh(fetchPage, 650, true);
  assert.deepEqual(calls, [
    { after: 0, limit: 500 },
    { after: 500, limit: 150 },
    { after: 650, limit: 100 },
  ]);
  assert.equal(slice.entries.length, 720);
  assert.equal(slice.more, false);
  assert.equal(slice.next, 720);
});
