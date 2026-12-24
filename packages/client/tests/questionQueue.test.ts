import assert from 'node:assert/strict';
import test from 'node:test';
import type { Answer, Interaction, PublicFrame, PublicSlot } from '@weave/contracts';
import type { RunSnapshot } from '../src/run/types';
import {
  answerComplete,
  applyServerDraft,
  choiceCount,
  cleanAnswers,
  clearLocalDraft,
  dismissKey,
  draftConflict,
  firstMissingQuestion,
  isChoiceAnswered,
  isQuestionInteraction,
  isSkippable,
  keepLocalDraft,
  loadLocalDraft,
  localDraft,
  markDraftError,
  markDraftSaved,
  questionHead,
  questionPosition,
  questionQueue,
  sameAnswers,
  serverDraft,
  setChoice,
  storeLocalDraft,
  toggleOption,
  validateQuestion,
} from '../src/approval/questionQueue';

const slot = (id: string, nodeId: string, status: PublicSlot['status'] = 'waiting'): PublicSlot => ({
  id,
  node: nodeId,
  status,
  round: 1,
});

const frame = (id: string, nodeIds: string[], over: Partial<PublicFrame> = {}): PublicFrame => ({
  id,
  status: 'running',
  graph: {
    nodes: nodeIds.map((nodeId) => ({ id: nodeId, type: 'agent', label: nodeId, config: {} })),
    edges: [],
  },
  slots: [],
  history: [],
  ...over,
});

const question = (id: string, over: Partial<Interaction['questions'][number]> = {}) => ({
  id,
  type: 'single_select' as const,
  question: '问题 ' + id,
  required: true,
  options: [
    { id: 'o1', label: '选项一' },
    { id: 'o2', label: '选项二' },
  ],
  ...over,
});

const interaction = (id: string, over: Partial<Interaction> = {}): Interaction => ({
  id,
  source: 's-root',
  kind: 'business',
  title: '提问 ' + id,
  revision: 2,
  status: 'Pending',
  questions: [question('q-' + id)],
  ...over,
});

const snapshot = (
  interactions: Interaction[],
  root: PublicFrame = frame('root', ['a'], { slots: [slot('s-root', 'a')] }),
): RunSnapshot => ({
  id: 'run-1',
  version: 5,
  lastEventSeq: 5,
  status: 'waiting',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: interactions.filter((item) => item.status === 'Pending').length,
  usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
  discussion: [],
  workflow: { name: '流程', graph: root.graph },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: root,
  interactions,
  operations: [],
  actions: [],
  live: true,
});

test('队列只包含当前帧的活动业务提问，保留服务端顺序并解析来源节点', () => {
  const child = frame('child', ['inner'], { slots: [slot('s-child', 'inner')] });
  const historySlot = slot('s-old', 'old');
  const root = frame('root', ['a', 'b'], {
    slots: [
      { ...slot('s-root', 'a'), child },
      { ...slot('s-expanded', 'b', 'expanded'), child },
    ],
    history: [historySlot],
  });
  const queue = questionQueue(
    snapshot(
      [
        interaction('first', { source: 's-root' }),
        interaction('child', { source: 's-child' }),
        interaction('old', { source: 's-old' }),
        interaction('missing', { source: 's-gone' }),
        interaction('answered', { status: 'Answered' }),
        interaction('plan', { kind: 'plan' }),
        interaction('empty', { questions: [] }),
      ],
      root,
    ),
    'wf-1',
  );
  assert.deepEqual(
    queue.map((item) => [item.interaction.id, item.workflowId, item.runId, item.node, item.label]),
    [
      ['first', 'wf-1', 'run-1', 'a', 'a'],
      ['child', 'wf-1', 'run-1', 'inner', 'inner'],
    ],
  );
  assert.equal(isQuestionInteraction(interaction('x')), true);
  assert.equal(isQuestionInteraction(interaction('x', { kind: 'plan' })), false);
  assert.equal(isQuestionInteraction(interaction('x', { questions: [] })), false);
});

