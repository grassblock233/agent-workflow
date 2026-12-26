import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Answer } from '@weave/contracts';
import Icon from '../primitives/Icon';
import { todoDraft } from './todoDraft';
import {
  firstMissingQuestion,
  isSkippable,
  setChoice,
  toggleOption,
  validateQuestion,
  type Choice,
  type QuestionItem,
} from './questionQueue';

/**
 * Canvas-bottom paged question card for one ask_user interaction.
 *
 * - Shows one question at a time; paging keeps answers, never submits partial answers.
 * - Close persists the draft without answering; reopening restores local edits.
 * - Required questions must be answered before submit; only explicitly optional questions can be
 *   skipped. Validation locates the first missing question.
 * - A newer server revision never silently overwrites local edits: the reader chooses whether to
 *   load the server draft or keep theirs. A stale interaction stops submitting and refreshes the
 *   queue.
 */
export default function QuestionCard({
  item,
  workflowId,
  canAnswer,
  onClose,
  onRefresh,
}: {
  item: QuestionItem;
  workflowId: string;
  canAnswer: boolean;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const interaction = item.interaction;
  const [draft] = useState(() => todoDraft(interaction));
  const { record, server, conflict, submitting, submitted, error, syncError } =
    useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  useEffect(() => draft.update(interaction, canAnswer, onRefresh), [draft, interaction, canAnswer, onRefresh]);

  const pageKey = 'weave.questionPage.' + interaction.id;
  const [page, setPage] = useState(() => {
    try {
      const saved = sessionStorage.getItem(pageKey);
      return Math.max(0, interaction.questions.findIndex(q => q.id === saved));
    } catch {
      return 0;
    }
  });
  const [validationError, setValidationError] = useState('');
  const busy = submitting || submitted;
  const question = interaction.questions[page] ?? interaction.questions[0];
  const total = interaction.questions.length;

  useEffect(() => {
    try {
      if (submitted || page === 0) sessionStorage.removeItem(pageKey);
      else sessionStorage.setItem(pageKey, question.id);
    } catch {
      // 禁用会话存储时仍可在当前卡片翻页。
    }
  }, [pageKey, page, question.id, submitted]);

  function updateAnswers(next: Answer) {
    setValidationError('');
    draft.edit(next);
  }

  function choiceFor(questionId: string): Choice {
    return record.answers[questionId] ?? {};
  }

  function chooseOption(optionId: string, checked: boolean) {
    updateAnswers(toggleOption(question, record.answers, optionId, checked));
  }

  function setCustom(value: string) {
    const current = choiceFor(question.id);
    updateAnswers(
      setChoice(record.answers, question.id, {
        ...current,
        text: value,
        skip: false,
        ...(question.type === 'single_select' && value.trim() ? { selected: [] } : {}),
      }),
    );
  }

  function skipQuestion() {
    if (!isSkippable(question)) return;
    updateAnswers(setChoice(record.answers, question.id, { skip: true }));
    if (page < total - 1) setPage(page + 1);
  }

  function goPage(next: number) {
    if (next < 0 || next >= total) return;
    setValidationError('');
    setPage(next);
  }

  function submit() {
    if (busy || !canAnswer || conflict) return;
    const missing = firstMissingQuestion(interaction, record.answers);
    if (missing !== undefined) {
      setPage(missing);
      const target = interaction.questions[missing];
      const result = validateQuestion(interaction, record.answers, missing);
      setValidationError(
        result.error ??
          `请先完成第 ${missing + 1} 题：${target?.question ?? '必答题'}（必答题不能跳过）`,
      );
      return;
    }
    setValidationError('');
    void draft.submit(onRefresh);
  }

  function resolveConflict(loadServer: boolean) {
    draft.resolveConflict(!loadServer);
    if (loadServer) setPage(0);
    setValidationError('');
  }

  const label = item.label ?? item.node ?? '节点';
  const answersForQuestion = choiceFor(question.id);
  const options = question.options ?? [];
  const customAllowed = question.type === 'text' || question.allow_custom === true;
  const skippable = isSkippable(question);
  const index = page + 1;
  const first = page === 0;
  const last = page === total - 1;
  const workflowLabel = workflowId ? item.workflowId || workflowId : item.workflowId;

  return (
    <section
      onWheel={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      className="question-card"
      role="region"
      aria-label="问题卡片"
      data-question-id={interaction.id}
      data-question-workflow={workflowLabel}
    >
      <header className="question-card-head">
        <span className="question-card-title">
          <Icon name="question-circle" size={15} />
          <strong>{label}</strong>
          <small>{interaction.title || '需要你的回答'}</small>
        </span>
        <span className="question-card-pager">
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="上一题"
            title="上一题"
            disabled={first}
            onClick={() => goPage(page - 1)}
          >
            <Icon name="chevron-left" size={13} />
          </button>
          <span aria-live="polite" className="question-card-count">
            {index}/{total}
          </span>
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="下一题"
            title="下一题"
            disabled={last}
            onClick={() => goPage(page + 1)}
          >
            <Icon name="chevron-right" size={13} />
          </button>
          <button
            type="button"
            className="studio-icon-btn"
            aria-label="关闭问题卡（保留草稿）"
            title="关闭（保留草稿，不提交）"
            onClick={onClose}
          >
            <Icon name="x-lg" size={13} />
          </button>
        </span>
      </header>
      {conflict && server.revision > record.baseRevision && (
        <div className="question-card-conflict" role="alert">
          <p>
            其他窗口已保存更新版本（v{server.revision}）。当前填写的内容已保留，请选择要采用的内容。
          </p>
          <div className="row">
            <button type="button" className="proj-btn" onClick={() => resolveConflict(true)}>
              载入新版草稿
            </button>
            <button type="button" className="proj-btn" onClick={() => resolveConflict(false)}>
              保留我的内容继续编辑
            </button>
          </div>
        </div>
      )}
      <div className="question-card-body" key={question.id}>
        <p className="question-card-question">
          {question.question}
          {question.required !== false && <small>必答</small>}
        </p>
        {options.length > 0 && (
          <ul className="question-card-options" role={question.type === 'multi_select' ? 'group' : 'radiogroup'}>
            {options.map((option, optionIndex) => {
              const checked = answersForQuestion.selected?.includes(option.id) ?? false;
              return (
                <li key={option.id}>
                  <label className={'question-card-option' + (checked ? ' is-picked' : '')}>
                    <input
                      type={question.type === 'multi_select' ? 'checkbox' : 'radio'}
                      name={'question-' + interaction.id + '-' + question.id}
                      checked={checked}
                      disabled={busy}
                      onChange={(event) => chooseOption(option.id, event.target.checked)}
                    />
                    <span className="question-card-option-index">{optionIndex + 1}</span>
                    <span>{option.label}</span>
                    {option.recommended && <small>推荐</small>}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        {customAllowed && (
          <label className="question-card-custom">
            <span>{question.type === 'text' ? '回答' : '其他（自填）'}</span>
            <textarea
              rows={question.type === 'text' ? 4 : 2}
              aria-label={question.question}
              value={answersForQuestion.text ?? ''}
              disabled={busy}
              placeholder={question.type === 'text' ? '填写你的回答' : '填写其他内容；与选项互斥（单选题）'}
              onChange={(event) => setCustom(event.target.value)}
            />
          </label>
        )}
        {options.length > 1 && question.type !== 'text' && options.length <= 6 && (
          <small className="question-card-hint">
            {question.type === 'single_select'
              ? '单选；选择一项或填写自填内容。'
              : '可多选；需要时可在自填区补充。'}
          </small>
        )}
        {question.type === 'text' && question.required === false && (
          <small className="question-card-hint">本题为选答，可跳过。</small>
        )}
      </div>
      {(validationError || error) && (
        <p className="proj-alert question-card-error" role="alert">
          {validationError || error}
        </p>
      )}
      {syncError && (
        <p className="question-card-sync" role="status">
          {syncError}
        </p>
      )}
      {!canAnswer && (
        <p className="question-card-offline" role="status">
          暂时无法同步任务，已保留本窗口的回答。
          <button type="button" className="proj-btn" onClick={onRefresh}>重新连接</button>
        </p>
      )}
      <footer className="question-card-foot">
        <span className="question-card-foot-left">
          {skippable && (
            <button type="button" className="proj-btn" disabled={busy} onClick={skipQuestion}>
              跳过
            </button>
          )}
        </span>
        <span className="question-card-foot-right">
          {!first && (
            <button type="button" className="proj-btn" disabled={busy} onClick={() => goPage(page - 1)}>
              上一步
            </button>
          )}
          {last ? (
            <button
              type="button"
              className="proj-btn primary"
              disabled={busy || !canAnswer || conflict}
              onClick={submit}
            >
              {busy ? '正在提交…' : '提交'}
            </button>
          ) : (
            <button type="button" className="proj-btn primary" onClick={() => goPage(page + 1)}>
              下一步
            </button>
          )}
        </span>
      </footer>
    </section>
  );
}

/** Stable per-interaction key: a new queue head remounts, while revision updates keep local drafts. */
export function questionCardKey(item: QuestionItem): string {
  return item.workflowId + ':' + item.runId + ':' + item.interaction.id;
}

export { setChoice };
