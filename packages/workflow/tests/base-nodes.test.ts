import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validate,
  createWorkflow,
  type Graph,
  type Handler,
  type Node,
  type Ports,
} from '@weave/workflow';

const node = (id: string, type: Node['type'], config: Record<string, unknown> = {}): Node => ({
  id,
  type,
  config,
});
function describe(n: Node): Handler {
  if (n.type === 'text')
    return {
      version: 1,
      ports: () => ({ inputs: {}, outputs: { text: 'String' } }),
      execute: () => ({ status: 'completed', output: { text: String(n.config.value ?? 'text') } }),
    };
  if (n.type === 'result')
    return {
      version: 1,
      ports: () => ({ inputs: { text: 'String' }, outputs: {} }),
      execute: () => ({ status: 'completed', output: {} }),
    };
  if (n.type === 'concat') {
    const inputs = { a: 'String', b: 'String' } as Ports;
    return {
      version: 1,
      ports: () => ({ inputs, outputs: { text: 'String' } }),
      execute: ({ input }) => ({
        status: 'completed',
        output: { text: String(input.a) + String(input.b) },
      }),
    };
  }
  if (n.type === 'branch')
    return {
      version: 1,
      ports: () => ({ inputs: { task: 'String' }, outputs: { task: 'String', result: 'String' } }),
      execute: ({ input }) => ({ status: 'completed', output: { ...input, result: 'yes' } }),
    };
  if (n.type === 'merge')
    return {
      version: 1,
      ports: () => ({ inputs: { a: 'String?', b: 'String?' }, outputs: { task: 'String' } }),
      execute: ({ input }) => ({ status: 'completed', output: { task: String(input.a ?? '') } }),
    };
  if (n.type === 'tool')
    return {
      version: 1,
      ports: () => ({ inputs: { task: 'String' }, outputs: { task: 'String' } }),
      execute: ({ input }) => ({
        status: 'completed',
        output: { task: String(input.task) + 'x' },
      }),
    };
  if (n.type === 'end')
    return {
      version: 1,
      ports: () => ({ inputs: { task: 'String' }, outputs: {} }),
      execute: ({ input }) => ({ status: 'completed', output: input }),
    };
  throw Error('UNKNOWN_HANDLER ' + n.id);
}

test('没有入口和出口的基础节点图从源节点运行到完成', async () => {
  const graph: Graph = {
    nodes: [node('say', 'text', { value: 'hello' }), node('show', 'result')],
    edges: [{ kind: 'data', from: ['say', 'text'], to: ['show', 'text'] }],
  };
  validate(graph, describe);
  const run = await createWorkflow({ handlers: describe }).start(graph, {});
  assert.equal(run.status, 'completed');
  assert.equal(run.root.slots.show.status, 'completed');
  assert.equal(run.root.output, undefined);
});

test('常量满足必填端口、连线覆盖常量，草稿允许暂缺', async () => {
  const constant: Graph = {
    nodes: [node('c', 'concat', { constants: { a: 'A' } })],
    edges: [],
  };
  assert.throws(() => validate(constant, describe), /MISSING_REQUIRED_INPUT c\.b/);
  assert.equal(validate(constant, describe, {}, 'root', 'draft'), constant);
  const complete: Graph = {
    nodes: [node('t', 'text', { value: 'B' }), node('c', 'concat', { constants: { a: 'A' } })],
    edges: [{ kind: 'data', from: ['t', 'text'], to: ['c', 'b'] }],
  };
  validate(complete, describe);
  const run = await createWorkflow({ handlers: describe }).start(complete, {});
  assert.equal(run.root.slots.c.output?.text, 'AB');
  const override: Graph = {
    nodes: [
      node('t', 'text', { value: 'Z' }),
      node('c', 'concat', { constants: { a: 'A', b: 'B' } }),
    ],
    edges: [{ kind: 'data', from: ['t', 'text'], to: ['c', 'a'] }],
  };
  const second = await createWorkflow({ handlers: describe }).start(override, {});
  assert.equal(second.root.slots.c.output?.text, 'ZB');
  const wrong: Graph = {
    nodes: [node('c', 'concat', { constants: { a: 1, b: 'B' } })],
    edges: [],
  };
  assert.throws(() => validate(wrong, describe), /PORT_TYPE a String/);
  const unknown: Graph = {
    nodes: [node('c', 'concat', { constants: { z: 'Z' } })],
    edges: [],
  };
  assert.throws(() => validate(unknown, describe), /UNDECLARED_PORT z/);
});

