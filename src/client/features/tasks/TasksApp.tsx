import {useCallback, useEffect, useMemo, useRef, useState, type FormEvent} from 'react';
import type {ChoiceAnswer} from '../../../shared/conversation';
import Icon from '../../shared/components/Icon';
import WorkspaceDialog from '../workbench/WorkspaceDialog';
import {api, delivered, phases, statuses, type HistoryGroup, type Question, type Run, type Workspace} from '../workbench/model';
import {useRun} from '../workbench/useRun';
import ExecutionStage from './ExecutionStage';
import RequirementsStage from './RequirementsStage';
import './tasks.css';

type TaskRow = {
    runId: string;
    title: string;
    workspacePath: string;
    phase: string;
    status: Run['status'] | 'unknown';
    done: boolean;
};

const workspaceKey = 'weave-tasks-workspace-v1';

function restoreWorkspace(): Workspace | undefined {
    try {
        const saved = JSON.parse(sessionStorage.getItem(workspaceKey) ?? 'null') as Workspace | null;
        return saved?.workspaceId ? saved : undefined;
    } catch {
        return undefined;
    }
}

function folderName(path: string) {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? path;
}

export default function TasksApp() {
    const [groups, setGroups] = useState<HistoryGroup[]>([]);
    const [runs, setRuns] = useState<Record<string, Run>>({});
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [reloadToken, setReloadToken] = useState(0);
    const [text, setText] = useState('');
    const [workspace, setWorkspace] = useState<Workspace | undefined>(restoreWorkspace);
    const [picker, setPicker] = useState(false);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [selected, setSelected] = useState<{runId: string; title: string; workspacePath?: string}>();
    const goal = useRef<HTMLTextAreaElement>(null);
    const pickerTrigger = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        try {
            if (workspace) sessionStorage.setItem(workspaceKey, JSON.stringify(workspace));
            else sessionStorage.removeItem(workspaceKey);
        } catch {
            /* Storage is optional. */
        }
    }, [workspace]);

    useEffect(() => {
        const controller = new AbortController();
        const {signal} = controller;
        setLoading(true);
        setLoadError('');
        api.history(signal)
            .then(async history => {
                if (signal.aborted) return;
                setGroups(history);
                const ids = history.flatMap(group => group.runs.map(run => run.id)).slice(0, 40);
                const first = await Promise.allSettled(ids.map(id => api.run(id, signal)));
                if (signal.aborted) return;
                const loaded: Record<string, Run> = {};
                first.forEach((result, index) => {
                    if (result.status === 'fulfilled') loaded[ids[index]] = result.value;
                });
                const children = Object.values(loaded)
                    .map(run => run.handoff?.runId)
                    .filter((id): id is string => !!id && !loaded[id])
                    .slice(0, 40);
                const second = await Promise.allSettled(children.map(id => api.run(id, signal)));
                if (signal.aborted) return;
                second.forEach((result, index) => {
                    if (result.status === 'fulfilled') loaded[children[index]] = result.value;
                });
                setRuns(loaded);
                setLoading(false);
            })
            .catch(error => {
                if (signal.aborted) return;
                setLoadError(error instanceof Error ? error.message : String(error));
                setLoading(false);
            });
        return () => controller.abort();
    }, [reloadToken]);

    const rows = useMemo<TaskRow[]>(() => groups.flatMap(group => group.runs.map(item => {
        const run = runs[item.id];
        const childId = run?.handoff?.runId;
        const child = childId ? runs[childId] : undefined;
        const active = child ?? run;
        return {
            runId: item.id,
            title: item.text.trim() || '未命名任务',
            workspacePath: group.path,
            phase: active ? phases[active.phase] ?? active.phase : '需求与讨论',
            status: active?.status ?? 'unknown',
            done: !!(child && delivered(child)),
        };
    })), [groups, runs]);

    const todo = rows.filter(row => !row.done);
    const done = rows.filter(row => row.done);

    const reload = useCallback(() => setReloadToken(token => token + 1), []);

    useEffect(() => {
        if (!selected || runs[selected.runId]) return;
        let alive = true;
        api.run(selected.runId)
            .then(run => { if (alive) setRuns(prev => ({...prev, [selected.runId]: run})); })
            .catch(() => { /* 旧会话可能已不可读，任务视图会显示占位信息。 */ });
        return () => { alive = false; };
    }, [selected, runs]);

    async function create(event?: FormEvent) {
        event?.preventDefault();
        const goalText = text.trim();
        if (!goalText) {
            goal.current?.focus();
            setNotice({text: '先写下想完成的事，一句话就够。', error: true});
            return;
        }
        if (!workspace) {
            setPicker(true);
            setNotice({text: '先选择一个项目文件夹，任务会保存在本机。', error: true});
            return;
        }
        setBusy(true);
        setNotice(undefined);
        try {
            const {runId} = await api.start(workspace.workspaceId, 'analysis', {text: goalText, autoExecute: false});
            setText('');
            setSelected({runId, title: goalText, workspacePath: workspace.path});
            setNotice({text: '任务已创建，主持人会先澄清需求，再整理设计规格。'});
            reload();
        } catch (error) {
            setNotice({text: error instanceof Error ? error.message : String(error), error: true});
        } finally {
            setBusy(false);
        }
    }

    function openTask(row: TaskRow) {
        setSelected({runId: row.runId, title: row.title, workspacePath: row.workspacePath});
        setNotice(undefined);
    }

    function newTask() {
        setSelected(undefined);
        setNotice(undefined);
        goal.current?.focus();
    }

    return <div className="tasks">
        <aside className="tasks-rail" aria-label="任务列表">
            <div className="tasks-brand">
                <span className="tasks-mark" aria-hidden="true"><i/><i/><i/></span>
                <div><strong>织序</strong><small>WEAVE</small></div>
            </div>

            <button className="tasks-new" type="button" onClick={newTask}><Icon name="plus" size={16}/>新建任务</button>

            <div className="tasks-list" aria-busy={loading}>
                <p className="tasks-group">待办 <span>{todo.length}</span></p>
                {todo.map(row => <button key={row.runId} type="button" className="tasks-item"
                    aria-current={selected?.runId === row.runId ? 'page' : undefined} onClick={() => openTask(row)}>
                    <span className="tasks-dot" data-tone={row.status === 'waiting' ? 'warn' : row.status === 'running' ? 'run' : 'mute'}/>
                    <span className="tasks-item-body">
                        <span className="tasks-item-title">{row.title}</span>
                        <span className="tasks-item-sub">{row.phase} · {folderName(row.workspacePath)}</span>
                    </span>
                    {row.status === 'waiting' && <span className="tasks-badge">待处理</span>}
                </button>)}
                {!loading && !todo.length && !loadError && <p className="tasks-empty">还没有任务，写下第一个目标就会出现在这里。</p>}
                {loading && <p className="tasks-empty">正在读取任务…</p>}
                {loadError && <p className="tasks-empty tasks-error" role="alert">{loadError}
                    <button type="button" onClick={reload}>重试</button></p>}

                {done.length > 0 && <>
                    <p className="tasks-group tasks-group-done">已完成 <span>{done.length}</span></p>
                    {done.map(row => <button key={row.runId} type="button" className="tasks-item tasks-item-done"
                        aria-current={selected?.runId === row.runId ? 'page' : undefined} onClick={() => openTask(row)}>
                        <span className="tasks-dot" data-tone="done"/>
                        <span className="tasks-item-body">
                            <span className="tasks-item-title">{row.title}</span>
                            <span className="tasks-item-sub">{row.phase} · {folderName(row.workspacePath)}</span>
                        </span>
                    </button>)}
                </>}
            </div>

            <div className="tasks-rail-foot">
                <a href="#workbench">旧版工作台</a>
                <span>本机运行 · 数据保存在此电脑</span>
            </div>
        </aside>

        <main className="tasks-main">
            <header className="tasks-top">
                <span className="tasks-top-label">{selected ? '任务' : '新任务'}</span>
                <div className="tasks-top-actions">
                    <button ref={pickerTrigger} type="button" className="tasks-folder" onClick={() => setPicker(true)}>
                        <Icon name="panel" size={14}/>
                        {workspace ? folderName(workspace.path) : '未选择项目文件夹'}
                    </button>
                    {selected && <button type="button" className="tasks-ghost" onClick={newTask}>新建任务</button>}
                </div>
            </header>

            {selected ? <TaskView key={selected.runId} title={selected.title} runId={selected.runId} initialRun={runs[selected.runId]}
                                  workspacePath={selected.workspacePath ?? workspace?.path} onBack={newTask}/> : <section className="tasks-start">
                <p className="tasks-kicker">开始一个任务</p>
                <h1>今天想完成什么？</h1>
                <p className="tasks-lede">用一句话描述目标，主持人会依次请人讨论，最后整理成可确认的设计规格。</p>

                <form className={`tasks-composer${notice?.error ? ' tasks-invalid' : ''}`} onSubmit={create}>
                    <label className="sr-only" htmlFor="tasks-goal">描述你想完成的事</label>
                    <textarea id="tasks-goal" ref={goal} rows={3} value={text} disabled={busy}
                              onChange={event => setText(event.target.value)}
                              onKeyDown={event => {
                                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') void create();
                              }}
                              placeholder="例如：给作品集网站加上按标签筛选的相册页，手机上也要能顺手用"/>
                    <div className="tasks-examples">
                        <span>试试</span>
                        {['把每周复盘整理成自动周报', '整理家庭照片归档', '校正旧博客的失效链接'].map(example =>
                            <button key={example} type="button" disabled={busy}
                                    onClick={() => { setText(example); goal.current?.focus(); }}>{example}</button>)}
                    </div>
                    <div className="tasks-composer-foot">
                        <span className="tasks-hint">可以只写目标；文件夹稍后也能补。</span>
                        <span className="tasks-composer-actions">
                            <span className="tasks-kbd">Ctrl + ↵</span>
                            <button className="tasks-primary" type="submit" disabled={busy}>
                                {busy ? '正在创建…' : '新建任务'}
                            </button>
                        </span>
                    </div>
                </form>

                {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
                <p className="tasks-foot-hint">任务会保存在左侧；讨论、规格与执行结果都在同一个任务里。</p>
            </section>}
        </main>

        {picker && <WorkspaceDialog trigger={pickerTrigger} onCancel={() => setPicker(false)}
                                    onBind={result => { setWorkspace(result); setPicker(false); }} />}
    </div>;
}

