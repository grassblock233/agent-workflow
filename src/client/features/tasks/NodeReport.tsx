import {useEffect, useRef, useState} from 'react';
import {api, phases} from './model';
import {readReportPages, selectNodeEvents, type LogEntry} from './reportData';

const states: Record<string, string> = {started: '开始', done: '完成', failed: '失败', waiting: '等待回答或授权', approved: '已批准', denied: '已拒绝'};

export function ReportEntries({entries}: {entries: LogEntry[]}) {
    return <ol className="exec-report-events">{entries.map(entry => <li key={entry.id}>
        <p><strong>{entry.title}</strong> · {states[entry.state ?? ''] ?? '记录'}</p>
        <p><time dateTime={entry.time} title={entry.time}>{Number.isNaN(Date.parse(entry.time)) ? entry.time : new Date(entry.time).toLocaleString('zh-CN', {hour12: false})}</time> · 第 {entry.round} 轮 · {phases[entry.phase] ?? entry.phase}</p>
        {entry.agentId && <p>节点：{entry.agentId}</p>}
        {entry.task && <p>任务：{entry.task}</p>}
        {entry.detail && <p>报告：{entry.detail}</p>}
        {entry.reason && <p>原因：{entry.reason}</p>}
        {entry.command && <pre>{entry.command}</pre>}
        {entry.exitCode !== undefined && entry.exitCode !== null && <p>退出码：{entry.exitCode}</p>}
    </li>)}</ol>;
}

export default function NodeReport({runId, agentId, round}: {runId: string; agentId?: string; round: number}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [query, setQuery] = useState('');
    const [entries, setEntries] = useState<LogEntry[]>();
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const request = useRef<AbortController | undefined>(undefined);
    useEffect(() => () => request.current?.abort(), [runId, agentId, round]);
    async function load() {
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setLoading(true); setError('');
        try {
            const result = await readReportPages(after => api.logs(runId, after, controller.signal));
            if (!controller.signal.aborted) setEntries(result);
        } catch (error) {
            if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error));
        } finally {
            if (!controller.signal.aborted) setLoading(false);
        }
    }
    const selected = entries && selectNodeEvents(entries, agentId, round);
    const title = agentId ? '节点报告' : '本轮流程报告';
    const matches = selected?.filter(entry => [entry.title, entry.task, entry.agentId, entry.command, entry.reason, entry.detail, states[entry.state ?? '']]
        .some(value => value?.toLowerCase().includes(query.trim().toLowerCase())));
    return <section className="exec-report" aria-label="执行报告">
        <h3>{title}</h3>
        <p>第 {round} 轮 · {agentId || '全部节点'}</p>
        <button type="button" className="tasks-ghost" onClick={() => {dialog.current?.showModal(); void load();}}>读取报告</button>
        <dialog ref={dialog} className="report-dialog" aria-label={title} onClose={() => {request.current?.abort(); setLoading(false);}}>
            <header><h3>{title} · 第 {round} 轮</h3>
                <button className="tasks-ghost" disabled={loading} onClick={() => void load()}>刷新报告</button>
                <button className="tasks-ghost" onClick={() => dialog.current?.close()}>关闭</button>
            </header>
            <input type="search" aria-label="搜索报告" placeholder="搜索节点、事件或命令" value={query} onChange={event => setQuery(event.target.value)}/>
            <p role="status">{loading ? '正在读取报告…' : `共 ${matches?.length ?? 0} 条记录 · 工具完成不代表验收通过`}</p>
            {error && <p role="alert">报告读取失败：{error}{entries ? ' 以下为上次读取结果。' : ''}</p>}
            {matches && (matches.length ? <ReportEntries entries={matches}/> : <p>{query ? '没有匹配的事件。' : '该节点或轮次暂无公开记录，不代表验收通过。'}</p>)}
        </dialog>
    </section>;
}
