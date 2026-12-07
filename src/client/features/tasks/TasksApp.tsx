import {useCallback, useEffect, useRef, useState, type FormEvent, type RefObject} from 'react';
import type {ChoiceAnswer} from '../../../shared/conversation';
import Icon from '../../shared/components/Icon';
import WorkspaceDialog from './WorkspaceDialog';
import {api, phases, statuses, type Question, type Snapshot, type TaskRow, type Workspace} from './model';
import {useRun} from './useRun';
import ExecutionStage from './ExecutionStage';
import ExecutionBaselinePrompt from './ExecutionBaselinePrompt';
import RequirementsStage from './RequirementsStage';
import WorkflowEditor, {type EditorSource} from './WorkflowEditor';
import './tasks.css';

type Selection = Pick<TaskRow, 'runId' | 'title' | 'workspacePath' | 'kind' | 'workspaceId'>;

const workspaceKey = 'weave-tasks-workspace-v1';
const railMinWidth = 140;
const railMaxWidth = 440;

function TaskRailResize({rail}: {rail: RefObject<HTMLElement | null>}) {
    const separator = useRef<HTMLDivElement>(null);
    const drag = useRef<{pointerId: number; startX: number; startWidth: number} | null>(null);

    useEffect(() => {
        const panel = rail.current;
        const handle = separator.current;
        if (!panel || !handle) return;
        const syncWidth = () => handle.setAttribute('aria-valuenow',
            String(Math.min(panel.offsetWidth, railMaxWidth)));
        const observer = new ResizeObserver(syncWidth);
        observer.observe(panel, {box: 'border-box'});
        syncWidth();
        return () => observer.disconnect();
    }, [rail]);

    function resize(width: number) {
        rail.current?.style.setProperty('--tasks-rail-width', `${Math.min(railMaxWidth, Math.max(railMinWidth, width))}px`);
    }

    return <div ref={separator} className="tasks-rail-resize" role="separator" tabIndex={0}
        aria-label="调整任务列表宽度" aria-orientation="vertical" aria-controls="tasks-rail"
        aria-valuemin={railMinWidth} aria-valuemax={railMaxWidth}
        onPointerDown={event => {
            if (!rail.current || drag.current || event.button !== 0) return;
            event.currentTarget.focus({preventScroll: true});
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {pointerId: event.pointerId, startX: event.clientX, startWidth: rail.current.offsetWidth};
            event.currentTarget.dataset.resizing = '';
        }}
        onPointerMove={event => {
            const active = drag.current;
            if (active?.pointerId === event.pointerId) resize(active.startWidth + event.clientX - active.startX);
        }}
        onLostPointerCapture={event => {
            if (drag.current?.pointerId !== event.pointerId) return;
            drag.current = null;
            delete event.currentTarget.dataset.resizing;
        }}
        onKeyDown={event => {
            const width = rail.current?.offsetWidth;
            if (!width) return;
            switch (event.key) {
                case 'ArrowLeft': resize(width - 16); break;
                case 'ArrowRight': resize(width + 16); break;
                case 'Home': resize(railMinWidth); break;
                case 'End': resize(railMaxWidth); break;
                default: return;
            }
            event.preventDefault();
        }}
    />;
}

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

export default function TasksApp() {
    const [rows, setRows] = useState<TaskRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [reloadToken, setReloadToken] = useState(0);
    const [text, setText] = useState('');
    const [workspace, setWorkspace] = useState<Workspace | undefined>(restoreWorkspace);
    const [picker, setPicker] = useState(false);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [selected, setSelected] = useState<Selection>();
    const [editor, setEditor] = useState<EditorSource>();
    const goal = useRef<HTMLTextAreaElement>(null);
    const rail = useRef<HTMLElement>(null);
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

    const todo = rows.filter(row => !row.done);
    const done = rows.filter(row => row.done);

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
        setSelected(row);
        setNotice(undefined);
    }

    function newTask() {
        setSelected(undefined);
        setNotice(undefined);
        goal.current?.focus();
    }

    function openImport() {
        if (!workspace) {
            setPicker(true);
            setNotice({text: '请先选择一个项目文件夹，再导入 Markdown。', error: true});
            return;
        }
        setEditor({kind: 'import', workspaceId: workspace.workspaceId, workspacePath: workspace.path});
    }

    function openCopy(snapshot: Snapshot) {
        if (!selected || !snapshot.run.specRef) return;
        setEditor({kind: 'copy', workspaceId: snapshot.run.workspaceId, workspacePath: selected.workspacePath,
            specRef: snapshot.run.specRef, snapshot});
    }

    return <div className="tasks">
        <aside ref={rail} id="tasks-rail" className="tasks-rail" aria-label="任务列表">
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
                        <span className="tasks-item-sub">{phases[row.phase] ?? row.phase} · {folderName(row.workspacePath)}</span>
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
                            <span className="tasks-item-sub">{phases[row.phase] ?? row.phase} · {folderName(row.workspacePath)}</span>
                        </span>
                    </button>)}
                </>}
            </div>

            <div className="tasks-rail-foot">
                <span>本机运行 · 数据保存在此电脑</span>
            </div>
            <TaskRailResize rail={rail}/>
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

            {selected?.kind === 'execution' ? <StandaloneExecution key={selected.runId} task={selected}
                suspended={!!(picker || editor)} onBack={newTask} onCopyGraph={openCopy} onStatusChange={reload}/>
            : selected ? <TaskView key={selected.runId} task={selected} onBack={newTask} onEdit={setEditor}
                suspended={!!(picker || editor)} onCopyGraph={openCopy} onStatusChange={reload}/> : <section className="tasks-start">
                <p className="tasks-kicker">开始一个任务</p>
                <h1>今天想完成什么？</h1>
                <p className="tasks-lede">用一句话描述目标，主持人会依次请人讨论，最后整理成可确认的设计规格。</p>
                <button type="button" className="tasks-ghost tasks-import" disabled={busy} onClick={openImport}>导入 Markdown</button>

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
        {editor && <WorkflowEditor source={editor} onClose={() => setEditor(undefined)} onStarted={(runId, title) => {
            if (editor.kind !== 'analysis') setSelected({runId, title, kind: 'execution', workspaceId: editor.workspaceId, workspacePath: editor.workspacePath});
            setEditor(undefined);
            reload();
        }}/>}
    </div>;
}

