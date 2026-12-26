import { useState } from 'react';
import type { ReviewDetails, ReviewReply } from '@weave/contracts';

type Props = {
  report: ReviewDetails;
  raw?: string;
  disabled: boolean;
  save: (reply: ReviewReply, submit?: boolean) => void;
};

function restore(report: ReviewDetails, raw?: string): ReviewReply {
  const { binding, issues, policy } = report;
  if (raw) {
    try {
      const saved = JSON.parse(raw);
      if (
        saved?.binding?.reviewId === binding.reviewId &&
        Array.isArray(saved.additions) &&
        Array.isArray(saved.decisions) &&
        saved.additions.every((a: ReviewReply['additions'][number]) => typeof a?.text === 'string') &&
        issues.every((i, k) => saved.decisions?.[k]?.issueId === i.id)
      )
        return saved;
    } catch {
      /* A broken draft must never submit automatically. */
    }
  }
  return {
    binding,
    requestId: '',
    action: 'revise',
    additions: [],
    decisions: issues.map((i) => ({
      issueId: i.id,
      action:
        policy.acceptRisk && i.inheritedRisk
          ? 'accept_risk'
          : policy.initial === 'all' || (policy.initial === 'critical' && i.severity === 'critical')
            ? 'fix'
            : 'defer',
      reason: i.inheritedRisk,
    })),
  };
}