test('只显示队首一张卡；手动收起队首后下一题不越过头卡', () => {
  const queue = questionQueue(
    snapshot([interaction('one'), interaction('two')]),
    'wf-1',
  );
  assert.equal(questionHead(queue).item?.interaction.id, 'one');
  assert.equal(questionHead(queue, new Set([dismissKey('wf-1', 'one')])).item, undefined);
  assert.equal(questionHead(queue, new Set([dismissKey('wf-1', 'one')])).hiddenByDismissal, true);
  // Dismissing a later question does not hide the head.
  assert.equal(questionHead(queue, new Set([dismissKey('wf-1', 'two')])).item?.interaction.id, 'one');
  assert.deepEqual(questionPosition(queue, 'one'), { index: 1, total: 2 });
  assert.deepEqual(questionPosition(queue, 'two'), { index: 2, total: 2 });
  assert.equal(questionPosition(queue, 'missing'), undefined);
  assert.deepEqual(questionHead([]), { hiddenByDismissal: false });
});

test('题目校验：必答缺项定位、仅可选题可跳过、选项与自填按 ID 校验', () => {
  const item = interaction('x', {
    questions: [
      question('text', { type: 'text', options: [], required: true }),
      question('single', { options: [{ id: 'o1', label: '甲' }, { id: 'o2', label: '乙' }] }),
      question('multi', {
        type: 'multi_select',
        allow_custom: true,
        options: [{ id: 'm1', label: '一' }, { id: 'm2', label: '二' }],
      }),
      question('optional', { type: 'text', options: [], required: false }),
    ],
  });
  assert.deepEqual(validateQuestion(item, {}, 0), { missing: 0 });
  assert.deepEqual(validateQuestion(item, { text: { text: '  ' } }, 0), { missing: 0 });
  assert.deepEqual(validateQuestion(item, { text: { text: '回答' } }, 0), {});
  assert.equal(isChoiceAnswered(item.questions[0], { text: '回答' }), true);
  assert.equal(isChoiceAnswered(item.questions[0], { skip: true }), false);
  // Required questions cannot be skipped; optional ones can, and only without other content.
  assert.deepEqual(validateQuestion(item, { single: { skip: true } }, 1), { error: '必答题不能跳过。' });
  assert.deepEqual(validateQuestion(item, { optional: { skip: true } }, 3), {});
  assert.deepEqual(validateQuestion(item, { optional: { skip: true, text: 'x' } }, 3), {
    error: '跳过时不要同时填写答案。',
  });
  assert.equal(isSkippable(item.questions[3]), true);
  assert.equal(isSkippable(item.questions[1]), false);
  // Single-select: one option or custom text (when allowed), never both.
  assert.deepEqual(validateQuestion(item, { single: { selected: ['o1'] } }, 1), {});
  assert.deepEqual(validateQuestion(item, { single: { selected: ['o1', 'o2'] } }, 1), {
    error: '单选题只能选择一个选项或填写一项自填内容。',
  });
  assert.deepEqual(validateQuestion(item, { single: { selected: ['o1'] } }, 1), {});
  assert.equal(
    validateQuestion({ ...item, questions: item.questions.map((q, i) => (i === 1 ? { ...q, allow_custom: true } : q)) }, { single: { selected: ['o1'], text: '自填' } }, 1).error,
    '单选题只能选择一个选项或填写一项自填内容。',
  );
  // Unknown / duplicate option ids are rejected; answers are never matched by label or index.
  assert.equal(validateQuestion(item, { single: { selected: ['甲'] } }, 1).error, '选项无效，请重新选择。');
  assert.equal(validateQuestion(item, { multi: { selected: ['m1', 'm1'] } }, 2).error, '选项无效，请重新选择。');
  assert.equal(validateQuestion(item, { multi: { selected: ['m1'] } }, 2).error, undefined);
  assert.equal(validateQuestion(item, { multi: { selected: ['m1', 'm2'], text: '其他' } }, 2).error, undefined);
  // Self-filled content is only allowed when the question permits it.
  const noCustom = { ...item, questions: item.questions.map((q, i) => (i === 2 ? { ...q, allow_custom: false } : q)) };
  assert.equal(validateQuestion(noCustom, { multi: { text: '自填' } }, 2).error, '该题不支持自填内容。');

  // Locate the first missing required question across the group.
  assert.equal(firstMissingQuestion(item, { text: { text: '回答' } }), 1);
  assert.equal(answerComplete(item, { text: { text: '回答' }, single: { selected: ['o2'] }, multi: { selected: ['m1'] } }), true);
  // The required multi-select is still unanswered, so the group is incomplete.
  assert.equal(answerComplete(item, { text: { text: '回答' }, single: { selected: ['o2'] } }), false);
  assert.equal(firstMissingQuestion(item, { text: { text: '回答' }, single: { selected: ['o2'] } }), 2);
});

