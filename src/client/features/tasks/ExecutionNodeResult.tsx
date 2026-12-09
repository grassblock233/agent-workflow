import type {RunGraph} from './model';
import ExecutionTaskResult from './ExecutionTaskResult';

export default function ExecutionNodeResult({graph, round, kind, nodeId}: {
    graph?: RunGraph; round: number; kind: string; nodeId: string;
}) {
    if (kind === 'executor') return <ExecutionTaskResult results={graph?.taskResults} round={round} taskId={nodeId}/>;
    if (kind === 'merge') {
        const result = graph?.mergeResults?.[round];
        return <section className="exec-task-result" aria-label="汇总结果">
            <h4>汇总结果</h4>
            {result ? <dl>
                <dt>合入提交</dt><dd><code>{result.commit}</code></dd>
                <dt>汇总摘要</dt><dd className="exec-task-summary">{result.summary}</dd>
            </dl> : <p className="exec-detail-hint">暂无已确认的汇总结果</p>}
        </section>;
    }
    if (kind === 'review') {
        const result = graph?.reviewResults?.[round];
        return <section className="exec-task-result" aria-label="审查结果">
            <h4>审查结果</h4>
            {result ? <dl>
                <dt>受审提交</dt><dd><code>{result.reviewedCommit}</code></dd>
                <dt>审查结论</dt><dd>{result.verdict === 'passed' ? '通过' : '退回'}</dd>
                <dt>逐项验收</dt><dd>{result.items.length ? <ol>{result.items.map((item, index) =>
                    <li className="exec-review-item" key={index}>
                        <p>{item.passed ? '通过' : '未通过'}：{item.check}</p>
                        <p>证据：{item.evidence}</p>
                    </li>)}</ol> : '无'}</dd>
                <dt>阻塞项</dt><dd><ReviewList items={result.issues}/></dd>
                <dt>建议</dt><dd><ReviewList items={result.suggestions}/></dd>
                {result.noTestsReason && <>
                    <dt>未运行测试说明</dt><dd className="exec-task-summary">{result.noTestsReason}</dd>
                </>}
            </dl> : <p className="exec-detail-hint">暂无已确认的审查结果</p>}
        </section>;
    }
    return null;
}

function ReviewList({items}: {items: string[]}) {
    return items.length ? <ol>{items.map((item, index) => <li key={index}>{item}</li>)}</ol> : '无';
}