function StandaloneExecution({task, suspended, onBack, onCopyGraph, onStatusChange}: {
    task: Selection;
    suspended: boolean;
    onBack: () => void;
    onCopyGraph: (snapshot: Snapshot) => void;
    onStatusChange: () => void;
}) {
    const live = useRun(task.runId);
    const heading = useRef<HTMLHeadingElement>(null);
    return <section className="tasks-workspace">
        <header className="tasks-ws-head tasks-ws-head-compact">
            <div className="tasks-ws-identity">
                <button type="button" className="tasks-back" onClick={onBack}>← 全部任务</button>
                <h1 ref={heading} tabIndex={-1} title={task.title}>{task.title}</h1>
                <p className="tasks-lede" title={task.workspacePath}>{task.workspacePath}</p>
            </div>
            <ExecutionBaselinePrompt snapshot={live.snapshot} refresh={live.refresh} suspended={suspended} fallbackFocus={heading}/>
        </header>
        <ExecutionStage runId={task.runId} live={live} workspacePath={task.workspacePath}
            onBackToRequirements={onBack} onCopyGraph={onCopyGraph} onStatusChange={onStatusChange}/>
    </section>;
}

function TaskView({task, suspended, onBack, onEdit, onCopyGraph, onStatusChange}: {
    task: Selection;
    suspended: boolean;
    onBack: () => void;
    onEdit: (source: EditorSource) => void;
    onCopyGraph: (snapshot: Snapshot) => void;
    onStatusChange: () => void;
}) {
    const {title, runId, workspaceId, workspacePath} = task;
    const live = useRun(runId);
    const run = live.snapshot?.run;
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [stage, setStage] = useState<'req' | 'exec'>('req');
    const [started, setStarted] = useState<string>();
    const executionId = started ?? run?.handoff?.runId;
    const execution = useRun(executionId ?? '');
    const heading = useRef<HTMLHeadingElement>(null);
    const phase = run ? phases[run.phase] ?? run.phase : '需求与讨论';
    const status = run ? statuses[run.status] : '读取中';
    useEffect(() => { if (status !== '读取中') onStatusChange(); }, [phase, status, executionId, onStatusChange]);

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

    const taskTitle = run?.conversation?.request?.trim() || title;
    return <section className="tasks-workspace">
        <header className="tasks-ws-head tasks-ws-head-compact">
            <div className="tasks-ws-identity">
                <button type="button" className="tasks-back" onClick={onBack}>← 全部任务</button>
                <h1 ref={heading} tabIndex={-1} title={taskTitle}>{taskTitle}</h1>
                <p className="tasks-lede" title={workspacePath}>{workspacePath ?? '未绑定项目文件夹'}</p>
            </div>

            <div className="tasks-stages" role="tablist" aria-label="任务阶段">
                <button type="button" role="tab" aria-selected={stage === 'req'} className="tasks-stage" data-current={stage === 'req'}
                        onClick={() => setStage('req')}>
                    需求与讨论
                </button>
                <button type="button" role="tab" aria-selected={stage === 'exec'} className="tasks-stage" data-current={stage === 'exec'}
                        onClick={() => setStage('exec')}>
                    执行与交付
                </button>
            </div>

            <ExecutionBaselinePrompt snapshot={execution.snapshot} refresh={execution.refresh} suspended={suspended}
                fallbackFocus={heading} onAnswered={() => setStage('exec')}/>
            {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
        </header>

        <div className="tasks-ws-body">
            {stage === 'exec'
                ? <ExecutionStage key={executionId} runId={executionId} live={execution} workspacePath={workspacePath} onCopyGraph={onCopyGraph}
                                  onBackToRequirements={() => setStage('req')} onStatusChange={onStatusChange}/>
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
                    onOpenExecution={() => setStage('exec')}
                    onEdit={() => run?.specRef && onEdit({kind: 'analysis', workspaceId, workspacePath, specRef: run.specRef,
                        analysisId: runId, onHandoff: childId => {
                            setStarted(childId);
                            setStage('exec');
                            live.refresh();
                        }})}
                    onHandoff={() => void perform(async () => {
                        const result = await api.handoff(runId);
                        if (result.status === 'started' && result.runId) {
                            setStarted(result.runId);
                            setStage('exec');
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
