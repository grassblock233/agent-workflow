import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validate,
  createWorkflow,
  memoryStore,
  type Node,
  type Graph,
  type Handler,
  type Edge,
  type Values,
  type Predicate,
  type Outcome,
} from '@weave/workflow';
const node = (id: string, type: Node['type'], config: Values = {}): Node => ({ id, type, config });
const data = (a: string, b: string, port = 'task', to = port): Extract<Edge, { kind: 'data' }> => ({
  kind: 'data',
  from: [a, port],
  to: [b, to],
});
const begin = node('in', 'start', { outputs: { task: 'String' } });
const end = node('out', 'end', { inputs: { task: 'String' } });
const base = (): Graph => ({
  nodes: [begin, node('save', 'agent'), node('display', 'agent'), node('join', 'module'), end],
  edges: [
    data('in', 'save'),
    data('in', 'display'),
    data('save', 'join', 'task', 'a'),
    data('display', 'join', 'task', 'b'),
    data('join', 'out'),
  ],
});
const input = { task: '保存笔记时去掉标题首尾空格' };
function handler(execute: Handler['execute']): (n: Node) => Handler {
  return (n) => ({
    version: 1,
    ports: () => ({
      inputs:
        n.id === 'join' ? ({ a: 'String', b: 'String' } as Record<string, string>) : { task: 'String' },
      outputs: { task: 'String' },
    }),
    execute,
  });
}
const pass = handler(({ input }) => ({ status: 'completed', output: { task: input.task ?? input.a } }));
test('模板独立、单名额等待让出、重复通知只汇合一次、暂停期间可保存答案', async () => {
  let joined = 0,
    displayed = 0;
  const store = memoryStore();
  const opts = {
    store,
    concurrency: 1,
    handlers: handler(({ node, input, slot }) => {
      if (node.id === 'save' && !slot.state.ask) {
        slot.state.ask = true;
        return { status: 'waiting', waits: ['answer'] };
      }
      if (node.id === 'join') joined++;
      if (node.id === 'display') displayed++;
      return { status: 'completed', output: { task: input.task ?? input.a } };
    }),
  };
  const engine = createWorkflow(opts);
  const graph = base();
  const run = await engine.start(graph, input);
  graph.nodes[1].config.changed = true;
  assert.equal(run.root.graph.nodes[1].config.changed, undefined);
  assert.equal(run.status, 'waiting');
  assert.equal(displayed, 1);
  engine.command(run, 'pause');
  await engine.pump(run);
  assert.equal(engine.wake(run, 'answer'), true);
  assert.equal(engine.wake(run, 'answer'), false);
  const next = createWorkflow(opts);
  const restored = next.restore(store.load(run.id)!);
  await next.pump(restored);
  assert.equal(joined, 0);
  next.command(restored, 'resume');
  await Promise.all([next.pump(restored), next.pump(restored)]);
  assert.equal(restored.status, 'completed');
  assert.deepEqual(restored.root.output, input);
  assert.equal(joined, 1);
  assert.equal(displayed, 1);
});
function pureBranches(execute: Handler['execute']) {
  const graph = base();
  graph.nodes[1].type = graph.nodes[2].type = 'module';
  const handlers = (n: Node): Handler => n.id === 'join' ? pass(n) : {
    ...handler(execute)(n), recovery: 'pure', executorVersion: 'fixture',
  };
  const store = memoryStore();
  return { graph, store, engine: createWorkflow({ handlers, store }) };
}

