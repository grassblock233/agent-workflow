import {useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode} from 'react';
import type {ChoiceAnswer} from '../../../shared/conversation';
import Icon from '../../shared/components/Icon';
import WorkspaceDialog from './WorkspaceDialog';
import PanelResize from './PanelResize';
import {api, phases, statuses, type Question, type TaskRow, type Workspace} from './model';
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
    const [deleting, setDeleting] = useState<string>();
    const [deleteError, setDeleteError] = useState('');
    const [text, setText] = useState('');
    const [workspace, setWorkspace] = useState<Workspace | undefined>(restoreWorkspace);
    const [picker, setPicker] = useState(false);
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
        if (row.runId !== selected?.runId && dirtyGraph.current && !window.confirm('放弃未保存的执行图修改？')) return;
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
            <button type="button" className={row.done ? 'tasks-item tasks-item-done' : 'tasks-item'}
                aria-current={selected?.runId === row.runId ? 'page' : undefined} onClick={() => openTask(row)}>
                <span className="tasks-dot" data-tone={row.done ? 'done' : row.status === 'waiting' ? 'warn' : row.status === 'running' ? 'run' : 'mute'}/>
                <span className="tasks-item-body">
                    <span className="tasks-item-title" title={row.title}>{row.title}</span>
                    <span className="tasks-item-sub">{phases[row.phase] ?? row.phase} · {folderName(row.workspacePath)}</span>
                </span>
                {row.status === 'waiting' && <span className="tasks-badge">待处理</span>}
            </button>
            <button type="button" className="tasks-delete" title="删除任务" aria-label={`删除任务：${row.title}`}
                aria-disabled={deleting !== undefined} onClick={event => void deleteTask(row, event.currentTarget)}>
                <Icon name="trash" size={15}/>
            </button>
        </div>;
    }

    function newTask() {
        if (dirtyGraph.current && !window.confirm('放弃未保存的执行图修改？')) return;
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

    function openNewExecution(runId: string) {
        setSelected(current => current && current.runId === selected?.runId ? {...current, runId, kind: 'execution'} : current);
        reload();
    }

    const folderButton = (
        <button ref={pickerTrigger} type="button" className="tasks-folder"
            aria-label="选择工作文件夹" title={workspace?.path ?? '选择工作文件夹'} onClick={() => setPicker(true)}>
            <Icon name="panel" size={14}/>
            <span>{selected ? '选择工作文件夹' : workspace ? folderName(workspace.path) : '未选择项目文件夹'}</span>
        </button>
    );

    return <div className="tasks">
        <aside ref={rail} id="tasks-rail" className="tasks-rail" aria-label="任务列表">
            <div className="tasks-brand">
                <span className="tasks-mark" aria-hidden="true"><i/><i/><i/></span>
                <div><strong>织序</strong><small>WEAVE</small></div>
            </div>

            <button ref={newTaskButton} className="tasks-new" type="button" onClick={newTask}><Icon name="plus" size={16}/>新建任务</button>

            <div className="tasks-list" aria-busy={loading}>
                {deleteError && <p className="tasks-empty tasks-error" role="alert">{deleteError}</p>}
                <p className="tasks-group">已完成任务 <span>{done.length}</span></p>
                {done.map(renderTask)}
                <p className="tasks-group tasks-group-unfinished">未完成任务 <span>{todo.length}</span></p>
                {todo.map(renderTask)}
                {!loading && !rows.length && !loadError && <p className="tasks-empty">还没有任务，写下第一个目标就会出现在这里。</p>}
                {loading && <p className="tasks-empty">正在读取任务…</p>}
                {loadError && <p className="tasks-empty tasks-error" role="alert">{loadError}
                    <button type="button" onClick={reload}>重试</button></p>}
            </div>

            <div className="tasks-rail-foot">
                <span>本机运行 · 数据保存在此电脑</span>
            </div>
            <PanelResize panel={rail} side="right" label="调整任务列表宽度" className="tasks-rail-resize"
                minWidth={railMinWidth} maxWidth={railMaxWidth} widthProperty="--tasks-rail-width" controls="tasks-rail"/>
        </aside>

        <main className="tasks-main">
            {!selected && <header className="tasks-top">
                <span className="tasks-top-label">新任务</span>
            </header>}

            {selected?.kind === 'execution' ? <StandaloneExecution key={selected.runId} task={selected} folderButton={folderButton}
                suspended={!!(picker || editor)} onBack={newTask} onStarted={openNewExecution} onStatusChange={reload} onDirtyChange={markGraphDirty}/>
            : selected ? <TaskView key={selected.runId} task={selected} folderButton={folderButton} onBack={newTask} onEdit={setEditor}
                suspended={!!(picker || editor)} onStarted={openNewExecution} onStatusChange={reload} onDirtyChange={markGraphDirty}/> : <section className="tasks-start">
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
                              }}/>
                    <div className="tasks-composer-foot">
                        {folderButton}
                        <button className="tasks-primary" type="submit" disabled={busy}>
                            {busy ? '正在创建…' : '新建任务'}
                        </button>
                    </div>
                </form>

                {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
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

function StandaloneExecution({task, folderButton, suspended, onBack, onStarted, onStatusChange, onDirtyChange}: {
    task: Selection;
    folderButton: ReactNode;
    suspended: boolean;
    onBack: () => void;
    onStarted: (runId: string) => void;
    onStatusChange: () => void;
    onDirtyChange: (dirty: boolean) => void;
}) {
    const live = useRun(task.runId);
    const heading = useRef<HTMLHeadingElement>(null);
    return <section className="tasks-workspace">
        <header className="tasks-ws-head tasks-ws-head-compact">
            <div className="tasks-ws-identity">
                <span className="tasks-top-label">任务</span>
                <h1 ref={heading} tabIndex={-1} title={task.title}>{task.title}</h1>
                <div className="tasks-ws-folder">
                    <p className="tasks-lede" title={task.workspacePath}>{task.workspacePath}</p>
                    {folderButton}
                </div>
            </div>
            <ExecutionBaselinePrompt snapshot={live.snapshot} refresh={live.refresh} suspended={suspended} fallbackFocus={heading}/>
        </header>
        <ExecutionStage runId={task.runId} live={live} workspacePath={task.workspacePath}
            onBackToRequirements={onBack} onStarted={onStarted} onStatusChange={onStatusChange} onDirtyChange={onDirtyChange}/>
    </section>;
}

function TaskView({task, folderButton, suspended, onBack, onEdit, onStarted, onStatusChange, onDirtyChange}: {
    task: Selection;
    folderButton: ReactNode;
    suspended: boolean;
    onBack: () => void;
    onEdit: (source: EditorSource) => void;
    onStarted: (runId: string) => void;
    onStatusChange: () => void;
    onDirtyChange: (dirty: boolean) => void;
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
                <span className="tasks-top-label">任务</span>
                <h1 ref={heading} tabIndex={-1} title={taskTitle}>{taskTitle}</h1>
                <div className="tasks-ws-folder">
                    <p className="tasks-lede" title={workspacePath}>{workspacePath ?? '未绑定项目文件夹'}</p>
                    {folderButton}
                </div>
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
            <ExecutionStage key={executionId} runId={executionId} live={execution} workspacePath={workspacePath} onStarted={onStarted}
                visible={stage === 'exec'} onBackToRequirements={() => setStage('req')} onStatusChange={onStatusChange} onDirtyChange={onDirtyChange}/>
            {stage === 'req' && <RequirementsStage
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
