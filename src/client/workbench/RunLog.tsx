import {useEffect, useMemo, useRef, useState} from 'react';
import type {LogEntry, RunStatus} from '../../shared/run-log';
import type {DiscussionEntry} from '../../shared/conversation';
import {api, ApiError, phases, statuses, type Snapshot} from './model';

const dateTime = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'short', timeStyle: 'medium'});
const time = new Intl.DateTimeFormat('zh-CN', {timeStyle: 'medium'});
const nodeStates = {started: '开始', done: '完成', failed: '失败', waiting: '等待', approved: '已批准', denied: '已拒绝'};

function title(entry: LogEntry) {
    if (entry.kind === 'phase') return `进入${phases[entry.phase] ?? entry.phase}`;
    return entry.kind === 'node' && entry.state ? `${nodeStates[entry.state]} · ${entry.title}` : entry.title;
}

function LogRow({entry, discussion, roles}: {entry: LogEntry; discussion?: DiscussionEntry; roles: Map<string, string>}) {
    return <li className="wb-log-row" data-state={entry.state}>
        <time dateTime={entry.time}>{dateTime.format(new Date(entry.time))}</time>
        <div>
            <strong>{title(entry)}</strong>
            <p className="wb-log-muted">{[phases[entry.phase] ?? entry.phase, `第 ${entry.round} 轮`, entry.role, entry.agentId].filter(Boolean).join(' · ')}</p>
            {entry.task && <p>任务 · {entry.task}</p>}
            {entry.topic && <p>议题 · {entry.topic}{entry.discussionRound && ` · 第 ${entry.discussionRound} 轮发言`}</p>}
            {discussion?.topics && <p>议程 · {discussion.topics.join('、')}</p>}
            {discussion?.speakerIds && <p>发言顺序 · {discussion.speakerIds.map(id => roles.get(id) ?? id).join(' → ')}</p>}
            {discussion?.text && <p>{discussion.text}</p>}
            {entry.command !== undefined && <pre>{entry.command}</pre>}
            {entry.cwd && <p>工作目录 · <code>{entry.cwd}</code></p>}
            {entry.reason && <p>申请原因 · {entry.reason}</p>}
            {entry.detail && <p>{entry.detail}</p>}
            {entry.exitCode !== undefined && <p>退出码 · {entry.exitCode ?? '进程未返回退出码'}</p>}
            {entry.step && <p className="wb-log-muted">步骤 · <code>{entry.step}</code></p>}
            {entry.callId && <p className="wb-log-muted">调用 ID · <code>{entry.callId}</code></p>}
            {entry.questionId && <p className="wb-log-muted">对应问题 · <code>{entry.questionId}</code></p>}
        </div>
    </li>;
}

