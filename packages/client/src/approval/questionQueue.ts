import type { Answer, Interaction } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { nodeRefs } from '../projects/bottomLogic';
import type { RunSnapshot } from '../run/types';

/** One queued ask_user interaction, resolved to its workflow, run and source node. */
export type QuestionItem = {
  runId: string;
  workflowId: string;
  interaction: Interaction;
  node?: string;
  slotId?: string;
  label?: string;
};

type QueueQuestion = Interaction['questions'][number];
type QuestionShape = Pick<QueueQuestion, 'required' | 'id' | 'type'>;
/** One question's answer value; the contracts package re-exports `Answer`, not `Choice`. */
export type Choice = Answer[string];

export function isQuestionInteraction(item: Interaction): boolean {
  return item.kind === 'business' && Array.isArray(item.questions) && item.questions.length > 0;
}

function currentSlotIds(snapshot: RunSnapshot): Set<string> {
  const ids = new Set<string>();
  // Only current frames/slots can still receive an answer; superseded history frames and past
  // child frames are excluded so a stale question never drives later nodes.
  const visit = (frame: RunSnapshot['graph']) => {
    for (const slot of frame.slots ?? []) {
      ids.add(slot.id);
      if (slot.child) visit(slot.child);
    }
  };
  visit(snapshot.graph);
  return ids;
}

/**
 * Current workflow's question queue, in server reception order.
 *
 * The queue belongs to the workflow's root run and includes questions raised in any subgraph.
 * Interactions whose source slot is no longer part of the current frames (replaced subgraphs,
 * cancelled runs) are dropped so a stale answer can never drive later nodes.
 */
export function questionQueue(
  snapshot: RunSnapshot,
  workflowId: string,
  options: { nodes?: NodeCatalog; dismissed?: ReadonlySet<string> } = {},
): QuestionItem[] {
  const refs = nodeRefs(snapshot, options.nodes);
  const slots = currentSlotIds(snapshot);
  const out: QuestionItem[] = [];
  for (const interaction of snapshot.interactions) {
    if (interaction.status !== 'Pending' || !isQuestionInteraction(interaction)) continue;
    if (!slots.has(interaction.source)) continue;
    const slot = refs.get(interaction.source);
    out.push({
      runId: snapshot.id,
      workflowId,
      interaction,
      ...(slot ? { node: slot.node, slotId: slot.slotId, label: slot.label } : {}),
    });
  }
  return out;
}

export function dismissKey(workflowId: string, interactionId: string): string {
  return workflowId + '|' + interactionId;
}

/**
 * The card only ever shows the queue head. A manually dismissed head stays in place: later
 * questions do not bypass it; it reappears when reopened from 待处理 or after a successful answer.
 */
export function questionHead(
  queue: readonly QuestionItem[],
  dismissed: ReadonlySet<string> = new Set(),
): { item?: QuestionItem; hiddenByDismissal: boolean } {
  const head = queue[0];
  if (!head) return { hiddenByDismissal: false };
  if (dismissed.has(dismissKey(head.workflowId, head.interaction.id)))
    return { hiddenByDismissal: true };
  return { item: head, hiddenByDismissal: false };
}

/** 1-based position of an interaction in the queue, for "current/total" and paging. */
export function questionPosition(
  queue: readonly QuestionItem[],
  interactionId: string,
): { index: number; total: number } | undefined {
  const index = queue.findIndex((item) => item.interaction.id === interactionId);
  if (index < 0) return undefined;
  return { index: index + 1, total: queue.length };
}

export function isSkippable(question: Pick<QuestionShape, 'required'>): boolean {
  return question.required === false;
}

/**
 * Coerce a possibly malformed Choice into its well-typed fields.
 *
 * Drafts restored from sessionStorage (or received from an older client) are JSON.parse'd and
 * only shape-checked as objects; their fields can hold wrong types (e.g. text: 123, selected: 'x').
 * Treating those defensively here keeps rendering and draft-saving from crashing on such data.
 */
