import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewCommand } from '../src/team/stages';
test('独立审查只接受候选目录下的单个前台测试文件', () => {
  const prefix = 'node --permission --allow-fs-read=. --test --experimental-test-isolation=none ';
  const command = prefix + 'test/delete.test.cjs';
  assert.equal(reviewCommand({ command }), true);
  for (const file of [
    '../other.test.js',
    '/tmp/file.test.mjs',
    'file.test.js; echo x',
    '-e',
    './a.test.js',
    'a.test.js\necho x',
    'a.test.js b.test.js',
  ]) {
    assert.equal(reviewCommand({ command: prefix + file }), false);
  }
  for (const extra of [{ background: true }, { cwd: '..' }])
    assert.equal(reviewCommand({ command, ...extra }), false);
});