export default function RunLog({id, snapshot}: {id: string; snapshot?: Snapshot}) {
    const [entries, setEntries] = useState<LogEntry[]>([]);
    const [status, setStatus] = useState<RunStatus>();
    const [error, setError] = useState('');
    const [open, setOpen] = useState(false);
    const dialog = useRef<HTMLDialogElement>(null);
    const refresh = useRef<() => void>(() => {});
    useEffect(() => {
        if (!id) return;
        const controller = new AbortController();
        let after = 0, timer: number | undefined, pending = false;
        async function poll() {
            if (pending || controller.signal.aborted) return;
            pending = true;
            let delay: number | undefined;
            try {
                const page = await api.logs(id, after, controller.signal);
                if (controller.signal.aborted) return;
                after = page.entries.at(-1)?.id ?? after;
                if (page.entries.length) setEntries(previous => [...previous, ...page.entries]);
                setStatus(page.status);
                setError('');
                if (page.more) delay = 0;
                else if (page.status === 'running' || page.status === 'waiting') delay = 1200;
                else delay = 5000; // A completed analysis can still record a handoff retry.
            } catch (e) {
                if (controller.signal.aborted) return;
                setError(e instanceof Error ? e.message : String(e));
                if (!(e instanceof ApiError && e.status === 404)) delay = 2500;
            } finally {
                pending = false;
                if (!controller.signal.aborted && delay !== undefined) timer = window.setTimeout(poll, delay);
            }
        }
        refresh.current = () => {window.clearTimeout(timer); void poll();};
        void poll();
        return () => {controller.abort(); window.clearTimeout(timer); refresh.current = () => {};};
    }, [id]);

    const discussion = useMemo(() => new Map(snapshot?.run.conversation?.discussion.map(item => [item.id, item])), [snapshot?.run.conversation]);
    const roles = useMemo(() => new Map(snapshot?.graph.agents.map(agent => [agent.id, agent.role])), [snapshot?.graph.agents]);
    const stats = useMemo(() => {
        let calls = 0, shell = 0, failures = 0;
        const running = new Map<string, LogEntry>();
        for (const entry of entries) {
            if (entry.kind === 'tool' && entry.state === 'started') calls++;
            if (entry.kind === 'tool' && entry.state === 'failed') failures++;
            if (entry.kind === 'approval' && entry.tool === 'shell' && entry.state === 'waiting') shell++;
            if ((entry.kind === 'node' || entry.kind === 'effect') && entry.step) {
                if (entry.state === 'started') running.set(entry.step, entry);
                else running.delete(entry.step);
            }
        }
        return {calls, shell, failures, running: [...running.values()]};
    }, [entries]);
    const latest = entries.at(-1);
    const phase = latest?.phase ?? snapshot?.run.phase;
    const currentStatus = status ?? snapshot?.run.status;
    const active = currentStatus === 'running' || currentStatus === 'waiting';
    const pending = active ? snapshot?.questions : undefined;
    const waitingShell = pending?.filter(q => q.requestedScope === 'native_shell').length ?? 0;
    const empty = id ? currentStatus ? '暂无已记录的运行事件。' : '正在读取运行日志…' : '启动工作流后显示运行动态。';
    return <section className="wb-run-log" aria-labelledby="wb-log-label">
        <h2 id="wb-log-label">运行日志</h2>
        {phase && <p className="wb-log-summary">{[phases[phase] ?? phase, currentStatus && statuses[currentStatus]].filter(Boolean).join(' · ')}</p>}
        {active && stats.running.length > 0 && <p className="wb-log-muted">
            {stats.running.length > 1 ? `${stats.running.length} 个步骤进行中` :
                [stats.running[0].role, stats.running[0].title].filter(Boolean).join(' · ')}
        </p>}
        {!!pending?.length && <p className="wb-log-waiting">{pending.length} 项待处理{waitingShell ? ` · ${waitingShell} 项 Shell 审批` : ''}</p>}
        {error && <p role="alert" className="wb-log-waiting">日志读取失败</p>}
        {latest ? <ol className="wb-log-recent" aria-label="最近动态">{entries.slice(-3).reverse().map(entry =>
            <li key={entry.id}><time dateTime={entry.time}>{time.format(new Date(entry.time))}</time>
                <span title={[entry.role, title(entry)].filter(Boolean).join(' · ')}>{[entry.role, title(entry)].filter(Boolean).join(' · ')}</span></li>)}</ol>
            : !error && <p className="wb-log-muted">{empty}</p>}
        <button type="button" disabled={!id} onClick={() => {setOpen(true); dialog.current?.showModal(); refresh.current();}}>打开详细日志</button>
        <dialog ref={dialog} className="wb-log-dialog" aria-labelledby="wb-log-title" onClose={() => setOpen(false)}>
            <header><h2 id="wb-log-title">详细运行日志</h2><button type="button" onClick={() => dialog.current?.close()}>关闭</button></header>
            {open && <>
                <p className="wb-log-stats">工具调用 {stats.calls} 次 · Shell 申请 {stats.shell} 次 · 工具未成功 {stats.failures} 次</p>
                {error && <p role="alert">日志读取失败：{error} <button type="button" onClick={() => refresh.current()}>重试</button></p>}
                <div className="wb-log-scroll">
                    {entries.length ? <ol className="wb-log-list" aria-label="运行事件，最新在前">{entries.toReversed().map(entry =>
                        <LogRow key={entry.id} entry={entry} roles={roles} discussion={entry.kind === 'node' && entry.state === 'done' && entry.step ? discussion.get(entry.step) : undefined}/>)}</ol> :
                        !error && <p className="wb-log-muted">{empty}</p>}
                </div>
            </>}
        </dialog>
    </section>;
}
