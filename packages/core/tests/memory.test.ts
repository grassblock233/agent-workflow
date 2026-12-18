import test from 'node:test';
import assert from 'node:assert/strict';
import { appendMemory, emptyPool, type MemoryEntry } from '../src/memory/pool';

const entry = (id: string, text: string): MemoryEntry => ({
  id, text, writer: { nodeId: 'agent', name: '写入者' }, createdAt: '2026-12-18T00:00:00Z',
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
