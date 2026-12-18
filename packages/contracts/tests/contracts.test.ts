import test from 'node:test';
import assert from 'node:assert/strict';

test('@weave/contracts 仅导出类型，运行时模块为空', async () => {
  const runtime = await import('@weave/contracts');
  assert.deepEqual(Object.keys(runtime), []);
});
