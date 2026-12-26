import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import type { Answer, Interaction } from '@weave/contracts';
import { TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { CodeBlock, CodeBlockContent } from '@/components/ui/code-block';
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { notifySuccess } from '../lib/notify';
import { toText } from '../api/index';
import PromptDetails from './PromptDetails';
import { todoDraft } from './todoDraft';

const titles: Record<string, string> = {
  business: '业务问题',
  plan: '任务计划',
  team_plan: '执行计划',
  team_stalled: '团队等待',
  team_limit: '退回额度',
  review_mismatch: '审查不一致',
  approval: '操作审批',
  arbitration: '议题裁决',
  baseline: '工作区基线',
  model_interrupted: '模型中断',
  step_limit: '步骤上限',
  feedback_limit: '反馈轮次',
  judge_unresolved: '判断裁决',
  revision: '修订确认',
  freeze: '执行暂停',
  repair: '修复额度',
  reconciliation: '操作核对',
  execution_preview: '确认执行子图',
};
export function responses(item: Interaction, values: Answer) {
  return item.questions
    .map((q) => {
      const a = values[q.id];
      const options = q.options.filter((o) => a?.selected?.includes(o.id)).map((o) => o.label);
      return (
        q.question +
        '\n' +
        (a?.skip ? '已跳过' : [...options, a?.text].filter(Boolean).join('、') || '未回答')
      );
    })
    .join('\n\n');
}

/**
 * Non-question pending form. Values stay controlled by `todoDraft`; fields only associate labels,
 * errors and disabled state. Closing never submits; only the submit action advances the pending item.
 */
export function Todo({
  item,
  refresh,
  online,
}: {
  item: Interaction;
  refresh: () => void;
  online: boolean;
}) {
  const [draft] = useState(() => todoDraft(item));
  const { record, server, conflict, saving, submitting, submitted, error, syncError } =
    useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  const { answers, baseRevision } = record;
  const busy = submitting || submitted || item.status !== 'Pending';
  const notify = notifySuccess;
  const formId = useId();
  useEffect(() => draft.update(item, online, refresh), [draft, item, online, refresh]);
  return (
    <form
      className="todo flex flex-col gap-0"
      onSubmit={(e) => {
        e.preventDefault();
        void draft.submit(refresh).then((sent) => { if (sent) notify('回答已提交'); });
      }}
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b px-2.5 py-2.5">
        <strong className="text-sm font-semibold">{item.title}</strong>
        <small className="text-xs text-muted-foreground">
          {titles[item.kind] ?? item.kind} · v{baseRevision}
        </small>
      </header>
      <div className="todo-body flex min-h-0 flex-col gap-3 overflow-auto px-2.5 py-1">
        {conflict && server.revision > baseRevision && (
          <Alert variant="warning" className="flex flex-col gap-1.5">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription className="flex flex-col gap-1.5">
              <p className="m-0">其他窗口已保存 v{server.revision}。请先核对，当前填写的内容已保留。</p>
              <CodeBlock size="sm">
                <CodeBlockContent wrap className="max-h-40">{toText(server.draft)}</CodeBlockContent>
              </CodeBlock>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => draft.resolveConflict(false)}
                >
                  载入新版草稿
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => draft.resolveConflict(true)}
                >
                  保留我的内容继续编辑
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}
        <PromptDetails item={item} />
        {item.questions.map((q, questionIndex) => {
          const a = answers[q.id] ?? {};
          const change = (v: typeof a) => {
            const next = { ...answers, [q.id]: { ...a, ...v } };
            draft.edit(next);
          };
          const questionId = `${formId}-q${questionIndex}`;
          return (
            <FieldSet key={q.id} disabled={busy} className="gap-2">
              <FieldLegend className="mb-0 text-sm">
                {q.question}
                {q.required === false ? '（选答）' : ' *'}
              </FieldLegend>
              {q.options.length > 0 && (q.type === 'multi_select' ? (
                <FieldGroup className="gap-1.5">
                  {q.options.map((o) => {
                    const id = `${questionId}-${o.id}`;
                    return (
                      <Field key={o.id} orientation="horizontal">
                        <Checkbox
                          id={id}
                          checked={a.selected?.includes(o.id) ?? false}
                          disabled={busy}
                          aria-label={o.label}
                          onCheckedChange={(checked) =>
                            change({
                              selected: checked
                                ? [...new Set([...(a.selected ?? []), o.id])]
                                : a.selected?.filter((id) => id !== o.id),
                              skip: false,
                            })
                          }
                        />
                        <FieldLabel htmlFor={id} className="font-normal">
                          {o.label}
                          {o.recommended && <small className="text-muted-foreground">推荐</small>}
                        </FieldLabel>
                      </Field>
                    );
                  })}
                </FieldGroup>
              ) : (
                <RadioGroup
                  value={a.selected?.[0] ?? ''}
                  onValueChange={(value) =>
                    change({ selected: [String(value)], text: '', skip: false })
                  }
                >
                  {q.options.map((o) => {
                    const id = `${questionId}-${o.id}`;
                    return (
                      <Field key={o.id} orientation="horizontal">
                        <RadioGroupItem id={id} value={o.id} disabled={busy} aria-label={o.label} />
                        <FieldLabel htmlFor={id} className="font-normal">
                          {o.label}
                          {o.recommended && <small className="text-muted-foreground">推荐</small>}
                        </FieldLabel>
                      </Field>
                    );
                  })}
                </RadioGroup>
              ))}
              {(q.type === 'text' || q.allow_custom) && (
                <Textarea
                  aria-label={q.question}
                  value={a.text ?? ''}
                  placeholder={q.type === 'text' ? '输入回答' : '其他选项'}
                  disabled={busy}
                  onChange={(e) =>
                    change({
                      text: e.target.value,
                      skip: false,
                      ...(q.type === 'single_select' ? { selected: [] } : {}),
                    })
                  }
                />
              )}
              {q.required === false && (
                <Field orientation="horizontal">
                  <Checkbox
                    id={`${questionId}-skip`}
                    checked={!!a.skip}
                    disabled={busy}
                    aria-label="跳过"
                    onCheckedChange={(checked) =>
                      change({ skip: checked, selected: [], text: '' })
                    }
                  />
                  <FieldLabel htmlFor={`${questionId}-skip`} className="font-normal">
                    跳过
                  </FieldLabel>
                </Field>
              )}
            </FieldSet>
          );
        })}
        {error && (
          <Alert variant="destructive">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </div>
      <footer className="flex items-center justify-end gap-2 border-t px-2.5 py-2.5">
        {(saving || syncError) && (
          <small className="me-auto text-xs text-muted-foreground" role="status">
            {saving ? '正在保存草稿…' : syncError}
          </small>
        )}
        <Button type="submit" disabled={busy || !online || conflict}>
          {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
          提交回答
        </Button>
      </footer>
    </form>
  );
}
