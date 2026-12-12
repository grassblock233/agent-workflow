import type {Review} from './model';

function record(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown, fallback: string) { return typeof value === 'string' && value.trim() ? value : fallback; }

export default function ReviewReport({review}: {review?: Review}) {
    if (!review) return <p>暂无审查报告，不能据此确认验收通过。</p>;
    const items = Array.isArray(review.items) ? review.items : [];
    const evidence = Array.isArray(review.evidence) ? review.evidence : [];
    const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()) : [];
    const issues = strings(review.issues), suggestions = strings(review.suggestions);
    const invalid = [review.issues, review.suggestions].some(value => value !== undefined &&
        (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) ||
        (review.reviewedCommit !== undefined && typeof review.reviewedCommit !== 'string') ||
        (review.noTestsReason !== undefined && typeof review.noTestsReason !== 'string');
    return <section className="exec-review-report" aria-label="验收证据报告">
        <p><strong>{review.verdict === 'passed' ? '独立审查通过' : review.verdict === 'failed' ? '独立审查未通过' : '审查状态未知'}</strong></p>
        <p>受审提交：<code>{text(review.reviewedCommit, '未记录')}</code></p>
        {invalid && <p role="alert">报告包含无效字段，请核对原始记录；以下仅展示有效内容。</p>}
        <details open={items.some(item => record(item).passed !== true) || undefined}><summary>逐项验收 · {items.length}</summary>
        {items.length ? <ol>{items.map((value, index) => {
            const item = record(value);
            return <li key={index}><p><strong>{item.passed === true ? '通过' : item.passed === false ? '未通过' : '未确认'}</strong>：{text(item.check, '未记录验收条件')}</p>
                <p>证据：{text(item.evidence, '未记录证据')}</p></li>;
        })}</ol> : <p>未记录逐项验收结果。</p>}
        </details>
        <details open={evidence.some(item => record(item).ok !== true) || undefined}><summary>测试命令记录 · {evidence.length}</summary>
        {evidence.length ? <ol>{evidence.map((value, index) => {
            const item = record(value);
            return <li key={index}><pre>{text(item.command, '未记录命令')}</pre>
                <p>{item.ok === true ? '执行成功' : item.ok === false ? '执行失败' : '执行状态未知'} · 退出码：{typeof item.code === 'number' ? item.code : '未记录'}</p>
                {typeof item.error === 'string' && <p>{item.error}</p>}</li>;
        })}</ol> : <p>未记录测试命令；不能视为自动化测试已通过。</p>}
        </details>
        {typeof review.noTestsReason === 'string' && review.noTestsReason.trim() && <p>未运行测试的说明／替代证据：{review.noTestsReason}</p>}
        {!!issues.length && <><h4>阻塞问题</h4><ul>{issues.map((item, index) => <li key={index}>{item}</li>)}</ul></>}
        {!!suggestions.length && <><h4>非阻塞建议（{suggestions.length}）</h4><ul>{suggestions.map((item, index) => <li key={index}>{item}</li>)}</ul></>}
    </section>;
}
