import type { TeamBoardView, Interaction, Values } from '@weave/contracts';
import { ScopeDetails } from '../approval/ScopeDetails';

export function ReviewHistory({
  review,
  interactions,
}: {
  review: NonNullable<TeamBoardView['reviews']>[number];
  interactions: Interaction[];
}) {
  return (
    <details className="run-inspector-section" open>
      <summary>
        独立审查 · {review.candidate.slice(0, 8)} · {review.passed ? '通过' : '未通过'}
      </summary>
      <pre>{review.text}</pre>
      {interactions
        .filter(
          (i) => i.kind === 'revision_scope' && (i.details as { sha?: string })?.sha === review.candidate,
        )
        .map((i) => (
          <details key={i.id}>
            <summary>核对实际差异</summary>
            <ScopeDetails data={i.details as Values} />
            <p>
              范围决定　{i.questions?.flatMap(q =>
                q.options.filter(o => i.answer?.[q.id]?.selected?.includes(o.id)).map(o => o.label)
              ).join('、') || '未记录'}
            </p>
          </details>
        ))}
      <p>实际变更　{review.changes?.join('、') || '无'}</p>
      {review.issues?.map((i) => {
        const d = review.reply?.decisions.find((d) => d.issueId === i.id);
        return (
          <p key={i.id}>
            {i.title} · {d ? { fix: '修复', defer: '暂不处理', accept_risk: '接受风险' }[d.action] : '未决定'}{' '}
            {d?.instruction || d?.reason}
          </p>
        );
      })}
      {review.reply && (
        <p>
          {
            { revise: '确认打回', recheck: '重新审查', accept_current: '接受当前成果', cancel: '终止' }[
              review.reply.action
            ]
          }{' '}
          {review.reply.reason}
        </p>
      )}
      {review.checks?.map((c) => (
        <p key={c.revisionId}>
          {c.revisionId} · {c.resolved ? '已修复' : '待核实'} · {c.result} · {c.evidenceRefs.join('、')}
        </p>
      ))}
      {review.scope && (
        <>
          <strong>确认清单</strong>
          <ol>
            {review.scope.tasks.map((t) => (
              <li key={t.id}>
                {t.id} · {t.text} {t.instruction} {t.location} {t.acceptance}
              </li>
            ))}
          </ol>
          {review.scope.generalInstruction && <p>整轮约束　{review.scope.generalInstruction}</p>}
        </>
      )}
      <details>
        <summary>验证证据</summary>
        <pre>{JSON.stringify(review.evidence, null, 2)}</pre>
      </details>
    </details>
  );
}
