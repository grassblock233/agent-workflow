import ReviewConfirmation from './ReviewConfirmation';
import { useSuccessToast } from '../primitives/SuccessToasts';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Answer, Interaction } from '@weave/contracts';
import { toText } from '../api/index';
import PromptDetails from './PromptDetails';
import { todoDraft } from './todoDraft';

const titles: Record<string, string> = {
  business: '业务问题',
  plan: '任务计划',
  team_plan: '执行计划',
  team_stalled: '团队等待',
  task_delivery: '任务交付核对',
  team_limit: '退回额度',
  review_mismatch: '审查不一致',
  approval: '操作审批',
  arbitration: '议题裁决',
  baseline: '工作区基线',
  model_interrupted: '模型中断',
  step_limit: '步骤上限',
  review_confirmation: '打回确认',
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
  refresh,
  online,
  onClose,
}: {
  item: Interaction;
  refresh: () => void;
  online: boolean;
  onClose: () => void;
}) {
  const review = item.kind === 'review_confirmation';
  const recovery = item.kind === 'reconciliation' && item.questions[0]?.options.some(o => o.label === '重新核对');
  const hints: Record<string, string> = {
    重新核对: '只检查现有记录，不重复执行。',
    跳过: '不再尝试本项，继续其他工作。实际效果仍未知。',
    '让 Agent 重试': '先核查已有影响，再决定是否提出新调用。',
    终止: '结束当前调用，可能导致工作流失败。',
  };
  const [draft] = useState(() => todoDraft(item));
  const { record, server, conflict, saving, submitting, submitted, error, syncError } =
    useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot);
  const { answers, baseRevision } = record;
  const busy = submitting || submitted || item.status !== 'Pending';
  const notify = useSuccessToast();
  useEffect(() => draft.update(item, online, refresh), [draft, item, online, refresh]);
  return (
    <form
      className="todo proj-dialog-layout"
      onSubmit={(e) => {
        e.preventDefault();
        if (review) return;
        void draft.submit(refresh).then((sent) => { if (sent) notify('回答已提交'); });
      }}
    >
      <header className="proj-dialog-head">
        <div className="approval-heading">
          <h2 id="pending-interaction-title">{item.title || '待处理事项'}</h2>
          <small>{titles[item.kind] ?? item.kind} · v{baseRevision}</small>
        </div>
        <button type="button" className="proj-btn quiet" onClick={onClose}>
          {item.kind === 'reconciliation' ? '稍后处理' : '关闭'}
        </button>
      </header>
      <div className="todo-body proj-dialog-body">
        {!online && <p role="status">正在重新连接，恢复后可继续处理。</p>}
        {conflict && server.revision > baseRevision && (
          <div className="notice">
            <p>其他窗口已保存 v{server.revision}。请先核对，当前填写的内容已保留。</p>
            <pre>{toText(server.draft)}</pre>
            <button
              type="button"
              className="proj-btn"
              onClick={() => draft.resolveConflict(false)}
            >
              载入新版草稿
            </button>
            <button
              type="button"
              className="proj-btn"
              onClick={() => draft.resolveConflict(true)}
            >
              保留我的内容继续编辑
            </button>
          </div>
        )}
        {review && <ReviewConfirmation report={item.details as import('@weave/contracts').ReviewDetails}
          raw={answers[item.questions[0].id]?.text} disabled={busy || !online || conflict}
          save={(reply, submit) => {
            draft.edit({ [item.questions[0].id]: { text: JSON.stringify(reply) } });
            if (submit) void draft.submit(refresh).then(sent => { if (sent) notify('决定已提交'); });
          }}/>}
        {!review && item.details != null && (
          <div className="todo-details" data-kind={item.kind}>
            <PromptDetails item={item} />
          </div>
        )}
        {!review && item.questions.map((q) => {
          const a = answers[q.id] ?? {};
          const change = (v: typeof a) => {
            const next = { ...answers, [q.id]: { ...a, ...v } };
            draft.edit(next);
          };
          return (
            <fieldset key={q.id} disabled={busy}>
              <legend>
                {q.options.length > 0 && q.question === item.title ? '请选择操作' : q.question}
                {q.required === false ? (
                  !q.question.endsWith('可选）') && <span className="todo-optional">（选答）</span>
                ) : ' *'}
              </legend>
              {q.options.map((o) => (
                <label key={o.id} className="choice question-card-option">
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
                  <span>{o.label}</span>
                  {recovery && <small>{hints[o.label]}</small>}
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
              {q.required === false && !recovery && (
                <label className="choice todo-skip">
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
        {error && <p className="proj-alert" role="alert">{error}</p>}
      </div>
      <footer className="proj-dialog-foot">
        <small className="proj-foot-status" role="status">
          {saving ? '正在保存草稿…' : syncError || '输入会自动保存，关闭窗口将保留待办。'}
        </small>
        {!review && <button className="proj-btn primary" disabled={busy || !online || conflict}>
          {recovery ? '确认提交' : '提交回答'}
        </button>}
      </footer>
    </form>
  );
}
