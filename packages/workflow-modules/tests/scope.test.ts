import test from 'node:test';
import assert from 'node:assert/strict';
import { auditRows, changedLines, scopeReport } from '../src/team/scope';

const scope = { sha: 'previous', tasks: [{ id: 'R1', text: '防止重复提交' }] };
const files = ['表单.ts', 'new.ts', 'icon.png'];
const rows = changedLines(
  files,
  [
    'diff --git a/a b/a',
    '--- a/a',
    '+++ b/a',
    '@@ -8,2 +8,2 @@',
    ' context',
    '-old',
    '+new',
    '@@ -40,0 +41 @@',
    '+unrelated()',
    'diff --git a/b b/b',
    '@@ -0,0 +1 @@',
    '+++count',
    'diff --git a/c b/c',
    'Binary files differ',
  ].join('\n'),
);

test('Git 决定文件与行号，保留同文件疑点、计划外文件与二进制提示', () => {
  assert.deepEqual(
    rows.map((r) => [r.path, r.side, r.line]),
    [
      ['表单.ts', '原版', 9],
      ['表单.ts', '新版', 9],
      ['表单.ts', '新版', 41],
      ['new.ts', '新版', 1],
    ],
  );
  const input = rows.map((_, index) =>
    index === 2
      ? { index, path: 'wrong', line: 1, reason: '无关', impact: '改变配色' }
      : { index, revisionId: 'R1' },
  );
  const report = scopeReport(files, ['new.ts'], rows);
  const audit = auditRows(rows, scope, JSON.stringify(input));
  report.findings.push(...audit.findings);
  assert.equal(audit.warning, undefined);
  assert.deepEqual(
    report.findings.map((f) => f.path),
    ['new.ts', 'icon.png', '表单.ts'],
  );
  assert.equal(report.findings[2].line, 41);
  assert.equal(report.findings[2].text, 'unrelated()');
});

test('缺项、重复、虚构定位、未授权任务与无效输出都要求人工核对', () => {
  const ok = { index: 0, revisionId: 'R1' };
  for (const result of [
    undefined,
    'bad',
    '[]',
    JSON.stringify([ok, ok]),
    '[{"index":3,"revisionId":"R1"}]',
    '[{"index":0,"revisionId":"R2"}]',
    '[{"index":0,"reason":"越界"}]',
  ]) {
    assert.ok(auditRows(rows.slice(0, 1), scope, result).warning);
  }
});
