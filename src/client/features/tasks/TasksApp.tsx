import {useCallback, useEffect, useRef, useState, type FormEvent} from 'react';
import type {ChoiceAnswer} from '../../../shared/conversation';
import Icon from '../../shared/components/Icon';
import WorkspaceDialog from './WorkspaceDialog';
import PanelResize from './PanelResize';
import {api, initialStage, type Stage, phases, statuses, type Question, type TaskRow, type Workspace} from './model';
import {useRun} from './useRun';
import ExecutionStage from './ExecutionStage';
import ExecutionBaselinePrompt from './ExecutionBaselinePrompt';
import RequirementsStage from './RequirementsStage';
import WorkflowEditor, {type EditorSource} from './WorkflowEditor';
import './tasks.css';

type Selection = Pick<TaskRow, 'runId' | 'title' | 'workspacePath' | 'kind' | 'workspaceId'> & Partial<Pick<TaskRow, 'done' | 'phase'>>;

const workspaceKey = 'weave-tasks-workspace-v1';
const railMinWidth = 140;
const railMaxWidth = 440;

function restoreWorkspace(): Workspace | undefined {
    try {
        const saved = JSON.parse(sessionStorage.getItem(workspaceKey) ?? 'null') as Workspace | null;
        if (!saved) {
            const legacy = JSON.parse(sessionStorage.getItem('weave-workbench-v1') ?? 'null')?.workspace as Workspace | undefined;
            return legacy?.workspaceId && typeof legacy.path === 'string' ? legacy : undefined;
        }
        return saved?.workspaceId ? saved : undefined;
    } catch {
        return undefined;
    }
}

function folderName(path: string) {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? path;
}

function rememberCreation(id: string) {
    try { localStorage.setItem(`weave-created/${id}`, String(Date.now())); } catch { /* Optional. */ }
}