function safeChoice(choice: Choice | undefined): { selected: string[]; text: string; skip: boolean } {
  if (!choice || typeof choice !== 'object') return { selected: [], text: '', skip: false };
  return {
    selected: Array.isArray(choice.selected) ? choice.selected.filter((id): id is string => typeof id === 'string') : [],
    text: typeof choice.text === 'string' ? choice.text : '',
    skip: choice.skip === true,
  };
}

export function choiceCount(choice: Choice | undefined): number {
  const { selected, text } = safeChoice(choice);
  return selected.length + (text.trim() ? 1 : 0);
}

export function isChoiceAnswered(
  question: Pick<QuestionShape, 'required'>,
  choice: Choice | undefined,
): boolean {
  if (choice?.skip) return question.required === false;
  return choiceCount(choice) > 0;
}

/** Validate the choice for one question, mirroring the server's submit rules without guessing by text. */
export function validateQuestion(
  item: Interaction,
  answers: Answer,
  index: number,
): { missing?: number; error?: string } {
  const question: QueueQuestion | undefined = item.questions[index];
  if (!question) return { error: '题目不存在。' };
  const raw = answers[question.id] ?? {};
  const { selected, text, skip } = safeChoice(raw);
  // A malformed selected/text (wrong JSON type from a restored draft) is treated as empty rather
  // than crashing; genuine user selections are still checked for duplicates and unknown ids.
  if (raw.selected !== undefined && !Array.isArray(raw.selected))
    return { error: '选项无效，请重新选择。' };
  if (new Set(selected).size !== selected.length)
    return { error: '选项无效，请重新选择。' };
  if (selected.some((id) => !question.options.some((option) => option.id === id)))
    return { error: '选项无效，请重新选择。' };
  const extra = !!text.trim();
  if (raw.text !== undefined && typeof raw.text !== 'string')
    return { error: '自填内容无效，请重新输入。' };
  if (extra && question.type !== 'text' && !question.allow_custom)
    return { error: '该题不支持自填内容。' };
  if (question.type === 'single_select' && selected.length + Number(extra) > 1)
    return { error: '单选题只能选择一个选项或填写一项自填内容。' };
  if (skip && question.required !== false)
    return { error: '必答题不能跳过。' };
  if (skip && choiceCount(raw) > 0) return { error: '跳过时不要同时填写答案。' };
  if (question.required !== false && choiceCount(raw) === 0) return { missing: index };
  return {};
}

/** First required question that still has no valid answer, or undefined when complete. */
export function firstMissingQuestion(item: Interaction, answers: Answer): number | undefined {
  for (let index = 0; index < item.questions.length; index += 1) {
    const result = validateQuestion(item, answers, index);
    if (result.missing !== undefined || result.error) return index;
  }
  return undefined;
}

export function answerComplete(item: Interaction, answers: Answer): boolean {
  return firstMissingQuestion(item, answers) === undefined;
}

/** Keep only known question ids and known option ids before submitting. */
export function cleanAnswers(item: Interaction, answers: Answer): Answer {
  const out: Answer = {};
  for (const question of item.questions) {
    const choice = answers[question.id];
    if (!choice) continue;
    const { selected, text, skip } = safeChoice(choice);
    const next: Choice = {};
    if (question.type === 'text') {
      if (text.trim()) next.text = text;
    } else {
      const known = selected.filter((id) => question.options.some((option) => option.id === id));
      const unique = [...new Set(known)];
      if (unique.length) next.selected = unique;
      if (question.allow_custom && text.trim()) next.text = text;
      if (unique.length === 0 && !next.text && skip && question.required === false)
        next.skip = true;
    }
    if (question.type === 'text' && skip && question.required === false) next.skip = true;
    out[question.id] = next;
  }
  return out;
}

/** Replace one question's choice without matching by display text or list index. */
export function setChoice(answers: Answer, questionId: string, choice: Choice): Answer {
  return { ...answers, [questionId]: choice };
}

