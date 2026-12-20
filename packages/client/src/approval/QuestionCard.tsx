import { useCallback, useEffect, useRef, useState } from 'react';
import type { Answer } from '@weave/contracts';
import { projects } from '../api/projects';
import { errorCode, simpleError } from '../projects/logic';
import Icon from '../primitives/Icon';
import {
  applyServerDraft,
  cleanAnswers,
  clearLocalDraft,
  draftConflict,
  firstMissingQuestion,
  isSkippable,
  keepLocalDraft,
  loadLocalDraft,
  markDraftSaved,
  serverDraft,
  setChoice,
  storeLocalDraft,
  toggleOption,
  validateQuestion,
  type Choice,
  type DraftRecord,
  type QuestionItem,
} from './questionQueue';

/** Interactions whose failure means the queue moved on and the local draft must not be resubmitted. */
function staleCode(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === 'INTERACTION_CONFLICT' ||
    code === 'INTERACTION_NOT_FOUND' ||
    code === 'RUN_NOT_FOUND' ||
    code === 'INTERACTION_ANSWERED' ||
    code === 'INTERACTION_CANCELLED' ||
    code === 'INTERACTION_INVALIDATED' ||
    (error as { status?: number } | null)?.status === 404
  );
}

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
  online,
  onClose,
  onSubmitted,
  onRefresh,
  onNotice,
}: {
  item: QuestionItem;
  workflowId: string;
  online: boolean;
  onClose: () => void;
  onSubmitted: () => void;
  onRefresh: () => void;
  onNotice?: (message: string) => void;
}) {
  const interaction = item.interaction;
  const [record, setRecord] = useState<DraftRecord>(() => {
    const local = loadLocalDraft(interaction.id);
    if (local) return { answers: local, baseRevision: interaction.revision, dirty: true };
    return { answers: serverDraft(interaction), baseRevision: interaction.revision, dirty: false };
  });
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [syncError, setSyncError] = useState('');
  const [conflictOpen, setConflictOpen] = useState(false);
  const [conflictRevision, setConflictRevision] = useState<number>();
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = card.current;
    const area = element?.parentElement;
    if (!element || !area) return;
    const observer = new ResizeObserver(() => {
      area.style.setProperty('--question-space', element.offsetHeight + 24 + 'px');
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      area.style.removeProperty('--question-space');
    };
  }, []);
  const recordRef = useRef(record);
  recordRef.current = record;
  const timer = useRef<number | undefined>(undefined);
  const saving = useRef(false);
  const alive = useRef(true);
  const saveSeq = useRef(0);
  const question = interaction.questions[page] ?? interaction.questions[0];
  const total = interaction.questions.length;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current !== undefined) window.clearTimeout(timer.current);
      // Flush a pending draft when switching workflow/snapshot or unmounting.
      const latest = recordRef.current;
      if (latest.dirty) {
        storeLocalDraft(interaction.id, latest.answers);
        void projects
          .interactionDraft(interaction.id, cleanAnswers(interaction, latest.answers), latest.baseRevision)
          .catch(() => undefined);
      }
    };
    // The interaction id identifies the card instance; a new queue head remounts via key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interaction.id]);

  const saveDraft = useCallback(
    async (next: DraftRecord) => {
      if (!next.dirty || saving.current) return;
      saving.current = true;
      const seq = ++saveSeq.current;
      try {
        const result = await projects.interactionDraft(
          interaction.id,
          cleanAnswers(interaction, next.answers),
          next.baseRevision,
        );
        if (!alive.current || seq !== saveSeq.current) return;
        clearLocalDraft(interaction.id);
        setRecord((current) =>
          current.answers === next.answers
            ? markDraftSaved(current, result.revision)
            : { ...current, baseRevision: Math.max(current.baseRevision, result.revision) },
        );
        setSyncError('');
      } catch (failure) {
        if (!alive.current) return;
        storeLocalDraft(interaction.id, next.answers);
        if (staleCode(failure)) {
          onNotice?.('这个问题已失效或在别处处理，已刷新待处理队列。');
          onRefresh();
          return;
        }
        setSyncError('草稿同步失败，已保留本地编辑，恢复连接后会自动重试。');
        onRefresh();
      } finally {
        saving.current = false;
      }
    },
    [interaction, onNotice, onRefresh],
  );

  // Adopt a newer server draft only when there are no local edits; otherwise flag the conflict.
  useEffect(() => {
    const current = recordRef.current;
    if (!draftConflict(interaction, current)) {
      if (conflictOpen && interaction.revision <= (conflictRevision ?? 0)) return;
      return;
    }
    if (current.dirty) {
      setConflictOpen(true);
      setConflictRevision(interaction.revision);
      return;
    }
    const adopted = applyServerDraft(interaction);
    setRecord(adopted);
    clearLocalDraft(interaction.id);
  }, [interaction, conflictOpen, conflictRevision]);

  function updateAnswers(next: Answer) {
    setError('');
    setNotice('');
    setConflictOpen(false);
    setRecord((current) => ({ ...current, answers: next, dirty: true }));
    storeLocalDraft(interaction.id, next);
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      void saveDraft({ ...recordRef.current, dirty: true });
    }, 700);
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
    setError('');
    setPage(next);
  }

  async function submit() {
    if (busy || !online) return;
    const missing = firstMissingQuestion(interaction, record.answers);
    if (missing !== undefined) {
      setPage(missing);
      const target = interaction.questions[missing];
      const result = validateQuestion(interaction, record.answers, missing);
      setError(
        result.error ??
          `请先完成第 ${missing + 1} 题：${target?.question ?? '必答题'}（必答题不能跳过）`,
      );
      return;
    }
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    }
    setBusy(true);
    setError('');
    setNotice('');
    const answers = cleanAnswers(interaction, record.answers);
    try {
      await projects.interactionAnswer(interaction.id, answers, record.baseRevision);
      clearLocalDraft(interaction.id);
      setRecord((current) => ({ ...current, answers, dirty: false }));
      onSubmitted();
    } catch (failure) {
      storeLocalDraft(interaction.id, record.answers);
      if (staleCode(failure)) {
        onNotice?.('这个问题已失效或在别处处理，已刷新待处理队列。');
        onRefresh();
        onSubmitted();
        return;
      }
      setError(simpleError(failure, '提交回答失败，已保留本地编辑，请重试。'));
      onRefresh();
    } finally {
      setBusy(false);
    }
  }

  function close() {
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    }
    storeLocalDraft(interaction.id, record.answers);
    if (record.dirty) {
      void projects
        .interactionDraft(interaction.id, cleanAnswers(interaction, record.answers), record.baseRevision)
        .then((result) => {
          if (!alive.current) return;
          clearLocalDraft(interaction.id);
          setRecord((current) => markDraftSaved(current, result.revision));
        })
        .catch(() => undefined);
    }
    onClose();
  }

  async function resolveConflict(loadServer: boolean) {
    if (loadServer) {
      const adopted = applyServerDraft(interaction);
      clearLocalDraft(interaction.id);
      setRecord(adopted);
      setPage(0);
    } else {
      setRecord((current) => keepLocalDraft(interaction, current));
    }
    setConflictOpen(false);
    setError('');
    if (!loadServer) await saveDraft({ ...recordRef.current, baseRevision: interaction.revision, dirty: true });
  }

  const label = item.label ?? item.node ?? '节点';
  const answersForQuestion = choiceFor(question.id);
  const options = question.options ?? [];
  const customAllowed = question.type === 'text' || question.allow_custom === true;
  const skippable = isSkippable(question);
  const index = page + 1;
  const last = page === total - 1;
  const workflowLabel = workflowId ? item.workflowId || workflowId : item.workflowId;

  return (
    <section
      ref={card}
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
            disabled={page === 0}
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
            onClick={close}
          >
            <Icon name="x-lg" size={13} />
          </button>
        </span>
      </header>
      {conflictOpen && (
        <div className="question-card-conflict" role="alert">
          <p>
            其他窗口已保存更新版本（v{interaction.revision}）。当前填写的内容已保留，请选择要采用的内容。
          </p>
          <div className="row">
            <button type="button" className="proj-btn" onClick={() => void resolveConflict(true)}>
              载入新版草稿
            </button>
            <button type="button" className="proj-btn" onClick={() => void resolveConflict(false)}>
              保留我的内容继续编辑
            </button>
          </div>
        </div>
      )}
      <div className="question-card-body">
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
      {error && (
        <p className="proj-alert question-card-error" role="alert">
          {error}
        </p>
      )}
      {syncError && (
        <p className="question-card-sync" role="status">
          {syncError}
        </p>
      )}
      {notice && (
        <p className="question-card-notice" role="status">
          {notice}
        </p>
      )}
      {!online && <p className="question-card-offline">正在重新连接，恢复后可提交回答；已填写内容保存在本窗口。</p>}
      <footer className="question-card-foot">
        <span className="question-card-foot-left">
          {skippable && (
            <button type="button" className="proj-btn" disabled={busy} onClick={skipQuestion}>
              跳过
            </button>
          )}
        </span>
        <span className="question-card-foot-right">
          <button type="button" className="proj-btn" disabled={busy} onClick={() => goPage(page - 1)}>
            上一步
          </button>
          {last ? (
            <button
              type="button"
              className="proj-btn primary"
              disabled={busy || !online}
              onClick={() => void submit()}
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
