import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import type { Answer } from '@weave/contracts';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleQuestionMarkIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import { cn } from 'cn';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldLegend,
} from '@/components/ui/field';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { InlineAlert } from '@/components/patterns/inline-alert';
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
 *
 * Positioned as a non-modal canvas panel. The card avoids the open side card and the bottom panel
 * restore strip through sibling-aware utilities; it deliberately draws no backdrop or focus trap.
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
  const fieldId = useId();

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
  const last = page === total - 1;
  const workflowLabel = workflowId ? item.workflowId || workflowId : item.workflowId;
  const multiSelect = question.type === 'multi_select';

  return (
    <section
      onWheel={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      className={cn(
        'question-card absolute bottom-4 start-1/2 z-20 flex w-[min(680px,calc(100%-48px))] -translate-x-1/2 flex-col gap-2 rounded-[min(var(--radius-4xl),24px)] bg-card px-4 pt-3 pb-3.5 text-card-foreground shadow-xl ring-1 ring-foreground/5',
        'max-h-[min(62%,480px)] [@media(max-height:760px)]:max-h-[min(85%,480px)]',
        '[.studio-card:not([data-collapsed=true])_~_&]:start-7 [.studio-card:not([data-collapsed=true])_~_&]:end-[calc(var(--card-space,440px)+28px)] [.studio-card:not([data-collapsed=true])_~_&]:mx-auto [.studio-card:not([data-collapsed=true])_~_&]:w-auto [.studio-card:not([data-collapsed=true])_~_&]:max-w-[680px] [.studio-card:not([data-collapsed=true])_~_&]:translate-x-0',
        '[.studio-canvas-stage:has(>_.studio-bottom-restore)_~_&]:bottom-[var(--studio-bottom-restore-clearance)]',
        'max-[760px]:start-3 max-[760px]:end-3 max-[760px]:w-auto max-[760px]:max-h-[70%] max-[760px]:translate-x-0',
        'max-[760px]:[.studio-card:not([data-collapsed=true])_~_&]:start-3 max-[760px]:[.studio-card:not([data-collapsed=true])_~_&]:end-3 max-[760px]:[.studio-card:not([data-collapsed=true])_~_&]:translate-x-0',
      )}
      role="region"
      aria-label="问题卡片"
      data-question-id={interaction.id}
      data-question-workflow={workflowLabel}
    >
      <header className="question-card-head flex flex-none items-center justify-between gap-2">
        <span className="question-card-title flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <CircleQuestionMarkIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <strong className="truncate text-sm text-foreground">{label}</strong>
          <small className="truncate">{interaction.title || '需要你的回答'}</small>
        </span>
        <span className="question-card-pager flex flex-none items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="上一题"
                  disabled={page === 0}
                  onClick={() => goPage(page - 1)}
                />
              }
            >
              <ChevronLeftIcon />
            </TooltipTrigger>
            <TooltipContent>上一题</TooltipContent>
          </Tooltip>
          <span
            aria-live="polite"
            className="question-card-count min-w-8 text-center text-xs tabular-nums text-muted-foreground"
          >
            {index}/{total}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="下一题"
                  disabled={last}
                  onClick={() => goPage(page + 1)}
                />
              }
            >
              <ChevronRightIcon />
            </TooltipTrigger>
            <TooltipContent>下一题</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="关闭问题卡（保留草稿）"
                  onClick={onClose}
                />
              }
            >
              <XIcon />
            </TooltipTrigger>
            <TooltipContent>关闭（保留草稿，不提交）</TooltipContent>
          </Tooltip>
        </span>
      </header>
      {conflict && server.revision > record.baseRevision && (
        <Alert variant="warning" className="question-card-conflict flex flex-col gap-1.5">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="flex flex-col gap-1.5 text-xs">
            <p className="m-0">
              其他窗口已保存更新版本（v{server.revision}）。当前填写的内容已保留，请选择要采用的内容。
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Button type="button" variant="outline" size="xs" onClick={() => resolveConflict(true)}>
                载入新版草稿
              </Button>
              <Button type="button" variant="outline" size="xs" onClick={() => resolveConflict(false)}>
                保留我的内容继续编辑
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      <div className="question-card-body flex min-h-0 flex-col gap-2 overflow-auto pe-0.5 wrap-anywhere" key={question.id}>
        <p className="question-card-question m-0 text-sm font-semibold leading-normal">
          {question.question}
          {question.required !== false && (
            <Badge variant="warning" className="ms-1.5 align-middle">必答</Badge>
          )}
        </p>
        {options.length > 0 && (
          <FieldSet className="gap-1">
            <FieldLegend className="sr-only">{question.question}</FieldLegend>
            {multiSelect ? (
              <FieldGroup className="question-card-options gap-1">
                {options.map((option, optionIndex) => {
                  const checked = answersForQuestion.selected?.includes(option.id) ?? false;
                  const id = `${fieldId}-${option.id}`;
                  return (
                    <Field
                      key={option.id}
                      orientation="horizontal"
                      data-checked={checked || undefined}
                      className={cn(
                        'question-card-option flex min-h-8 items-center gap-2 rounded-2xl border border-transparent bg-muted/50 px-3 py-1.5',
                        checked && 'is-picked border-primary/40 bg-primary/10',
                      )}
                    >
                      <Checkbox
                        id={id}
                        checked={checked}
                        disabled={busy}
                        aria-label={option.label}
                        onCheckedChange={(next) => chooseOption(option.id, next)}
                      />
                      <span className="question-card-option-index inline-grid size-[18px] shrink-0 place-items-center rounded-md bg-muted text-[11px] text-muted-foreground">
                        {optionIndex + 1}
                      </span>
                      <FieldLabel htmlFor={id} className="min-w-0 flex-1 cursor-pointer font-normal">
                        {option.label}
                      </FieldLabel>
                      {option.recommended && <small className="ms-auto text-warning">推荐</small>}
                    </Field>
                  );
                })}
              </FieldGroup>
            ) : (
              <RadioGroup
                className="question-card-options gap-1"
                aria-label={question.question}
                value={answersForQuestion.selected?.[0] ?? ''}
                onValueChange={(value) => chooseOption(String(value), true)}
              >
                {options.map((option, optionIndex) => {
                  const checked = answersForQuestion.selected?.includes(option.id) ?? false;
                  const id = `${fieldId}-${option.id}`;
                  return (
                    <Field
                      key={option.id}
                      orientation="horizontal"
                      data-checked={checked || undefined}
                      className={cn(
                        'question-card-option flex min-h-8 items-center gap-2 rounded-2xl border border-transparent bg-muted/50 px-3 py-1.5',
                        checked && 'is-picked border-primary/40 bg-primary/10',
                      )}
                    >
                      <RadioGroupItem
                        id={id}
                        value={option.id}
                        disabled={busy}
                        aria-label={option.label}
                      />
                      <span className="question-card-option-index inline-grid size-[18px] shrink-0 place-items-center rounded-md bg-muted text-[11px] text-muted-foreground">
                        {optionIndex + 1}
                      </span>
                      <FieldLabel htmlFor={id} className="min-w-0 flex-1 cursor-pointer font-normal">
                        {option.label}
                      </FieldLabel>
                      {option.recommended && <small className="ms-auto text-warning">推荐</small>}
                    </Field>
                  );
                })}
              </RadioGroup>
            )}
          </FieldSet>
        )}
        {customAllowed && (
          <Field className="question-card-custom gap-1 [@media(max-height:760px)]:[&_textarea]:h-[4.5rem] [@media(max-height:760px)]:[&_textarea]:min-h-12">
            <FieldLabel
              htmlFor={`${fieldId}-custom`}
              className="text-xs font-normal text-muted-foreground"
            >
              {question.type === 'text' ? '回答' : '其他（自填）'}
            </FieldLabel>
            <Textarea
              id={`${fieldId}-custom`}
              rows={question.type === 'text' ? 4 : 2}
              aria-label={question.question}
              value={answersForQuestion.text ?? ''}
              disabled={busy}
              placeholder={question.type === 'text' ? '填写你的回答' : '填写其他内容；与选项互斥（单选题）'}
              onChange={(event) => setCustom(event.target.value)}
            />
          </Field>
        )}
        {options.length > 1 && question.type !== 'text' && options.length <= 6 && (
          <small className="question-card-hint text-xs text-muted-foreground">
            {question.type === 'single_select'
              ? '单选；选择一项或填写自填内容。'
              : '可多选；需要时可在自填区补充。'}
          </small>
        )}
        {question.type === 'text' && question.required === false && (
          <small className="question-card-hint text-xs text-muted-foreground">本题为选答，可跳过。</small>
        )}
      </div>
      {(validationError || error) && (
        <Alert variant="destructive" className="question-card-error">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription>{validationError || error}</AlertDescription>
        </Alert>
      )}
      {syncError && (
        <InlineAlert tone="warning" role="status" className="question-card-sync">
          {syncError}
        </InlineAlert>
      )}
      {!canAnswer && (
        <InlineAlert
          tone="warning"
          role="status"
          className="question-card-offline"
          action={{ label: '重新连接', onClick: onRefresh }}
        >
          暂时无法同步任务，已保留本窗口的回答。
        </InlineAlert>
      )}
      <footer className="question-card-foot flex flex-none items-center justify-between gap-2">
        <span className="question-card-foot-left inline-flex gap-1.5">
          {skippable && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={skipQuestion}>
              跳过
            </Button>
          )}
        </span>
        <span className="question-card-foot-right inline-flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || page === 0}
            onClick={() => goPage(page - 1)}
          >
            上一步
          </Button>
          {last ? (
            <Button
              type="button"
              size="sm"
              disabled={busy || !canAnswer || conflict}
              onClick={submit}
            >
              {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
              {busy ? '正在提交…' : '提交'}
            </Button>
          ) : (
            <Button type="button" size="sm" disabled={busy} onClick={() => goPage(page + 1)}>
              下一步
            </Button>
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