test('并行收尾保留迟到提交，连续失败只重试原槽位，手动保持独立', async () => {
  let count = 0;
  const { graph, engine } = pureBranches(async ({ node, input }) => {
    if (node.id === 'display') {
      await new Promise(resolve => setImmediate(resolve));
      return { status: 'completed', output: input };
    }
    count++;
    if (count === 1) return { status: 'failed', reason: 'private' };
    if (count === 2) return { status: 'completed', output: {} };
    return { status: 'completed', output: input };
  });
  const run = await engine.start(graph, input);
  const display = structuredClone(run.root.slots.display);
  assert.equal(display.status, 'completed');
  assert.equal(run.status, 'paused');
  assert.equal(run.failures![0].code, 'EXECUTION_FAILED');
  run.manualHold = true;
  engine.retry(run, run.failures![0].failureId);
  await engine.pump(run);
  assert.equal(count, 1);
  delete run.manualHold;
  engine.command(run, 'resume');
  await engine.pump(run);
  assert.equal(run.failures![1].phase, 'publish');
  assert.throws(() => engine.retry(run, run.failures![0].failureId), /NODE_NOT_RETRYABLE/);
  engine.retry(run, run.failures![1].failureId);
  await engine.pump(run);
  assert.equal(run.status, 'completed');
  assert.equal(count, 3);
  assert.deepEqual(run.root.slots.display, display);
  assert.ok(run.failures!.every(f => f.status === 'resolved'));
});

test('进程在领取后中断时保存失败并冻结槽位', async () => {
  let calls = 0;
  const { graph, store, engine } = pureBranches(({ input }) => {
    calls++;
    return { status: 'completed', output: input };
  });
  const run = engine.create(graph, input);
  const pumping = engine.pump(run);
  await Promise.resolve(); // drain has claimed both branches, neither result has committed.
  const claimed = store.load(run.id)!;
  await pumping;
  const restored = engine.restore(claimed);
  assert.equal(restored.status, 'paused');
  assert.equal(store.load(run.id)!.failures![0].code, 'INTERRUPTED');
  await engine.pump(restored);
  assert.equal(calls, 2);
});

test('多个失败不隐式授权，终止后不能复活', async () => {
  const { graph, engine } = pureBranches(async () => { throw Error('private'); });
  const run = await engine.start(graph, input);
  assert.equal(run.failures!.length, 2);
  const id = run.failures![0].failureId;
  assert.throws(() => engine.retry(run, id), /MULTIPLE_FAILURES/);
  engine.command(run, 'cancel');
  await engine.pump(run);
  assert.equal(run.status, 'cancelled');
  assert.ok(run.failures!.every(f => f.status === 'abandoned'));
  assert.throws(() => engine.retry(run, id), /INVALID_STATE/);
});

test('提交重试后丢失通知，重启沿用已登记尝试且只提交一次', async () => {
  let calls = 0;
  const { graph, engine, store } = pureBranches(async ({ node, input }) => {
    if (node.id === 'save' && ++calls === 1) throw Error('private');
    return { status: 'completed', output: input };
  });
  const run = await engine.start(graph, input);
  const id = engine.retry(run, run.failures![0].failureId);
  const next = engine.restore(store.load(run.id)!);
  await engine.pump(next);
  assert.equal(next.status, 'completed');
  assert.equal(calls, 2);
  assert.equal(next.attempts!.at(-1)!.id, id);
});