function TaskView({title, runId, initialRun, workspacePath, onBack}: {
    title: string;
    runId: string;
    initialRun?: Run;
    workspacePath?: string;
    onBack: () => void;
}) {
    const live = useRun(runId);
    const run = live.snapshot?.run ?? initialRun;
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [stage, setStage] = useState<'req' | 'exec'>('req');
    const phase = run ? phases[run.phase] ?? run.phase : '需求与讨论';
    const status = run ? statuses[run.status] : '读取中';

    async function perform(action: () => Promise<unknown>) {
        if (busy) return;
        setBusy(true);
        setNotice(undefined);
        try {
            await action();
            live.refresh();
        } catch (error) {
            setNotice({text: error instanceof Error ? error.message : String(error), error: true});
        } finally {
            setBusy(false);
        }
    }

    function copy(text: string) {
        void navigator.clipboard.writeText(text).then(
            () => setNotice({text: '已复制规格路径。'}),
            () => setNotice({text: '复制失败，请手动选择路径。', error: true}),
        );
    }

    return <section className="tasks-workspace">
        <header className="tasks-ws-head">
            <button type="button" className="tasks-back" onClick={onBack}>← 全部任务</button>
            <h1>{run?.conversation?.request?.trim() || title}</h1>
            <p className="tasks-lede">{workspacePath ?? '未绑定项目文件夹'}</p>

            <div className="tasks-stages" role="tablist" aria-label="任务阶段">
                <button type="button" role="tab" aria-selected={stage === 'req'} className="tasks-stage" data-current={stage === 'req'}
                        onClick={() => setStage('req')}>
                    <b>01</b><span><strong>需求与讨论</strong><small>{phase} · {status}</small></span>
                </button>
                <button type="button" role="tab" aria-selected={stage === 'exec'} className="tasks-stage" data-current={stage === 'exec'}
                        onClick={() => setStage('exec')}>
                    <b>02</b><span><strong>执行与交付</strong>
                        <small>{run?.handoff?.runId ? '已交接 · 接入中' : '规格确认后开始'}</small></span>
                </button>
            </div>

            {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
        </header>

        <div className="tasks-ws-body">
            {stage === 'exec'
                ? <ExecutionStage runId={run?.handoff?.runId} workspacePath={workspacePath}
                                  onBackToRequirements={() => setStage('req')}/>
                : <RequirementsStage
                    snapshot={live.snapshot}
                    loading={!run && !live.error}
                    error={live.error}
                    busy={busy}
                    onAnswer={(question: Question, value: string | ChoiceAnswer[]) => void perform(() => api.answer(question, value))}
                    onDecision={(question: Question, allow: boolean) => void perform(() => api.answer(question, {allow}))}
                    onCancel={() => {
                        if (window.confirm('终止讨论会停止后续发言，已保存的内容会保留。确认终止？')) void perform(() => api.cancel(runId));
                    }}
                    onResume={() => void perform(() => api.resume(runId))}
                    onRetry={live.refresh}
                    onCopy={copy}
                    onHandoff={() => void perform(async () => {
                        const result = await api.handoff(runId);
                        if (result.status === 'started') {
                            setStage('exec');
                            setNotice({text: '已开始执行，下面是这次运行的画布。'});
                        } else {
                            setNotice({text: result.error ?? '交接暂未成功。', error: true});
                        }
                    })}
                    onStart={onBack}
                />}
        </div>
    </section>;
}