test('分支只激活匹配出口，合并不等待被跳过的分支', async () => {
  const graph: Graph = {
    nodes: [
      node('in', 'text', { value: 'yes' }),
      node('choose', 'branch'),
      node('x', 'result'),
      node('y', 'result'),
      node('join', 'merge'),
    ],
    edges: [
      { kind: 'data', from: ['in', 'text'], to: ['choose', 'task'] },
      { kind: 'data', from: ['choose', 'task'], to: ['x', 'text'], case: 'no' },
      { kind: 'data', from: ['choose', 'task'], to: ['y', 'text'], case: 'yes' },
      { kind: 'data', from: ['choose', 'task'], to: ['join', 'a'] },
    ],
  };
  validate(graph, describe);
  const run = await createWorkflow({ handlers: describe }).start(graph, {});
  assert.equal(run.status, 'completed');
  assert.equal(run.root.slots.x.status, 'skipped');
  assert.deepEqual(run.root.slots.x.skip, {
    kind: 'dependencies', causes: [{ kind: 'condition', source: 'choose', expected: 'no', actual: 'yes' }],
  });
  assert.equal(run.root.slots.y.skip, undefined);
  assert.equal(run.root.slots.y.status, 'completed');
  assert.equal(run.root.slots.join.status, 'completed');
  assert.equal(run.root.slots.join.output?.task, 'yes');
});

test('when 只能来自 condition，case 只能来自 branch', () => {
  const branch: Graph = {
    nodes: [node('in', 'text'), node('b', 'branch')],
    edges: [
      { kind: 'data', from: ['in', 'text'], to: ['b', 'task'] },
      { kind: 'control', from: 'in', to: 'b', when: true },
    ],
  };
  assert.throws(() => validate(branch, describe), /INVALID_BRANCH in/);
  const condition: Graph = {
    nodes: [
      node('in', 'text'),
      node('if', 'condition', {
        inputs: { task: 'String' },
        predicate: { op: 'exists', input: 'task' },
      }),
    ],
    edges: [
      { kind: 'data', from: ['in', 'text'], to: ['if', 'task'] },
      { kind: 'control', from: 'if', to: 'in', case: 'yes' },
    ],
  };
  assert.throws(() => validate(condition, describe), /INVALID_BRANCH if/);
});

test('反馈边的上限只作用于该边，增加额度后可继续', async () => {
  const graph: Graph = {
    nodes: [
      node('in', 'text', { value: '' }),
      node('edit', 'tool'),
      node('if', 'condition', {
        inputs: { task: 'String' },
        predicate: { op: 'ne', input: 'task', value: 'xxx' },
      }),
      node('out', 'end', { inputs: { task: 'String' } }),
    ],
    edges: [
      { kind: 'data', from: ['in', 'text'], to: ['edit', 'task'] },
      { kind: 'data', from: ['edit', 'task'], to: ['if', 'task'] },
      { kind: 'feedback', from: 'if', to: 'edit', map: { task: 'task' }, when: true, limit: 1 },
      { kind: 'data', from: ['if', 'task'], to: ['out', 'task'], when: false },
    ],
  };
  const handlers = (n: Node): Handler => {
    if (n.type === 'condition')
      return {
        ...describe(n),
        version: 1,
        ports: () => ({
          inputs: { task: 'String' },
          outputs: { task: 'String', result: 'Boolean' },
        }),
        execute: ({ input }) => ({
          status: 'completed',
          output: { ...input, result: input.task !== 'xxx' },
        }),
      };
    return describe(n);
  };
  const engine = createWorkflow({ handlers, feedbackLimit: 100 });
  const run = await engine.start(graph, {});
  assert.equal(run.status, 'waiting');
  assert.equal(run.root.slots.if.reason, 'feedback_limit');
  assert.equal(engine.wake(run, run.root.slots.if.id), true);
  await engine.pump(run);
  assert.equal(run.status, 'completed');
  assert.equal(run.root.output?.task, 'xxx');
});

