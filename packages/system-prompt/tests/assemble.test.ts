import test from 'node:test';
import assert from 'node:assert/strict';
import { assemblePrompt, basePrompt } from '@weave/system-prompt';

test('按顺序和稳定 ID 渲染，跳过空段，保留原文并合并共享指导', () => {
  const role = '  原文 {{role}}  ';
  const available = new Set(['read']);
  const files = { id: 'files', order: 300, render: (names: ReadonlySet<string>) => names.has('read') ? '查阅' : '' };
  const other = { id: 'other', order: 300, render: () => '补充' };
  const empty = { id: 'empty', order: 400, render: () => '  ' };
  const result = assemblePrompt(role, available, [other, files, files, empty], '交付');
  assert.deepEqual(result.sections.map(({ id }) => id), ['base', 'role', 'files', 'other', 'delivery']);
  assert.equal(result.system, [basePrompt, role, '查阅', '补充', '交付'].join('\n\n'));
  assert.throws(() => assemblePrompt(role, available, [files, { ...files }]), /GUIDANCE_CONFLICT files/);
});
