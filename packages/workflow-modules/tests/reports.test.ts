import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateChecks,
  reviewAccepted,
  type Check,
  type EvidenceFact,
  type Review,
} from '@weave/workflow-modules/task-execution';
import { importDesign } from '@weave/workflow-modules/shared';
import type { TaskPlan } from '@weave/workflow-modules/task-planning';

const design = importDesign('标题', '正文', ['行为条件', '静态条件']);
const context = new Map([
  ['AC-1', { methods: ['运行 npm test'], kind: 'behavior' as const, commands: ['npm test'] }],
  ['AC-2', { methods: ['查看源码'], kind: 'static' as const, commands: [] }],
]);
const fact = (ref: string, tool: string, extra: Partial<EvidenceFact> = {}): EvidenceFact => ({
  ref,
  tool,
  request: 'r1',
  arguments: {},
  success: true,
  ...extra,
});
const check = (over: Partial<Check> = {}): Check => ({
  criterion: 'AC-1',
  verification: '运行 npm test',
  expected: '测试通过',
  actual: '通过',
  passed: true,
  evidenceRefs: ['s1'],
  commit: 'sha',
  ...over,
});
test('目录枚举不能单独证明行为或静态条件', () => {
  assert.throws(
    () => validateChecks(['AC-1'], [check()], [fact('s1', 'glob')], context),
    /INVALID_EVIDENCE/,
  );
  assert.throws(
    () => validateChecks(['AC-2'], [check({ criterion: 'AC-2' })], [fact('s1', 'glob')], context),
    /INVALID_EVIDENCE/,
  );
});
test('行为条件必须提供声明的命令及成功结果', () => {
  assert.throws(
    () =>
      validateChecks(
        ['AC-1'],
        [check({ evidenceRefs: ['r1'] })],
        [fact('r1', 'read_file')],
        context,
      ),
    /MISSING_VERIFICATION_COMMAND/,
  );
  assert.doesNotThrow(() =>
    validateChecks(
      ['AC-1'],
      [check()],
      [fact('s1', 'shell', { arguments: { command: 'npm test' }, code: 0, confirmed: true })],
      context,
    ),
  );
  assert.throws(
    () =>
      validateChecks(
        ['AC-1'],
        [check()],
        [fact('s1', 'shell', { arguments: { command: 'echo ok' }, code: 0, confirmed: true })],
        context,
      ),
    /VERIFICATION_COMMAND_MISMATCH/,
  );
  assert.throws(
    () =>
      validateChecks(
        ['AC-1'],
        [check()],
        [fact('s1', 'shell', { arguments: { command: 'echo npm test' }, code: 0, confirmed: true })],
        context,
      ),
    /VERIFICATION_COMMAND_MISMATCH/,
  );
});
test('失败命令可以解释失败但不能支持通过', () => {
  const failed = fact('s1', 'shell', { success: false, code: 1, confirmed: true });
  assert.throws(
    () => validateChecks(['AC-1'], [check()], [failed], context),
    /FAILED_EVIDENCE/,
  );
  assert.doesNotThrow(() =>
    validateChecks(['AC-1'], [check({ passed: false, actual: '命令退出码 1' })], [failed], context),
  );
});
test('检查项必须唯一覆盖验收条件且引用本次证据', () => {
  const facts = [fact('s1', 'shell', { arguments: { command: 'npm test' }, code: 0, confirmed: true })];
  assert.throws(
    () => validateChecks(['AC-1', 'AC-2'], [check()], facts, context),
    /MISSING_CHECKS/,
  );
  assert.throws(
    () =>
      validateChecks(
        ['AC-1'],
        [check(), check()],
        facts,
        context,
      ),
    /INVALID_EVIDENCE/,
  );
  assert.throws(
    () => validateChecks(['AC-1'], [check({ evidenceRefs: ['other'] })], facts, context),
    /INVALID_EVIDENCE/,
  );
});
test('证据与候选 SHA 绑定，待确认项不能通过', () => {
  const facts = [fact('s1', 'shell', { arguments: { command: 'npm test' }, code: 0, confirmed: true })];
  assert.throws(
    () => validateChecks(['AC-1'], [check({ commit: 'old' })], facts, context, 'new'),
    /STALE_EVIDENCE/,
  );
  assert.throws(
    () => validateChecks(['AC-1'], [check({ passed: true, actual: '待确认', pending: true, evidenceRefs: [] })], facts, context, 'sha'),
    /PENDING_CHECK_PASSED/,
  );
  assert.doesNotThrow(() =>
    validateChecks(
      ['AC-1'],
      [check({ passed: false, actual: '待确认', pending: true, evidenceRefs: [], commit: 'sha' })],
      facts,
      context,
      'sha',
    ),
  );
});
test('手动条件需要本次用户回答，静态条件可使用源码证据', () => {
  const manual = new Map([
    ['AC-1', { methods: ['人工确认'], kind: 'manual' as const, commands: [] }],
  ]);
  assert.throws(
    () =>
      validateChecks(
        ['AC-1'],
        [check({ evidenceRefs: ['r1'] })],
        [fact('r1', 'read_file')],
        manual,
      ),
    /MANUAL_CONFIRMATION_REQUIRED/,
  );
  assert.doesNotThrow(() =>
    validateChecks(
      ['AC-1'],
      [check({ evidenceRefs: ['a1'] })],
      [fact('a1', 'ask_user')],
      manual,
    ),
  );
  assert.doesNotThrow(() =>
    validateChecks(
      ['AC-2'],
      [check({ criterion: 'AC-2', evidenceRefs: ['r1'] })],
      [fact('r1', 'read_file')],
      context,
    ),
  );
});
test('通过判定核对问题、版本、候选 SHA 与逐项证据字段', () => {
  const plan = {
    id: 'p',
    version: 2,
    design: { id: design.id, version: 1 },
    tasks: [],
    deferred: [],
  } as unknown as TaskPlan;
  const valid = (over: Partial<Review> = {}): Review => ({
    design: { id: design.id, version: 1 },
    plan: { id: 'p', version: 2 },
    candidate: 'sha',
    passed: true,
    summary: '通过',
    checks: [check(), check({ criterion: 'AC-2', evidenceRefs: ['r1'], commit: 'sha' })],
    issues: [],
    ...over,
  });
  assert.equal(
    reviewAccepted(
      valid(),
      design,
      plan,
      'sha',
    ),
    true,
  );
  assert.equal(reviewAccepted(valid({ issues: [{ criterion: 'AC-1', reason: '问题', blocking: false }] }), design, plan, 'sha'), false);
  assert.equal(reviewAccepted(valid({ plan: { id: 'p', version: 1 } }), design, plan, 'sha'), false);
  assert.equal(reviewAccepted(valid({ candidate: 'other' }), design, plan, 'sha'), false);
  assert.equal(
    reviewAccepted(
      valid({
        checks: [
          check({ commit: 'old' }),
          check({ criterion: 'AC-2', evidenceRefs: ['r1'], commit: 'sha' }),
        ],
      }),
      design,
      plan,
      'sha',
    ),
    false,
  );
  assert.equal(
    reviewAccepted(
      valid({
        checks: [
          check({ pending: true, passed: false }),
          check({ criterion: 'AC-2', evidenceRefs: ['r1'], commit: 'sha' }),
        ],
      }),
      design,
      plan,
      'sha',
    ),
    false,
  );
});