test('图拒绝脚本、错误端口、活引用、环和重复来源', () => {
  for (const change of [
    (g: Graph) => (g.nodes[1].config.script = 'bad'),
    (g: Graph) => (g.nodes[1].config.instanceId = 'bad'),
    (g: Graph) => g.edges.push(data('in', 'save')),
    (g: Graph) => g.edges.push({ kind: 'control', from: 'join', to: 'save' }),
    (g: Graph) => (g.nodes[1].type = 'bad' as Node['type']),
    (g: Graph) => g.edges.pop(),
  ]) {
    const g = structuredClone(base());
    change(g);
    assert.throws(() => validate(g, pass));
  }
});
test('失败和迟到完成的顺序不影响汇合，缺输出直接失败', async () => {
  for (const first of ['save', 'display']) {
    let joined = 0;
    const engine = createWorkflow({
      handlers: handler(async ({ node, input }) => {
        if (node.id === 'join') joined++;
        if (node.id !== first) await new Promise((r) => setImmediate(r));
        return { status: 'completed', output: node.id === 'save' ? {} : input };
      }),
    });
    const run = await engine.start(base(), input);
    assert.equal(run.status, 'failed');
    assert.match(run.reason!, /MISSING_REQUIRED_OUTPUT/);
    assert.equal(joined, 0);
    assert.equal(run.root.slots.display.status, 'completed');
  }
});
test('子图内 Agent 第二轮失败后跨重启复用已完成步骤和原输入', async () => {
  const child: Graph = {
    nodes: [begin, node('edit', 'agent'), node('if', 'condition', {
      inputs: { task: 'String' }, predicate: { op: 'ne', input: 'task', value: 'xx' },
    }), end],
    edges: [data('in', 'edit'), data('edit', 'if'),
      { kind: 'feedback', from: 'if', to: 'edit', map: { task: 'task' }, when: true },
      { ...data('if', 'out'), when: false }],
  };
  const graph: Graph = { nodes: [begin, node('sub', 'subgraph', { graph: child }), end],
    edges: [data('in', 'sub'), data('sub', 'out')] };
  const steps: number[] = [];
  const handlers = handler(({ slot, input }) => {
    if (!slot.state.done) {
      steps.push(slot.round);
      slot.state.done = true;
      if (slot.round === 2) {
        input.task = '污染';
        return { status: 'failed', reason: 'MODEL_ERROR' };
      }
    }
    return { status: 'completed', output: { task: input.task + 'x' } };
  });
  const run = structuredClone(await createWorkflow({ handlers }).start(graph, { task: '' }));
  const engine = createWorkflow({ handlers });
  engine.restore(run);
  assert.equal(run.status, 'paused');
  const failure = run.failures![0];
  assert.equal(failure.round, 2);
  assert.equal(failure.frameId, run.root.slots.sub.child!.id);
  engine.retry(run, failure.failureId);
  await engine.pump(run);
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.root.output, { task: 'xx' });
  assert.deepEqual(steps, [1, 2]);
  assert.equal(run.failures![0].status, 'resolved');
});

test('条件反馈替换调用，额度等待，退出只激活一次', async () => {
  const graph: Graph = {
    nodes: [
      begin,
      node('edit', 'tool'),
      node('if', 'condition', {
        inputs: { task: 'String' },
        predicate: { op: 'ne', input: 'task', value: 'xxx' },
      }),
      end,
    ],
    edges: [
      data('in', 'edit'),
      data('edit', 'if'),
      { kind: 'feedback', from: 'if', to: 'edit', map: { task: 'task' }, when: true },
      { ...data('if', 'out'), when: false },
    ],
  };
  const engine = createWorkflow({
    feedbackLimit: 1,
    handlers: handler(({ input }) => ({ status: 'completed', output: { task: input.task + 'x' } })),
  });
  const run = await engine.start(graph, { task: '' });
  assert.equal(run.status, 'waiting');
  engine.wake(run, run.root.slots.if.id);
  await engine.pump(run);
  assert.equal(run.status, 'completed');
  assert.equal(run.root.output?.task, 'xxx');
  assert.equal(new Set(run.root.history.map((x) => x.id)).size, 4);
});
test('两个子图共享根额度，父节点让出，动态轮次保留历史', async () => {
  let active = 0,
    peak = 0;
  const graph = base();
  for (const n of graph.nodes.slice(1, 3)) {
    n.type = 'subgraph';
    n.config.graph = base();
  }
  const engine = createWorkflow({
    concurrency: 2,
    handlers: handler(async ({ slot, node, input }) => {
      if (node.id === 'join' && slot.state.dynamic !== false && !slot.child && input.a === 'expand')
        return { status: 'expand', graph: base(), input: { task: 'normal' }, version: 1 };
      if (slot.version === 1)
        return { status: 'expand', graph: base(), input: { task: 'again' }, version: 2 };
      peak = Math.max(peak, ++active);
      await new Promise((r) => setImmediate(r));
      active--;
      return { status: 'completed', output: { task: input.task ?? input.a } };
    }),
  });
  const run = await engine.start(graph, input);
  assert.equal(run.status, 'completed');
  assert.equal(peak, 2);
  const dynamic = await engine.start(base(), { task: 'expand' });
  assert.equal(dynamic.status, 'completed');
  assert.equal(dynamic.root.slots.join.version, 2);
  assert.equal(dynamic.root.slots.join.past?.[0].status, 'superseded');
});
test('取消传给活动处理器，迟到答案不能推进', async () => {
  let started!: () => void;
  const ready = new Promise<void>((r) => (started = r));
  const engine = createWorkflow({
    handlers: handler(async ({ signal }) => {
      started();
      await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
      return { status: 'completed', output: input };
    }),
  });
  const run = engine.create(base(), input);
  const pending = engine.pump(run);
  await ready;
  engine.command(run, 'cancel');
  await pending;
  assert.equal(run.status, 'cancelled');
  assert.equal(engine.wake(run, 'answer'), false);
});