test('新端口类型用于常量与端口声明', () => {
  const handlers = (): Handler => ({
    version: 1,
    ports: () => ({
      inputs: { path: 'File', directory: 'Directory?' },
      outputs: { value: 'File' },
    }),
    execute: () => ({ status: 'completed', output: { value: 'a.txt' } }),
  });
  const missing: Graph = { nodes: [node('f', 'text', { constants: {} })], edges: [] };
  assert.throws(() => validate(missing, handlers), /MISSING_REQUIRED_INPUT f\.path/);
  const ok: Graph = {
    nodes: [node('f', 'text', { constants: { path: 'a.txt', directory: '.' } })],
    edges: [],
  };
  validate(ok, handlers);
  assert.equal(validate(ok, handlers, {}, 'root', 'draft'), ok);
  const bad: Graph = {
    nodes: [node('f', 'text', { constants: { path: 'a.txt', directory: '.', extra: 'x' } })],
    edges: [],
  };
  assert.throws(() => validate(bad, handlers), /UNDECLARED_PORT extra/);
  const wrong: Graph = {
    nodes: [node('f', 'text', { constants: { path: 42, directory: '.' } })],
    edges: [],
  };
  assert.throws(() => validate(wrong, handlers), /PORT_TYPE path File/);
});

test('禁用节点跳过执行且不要求补齐必填输入', async () => {
  const graph: Graph = {
    nodes: [
      node('say', 'text', { value: 'hello' }),
      node('show', 'result', { disabled: true }),
    ],
    edges: [{ kind: 'data', from: ['say', 'text'], to: ['show', 'text'] }],
  };
  validate(graph, describe);
  const run = await createWorkflow({ handlers: describe }).start(graph, {});
  assert.equal(run.status, 'completed');
  assert.equal(run.root.slots.show.status, 'skipped');
  assert.deepEqual(run.root.slots.show.skip, { kind: 'disabled' });
  assert.equal(run.root.slots.show.output, undefined);
  const missing: Graph = {
    nodes: [node('c', 'concat', { constants: { a: 'A' }, disabled: true })],
    edges: [],
  };
  validate(missing, describe);
  const disabled = await createWorkflow({ handlers: describe }).start(missing, {});
  assert.equal(disabled.status, 'completed');
  assert.equal(disabled.root.slots.c.status, 'skipped');
});

test('上游全部跳过会保留各来源，另有有效数据时继续执行', async () => {
  const graph: Graph = {
    nodes: [
      node('a', 'text', { value: 'a', disabled: true }),
      node('b', 'text', { value: 'b', disabled: true }),
      node('join', 'merge'),
    ],
    edges: [
      { kind: 'data', from: ['a', 'text'], to: ['join', 'a'] },
      { kind: 'data', from: ['b', 'text'], to: ['join', 'b'] },
    ],
  };
  const engine = createWorkflow({ handlers: describe });
  const skipped = await engine.start(graph, {});
  assert.deepEqual(skipped.root.slots.join.skip, {
    kind: 'dependencies', causes: [{ kind: 'upstream', source: 'a' }, { kind: 'upstream', source: 'b' }],
  });
  graph.nodes[0].config.disabled = false;
  const active = await engine.start(graph, {});
  assert.equal(active.root.slots.join.status, 'completed');
  assert.equal(active.root.slots.join.skip, undefined);
});
