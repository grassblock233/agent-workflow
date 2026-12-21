import { useSuccessToast } from '../primitives/SuccessToasts';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Answer, Interaction, TeamBoardView } from '@weave/contracts';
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
export function Todo({
  item,
  boards,
  refresh,
  online,
}: {
  item: Interaction;
  boards?: TeamBoardView[];
  refresh: () => void;
  online: boolean;
}) {
  const [draft] = useState(() => todoDraft(item));
  const { record, server, conflict, saving, submitting, submitted, error, syncError } =
    useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  const { answers, baseRevision } = record;
  const busy = submitting || submitted || item.status !== 'Pending';
  const notify = useSuccessToast();
  useEffect(() => draft.update(item, online, refresh), [draft, item, online, refresh]);
  return (
    <form
      className="todo"
      onSubmit={(e) => {
        e.preventDefault();
        void draft.submit(refresh).then((sent) => { if (sent) notify('回答已提交'); });
      }}
    >
      <header>
        <strong>{item.title}</strong>
        <small>
          {titles[item.kind] ?? item.kind} · v{baseRevision}
        </small>
      </header>
      <div className="todo-body stack">
        {conflict && server.revision > baseRevision && (
          <div className="notice">
            <p>其他窗口已保存 v{server.revision}。请先核对，当前填写的内容已保留。</p>
            <pre>{toText(server.draft)}</pre>
            <button
              type="button"
              onClick={() => draft.resolveConflict(false)}
            >
              载入新版草稿
            </button>
            <button
              type="button"
              onClick={() => draft.resolveConflict(true)}
            >
              保留我的内容继续编辑
            </button>
          </div>
        )}
        <PromptDetails item={item} boards={boards} />
        {item.questions.map((q) => {
          const a = answers[q.id] ?? {};
          const change = (v: typeof a) => {
            const next = { ...answers, [q.id]: { ...a, ...v } };
            draft.edit(next);
          };
          return (
            <fieldset key={q.id} disabled={busy}>
              <legend>
                {q.question}
                {q.required === false ? '（选答）' : ' *'}
              </legend>
              {q.options.map((o) => (
                <label key={o.id} className="choice">
                  <input
                    type={q.type === 'multi_select' ? 'checkbox' : 'radio'}
                    name={q.id}
                    checked={a.selected?.includes(o.id) ?? false}
                    onChange={(e) =>
                      change(
                        q.type === 'single_select'
                          ? { selected: [o.id], text: '', skip: false }
                          : {
                              selected: e.target.checked
                                ? [...(a.selected ?? []), o.id]
                                : a.selected?.filter((id) => id !== o.id),
                              skip: false,
                            },
                      )
                    }
                  />
                  {o.label}
                  {o.recommended && <small>推荐</small>}
                </label>
              ))}
              {(q.type === 'text' || q.allow_custom) && (
                <textarea
                  aria-label={q.question}
                  value={a.text ?? ''}
                  placeholder={q.type === 'text' ? '输入回答' : '其他选项'}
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
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={!!a.skip}
                    onChange={(e) => change({ skip: e.target.checked, selected: [], text: '' })}
                  />
                  跳过
                </label>
              )}
            </fieldset>
          );
        })}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        {(saving || syncError) && (
          <small className="run-hint" role="status">{saving ? '正在保存草稿…' : syncError}</small>
        )}
        <button className="primary" disabled={busy || !online || conflict}>
          提交回答
        </button>
      </footer>
    </form>
  );
}
