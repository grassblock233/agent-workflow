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
  activeDiscussion,
  describeEdge,
  findSlot,
  formatDuration,
  frameTrail,
  loadTraceMore,
  loadTraceRefresh,
  mergeTraceEntries,
  nodeRoundSlots,
  reconnectDelay,
  resolveRunFocus,
  runStreamPath,
  selectNodeRound,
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

test('启动定位只跟随当前层或子图中正在执行的讨论，忽略上轮和普通节点', () => {
  const chat = { ...node('custom', 'module'), config: { kind: 'atomic', name: 'group-chat' } };
  const child = frame('child', { nodes: [chat], edges: [] }, [slot('s', 'custom', 'running')]);
  const parent = slot('p', 'analysis', 'expanded', { child });
  const root = frame('root', { nodes: [node('analysis', 'module')], edges: [] }, [parent]);
  assert.deepEqual(activeDiscussion(root), { frameId: 'child', selected: 'custom' });
  child.slots[0]!.status = 'waiting';
  assert.deepEqual(activeDiscussion(child), { frameId: 'child', selected: 'custom' });
  parent.status = 'completed';
  assert.equal(activeDiscussion(root), undefined);
  child.slots[0]!.status = 'skipped';
  assert.equal(activeDiscussion(child), undefined);
});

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

const trace = (id: string, type: string, detail: unknown, time = t0): Trace => ({
  id,
  nodeInvocationId: 'slot-a',
  time,
  type,
  detail,
});

test('调用记录遇到空续页或游标停滞时提示重试，避免展示不完整结果', async () => {
  const entries = [trace('a', 'business', {})];
  for (const next of [0, -1, 0.5, NaN]) {
    const fetch = async () => ({ entries, more: true, next });
    await assert.rejects(loadTraceRefresh(fetch, 0, true), /分页未前进/);
    await assert.rejects(loadTraceMore(fetch, { entries: [], next: 0 }), /分页未前进/);
  }
  const empty = async () => ({ entries: [], more: true, next: 1 });
  await assert.rejects(loadTraceRefresh(empty, 0, true), /分页未前进/);
  const last = async () => ({ entries: [], more: false, next: 1 });
  assert.deepEqual((await loadTraceMore(last, { entries, next: 1 })).entries, entries);
});

test('加载更多在请求开始前和响应返回后均检查取消状态', async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetch = async () => {
    calls++;
    controller.abort();
    return { entries: [], more: false, next: 0 };
  };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(loadTraceMore(fetch, { entries: [], next: 0 }, controller.signal), { name: 'AbortError' });
  }
  assert.equal(calls, 1);
});

test('trace 级别、类型标签与摘要与底部面板保持一致', () => {
  assert.equal(traceLevel(trace('a', 'run.created', {})), 'info');
  assert.equal(traceLevel(trace('b', 'team.failed', {})), 'error');
  assert.equal(traceLevel(trace('c', 'team.waiting', {})), 'warn');
  assert.equal(traceLevel(trace('d', 'business', { reply: { status: 'failed' } })), 'error');
  assert.equal(traceLevel(trace('e', 'business', { reply: { status: 'incomplete' } })), 'warn');
  assert.equal(
    traceLevel(trace('f', 'tool', { entries: [{ result: { status: 'error' } }] })),
    'error',
  );
  assert.equal(
    traceLevel(trace('g', 'business', { reply: { status: 'completed' }, tools: [{ status: 'waiting' }] })),
    'warn',
  );
  const longSummary = traceSummary(trace('h', 'node.notice', { text: '甲'.repeat(239) + '😀尾' }));
  assert.equal(longSummary.endsWith('…'), true);
  assert.equal(longSummary.includes('😀'), true);
  assert.equal(traceSummary(trace('j', 'tool', { entries: [{ result: {} }, { result: {} }] })), '工具调用（2 项）');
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

test('节点轮次：当前帧历史与当前槽位合并、去重并按轮次排序', () => {
  const root = frame(
    'root',
    { nodes: [node('a', 'agent'), node('b', 'agent')], edges: [] },
    [
      slot('a-3', 'a', 'running', { round: 3 }),
      slot('b-1', 'b', 'completed'),
    ],
    {
      history: [
        slot('a-2', 'a', 'failed', { round: 2 }),
        slot('a-1', 'a', 'completed', { round: 1 }),
        slot('a-3-old', 'a', 'completed', { round: 3 }),
        slot('b-0', 'b', 'completed', { round: 1 }),
      ],
    },
  );
  assert.deepEqual(
    nodeRoundSlots(root, 'a').map((round) => [round.slot.id, round.slot.round, round.current]),
    [
      ['a-1', 1, false],
      ['a-2', 2, false],
      ['a-3', 3, true],
    ],
  );
  assert.deepEqual(
    nodeRoundSlots(root, 'b').map((round) => [round.slot.id, round.current]),
    [['b-1', true]],
  );
  assert.deepEqual(nodeRoundSlots(root, 'missing'), []);
});

test('节点轮次：默认跟随最新轮，固定旧轮不受新轮次影响', () => {
  const rounds = (currentRound: number, historyRounds: number[]) =>
    nodeRoundSlots(
      frame('root', { nodes: [node('a', 'agent')], edges: [] }, [
        slot('a-' + currentRound, 'a', 'running', { round: currentRound }),
      ], {
        history: historyRounds.map((round) => slot('a-' + round, 'a', 'completed', { round })),
      }),
      'a',
    );
  const first = rounds(2, [1]);
  assert.equal(selectNodeRound(first)?.slot.id, 'a-2');
  assert.equal(selectNodeRound(first, 'a-1')?.slot.id, 'a-1');
  assert.equal(selectNodeRound(first, 'missing')?.slot.id, 'a-2');
  // A newly started round becomes the default, while a pinned older round is still available.
  const next = rounds(3, [1, 2]);
  assert.equal(selectNodeRound(next)?.slot.id, 'a-3');
  assert.equal(selectNodeRound(next, 'a-1')?.slot.id, 'a-1');
  // Without an active slot the newest historical round is shown.
  const historyOnly = nodeRoundSlots(
    frame('root', { nodes: [node('a', 'agent')], edges: [] }, [], {
      history: [
        slot('a-1', 'a', 'completed', { round: 1 }),
        slot('a-2', 'a', 'completed', { round: 2 }),
      ],
    }),
    'a',
  );
  assert.equal(selectNodeRound(historyOnly)?.slot.id, 'a-2');
  assert.equal(selectNodeRound([]), undefined);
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
  assert.equal(formatDuration(59_500), '60 秒');
  assert.equal(formatDuration(119_500), '2 分 0 秒');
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
  assert.equal((await loadTraceRefresh(fetchPage, 0, true)).entries.length, total);
  calls.length = 0;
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
