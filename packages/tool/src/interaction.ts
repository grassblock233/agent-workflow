import { randomUUID } from 'node:crypto';
export type ReviewIssue = {
  id: string;
  title: string;
  severity: 'critical' | 'major' | 'minor' | 'suggestion';
  reason: string;
  impact?: string;
  suggestion?: string;
  locations: { path: string; line?: number }[];
  evidenceRefs: string[];
  previousIssueId?: string;
  inheritedRisk?: string;
};
export type ReviewBinding = {
  runId: string; frameId: string; judgeSlotId: string; reviewId: string;
  candidateSha: string; designDigest: string; round: number;
};
export type RevisionCheck = { revisionId: string; resolved: boolean; evidenceRefs: string[]; result: string };
export type ReviewDetails = {
  previousScope?: RevisionScope;
  checks?: RevisionCheck[];
  unresolved?: { title: string; action: 'defer' | 'accept_risk' }[];
  binding: ReviewBinding; node: string; text: string; issues: ReviewIssue[];
  policy: { initial?: 'none' | 'all' | 'critical'; additions?: boolean; acceptRisk?: boolean };
  problem?: string; used: number; evidence: {ref:string; tool:string; success:boolean; code?:number; excerpt?:string}[];
};
export type ReviewReply = {
  binding: ReviewBinding; requestId: string;
  action: 'revise' | 'recheck' | 'accept_current' | 'cancel';
  reason?: string;
  acknowledgedIssueIds?: string[];
  decisions: { issueId: string; action: 'fix' | 'defer' | 'accept_risk'; instruction?: string; reason?: string }[];
  additions: { text: string; location?: string; acceptance?: string }[];
  generalInstruction?: string;
};
export type RevisionScope = {
  sha: string; tasks: { id: string; issueId?: string; text: string; location?: string; acceptance?: string; instruction?: string }[];
  generalInstruction?: string;
};
export type Question = {
  type: 'text' | 'single_select' | 'multi_select';
  question: string;
  required?: boolean;
  allow_custom?: boolean;
  options?: { label: string; recommended?: boolean }[];
};
export type Prompt = { kind: string; title: string; details?: unknown; questions: Question[] };
export type Choice = { text?: string; selected?: string[]; skip?: boolean };
export type Answer = Record<string, Choice>;
export interface Interaction {
  id: string;
  source: string;
  kind: string;
  title: string;
  details?: unknown;
  revision: number;
  status: 'Pending' | 'Answered' | 'Consumed' | 'Cancelled' | 'Invalidated';
  questions: (Omit<Question, 'options'> & {
    id: string;
    options: { id: string; label: string; recommended?: boolean }[];
  })[];
  draft?: Answer;
  answer?: Answer;
}
export const choose = (kind: string, title: string, labels: string[], details?: unknown): Prompt => ({
  kind,
  title,
  details,
  questions: [{ type: 'single_select', question: title, options: labels.map((label) => ({ label })) }],
});
export function validateQuestions(questions: Question[], maxQuestions = 5, maxOptions = 6) {
  if (!Array.isArray(questions) || !questions.length || questions.length > maxQuestions)
    throw Error('INVALID_QUESTION_COUNT');
  for (const q of questions) {
    if (!q?.question?.trim() || !['text', 'single_select', 'multi_select'].includes(q.type))
      throw Error('INVALID_QUESTION');
    const opts = q.options ?? [];
    if (
      !Array.isArray(opts) ||
      opts.length > maxOptions ||
      opts.some((o) => !o.label?.trim()) ||
      (q.type === 'text' ? opts.length || q.allow_custom : !opts.length)
    )
      throw Error('INVALID_OPTIONS');
    if (q.type === 'single_select' && opts.filter((o) => o.recommended).length > 1)
      throw Error('MULTIPLE_RECOMMENDATIONS');
  }
}
export function interaction(source: string, prompt: Prompt, id: string = randomUUID()): Interaction {
  validateQuestions(prompt.questions, Infinity, Infinity);
  return {
    ...structuredClone(prompt),
    source,
    id,
    status: 'Pending',
    revision: 1,
    questions: prompt.questions.map((q) => ({
      ...q,
      id: randomUUID(),
      options: (q.options ?? []).map((o) => ({ ...o, id: randomUUID() })),
    })),
  };
}
export function submit(item: Interaction, revision: number, answer: Answer, draft = false) {
  if (item.status !== 'Pending' || item.revision !== revision) throw Error('INTERACTION_CONFLICT');
  if (
    !answer ||
    typeof answer !== 'object' ||
    Array.isArray(answer) ||
    Object.keys(answer).some((id) => !item.questions.some((q) => q.id === id))
  )
    throw Error('INVALID_ANSWER');
  for (const q of item.questions) {
    const a = answer[q.id] ?? {};
    if (
      typeof a !== 'object' ||
      Array.isArray(a) ||
      Object.keys(a).some((k) => !['text', 'selected', 'skip'].includes(k)) ||
      (a.text != null && typeof a.text !== 'string') ||
      (a.skip != null && typeof a.skip !== 'boolean')
    )
      throw Error('INVALID_ANSWER');
    const selected = a.selected ?? [];
    if (
      !Array.isArray(selected) ||
      new Set(selected).size !== selected.length ||
      selected.some((id) => !q.options.some((o) => o.id === id))
    )
      throw Error('INVALID_CHOICE');
    const extra = !!a.text?.trim();
    const count = selected.length + Number(extra);
    if (
      (extra && q.type !== 'text' && !q.allow_custom) ||
      (q.type === 'single_select' && count > 1) ||
      (a.skip && (q.required !== false || count))
    )
      throw Error('INVALID_CHOICE');
    if (!draft && !count && q.required !== false) throw Error('ANSWER_REQUIRED');
  }
  if (draft) item.draft = structuredClone(answer);
  else {
    item.answer = structuredClone(answer);
    item.status = 'Answered';
    delete item.draft;
  }
  item.revision++;
}
export function labels(item: Interaction) {
  return item.questions.map((q) => {
    const a = item.answer?.[q.id];
    return [
      ...q.options.filter((o) => a?.selected?.includes(o.id)).map((o) => o.label),
      ...(a?.text?.trim() ? [a.text] : []),
    ];
  });
}
export function consume(item: Interaction) {
  if (item.status !== 'Answered') throw Error('NOT_ANSWERED');
  item.status = 'Consumed';
  item.revision++;
  return labels(item);
}
export function invalidate(item: Interaction, cancel = false) {
  if (item.status === 'Pending' || item.status === 'Answered') {
    item.status = cancel && item.status === 'Pending' ? 'Cancelled' : 'Invalidated';
    item.revision++;
  }
}