/** Toggle an option while preserving multi/single semantics and clearing a custom answer. */
export function toggleOption(
  question: Pick<QuestionShape, 'id' | 'type'>,
  answers: Answer,
  optionId: string,
  checked: boolean,
): Answer {
  const current = answers[question.id] ?? {};
  if (question.type === 'single_select')
    return setChoice(answers, question.id, { selected: [optionId], skip: false });
  const selected = current.selected ?? [];
  const next = checked ? [...new Set([...selected, optionId])] : selected.filter((id) => id !== optionId);
  return setChoice(answers, question.id, { ...current, selected: next, skip: false });
}

/** A per-interaction local draft record. `baseRevision` is the server revision the answers were
 * loaded from; a newer server revision is a conflict and must never silently overwrite local edits. */
export type DraftRecord = {
  answers: Answer;
  baseRevision: number;
  dirty: boolean;
};

export type QuestionDraftMap = Record<string, DraftRecord>;

export function serverDraft(item: Interaction): Answer {
  return item.draft ? structuredClone(item.draft) : {};
}

/**
 * Order-independent deep equality for answers.
 *
 * Question ids are object keys whose insertion order depends on how the answer was produced
 * (cleanAnswers walks the questions array, while a server draft may come from an API call or an
 * older client). JSON.stringify compares key order, so two semantically identical answers could
 * be reported as different and falsely raise a draft conflict in reconcile(). Compare sorted keys
 * recursively instead; arrays keep their order because the option order is meaningful.
 */
export function sameAnswers(left: Answer, right: Answer): boolean {
  const equal = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (Array.isArray(a) || Array.isArray(b))
      return (
        Array.isArray(a) &&
        Array.isArray(b) &&
        a.length === b.length &&
        a.every((value, index) => equal(value, b[index]))
      );
    if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
      const aKeys = Object.keys(a as object).sort();
      const bKeys = Object.keys(b as object).sort();
      return (
        aKeys.length === bKeys.length &&
        aKeys.every((key, index) =>
          key === bKeys[index] && equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
        )
      );
    }
    return false;
  };
  return equal(left, right);
}

/** Build the local draft for an interaction, preferring local edits over the server draft. */
export function localDraft(
  item: Interaction,
  stored: DraftRecord | undefined,
  server: Interaction = item,
): DraftRecord {
  if (stored) return stored;
  return { answers: serverDraft(server), baseRevision: server.revision, dirty: false };
}

/** True when the snapshot carries a newer server revision than the local draft was based on. */
export function draftConflict(item: Interaction, record: DraftRecord): boolean {
  return item.revision > record.baseRevision;
}

/** Adopt the server draft after a conflict; returns the answers to display. */
export function applyServerDraft(item: Interaction): DraftRecord {
  return { answers: serverDraft(item), baseRevision: item.revision, dirty: false };
}

/** Keep local edits after a conflict, but track the newest server revision we have seen. */
export function keepLocalDraft(item: Interaction, record: DraftRecord): DraftRecord {
  return { ...record, baseRevision: item.revision, dirty: true };
}

export function markDraftSaved(record: DraftRecord, revision: number): DraftRecord {
  return { ...record, baseRevision: revision, dirty: false };
}

/** Draft sync failure: keep local edits so no text is lost, and retry later. */
export function markDraftError(record: DraftRecord, error: string): DraftRecord & { error: string } {
  return { ...record, dirty: true, error };
}

const draftPrefix = 'weave.questionDraft.';

export function localDraftKey(interactionId: string): string {
  return draftPrefix + interactionId;
}

/** Session-local backup, used when a draft PUT could not be confirmed before unmount/refresh. */
export function storeLocalDraft(interactionId: string, answers: Answer): void {
  try {
    globalThis.sessionStorage?.setItem(localDraftKey(interactionId), JSON.stringify(answers));
  } catch {
    // Persistence is best-effort; the in-memory draft still protects the current view.
  }
}

export function loadLocalDraft(interactionId: string): Answer | undefined {
  try {
    const raw = globalThis.sessionStorage?.getItem(localDraftKey(interactionId));
    if (!raw) return undefined;
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Answer) : undefined;
  } catch {
    return undefined;
  }
}

export function clearLocalDraft(interactionId: string): void {
  try {
    globalThis.sessionStorage?.removeItem(localDraftKey(interactionId));
  } catch {
    // Ignore storage failures.
  }
}
