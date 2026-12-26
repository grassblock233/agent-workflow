import type { TeamBoardView } from '@weave/contracts';

export function ReviewHistory({
  review,
}: {
  review: NonNullable<TeamBoardView['reviews']>[number];
}) {
  return (
    <details className="run-inspector-section" open>
      <summary>
        独立审查 · 第 {review.generation} 代 · {review.passed ? '通过' : '未通过'}
      </summary>
      <pre>{review.text}</pre>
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
