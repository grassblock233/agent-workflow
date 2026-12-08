import type {TaskResults} from '../../../shared/execution-results';

export default function ExecutionTaskResult({results, round, taskId}: {results?: TaskResults; round: number; taskId: string}) {
    const roundResults = results?.[round];
    const result = roundResults && Object.hasOwn(roundResults, taskId) ? roundResults[taskId] : undefined;
    return <section className="exec-task-result" aria-label="执行结果">
        <h4>执行结果</h4>
        {result ? <dl>
            <dt>Git 提交</dt>
            <dd><code>{result.commit}</code></dd>
            <dt>执行摘要</dt>
            <dd className="exec-task-summary">{result.summary}</dd>
            <dt>任务验收条件</dt>
            <dd><ol>{result.checks.map((check, index) => <li key={index}>{check}</li>)}</ol></dd>
        </dl> : <p className="exec-detail-hint">暂无已确认的执行结果</p>}
    </section>;
}