test('提交前清理答案：只保留已知题目/选项与合法的跳过', () => {
  const item = interaction('x', {
    questions: [
      question('single', { options: [{ id: 'o1', label: '甲' }, { id: 'o2', label: '乙' }] }),
      question('text', { type: 'text', options: [], required: false }),
      question('multi', { type: 'multi_select', allow_custom: true, options: [{ id: 'm1', label: '一' }] }),
    ],
  });
  const cleaned = cleanAnswers(item, {
    single: { selected: ['o1', 'ghost', 'o1'], text: '应丢弃' },
    text: { text: '   ' },
    multi: { selected: ['m1'], text: ' 自填 ' },
    unknown: { text: '丢弃' },
  });
  assert.deepEqual(cleaned, {
    single: { selected: ['o1'] },
    text: {},
    multi: { selected: ['m1'], text: ' 自填 ' },
  });
  assert.deepEqual(cleanAnswers(item, { text: { skip: true } }), { text: { skip: true } });
  assert.deepEqual(cleanAnswers(item, { single: { skip: true } }), { single: {} });
});

test('选择操作按题目与选项 ID 更新，单选/多选语义不依赖文本或序号', () => {
  const single = question('single');
  const multi = question('multi', { type: 'multi_select' });
  const answers: Answer = {};
  const picked = toggleOption(single, answers, 'o2', true);
  assert.deepEqual(picked, { single: { selected: ['o2'], skip: false } });
  const changed = toggleOption(single, picked, 'o1', true);
  assert.deepEqual(changed, { single: { selected: ['o1'], skip: false } });
  const many = toggleOption(multi, toggleOption(multi, answers, 'o1', true), 'o2', true);
  assert.deepEqual(many, { multi: { selected: ['o1', 'o2'], skip: false } });
  assert.deepEqual(toggleOption(multi, many, 'o1', false), { multi: { selected: ['o2'], skip: false } });
  assert.deepEqual(setChoice(answers, 'single', { text: '自填' }), { single: { text: '自填' } });
});

test('草稿同步：以 revision 判断冲突，冲突时不丢弃本地编辑', () => {
  const item = interaction('x', { draft: { 'q-x': { selected: ['o1'] } }, revision: 4 });
  assert.deepEqual(serverDraft(item), { 'q-x': { selected: ['o1'] } });
  const fresh = localDraft(item, undefined);
  assert.deepEqual(fresh, { answers: { 'q-x': { selected: ['o1'] } }, baseRevision: 4, dirty: false });
  const local = { answers: { 'q-x': { selected: ['o2'] } }, baseRevision: 4, dirty: true };
  // Same revision: local edits win and no conflict is flagged.
  assert.equal(draftConflict(item, local), false);
  assert.equal(localDraft(item, local).answers['q-x'].selected?.[0], 'o2');
  // Newer server revision with local edits: flag conflict, keep local, adopt the server revision marker.
  const serverNewer = { ...item, revision: 6, draft: { 'q-x': { selected: ['o1'] } } };
  assert.equal(draftConflict(serverNewer, local), true);
  const kept = keepLocalDraft(serverNewer, local);
  assert.deepEqual(kept.answers, local.answers);
  assert.equal(kept.baseRevision, 6);
  assert.equal(kept.dirty, true);
  assert.equal(draftConflict(serverNewer, kept), false);
  // Adopting the server draft after a conflict replaces local edits with the newest revision.
  assert.deepEqual(applyServerDraft(serverNewer), {
    answers: { 'q-x': { selected: ['o1'] } },
    baseRevision: 6,
    dirty: false,
  });
  assert.deepEqual(markDraftSaved(kept, 7), { answers: local.answers, baseRevision: 7, dirty: false });
  assert.deepEqual(markDraftError(kept, '同步失败'), {
    answers: local.answers,
    baseRevision: 6,
    dirty: true,
    error: '同步失败',
  });
});

