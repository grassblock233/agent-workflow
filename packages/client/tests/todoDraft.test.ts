import assert from 'node:assert/strict';
import test from 'node:test';
import type { Interaction } from '@weave/contracts';
import { projects } from '../src/api/projects';
import { loadLocalDraft, storeLocalDraft } from '../src/approval/questionQueue';
import { todoDraft, TodoDraft } from '../src/approval/todoDraft';

const baseItem: Interaction = {
  id: 'todo',
  source: 'confirm-node',
  kind: 'confirm',
  title: '请确认',
  status: 'Pending',
  revision: 1,
  questions: [
    { id: 'q', type: 'single_select', question: '是否继续？', options: [{ id: 'yes', label: '确认' }] },
    { id: 'memo', type: 'text', question: '原因', options: [], required: false },
  ],
};
const yes = { q: { selected: ['yes'] } };
const refresh = () => undefined;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('关闭时保存，可在请求完成前重开，提交等待草稿修订号并使用最新输入', async (t) => {
  const item = { ...baseItem, id: 'todo-reopen' };
  let resolveSave!: (saved: Interaction) => void;
  const reply = new Promise<Interaction>((resolve) => { resolveSave = resolve; });
  const save = t.mock.method(projects, 'interactionDraft', () => reply);
  const answer = t.mock.method(projects, 'interactionAnswer', async () => ({
    ...item, revision: 3, status: 'Answered',
  } as const));
  const draft = todoDraft(item);
  const close = draft.subscribe(refresh);
  draft.update(item, true, refresh);
  assert.equal(save.mock.callCount(), 0);
  draft.edit(yes);
  close();
  assert.deepEqual(save.mock.calls[0].arguments, [item.id, yes, 1]);

  const reopened = todoDraft(item);
  assert.equal(reopened, draft);
  const unsubscribe = reopened.subscribe(refresh);
  t.after(unsubscribe);
  const latest = { ...yes, memo: { text: '继续' } };
  reopened.edit(latest);
  const sent = reopened.submit(refresh);
  assert.equal(answer.mock.callCount(), 0);
  reopened.update({ ...item, revision: 2, draft: yes }, true, refresh);
  resolveSave({ ...item, revision: 2, draft: yes });
  assert.equal(await sent, true);
  assert.deepEqual(answer.mock.calls[0].arguments, [item.id, latest, 2]);
  assert.equal(save.mock.callCount(), 1);
});

test('自动保存失败后重连，恢复保存清空后的回答', async (t) => {
  const item = { ...baseItem, id: 'todo-reconnect' };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = { ...item, draft: { memo: { text: '旧内容' } } };
  const persisted = { memo: {} };
  let attempts = 0;
  const save = t.mock.method(projects, 'interactionDraft', async () => {
    if (++attempts === 1) throw Error('offline');
    return { ...item, revision: 2, draft: persisted };
  });
  const draft = new TodoDraft(saved);
  draft.update(saved, true, refresh);
  draft.edit({ memo: { text: '新内容' } });
  draft.edit({ memo: { text: '' } });
  t.mock.timers.tick(699);
  assert.equal(save.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await settle();
  assert.match(draft.snapshot().syncError, /同步失败/);
  draft.update(saved, false, refresh);
  draft.update(saved, true, refresh);
  t.mock.timers.tick(700);
  await settle();
  assert.deepEqual(save.mock.calls.map((call) => call.arguments), [
    [item.id, persisted, 1],
    [item.id, persisted, 1],
  ]);
  assert.equal(draft.snapshot().record.dirty, false);
  assert.equal(draft.snapshot().record.baseRevision, 2);
});

test('另一窗口的更新保留当前输入，用户确认后才用新修订保存', async (t) => {
  const item = { ...baseItem, id: 'todo-conflict' };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const save = t.mock.method(projects, 'interactionDraft', async () => ({ ...item, revision: 3, draft: yes }));
  const draft = new TodoDraft(item);
  draft.update(item, true, refresh);
  draft.edit(yes);
  draft.update({ ...item, revision: 2, draft: { memo: { text: '另一窗口' } } }, true, refresh);
  t.mock.timers.tick(700);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(draft.snapshot().conflict, true);
  assert.deepEqual(draft.snapshot().record.answers, yes);
  draft.resolveConflict(true);
  t.mock.timers.tick(700);
  await settle();
  assert.deepEqual(save.mock.calls[0].arguments, [item.id, yes, 2]);
});

test('提交失败后仍会自动保存尚未同步的输入', async (t) => {
  const item = { ...baseItem, id: 'todo-retry' };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const save = t.mock.method(projects, 'interactionDraft', async () => ({ ...item, revision: 2, draft: yes }));
  t.mock.method(projects, 'interactionAnswer', async () => { throw Error('提交失败'); });
  const draft = todoDraft(item);
  t.after(draft.subscribe(refresh));
  draft.update(item, true, refresh);
  draft.edit(yes);

  assert.equal(await draft.submit(refresh), false);
  t.mock.timers.tick(700);
  await settle();
  assert.deepEqual(save.mock.calls[0].arguments, [item.id, yes, 1]);
  assert.equal(draft.snapshot().record.dirty, false);
});

test('旧问题卡的本地输入与服务器草稿不同，确认保留后再按服务器版本提交', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const item: Interaction = {
    ...baseItem, kind: 'business', id: 'qa-previous', revision: 3, draft: { memo: { text: '另一个窗口' } },
  };
  storeLocalDraft(item.id, yes);
  const answer = t.mock.method(projects, 'interactionAnswer', async () => ({
    ...item, revision: 4, status: 'Answered',
  } as const));
  const draft = new TodoDraft(item);
  draft.update(item, true, refresh);
  assert.deepEqual(draft.snapshot().record.answers, yes);
  assert.equal(draft.snapshot().conflict, true);
  assert.equal(await draft.submit(refresh), false);
  assert.equal(answer.mock.callCount(), 0);
  draft.resolveConflict(true);
  assert.equal(await draft.submit(refresh), true);
  assert.deepEqual(answer.mock.calls[0].arguments, [item.id, yes, 3]);
  assert.equal(loadLocalDraft(item.id), undefined);
});

test('问题卡等待草稿回执时断开，恢复后只能由用户再次提交', async (t) => {
  const item: Interaction = { ...baseItem, kind: 'business', id: 'qa-disconnect' };
  let saved!: (updated: Interaction) => void;
  const saving = new Promise<Interaction>(resolve => { saved = resolve; });
  t.mock.method(projects, 'interactionDraft', () => saving);
  const answer = t.mock.method(projects, 'interactionAnswer', async () => ({
    ...item, revision: 3, status: 'Answered',
  } as const));
  const draft = todoDraft(item);
  const close = draft.subscribe(refresh);
  draft.update(item, true, refresh);
  draft.edit(yes);
  close();
  const reopened = todoDraft(item);
  t.after(reopened.subscribe(refresh));
  const submission = reopened.submit(refresh);
  reopened.update(item, false, refresh);
  const updated = { ...item, draft: yes, revision: 2 };
  saved(updated);
  assert.equal(await submission, false);
  reopened.update(updated, true, refresh);
  assert.equal(answer.mock.callCount(), 0);
  assert.equal(await reopened.submit(refresh), true);
  assert.deepEqual(answer.mock.calls[0].arguments, [item.id, yes, 2]);
});