function TaskTime({row, now}: {row: TaskRow; now: number}) {
    const [created] = useState(() => {
        try { return Number(localStorage.getItem(`weave-created/${row.runId}`)); } catch { return 0; }
    });
    const minutes = Math.floor((now - created) / 60000);
    if (!(created > 0 && created <= Date.now())) {
        return <span aria-hidden="true" className="task-time">{row.done ? '已交付' : statuses[row.status]}</span>;
    }
    return <time className="task-time" title={new Date(created).toLocaleString()}>
        {minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟` : minutes < 1440 ? `${Math.floor(minutes / 60)} 小时` : `${Math.floor(minutes / 1440)} 天`}
    </time>;
}

export default function TasksApp() {
    const [search, setSearch] = useState('');
    const [rows, setRows] = useState<TaskRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [reloadToken, setReloadToken] = useState(0);
    const [deleting, setDeleting] = useState<string>();
    const [deleteError, setDeleteError] = useState('');
    const [text, setText] = useState('');
    const [workspace, setWorkspace] = useState<Workspace | undefined>(restoreWorkspace);
    const [picker, setPicker] = useState(false);
    const importAfterBind = useRef(false);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [selected, setSelected] = useState<Selection>();
    const [editor, setEditor] = useState<EditorSource>();
    const goal = useRef<HTMLTextAreaElement>(null);
    const newTaskButton = useRef<HTMLButtonElement>(null);
    const listRequest = useRef<AbortController>(null);
    const rail = useRef<HTMLElement>(null);
    const pickerTrigger = useRef<HTMLButtonElement>(null);
    const dirtyGraph = useRef(false);
    const markGraphDirty = useCallback((dirty: boolean) => {dirtyGraph.current = dirty;}, []);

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
        listRequest.current = controller;
        const {signal} = controller;
        setLoading(true);
        setLoadError('');
        api.tasks(signal)
            .then(tasks => {
                if (signal.aborted) return;
                setRows(tasks);
                setLoading(false);
            })
            .catch(error => {
                if (signal.aborted) return;
                setLoadError(error instanceof Error ? error.message : String(error));
                setLoading(false);
            });
        return () => controller.abort();
    }, [reloadToken]);

    const [drawer, setDrawer] = useState(false);
    useEffect(() => {
        if (!drawer) return;
        const desktop = window.matchMedia('(width > 1100px)');
        const close = () => setDrawer(false);
        desktop.addEventListener('change', close);
        return () => desktop.removeEventListener('change', close);
    }, [drawer]);
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 60000);
        return () => window.clearInterval(timer);
    }, []);
    const query = search.trim().toLowerCase();
    const matches = rows.filter(row => `${row.workspacePath} ${row.title}`.toLowerCase().includes(query));
    const groups = new Map<string, TaskRow[]>();
    if (workspace && !query) groups.set(workspace.path, []);
    for (const row of matches) {
        const group = groups.get(row.workspacePath);
        if (group) group.push(row);
        else groups.set(row.workspacePath, [row]);
    }

    const reload = useCallback(() => setReloadToken(token => token + 1), []);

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
            rememberCreation(runId);
            setText('');
            setSelected({runId, title: goalText, workspacePath: workspace.path, workspaceId: workspace.workspaceId, kind: 'analysis'});
            setNotice({text: '任务已创建，主持人会先澄清需求，再整理设计规格。'});
            reload();
        } catch (error) {
            setNotice({text: error instanceof Error ? error.message : String(error), error: true});
        } finally {
            setBusy(false);
        }
    }

    function openTask(row: TaskRow) {
        if (row.runId !== selected?.runId && dirtyGraph.current && !window.confirm('放弃未保存的执行图修改？')) return;
        setDrawer(false);
        setSelected(row);
        setNotice(undefined);
    }

    async function deleteTask(row: TaskRow, button: HTMLButtonElement) {
        if (deleting) return;
        if (!window.confirm(`删除任务「${row.title}」？这会停止该任务正在进行的运行，项目文件会保留。`)) return;
        setDeleting(row.runId);
        setDeleteError('');
        try {
            await api.deleteTask(row.runId);
            try { localStorage.removeItem(`weave-created/${row.runId}`); } catch { /* Optional. */ }
            listRequest.current?.abort();
            setRows(current => current.filter(task => task.runId !== row.runId));
            setSelected(current => current?.runId === row.runId ? undefined : current);
            if (document.activeElement === button || document.activeElement === document.body) newTaskButton.current?.focus();
            reload();
        } catch (error) {
            setDeleteError(error instanceof Error ? error.message : String(error));
        } finally {
            setDeleting(undefined);
        }
    }

    function renderTask(row: TaskRow) {
        return <div key={row.runId} className="tasks-row">
            <button type="button" className={`task-row${selected?.runId === row.runId ? ' is-active' : ''}`}
                title={`${row.title} · ${phases[row.phase] ?? row.phase} · ${statuses[row.status]}`}
                aria-current={selected?.runId === row.runId ? 'page' : undefined} onClick={() => openTask(row)}>
                <span className={`task-dot ${row.done ? 'done' : row.status === 'waiting' ? 'wait' : row.status === 'running' ? 'run' : row.status}`}><Icon name="circle-fill" size={7}/></span>
                <span className="sr-only">{row.done ? '已交付' : statuses[row.status]}</span>
                <span className="task-title">{row.title}</span>
                <TaskTime row={row} now={now}/>
            </button>
            <button type="button" className="tasks-delete" title="删除任务" aria-label={`删除任务：${row.title}`}
                aria-disabled={deleting !== undefined} onClick={event => void deleteTask(row, event.currentTarget)}>
                <Icon name="trash3" size={15}/>
            </button>
        </div>;
    }

    function newTask() {
        if (dirtyGraph.current && !window.confirm('放弃未保存的执行图修改？')) return;
        setDrawer(false);
        setSelected(undefined);
        setNotice(undefined);
        requestAnimationFrame(() => goal.current?.focus());
    }

    function openImport() {
        if (!workspace) {
            setPicker(true);
            importAfterBind.current = true;
            setNotice({text: '选择工作区后继续导入 Markdown。'});
            return;
        }
        setEditor({kind: 'import', workspaceId: workspace.workspaceId, workspacePath: workspace.path});
    }

    function openNewExecution(runId: string) {
        rememberCreation(runId);
        setSelected(current => current && current.runId === selected?.runId ? {...current, runId, kind: 'execution', done: false, phase: 'planning'} : current);
        reload();
    }

    const menuTrigger = useRef<HTMLButtonElement>(null);
    function closeDrawer() {
        setDrawer(false);
        requestAnimationFrame(() => menuTrigger.current?.focus());
    }
    const menuButton = <button ref={menuTrigger} type="button" className="icon-btn sidebar-trigger" aria-label="打开任务列表"
        aria-controls="tasks-rail" aria-expanded={drawer} onClick={() => {setDrawer(true); requestAnimationFrame(() => newTaskButton.current?.focus());}}>
        <Icon name="list" size={17}/></button>;

    return <div className="app tasks" data-screen={selected ? 'task' : 'home'} onKeyDown={event => {
        if (event.key === 'Escape' && drawer && !picker && !editor) closeDrawer();
    }}>
        {drawer && <button className="drawer-shade" aria-label="关闭任务列表" onClick={closeDrawer}/>}
        <aside ref={rail} id="tasks-rail" className="sidebar" data-open={drawer} aria-label="任务列表">
            <div className="brand">
                <span className="brand-mark" aria-hidden="true"><Icon name="diagram-3-fill" size={19}/></span>
                <strong className="brand-title">织序 <small>WEAVE</small></strong>
            </div>
            <button ref={newTaskButton} className="new-task" type="button" onClick={newTask}><Icon name="plus-lg" size={16}/>新建任务</button>
            <div className="side-head"><span>任务 <span className="count">{rows.length}</span></span>
                <button className="icon-btn" title="选择工作区" aria-label="选择工作区" onClick={event => {
                    pickerTrigger.current = event.currentTarget;
                    setPicker(true);
                }}><Icon name="folder-plus" size={16}/></button>
            </div>
            {(rows.length > 1 || search) && <input type="search" className="task-search" aria-label="搜索任务" placeholder="搜索任务或工作区" value={search} onChange={e => setSearch(e.target.value)}/>}
            <div className="task-list" aria-busy={loading}>
                {deleteError && <p className="tasks-empty tasks-error" role="alert">{deleteError}</p>}
                {Array.from(groups, ([path, tasks]) => {
                    const completed = tasks.filter(row => row.done);
                    return <details key={`${!!query}:${path}`} open className="workspace-group">
                        <summary className="workspace-row" title={path}><Icon name="folder-fill" size={17}/>
                            <span className="task-title">{folderName(path)}</span><Icon name="chevron-down" size={14}/></summary>
                        {tasks.filter(row => !row.done).map(renderTask)}
                        {!!completed.length && <details open={!!query || completed.some(row => row.runId === selected?.runId) || undefined}>
                            <summary className="done-row"><Icon name="chevron-down" size={13}/>已完成<span className="done-count">{completed.length}</span></summary>
                            {completed.map(renderTask)}
                        </details>}
                    </details>;
                })}
                {query && !matches.length && <p className="tasks-empty">没有匹配的任务。</p>}
                {!loading && !rows.length && !loadError && <p className="tasks-empty">还没有任务，写下第一个目标就会出现在这里。</p>}
                {loading && <p className="tasks-empty">正在读取任务…</p>}
                {loadError && <p className="tasks-empty tasks-error" role="alert">{loadError}
                    <button type="button" onClick={reload}>重试</button></p>}
            </div>

            <div className="side-foot"><span className="avatar"><Icon name="person" size={15}/></span><strong>本机工作台</strong></div>
            <PanelResize panel={rail} side="right" label="调整任务列表宽度" className="tasks-rail-resize"
                minWidth={railMinWidth} maxWidth={railMaxWidth} widthProperty="--tasks-rail-width" controls="tasks-rail"/>
        </aside>

        <main className="main" inert={drawer}>
            {!selected && <header className="topbar"><div className="title-row">{menuButton}<h1>新建任务</h1></div></header>}
            {selected ? <TaskView key={selected.runId} task={selected} menuButton={menuButton} onBack={newTask}
                onEdit={source => {
                    if (!dirtyGraph.current || window.confirm('启动新执行将放弃未保存的执行图修改，继续？')) setEditor(source);
                }}
                suspended={!!(drawer || picker || editor)} onStarted={openNewExecution} onStatusChange={reload} onDirtyChange={markGraphDirty}/> :
            <section className="view-home"><div className="home-inner">
                <h2 className="home-title">今天想完成什么？</h2>
                <p className="home-lede">用一句话描述目标。主持人会先澄清需求，再把它整理成可执行的设计规格。</p>
                <form className={`composer${notice?.error ? ' tasks-invalid' : ''}`} onSubmit={create}>
                    <label className="sr-only" htmlFor="tasks-goal">描述你想完成的事</label>
                    <textarea id="tasks-goal" ref={goal} placeholder="描述你的目标，或粘贴一段已有的规格…" rows={3} value={text} disabled={busy}
                              onChange={event => setText(event.target.value)}
                              onKeyDown={event => {
                                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') void create();
                              }}/>
                    <div className="composer-foot">
                        <button type="button" className="chip" aria-label="选择工作区文件夹" title={workspace?.path ?? '选择工作区'}
                            onClick={event => {pickerTrigger.current = event.currentTarget; setPicker(true);}}>
                            <Icon name="folder-fill" size={15}/><span>{workspace ? folderName(workspace.path) : '选择工作区'}</span><Icon name="chevron-down" size={13}/>
                        </button>
                        {workspace && <small className="git-readiness">{workspace.gitReady ? 'Git 已就绪' : '执行前需准备 Git 工作树'}</small>}
                        <div className="composer-right"><button className="send" type="submit" disabled={busy || !text.trim()} aria-label={busy ? '正在创建' : '开始任务'}>
                            {busy ? <Icon name="three-dots" size={17}/> : <Icon name="arrow-up" size={17}/>}
                        </button></div>
                    </div>
                </form>
                <div className="home-hints"><button type="button" disabled={busy} onClick={openImport}><Icon name="file-earmark-plus" size={14}/>导入 Markdown 规格</button><span>Ctrl / ⌘ + Enter 发送</span></div>
                {!text && !notice && <div className="goal-examples">{['搭建个人博客', '优化页面布局', '排查构建错误'].map(example =>
                    <button key={example} type="button" onClick={() => {setText(example); goal.current?.focus();}}>{example}</button>)}</div>}
                {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
            </div></section>}
        </main>

        {picker && <WorkspaceDialog trigger={pickerTrigger} onCancel={() => {
            setPicker(false);
            if (importAfterBind.current) setNotice(undefined);
            importAfterBind.current = false;
        }} onBind={result => {
            setWorkspace(result);
            setPicker(false);
            setNotice(undefined);
            if (importAfterBind.current) setEditor({kind: 'import', workspaceId: result.workspaceId, workspacePath: result.path});
            importAfterBind.current = false;
        }} />}
        {editor && <WorkflowEditor source={editor} onClose={() => setEditor(undefined)} onStarted={(runId, title) => {
            if (editor.kind !== 'analysis') {
                rememberCreation(runId);
                setSelected({runId, title, kind: 'execution', workspaceId: editor.workspaceId, workspacePath: editor.workspacePath});
            }
            setEditor(undefined);
            reload();
        }}/>}
    </div>;
}

const labels = {req: '讨论', graph: '执行画布', delivery: '交付'};

function TaskView({task, menuButton, suspended, onBack, onEdit, onStarted, onStatusChange, onDirtyChange}: {
    task: Selection;
    menuButton: React.ReactNode;
    suspended: boolean;
    onBack: () => void;
    onEdit: (source: EditorSource) => void;
    onStarted: (runId: string) => void;
    onStatusChange: () => void;
    onDirtyChange: (dirty: boolean) => void;
}) {
    const {title, runId, workspaceId, workspacePath} = task;
    const standalone = task.kind === 'execution';
    const live = useRun(standalone ? '' : runId);
    const run = live.snapshot?.run;
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [stage, setStage] = useState<Stage>(() => initialStage(task));
    const [started, setStarted] = useState<string>();
    const executionId = standalone ? runId : started ?? run?.handoff?.runId;
    const execution = useRun(executionId ?? '');
    const heading = useRef<HTMLHeadingElement>(null);
    const phase = run ? phases[run.phase] ?? run.phase : '需求与讨论';
    const status = run ? statuses[run.status] : '读取中';
    useEffect(() => { if (status !== '读取中') onStatusChange(); }, [phase, status, executionId, onStatusChange]);

    async function perform(action: () => Promise<unknown>) {
        if (busy) return false;
        setBusy(true);
        setNotice(undefined);
        try {
            await action();
            live.refresh();
            return true;
        } catch (error) {
            setNotice({text: error instanceof Error ? error.message : String(error), error: true});
            return false;
        } finally {
            setBusy(false);
        }
    }

    async function copy(text: string) {
        try {
            await navigator.clipboard.writeText(text);
            setNotice({text: '已复制。'});
        } catch {
            setNotice({text: `请手动复制：${text}`, error: true});
        }
    }

    function edit() {
        if (!run?.specRef) return;
        onEdit({kind: 'analysis', workspaceId, workspacePath, specRef: run.specRef, analysisId: runId, onHandoff: childId => {
            setStarted(childId);
            setStage('graph');
            live.refresh();
        }});
    }

    const taskTitle = run?.conversation?.request?.trim() || title;
    const [more, setMore] = useState(false);
    const pending = {req: live.snapshot?.questions.length, graph: execution.snapshot?.questions.length, delivery: 0};
    const stages = (Object.keys(labels) as Stage[]).filter(key => !standalone || key !== 'req');
    return <section className="tasks-workspace">
        <header className="topbar">
            <div className="title-row">{menuButton}<h1 ref={heading} tabIndex={-1} title={taskTitle}>{taskTitle}</h1></div>
            <div className="tabs">
                <div className="tab-list" role="tablist" aria-label="任务阶段">
                    {stages.map((key, index) =>
                        <button key={key} type="button" role="tab" id={`tab-${key}`} aria-controls="task-panel" tabIndex={stage === key ? 0 : -1}
                            onKeyDown={event => {
                                const target = {ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: stages.length - 1}[event.key];
                                if (target === undefined) return;
                                event.preventDefault();
                                const next = stages[(target + stages.length) % stages.length];
                                setStage(next);
                                document.getElementById(`tab-${next}`)?.focus();
                            }} aria-selected={stage === key} className={`tab${stage === key ? ' is-active' : ''}`}
                            onClick={() => setStage(key)}>{labels[key]}
                            {!!pending[key] && <span className="pending-count">{pending[key]} 待处理</span>}</button>)}
                </div>
                <div className="tab-more-wrap" onBlur={event => {if (!event.currentTarget.contains(event.relatedTarget)) setMore(false);}}
                    onKeyDown={event => {if (event.key === 'Escape') {setMore(false); event.currentTarget.querySelector('button')?.focus();}}}>
                    <button className="tab-more" aria-label="更多操作" aria-expanded={more} onClick={() => setMore(!more)}><Icon name="three-dots" size={18}/></button>
                    {more && <div className="tab-menu" onClick={() => setMore(false)}>
                        {run?.phase === 'published' && run.specRef && !executionId && <button disabled={busy} onClick={edit}><Icon name="pencil-square" size={14}/>编辑执行图</button>}
                        <button onClick={() => {
                            onEdit({kind: 'import', workspaceId, workspacePath});
                        }}><Icon name="file-earmark-plus" size={14}/>导入规格</button>
                        <button onClick={() => void copy(runId)}><Icon name="copy" size={14}/>复制任务标识</button>
                    </div>}
                </div>
            </div>
            <ExecutionBaselinePrompt snapshot={execution.snapshot} refresh={execution.refresh} suspended={suspended}
                fallbackFocus={heading} onAnswered={() => setStage('graph')}/>
            {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
        </header>

        <div className="tasks-ws-body" role="tabpanel" id="task-panel" aria-labelledby={`tab-${stage}`}>
            {stage !== 'req' && !standalone && !run && !executionId ? <div className="exec-empty" role="status">
                {live.error ? <><p>{live.error}</p><button className="tasks-ghost" onClick={live.refresh}>重试</button></> : '正在读取任务…'}
            </div> : <ExecutionStage key={executionId} runId={executionId} live={execution} workspacePath={workspacePath} onStarted={onStarted}
                visible={stage !== 'req'} view={stage === 'delivery' ? 'delivery' : 'graph'} onBackToGraph={() => setStage('graph')}
                onBackToRequirements={() => setStage('req')} onStatusChange={onStatusChange} onDirtyChange={onDirtyChange}/>}
            {!standalone && <RequirementsStage hidden={stage !== 'req'}
                    snapshot={live.snapshot}
                    loading={!run && !live.error}
                    error={live.error}
                    busy={busy}
                    onAnswer={(question: Question, value: string | ChoiceAnswer[]) => void perform(() => api.answer(question, value))}
                    onSaveDraft={(question, draft) => perform(() => api.saveAnswerDraft(question, draft))}
                    onDecision={(question: Question, allow: boolean) => void perform(() => api.answer(question, {allow}))}
                    onCancel={() => {
                        if (window.confirm('终止讨论会停止后续发言，已保存的内容会保留。确认终止？')) void perform(() => api.cancel(runId));
                    }}
                    onResume={() => void perform(() => api.resume(runId))}
                    onRetry={live.refresh}
                    onCopy={copy}
                    onOpenExecution={() => setStage('graph')}
                    onEdit={edit}
                    onHandoff={() => void perform(async () => {
                        const result = await api.handoff(runId);
                        if (result.status === 'started' && result.runId) {
                            setStarted(result.runId);
                            setStage('graph');
                            onStatusChange();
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