test('单次检查点写入失败中断同根并发分支并等待退出，恢复时重读最后提交', async () => {
  const store = memoryStore();
  let once = true,
    stopped = false;
  const engine = createWorkflow({
    store: {
      save(run, event) {
        if (event === 'uncommitted' && once) {
          once = false;
          throw Error('STORE_OFFLINE');
        }
        store.save(run);
      },
    },
    handlers: handler(async ({ node, signal, save, slot, input }) => {
      if (node.id === 'save') {
        await new Promise((r) => setImmediate(r));
        slot.state.bad = true;
        save('uncommitted');
      } else if (node.id === 'display') {
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
        await new Promise((r) => setImmediate(r));
        stopped = true;
        save('late');
      }
      return { status: 'completed', output: input };
    }),
  });
  const run = engine.create(base(), input);
  await assert.rejects(engine.pump(run), /STORE_OFFLINE/);
  assert.ok(stopped);
  const snapshot = store.load(run.id)!;
  assert.equal(snapshot.status, 'running');
  assert.equal(snapshot.root.slots.save.state.bad, undefined);
  assert.equal(snapshot.root.slots.display.status, 'running');
  const restart = createWorkflow({ handlers: pass, store });
  assert.equal((await restart.pump(restart.restore(snapshot))).status, 'completed');
});

