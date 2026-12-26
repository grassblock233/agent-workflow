import test from 'node:test';
import assert from 'node:assert/strict';
import { preflightError } from '../src/projects/preflight';

test('严格检查识别成功响应内的阻塞项并给出节点位置', () => {
  assert.equal(preflightError({ valid: true }), '');
  assert.ok(preflightError({ valid: false }));
  const issue = { nodeId: 'writer', message: '缺少工具' };
  assert.match(preflightError({ valid: false, issues: [issue, issue] }), /writer：缺少工具.*2 项/);
});