export default function ReviewConfirmation({ report, raw, disabled, save }: Props) {
  const [filter, setFilter] = useState('');
  const [accepting, accept] = useState(false);
  const { issues, policy, problem, binding } = report;
  const reply = restore(report, raw);
  const { decisions, additions } = reply;
  const selected = issues.filter((_, k) => decisions[k].action === 'fix');
  const visible = issues.filter((i) => JSON.stringify(i).toLowerCase().includes(filter.trim().toLowerCase()));
  const valid =
    !problem &&
    (selected.length || additions.length) &&
    additions.every((a) => a.text.trim()) &&
    decisions.every((d) => d.action !== 'accept_risk' || d.reason?.trim());
  const edit = (patch: Partial<ReviewReply>) => save({ ...reply, ...patch, requestId: '' });
  function send(action: ReviewReply['action']) {
    const reason =
      action === 'recheck' ? window.prompt('对同一候选重新取证，可填写复审理由', '') : reply.reason;
    if (reason === null || (action === 'cancel' && !window.confirm('终止整个运行？'))) return;
    save(
      {
        ...reply,
        action,
        requestId:
          reply.action === action && reply.requestId && reason === reply.reason
            ? reply.requestId
            : crypto.randomUUID(),
        reason,
        acknowledgedIssueIds: action === 'accept_current' ? issues.map((i) => i.id) : undefined,
        decisions: decisions.map((d) =>
          d.action === 'fix'
            ? { issueId: d.issueId, action: d.action, instruction: d.instruction }
            : {
                issueId: d.issueId,
                action: d.action,
                reason: d.action === 'accept_risk' ? d.reason : undefined,
              },
        ),
      },
      true,
    );
  }
  return (
    <section className="stack review-confirmation">
      <strong>
        第 {binding.round} 轮 · {issues.map((i) => i.title).join('、') || '缺少问题清单'}
      </strong>
      <details>
        <summary>查看原始审查</summary>
        <pre>{report.text}</pre>
      </details>
      {report.previousScope?.tasks.map((task) => {
        const check = report.checks?.find((c) => c.revisionId === task.id);
        return (
          <details key={task.id}>
            <summary>
              {task.id} · {check?.resolved ? '已验证' : '待核实'} · {task.text}
            </summary>
            <p>
              {task.instruction} {task.acceptance}
            </p>
            <p>
              {check?.result} {check?.evidenceRefs.join('、')}
            </p>
          </details>
        );
      })}
      {report.unresolved?.map((i, k) => (
        <small key={k}>
          历史{i.action === 'defer' ? '暂不处理' : '接受风险'} · {i.title}
        </small>
      ))}
      {problem && <p role="alert">{problem}</p>}
      {report.unresolved?.length ? <p>历史未处理项仅供核对，不会自动加入本轮。</p> : null}
      {!problem && (
        <>
          <div className="review-filter">
            <input
              type="search"
              placeholder="筛选问题、位置、严重度"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <strong>
              已选 {selected.length} / {issues.length}
            </strong>
            {(['fix', 'defer'] as const).map((action) => (
              <button
                type="button"
                className="proj-btn"
                key={action}
                onClick={() =>
                  edit({
                    decisions: decisions.map((d, k) => (visible.includes(issues[k]) ? { ...d, action } : d)),
                  })
                }
              >
                {action === 'fix' ? '全选' : '清除'}筛选结果（{visible.length}）
              </button>
            ))}
          </div>
          {issues.map((issue, k) => {
            if (!visible.includes(issue)) return null;
            const d = decisions[k];
            const update = (patch: Partial<typeof d>) =>
              edit({ decisions: decisions.map((x) => (x === d ? { ...x, ...patch } : x)) });
            return (
              <fieldset key={issue.id}>
                <legend>
                  {{ critical: '严重', major: '重要', minor: '一般', suggestion: '建议' }[issue.severity]} ·{' '}
                  {issue.title}
                </legend>
                <small>
                  {issue.locations.map((l) => l.path + (l.line ? ':' + l.line : '')).join('、') ||
                    '未提供位置'}
                </small>
                <p>{issue.reason}</p>
                {issue.impact && <p>影响　{issue.impact}</p>}
                {issue.suggestion && <p>建议　{issue.suggestion}</p>}
                <details>
                  <summary>查看证据（{issue.evidenceRefs.length}）</summary>
                  {report.evidence
                    .filter((e) => issue.evidenceRefs.includes(e.ref))
                    .map((e) => (
                      <div key={e.ref}>
                        {e.tool} · {e.ref} · {e.success ? '成功' : '失败'} {e.code}
                        {e.excerpt && <pre>{e.excerpt}</pre>}
                      </div>
                    ))}
                </details>
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={d.action === 'fix'}
                    onChange={(e) => update({ action: e.target.checked ? 'fix' : 'defer' })}
                  />
                  修复
                </label>
                {d.action === 'fix' && (
                  <textarea
                    placeholder="逐项指示，优先于审查建议"
                    value={d.instruction ?? ''}
                    onChange={(e) => update({ instruction: e.target.value })}
                  />
                )}
                {policy.acceptRisk && (
                  <label className="choice">
                    <input
                      type="checkbox"
                      checked={d.action === 'accept_risk'}
                      onChange={(e) => update({ action: e.target.checked ? 'accept_risk' : 'defer' })}
                    />
                    接受风险（限相同设计和相关实现）{issue.inheritedRisk && ' · 沿用上轮'}
                  </label>
                )}
                {d.action === 'accept_risk' && (
                  <textarea
                    placeholder="必填风险理由"
                    value={d.reason ?? ''}
                    onChange={(e) => update({ reason: e.target.value })}
                  />
                )}
                {d.action === 'defer' && <small>暂不处理</small>}
              </fieldset>
            );
          })}
          {additions.map((a, k) => (
            <fieldset key={k}>
              <legend>补充任务 {k + 1}</legend>
              {(['text', 'location', 'acceptance'] as const).map((key) => (
                <textarea
                  key={key}
                  value={a[key] ?? ''}
                  placeholder={
                    { text: '预期行为（必填）', location: '文件位置', acceptance: '验证方式' }[key]
                  }
                  onChange={(e) =>
                    edit({ additions: additions.map((x) => (x === a ? { ...a, [key]: e.target.value } : x)) })
                  }
                />
              ))}
              <button
                type="button"
                className="proj-btn"
                onClick={() => edit({ additions: additions.filter((x) => x !== a) })}
              >
                移除补充
              </button>
            </fieldset>
          ))}
          {policy.additions !== false ? (
            <button
              type="button"
              className="proj-btn"
              onClick={() => edit({ additions: [...additions, { text: '' }] })}
            >
              添加修改要求
            </button>
          ) : (
            <small>回边配置禁止补充任务</small>
          )}
          <textarea
            placeholder="整轮约束，仅适用于本次任务"
            value={reply.generalInstruction ?? ''}
            onChange={(e) => edit({ generalInstruction: e.target.value })}
          />
          <strong>修订预览 · 暂不处理 {decisions.filter((d) => d.action === 'defer').length} 项</strong>
          <ol aria-label="最终清单">
            {issues.map(
              (i, k) =>
                decisions[k].action === 'fix' && (
                  <li key={i.id}>
                    {i.title} · {i.locations.map((l) => l.path + (l.line ? ':' + l.line : '')).join('、')}{' '}
                    {i.reason} {decisions[k].instruction?.trim() || i.suggestion}
                  </li>
                ),
            )}
            {additions.map((a, k) => (
              <li key={k}>
                {a.text} {a.location} {a.acceptance}
              </li>
            ))}
          </ol>
          {reply.generalInstruction && (
            <p>
              {selected.length || additions.length
                ? '整轮约束　' + reply.generalInstruction
                : '请将具体修改添加为任务。'}
            </p>
          )}
          <button
            type="button"
            className="proj-btn primary"
            disabled={disabled || !valid}
            onClick={() => send('revise')}
          >
            确认打回（{selected.length} 项修复，{additions.length} 项补充）
          </button>
        </>
      )}
      <div className="review-filter">
        <button
          type="button"
          className="proj-btn"
          disabled={disabled || problem?.includes('绑定失效')}
          onClick={() => send('recheck')}
        >
          重新审查
        </button>
        <button
          type="button"
          className="proj-btn"
          disabled={disabled || !!problem || !policy.acceptRisk}
          onClick={() => accept(!accepting)}
        >
          接受当前成果
        </button>
        <button type="button" className="proj-btn" disabled={disabled} onClick={() => send('cancel')}>
          终止
        </button>
      </div>
      {!policy.acceptRisk && <small>回边配置不允许接受风险或未受审结束。</small>}
      {accepting && (
        <fieldset>
          <legend>未受审结束，以下风险仍未解决</legend>
          {issues.map((i) => (
            <p key={i.id}>
              {i.title} · {i.impact || i.reason}
            </p>
          ))}
          <textarea
            placeholder="接受全部剩余风险的理由"
            value={reply.reason ?? ''}
            onChange={(e) => edit({ reason: e.target.value })}
          />
          <button
            type="button"
            className="proj-btn"
            disabled={disabled || !reply.reason?.trim()}
            onClick={() => send('accept_current')}
          >
            确认接受全部风险并结束
          </button>
        </fieldset>
      )}
    </section>
  );
}