const conditionGraph = (type: string, predicate: Predicate): Graph => ({
  nodes: [
    node('in', 'start', { outputs: { task: type } }),
    node('check', 'condition', { inputs: { task: type }, predicate }),
    node('out', 'end', { inputs: { task: type } }),
  ],
  edges: [data('in', 'check'), data('check', 'out')],
});
test('条件谓词在定义阶段校验端口类型和比较值', () => {
  for (const op of ['and', 'or', 'not']) {
    const broken = { op, input: 'task', value: 'x' } as Predicate;
    assert.throws(() => validate(conditionGraph('String', broken), pass), /INVALID_PREDICATE/);
  }
  const invalid: [string, Predicate][] = [
    ['String', { op: 'gt', input: 'task', value: 5 }],
    ['String', { op: 'eq', input: 'task', value: 5 }],
    ['String', { op: 'contains', input: 'task', value: 5 }],
    ['Number', { op: 'lt', input: 'task', value: '5' }],
    ['Boolean', { op: 'eq', input: 'task', value: 'true' }],
    ['File', { op: 'gt', input: 'task', value: 5 }],
  ];
  for (const [type, predicate] of invalid)
    assert.throws(() => validate(conditionGraph(type, predicate), pass), /INVALID_CONDITION_TYPE/);
  const valid: [string, Predicate][] = [
    ['File', { op: 'contains', input: 'task', value: '.ts' }],
    ['Directory', { op: 'contains', input: 'task', value: 'src' }],
    ['String', { op: 'eq', input: 'task', value: 'x' }],
    ['String', { op: 'contains', input: 'task', value: 'x' }],
    ['Number', { op: 'gte', input: 'task', value: 5 }],
    ['Boolean', { op: 'exists', input: 'task' }],
    ['JSON', { op: 'gt', input: 'task', value: 5 }],
  ];
  for (const [type, predicate] of valid) validate(conditionGraph(type, predicate), pass);
});
test('控制边按来源、目标和分支条件去重', () => {
  const split = conditionGraph('String', { op: 'exists', input: 'task' });
  for (const when of [true, false])
    split.edges.push({ kind: 'control', from: 'check', to: 'out', when });
  validate(split, pass);
  const graph = base();
  graph.edges.push({ kind: 'control', from: 'save', to: 'display' });
  graph.edges.push({ kind: 'control', from: 'save', to: 'display' });
  assert.throws(() => validate(graph, pass), /DUPLICATE_EDGE/);
});
test('等待 ID 和扩展版本在执行前校验', async () => {
  const invalid: [unknown[], RegExp][] = [
    [[], /MISSING_WAIT_SOURCE/],
    [[''], /INVALID_WAIT_SOURCE/],
    [['a', 'a'], /INVALID_WAIT_SOURCE/],
    [[1], /INVALID_WAIT_SOURCE/],
  ];
  for (const [waits, reason] of invalid) {
    const engine = createWorkflow({
      handlers: handler(({ node, input }) =>
        node.id === 'save'
          ? ({ status: 'waiting', waits: waits as string[] } as Outcome)
          : ({ status: 'completed', output: input } as Outcome),
      ),
    });
    const run = await engine.start(base(), input);
    assert.equal(run.status, 'failed');
    assert.match(run.reason!, reason);
  }
  const engine = createWorkflow({
    handlers: handler(({ node, input }) =>
      node.id === 'join'
        ? ({ status: 'expand', graph: base(), input, version: 0 } as Outcome)
        : ({ status: 'completed', output: input } as Outcome),
    ),
  });
  const run = await engine.start(base(), input);
  assert.equal(run.status, 'failed');
  assert.match(run.reason!, /INVALID_VERSION/);
});
test('处理器返回未知状态时按失败处理', async () => {
  for (const result of [null, undefined, 42, { status: 'unknown' }]) {
    const engine = createWorkflow({
      handlers: handler(() => result as unknown as Outcome),
    });
    const run = await engine.start(base(), input);
    assert.equal(run.status, 'failed');
    assert.match(run.reason!, /INVALID_OUTCOME/);
  }
});
test('drain 只能列出可继续的当前节点', async () => {
  const child: Graph = {
    nodes: [
      node('cin', 'start', { outputs: { task: 'String' } }),
      node('block', 'agent'),
      node('cout', 'end', { inputs: { task: 'String' } }),
    ],
    edges: [data('cin', 'block'), data('block', 'cout')],
  };
  const graph: Graph = {
    nodes: [begin, node('parent', 'module'), end],
    edges: [data('in', 'parent'), data('parent', 'out')],
  };
  let calls = 0;
  const engine = createWorkflow({
    handlers: handler(({ node, input }) => {
      if (node.id !== 'parent') return { status: 'blocked', reason: 'STOP' };
      calls++;
      return calls === 1
        ? { status: 'expand', graph: child, input, version: 1 }
        : { status: 'drain', nodes: ['block'] };
    }),
  });
  const run = await engine.start(graph, input);
  assert.equal(run.status, 'failed');
  assert.match(run.reason!, /INVALID_DRAIN/);
});
test('反馈额度必须是正整数', () => {
  for (const limit of [0, -1, 1.5, '1'])
    assert.throws(
      () => createWorkflow({ handlers: pass, feedbackLimit: limit as number }),
      /INVALID_FEEDBACK_LIMIT/,
    );
});