test('畸形草稿答案不使答案处理函数崩溃，非法值按未填处理', () => {
  const makeItem = (type: 'text' | 'single_select' | 'multi_select'): Interaction => ({
    id: 'i1',
    source: 's',
    kind: 'business',
    title: 't',
    revision: 1,
    status: 'Pending',
    questions: [
      {
        id: 'q1',
        type,
        question: 'Q',
        required: false,
        options: [
          { id: 'o1', label: 'A' },
          { id: 'o2', label: 'B' },
        ],
      },
    ],
  });
  // 来自旧版本/被篡改的 sessionStorage 草稿：text 不是字符串、selected 不是数组
  const malformedText = { q1: { text: 123 } } as unknown as Answer;
  const malformedSelected = { q1: { selected: 'notarray' } } as unknown as Answer;

  for (const item of [makeItem('text'), makeItem('single_select'), makeItem('multi_select')]) {
    assert.doesNotThrow(() => choiceCount(malformedText.q1));
    assert.doesNotThrow(() => choiceCount(malformedSelected.q1));
    assert.doesNotThrow(() => validateQuestion(item, malformedText, 0));
    assert.doesNotThrow(() => validateQuestion(item, malformedSelected, 0));
    assert.doesNotThrow(() => firstMissingQuestion(item, malformedText));
    assert.doesNotThrow(() => answerComplete(item, malformedSelected));
    // cleanAnswers 是渲染/保存路径上最关键的清洗步骤，必须能消化畸形值
    const cleanedText = cleanAnswers(item, malformedText);
    const cleanedSelected = cleanAnswers(item, malformedSelected);
    assert.deepEqual(cleanedText, { q1: {} });
    assert.deepEqual(cleanedSelected, { q1: {} });
  }
});

test('sameAnswers 忽略对象键顺序，只比较实际内容', () => {
  const left: Answer = {
    q1: { selected: ['o1'] },
    q2: { text: 'hello' },
  };
  const reordered: Answer = {
    q2: { text: 'hello' },
    q1: { selected: ['o1'] },
  };
  assert.equal(sameAnswers(left, reordered), true);

  // 嵌套的 Choice 内部键顺序也不应影响比较结果
  const nestedLeft: Answer = { q1: { selected: ['o1'], text: 'x' } };
  const nestedRight: Answer = { q1: { text: 'x', selected: ['o1'] } };
  assert.equal(sameAnswers(nestedLeft, nestedRight), true);

  // 内容不同仍须判为不等
  assert.equal(sameAnswers(left, { q1: { selected: ['o2'] }, q2: { text: 'hello' } }), false);
  assert.equal(sameAnswers(left, { q1: { selected: ['o1'] } }), false);
});

test('会话内草稿备份：保存、恢复与清理', () => {
  const storage = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
    key: () => null,
    length: 0,
  } as Storage;
  const original = (globalThis as { sessionStorage?: Storage }).sessionStorage;
  (globalThis as { sessionStorage?: Storage }).sessionStorage = fakeStorage;
  try {
    assert.equal(loadLocalDraft('i1'), undefined);
    storeLocalDraft('i1', { q1: { text: '未提交的草稿' } });
    assert.deepEqual(loadLocalDraft('i1'), { q1: { text: '未提交的草稿' } });
    clearLocalDraft('i1');
    assert.equal(loadLocalDraft('i1'), undefined);
  } finally {
    if (original === undefined) delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    else (globalThis as { sessionStorage?: Storage }).sessionStorage = original;
  }
});
