import test from 'node:test';
import assert from 'node:assert/strict';
import { batch, dispatch, Registry, type ToolContext } from '@weave/tool';
import type { Execution, Graph, Node } from '@weave/workflow';
import { memoryTools, type MemoryState } from '../src/memory/tools';
import { appendMemory, codePoints, emptyPool, type MemoryEntry } from '../src/memory/pool';

const entry = (id: string, text: string): MemoryEntry => ({
  id, text, writer: { nodeId: 'agent', name: '写入者' }, createdAt: '2026-12-18T00:00:00Z',
});

test('codePoints 按 Unicode 码点计数，与 Array.from 语义一致', () => {
  for (const text of ['', 'abc', '中😀', '👨‍👩‍👧‍👦', 'e\u0301', 'a😀b中']) {
    assert.equal(codePoints(text), Array.from(text).length);
  }
});

test('双重容量按 Unicode 码点整条淘汰，拒绝超长时保持已有内容', () => {
  const capacity = { maxEntries: 3, maxChars: 10 };
  const before = ['AAA', 'BBBB', 'CC'].reduce((pool, text) => appendMemory(pool, entry(text, text), capacity), emptyPool());
  const after = appendMemory(before, entry('new', 'DDDDD'), capacity);
  assert.deepEqual(after.entries.map(({ text }) => text), ['CC', 'DDDDD']);
  assert.equal(after.chars, 7);

  const small = { maxEntries: 2, maxChars: 4 };
  const one = appendMemory(emptyPool(), entry('first', '中😀'), small);
  const two = appendMemory(one, entry('second', '中😀'), small);
  assert.equal(two.chars, 4);
  assert.deepEqual(two.entries.map(({ id }) => id), ['first', 'second']);
  const three = appendMemory(two, entry('third', '字'), small);
  assert.deepEqual(three.entries.map(({ id }) => id), ['second', 'third']);
  assert.equal(three.chars, 3);
  assert.throws(() => appendMemory(three, entry('big', '😀😀😀😀😀'), small), /MEMORY_ENTRY_TOO_LARGE/);
  assert.deepEqual(three.entries.map(({ id }) => id), ['second', 'third']);
  const byCount = appendMemory(three, entry('fourth', 'a'), { ...small, maxChars: 100 });
  assert.deepEqual(byCount.entries.map(({ id }) => id), ['third', 'fourth']);
});

test('两个调用共享写入顺序，淘汰后重放回执，检查点失败可重试', async () => {
  const first = { id: 'first', type: 'agent', config: {} } as const;
  const second = { id: 'second', type: 'agent', config: {} } as const;
  const graph: Graph = {
    nodes: [first, second, { id: 'pool', type: 'memory', config: { name: '共享', maxEntries: 2 } }],
    edges: [
      { kind: 'memory', from: ['pool', 'write'], to: ['first', 'memory'] },
      { kind: 'memory', from: ['pool', 'write'], to: ['second', 'memory'] },
    ],
  };
  const state: MemoryState = {};
  let persisted: MemoryState = {};
  let failSave = false;
  const writer = (node: Node, invocationId: string, snapshot: MemoryState) =>
    memoryTools(snapshot, {
      node,
      frame: { id: 'frame', graph },
      save() {
        if (failSave) throw Error('CHECKPOINT_FAILED');
        persisted = structuredClone(snapshot);
      },
    } as Execution, invocationId, node.id, (text) => text)[0];
  const invocation = (key: string): ToolContext => ({
    key,
    callId: key,
    signal: new AbortController().signal,
    afterSave() {},
    intent() {},
  });
  const a = writer(first, 'a', state);
  const b = writer(second, 'b', state);
  const [receipt] = await Promise.all([
    Promise.resolve().then(() => a.execute({ text: '甲' }, invocation('same'))),
    Promise.resolve().then(() => b.execute({ text: '乙' }, invocation('same'))),
  ]);
  assert.deepEqual(persisted.memoryPools?.frame.pool.entries.map(({ text }) => text), ['甲', '乙']);
  await b.execute({ text: '丙' }, invocation('third'));
  assert.deepEqual(persisted.memoryPools?.frame.pool.entries.map(({ text }) => text), ['乙', '丙']);

  const recovered = structuredClone(persisted);
  const resumed = writer(first, 'a', recovered);
  assert.deepEqual(await resumed.execute({ text: '甲' }, invocation('same')), receipt);
  assert.deepEqual(recovered, persisted);
  failSave = true;
  await assert.rejects(async () => resumed.execute({ text: '丁' }, invocation('retry')), /CHECKPOINT_FAILED/);
  assert.deepEqual(recovered, persisted);
  failSave = false;
  await resumed.execute({ text: '丁' }, invocation('retry'));
  assert.deepEqual(persisted.memoryPools?.frame.pool.entries.map(({ text }) => text), ['丙', '丁']);
});

test('工具结果预算下可逐段读回 Unicode 长条目，并跳过最新条目', async () => {
  const worker: Node = { id: 'worker', type: 'agent', config: {} };
  const graph: Graph = {
    nodes: [worker, { id: 'pool', type: 'memory', config: { name: 'P' } }],
    edges: [{ kind: 'memory', from: ['pool', 'read'], to: ['worker', 'memory'] }],
  };
  const text = '中😀"\\\n'.repeat(100);
  const state: MemoryState = { memoryPools: { frame: { pool: {
    entries: [entry('older', '较早短条目'), entry('newest', text)], chars: 506,
  } } } };
  const ctx = { node: worker, frame: { id: 'frame', graph } } as Execution;
  const registry = new Registry(memoryTools(state, ctx, 'invocation', 'reader', (value) => value));
  const read = async (budget: number, ...inputs: Record<string, unknown>[]) => {
    const group = batch(registry, inputs.map((args, index) => ({
      id: 'read-' + index,
      name: 'memory_read',
      arguments: args,
    })), budget);
    await dispatch(group, registry);
    const contents = group.entries.map(({ modelContent }) => modelContent!);
    assert.ok(contents.reduce((size, content) => size + Array.from(content).length, 0) <= budget);
    return contents;
  };
  const [first, other] = (await read(200, { limit: 1 }, { skip: 1, limit: 1 })).map((value) => JSON.parse(value));
  assert.equal(first.entries[0].id, 'newest');
  assert.ok(first.nextOffset > 0);
  assert.equal(first.nextOffset, Array.from(first.entries[0].text).length);
  assert.equal(other.entries[0].id, 'older');
  assert.ok(other.entries[0].text.length > 0);
  const [earlier] = await read(200, { skip: 1, limit: 1 });
  assert.equal(JSON.parse(earlier).entries[0].text, '较早短条目');
  let restored = first.entries[0].text;
  let offset: number | undefined = first.nextOffset;
  while (offset !== undefined) {
    const [content] = await read(200, { entryId: 'newest', offset });
    const result = JSON.parse(content);
    assert.equal(result.offset, offset);
    if (result.nextOffset !== undefined)
      assert.equal(result.nextOffset, offset + Array.from(result.entries[0].text).length);
    restored += result.entries[0].text;
    offset = result.nextOffset;
  }
  assert.equal(restored, text);
  const [whole] = await read(5000, { limit: 1 });
  assert.deepEqual(await read(Array.from(whole).length, { limit: 1 }), [whole]);
});
