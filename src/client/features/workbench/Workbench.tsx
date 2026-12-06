import {useEffect, useMemo, useRef, useState, type FormEvent} from 'react';
import type {XYPosition} from '@xyflow/react';
import Icon from '../../shared/components/Icon';
import Canvas, {type CanvasSelection} from './Canvas';
import Discussion from './Discussion';
import Inspector from './Inspector';
import SidebarResize from './SidebarResize';
import WorkspaceDialog from './WorkspaceDialog';
import {active, api, ApiError, decodeMarkdown, delivered, phases, specPath, statuses, validateConnection, type Diagram, type Kind, type Question, type RunGraph, type SpecRef, type Workspace, type Workflow} from './model';
import {useRun} from './useRun';
import './workbench.css';
import './workbench-light.css';
import './analysis-chat.css';
import './execution-theme.css';
import type {HistoryGroup} from './model';
import type {ChoiceAnswer} from '../../../shared/conversation';

type Session = {workspace?: Workspace; ids: Partial<Record<Kind, string>>; prepared?: {graphVersion: string; specRef: SpecRef}; seenHandoff?: string};
type Draft = {diagram: Diagram; positions: Record<string, XYPosition>; base: string; version?: Workflow; specRef?: SpecRef; runId?: string; revision?: number};
const draftContent = (d: Pick<Draft, 'diagram' | 'positions'>) => JSON.stringify([d.diagram, d.positions]);
function fromWorkflow(version: Workflow, specRef?: SpecRef, runId?: string): Draft {
    return {diagram: version.diagram, positions: version.positions, version, specRef, runId, base: draftContent(version)};
}
const sessionKey = 'weave-workbench-v1';
function restore(): Session {
    try { const s = JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null'); if (s?.ids) return s; } catch { /* Storage is optional. */ }
    return {ids: {}};
}
function editableGraph(graph: RunGraph): Diagram {
    // The service appends repair tasks to the runtime graph; they are not first-run presets.
    const nodes = graph.nodes.filter(n => n.kind !== 'executor' || !graph.instances.some(i => i.agentId === n.id && /^.+\/exec\/(?:[2-9]|[1-9]\d+)\//.test(i.id))).map(({id, kind, agentId, label, detail}) => ({id, kind, agentId, label, detail}));
    const ids = new Set(nodes.map(n => n.id));
    return {nodes, edges: graph.edges.filter(e => ids.has(e.from) && ids.has(e.to)), agents: graph.agents.filter(a => ids.has(a.id)), maxRoundsPerTopic: graph.maxRoundsPerTopic};
}

export default function Workbench() {
    const [session, setSession] = useState(restore);
    const [kind, setKind] = useState<Kind>('analysis');
    const [text, setText] = useState('');
    const [auto, setAuto] = useState(false);
    const [markdown, setMarkdown] = useState('');
    const [readingMarkdown, setReadingMarkdown] = useState(false);
    const [imported, setImported] = useState<{ref: SpecRef; text: string}>();
    const [specChoice, setSpecChoice] = useState<'analysis' | 'import'>('import');
    const [runtimePositions, setRuntimePositions] = useState<Record<string, XYPosition>>({});
    const [draft, setDraft] = useState<Draft>();
    const [draftVisible, setDraftVisible] = useState(false);
    const [selection, setSelection] = useState<CanvasSelection>();
    const [folded, setFolded] = useState(false);
    const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
    const [busy, setBusy] = useState('');
    const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
    const [notice, setNotice] = useState<{text: string; error: boolean}>();
    const sidebar = useRef<HTMLElement>(null);
    const progress = useRef<HTMLDetailsElement>(null);
    const pickerTrigger = useRef<HTMLButtonElement>(null);
    const locked = useRef(false);
    const fileLoad = useRef(0);
    const analysis = useRun(session.ids.analysis ?? '');
    const execution = useRun(session.ids.execution ?? '');
    const workspace = session.workspace;
    const [groups,setGroups]=useState<HistoryGroup[]>([]), [historyError,setHistoryError]=useState(''), [retryHistory,setRetryHistory]=useState(0);
    useEffect(()=>{
        const c=new AbortController();
        api.history(c.signal).then(rows=>{if(!c.signal.aborted){setGroups(rows);setHistoryError('');}},e=>{if(!c.signal.aborted)setHistoryError(e.message);});
        return ()=>c.abort();
    },[session.ids.analysis,retryHistory,kind]);
    function selectHistory(group:HistoryGroup,id:string){void perform('打开会话…',async()=>{
        let ws:Workspace;
        try {ws=await api.workspace(group.workspaceId);} catch(e){
            if(!(e instanceof ApiError) || ![403,404,409].includes(e.status))throw e;
            ws={workspaceId:group.workspaceId,path:group.path,gitReady:false,unavailable:true};
        }
        if(ws.workspaceId!==workspace?.workspaceId || ws.unavailable!==workspace.unavailable)bindWorkspace(ws);
        setRun('analysis',id); setText('');
        if(ws.unavailable)explain('工作区不可访问。可查看已保存的对话；恢复目录后重新打开会话。',true);
    });}
    const stream = kind === 'analysis' ? analysis : execution;
    const snap = useMemo(() => stream.snapshot && {...stream.snapshot, questions: stream.snapshot.questions.filter(q => !answered.has(q.id))}, [stream.snapshot, answered]);
    const run = snap?.run;
    const observedSpec = analysis.snapshot?.run.phase === 'published' ? analysis.snapshot.run.specRef : undefined;

    useEffect(() => { try { sessionStorage.setItem(sessionKey, JSON.stringify(session)); } catch { /* Storage is optional. */ } }, [session]);
    useEffect(() => {
        const id = analysis.snapshot?.run.handoff?.runId;
        if (!id) return;
        setSession(prev => prev.seenHandoff === id ? prev : {...prev, seenHandoff: id, ids: prev.ids.execution ? prev.ids : {...prev.ids, execution: id}});
    }, [analysis.snapshot]);

    function explain(text: string, error = false) { setNotice({text, error}); }
    async function perform(label: string, action: () => Promise<void>) {
        if (locked.current) return;
        locked.current = true; setBusy(label); setNotice(undefined);
        try { await action(); } catch (e) { explain(e instanceof Error ? e.message : String(e), true); } finally { locked.current = false; setBusy(''); }
    }
    function open(next: Kind) { setKind(next); setSelection(undefined); setNotice(undefined); }
    function setRun(k: Kind, id: string) {
        if (k === 'execution') { setDraft(undefined); setDraftVisible(false); setSelection(undefined); setFolded(false); setRuntimePositions({}); }
        setSession(prev => ({...prev, ids: {...prev.ids, [k]: id}}));
    }
    function bindWorkspace(result: Workspace) {
        setSession({workspace: result, ids: {}});
        setDraft(undefined); setDraftVisible(false); setSelection(undefined); setRuntimePositions({});
        setAnswered(new Set()); setImported(undefined); setMarkdown(''); setReadingMarkdown(false); setText(''); setSpecChoice('import'); setAuto(false); setFolded(false); ++fileLoad.current;
        explain('工作区已绑定。');
        setWorkspacePickerOpen(false);
    }
    function startAnalysis(e: FormEvent) {
        e.preventDefault();
        if (!workspace || !text.trim() || session.ids.analysis) return;
        void perform('启动需求分析…', async () => {
            const {runId} = await api.start(workspace.workspaceId, 'analysis', {text, autoExecute: auto});
            setRun('analysis', runId);
        });
    }
    function doAnswer(q: Question, answer: string | ChoiceAnswer[] | {allow: boolean}) {
        if ((q.kind === 'business') !== (typeof answer === 'string' || Array.isArray(answer))) return;
        const owner = q.runId === session.ids.analysis ? analysis : q.runId === session.ids.execution ? execution : undefined;
        if (answered.has(q.id) || !owner?.snapshot?.questions.some(row => row.id === q.id)) return;
        void perform('提交中…', async () => {
            try {
                await api.answer(q, answer);
                setAnswered(prev => new Set(prev).add(q.id));
            } finally { owner.refresh(); }
        });
    }
    const answer = (q: Question, value: string | ChoiceAnswer[]) => doAnswer(q, value);
    const decision = (q: Question, allow: boolean) => doAnswer(q, {allow});
    function stop() {
        if (!run || !active(run) || !window.confirm('取消会停止后续调度，但不会回滚已合入的文件。确认取消？')) return;
        void perform('取消运行…', async () => { await api.cancel(run.runId); stream.refresh(); });
    }
    function retryHandoff() {
        const id = analysis.snapshot?.run.runId;
        if (!id) return;
        void perform('重试自动交接…', async () => {
            try {
                const result = await api.handoff(id);
                if (result.status === 'started' && result.runId) { setRun('execution', result.runId); open('execution'); }
                else explain(result.error ?? '交接暂未成功。', true);
            } finally { analysis.refresh(); }
        });
    }
    function generateWorkflow(source: 'analysis' | 'import') {
        if (!workspace || session.ids.execution || readingMarkdown || (source === 'import' ? !markdown.trim() : !observedSpec)) return;
        void perform('正在根据正式规格生成工作流…', async () => {
            let specRef = observedSpec;
            if (source === 'import') {
                if (new TextEncoder().encode(JSON.stringify({markdown})).byteLength >= 2 * 1024 * 1024) throw new Error('Markdown 正文过大，请精简后再导入。');
                specRef = imported?.text === markdown ? imported.ref : (await api.importSpec(workspace.workspaceId, markdown)).specRef;
                setImported({ref: specRef, text: markdown});
            }
            const generated = await api.generate(workspace.workspaceId, specRef!);
            setSession(prev => ({...prev, prepared: {graphVersion: generated.graphVersion, specRef: specRef!}}));
            setDraft(fromWorkflow(generated, specRef)); setDraftVisible(true); setSelection(undefined);
            explain('工作流已生成。检查节点和返工路径，确认后再启动执行。');
        });
    }
    function startExecution() {
        if (!workspace?.gitReady || !draft?.specRef || session.ids.execution) return;
        const specRef = draft.specRef;
        void perform('启动任务执行…', async () => {
            const ready = await persistDraft(draft);
            const {runId} = await api.start(workspace.workspaceId, 'execution', {specRef}, ready.graphVersion, ready.revision);
            setRun('execution', runId);
        });
    }
    function openDraft(replace = false) {
        const s = execution.snapshot;
        if (!s) return;
        setSelection(undefined);
        if (!replace && draft?.runId === s.run.runId) return;
        const diagram = editableGraph(s.graph);
        const positions = {...s.graph.positions, ...Object.fromEntries(Object.entries(runtimePositions).filter(([key]) => key.startsWith('1:')).map(([key, p]) => [key.slice(2), p]))};
        setDraft({runId: s.run.runId, specRef: s.run.specRef, revision: s.graph.revision, base: draftContent({diagram, positions}), diagram, positions});
    }
    function updateDraft(change: (d: Diagram) => Diagram) { setDraft(prev => prev && {...prev, diagram: change(prev.diagram)}); }
    function connect(from: string, to: string) {
        if (!draft || locked.current) return;
        const error = validateConnection(draft.diagram, from, to);
        if (error) return explain(error, true);
        updateDraft(d => ({...d, edges: [...d.edges, {from, to}]}));
    }
    function addTask() {
        const id = `task_${crypto.randomUUID().replaceAll('-', '')}`;
        updateDraft(d => ({...d, nodes: [...d.nodes, {id, kind: 'executor', agentId: id}], agents: [...d.agents, {id, role: '新执行 Agent', task: '填写任务与预期产出', prompt: '根据正式规格完成分配的任务。'}], edges: [...d.edges, {from: 'planner', to: id}, {from: id, to: 'merge'}]}));
        setSelection({type: 'node', id});
    }
    async function persistDraft(d: Draft) {
        if (d.version && draftContent(d) === d.base) return d.version;
        const invalid = d.diagram.agents.find(a => !a.role.trim() || !a.task.trim() || !a.prompt.trim());
        if (invalid) { setSelection({type: 'node', id: invalid.id}); throw new Error('角色显示名、提示词和任务说明不能为空。'); }
        if (!d.diagram.nodes.some(n => n.kind === 'executor')) throw new Error('工作流至少需要一个执行节点。');
        const source = d.version ? {workspaceId: workspace!.workspaceId, sourceVersion: d.version.graphVersion, sourceRevision: d.version.revision} : {sourceRunId: d.runId!, sourceRevision: d.revision!};
        try {
            const saved = await api.save(source, d.diagram, d.positions);
            setDraft(fromWorkflow(saved, d.specRef, d.runId));
            if (d.specRef) setSession(prev => ({...prev, prepared: {graphVersion: saved.graphVersion, specRef: d.specRef!}}));
            return saved;
        } catch (error) {
            if (error instanceof ApiError && error.status === 409 && !d.version) execution.refresh();
            throw error;
        }
    }
    function saveDraft() {
        if (!draft) return;
        void perform('保存工作流与节点文件…', async () => {
            await persistDraft(draft);
            explain('已保存节点文件和布局。不会修改已启动的运行。');
        });
    }
    function restorePrepared() {
        const saved = session.prepared;
        if (!saved || !workspace) return;
        void perform('读取上次保存的工作流…', async () => {
            const loaded = await api.workflow(workspace.workspaceId, saved.graphVersion);
            setDraft(fromWorkflow({...loaded, graphVersion: saved.graphVersion}, saved.specRef)); setDraftVisible(true); setSelection(undefined);
        });
    }
    function reloadDraft() {
        if (!draft?.version || !workspace) return;
        if (draftContent(draft) !== draft.base && !window.confirm('重新读取会丢弃画布上尚未保存的修改。继续吗？')) return;
        const {graphVersion} = draft.version;
        void perform('读取本地节点文件…', async () => {
            const loaded = await api.workflow(workspace.workspaceId, graphVersion);
            setDraft(fromWorkflow({graphVersion, ...loaded}, draft.specRef, draft.runId));
            explain('已从本地节点文件更新画布。');
        });
    }
    function copy(value: string) { void perform('复制中…', async () => {await navigator.clipboard.writeText(value); explain('已复制。');}); }
    const status = run ? delivered(run) ? '已交付' : statuses[run.status] : session.ids[kind] ? '读取运行…' : '未启动';
    function newAnalysisSession() {
        setRun('analysis', '');
        setText('');
        setAuto(false);
        setNotice(undefined);
        if (progress.current) progress.current.open = false;
    }
    function resetExecutionRun() {
        if (draft && !window.confirm('新建运行会关闭当前模板草稿。继续吗？')) return;
        setRun('execution', '');
    }
    const shownDraft = draftVisible ? draft : undefined;
    return <div className={`wb ${kind==='analysis'?'chat-workbench':'execution-workbench'}`}>
        <aside id="wb-sidebar" ref={sidebar} className="wb-sidebar">
            <div className="wb-brand"><div className="wb-brand-mark"><span/><span/><span/></div><div><strong>织序</strong><small>WEAVE STUDIO</small></div></div>
            <div className="wb-sidebar-body">
                <div className="wb-nav-label">工作流 <span>WORKFLOWS</span></div>
                <nav aria-label="工作流">
                    <button type="button" className="wb-nav" aria-current={kind === 'analysis' ? 'page' : undefined} onClick={() => open('analysis')}><Icon name="menu" size={18}/><span><strong>需求讨论</strong><small>澄清 · 议题 · 规格审查</small></span><i>01</i></button>
                    <button type="button" className="wb-nav" aria-current={kind === 'execution' ? 'page' : undefined} onClick={() => open('execution')}><Icon name="settings" size={18}/><span><strong>执行画布</strong><small>编排 · 执行 · 交付</small></span><i>02</i></button>
                </nav>
                <section className="wb-workspace" aria-label="本地工作区"><div className="wb-nav-label">工作区 <span>LOCAL</span></div>
                    {workspace && <div className="wb-workspace-summary"><div><span className="wb-dot"/>已绑定</div><code title={workspace.path}>{workspace.path}</code><small>{workspace.gitReady ? 'Git 基线可用 · 启动时仍会检查' : '可分析 · Git 执行前提未满足'}</small></div>}
                    <div className="wb-picker">
                        <button ref={pickerTrigger} type="button" aria-haspopup="dialog" disabled={!!busy} onClick={() => setWorkspacePickerOpen(true)}>{workspace ? '更换文件夹' : '选择文件夹'}</button>
                        {!workspace && <span>未选择文件夹</span>}
                    </div>
                    {workspace && <small>更换目录后，先前的运行不会取消。</small>}
                </section>
                {kind==='analysis' && <section className="chat-history" aria-label="历史会话"><header>历史会话 <button type="button" disabled={!!busy} onClick={newAnalysisSession}>＋ 新会话</button></header>
                    {historyError ? <div role="alert">{historyError} <button onClick={()=>setRetryHistory(n=>n+1)}>重试</button></div> : !groups.length && <small>暂无历史会话</small>}
                    {groups.map(g=><section key={g.workspaceId}><h3 title={g.path}>{g.path}</h3>{g.runs.map(r=><button key={r.id} disabled={!!busy} title={r.text} aria-current={session.ids.analysis===r.id?'true':undefined} onClick={()=>selectHistory(g,r.id)}>{r.text}</button>)}</section>)}
                </section>}
            </div>
            <footer className="wb-sidebar-foot"><span className="wb-dot"/> 本机工作台 <span>LOCAL ONLY</span></footer>
        </aside>
        <SidebarResize sidebar={sidebar}/>
        <main className="wb-main">
            <header className="wb-top"><div><div className="wb-kicker">工作台 <span>/</span> {kind === 'analysis' ? '01 REQUIREMENTS' : '02 EXECUTION'}</div><h1>{kind === 'analysis' ? '需求分析' : '任务编排与执行'}</h1></div><div className="wb-actions"><span className={`wb-chip ${run && delivered(run) ? 'wb-success' : ''}`}><span className="wb-dot"/>{status}</span>
                {kind==='execution' && run && active(run) && <button type="button" disabled={!!busy} onClick={stop}>取消运行</button>}
                {kind === 'execution' && run?.canResume && <button type="button" disabled={!!busy || !!workspace?.unavailable} onClick={() => void perform('正在继续执行…', async () => {await api.resume(run.runId); stream.refresh();})}>{run.error?.includes('HTTP 524') ? '重试超时节点' : '继续执行'}</button>}
                {kind === 'execution' && session.ids.execution && (run && !active(run) || !run && !!stream.error) && <button type="button" disabled={!!busy} onClick={resetExecutionRun}><Icon name="plus" size={15}/>新建运行</button>}
            </div></header>
            {(notice || busy || stream.error || run?.error || run?.status === 'interrupted') && <div className={`wb-banner ${notice?.error || stream.error || run?.error ? 'wb-warning' : ''}`}>
                {(busy || notice) && <div role={notice?.error ? 'alert' : 'status'}>{busy || notice?.text}{!busy && <button type="button" aria-label="关闭提示" onClick={() => setNotice(undefined)}>×</button>}</div>}
                {stream.error && <div role="alert">运行状态读取失败：{stream.error}<button type="button" onClick={stream.refresh}>重新读取</button></div>}
                {run?.error && <div role="alert">{run.error}</div>}{run?.status === 'interrupted' && <p>请检查工作区现场。后端不会自动重放命令。</p>}
            </div>}
            {kind === 'analysis' ? <div className="wb-body wb-analysis">
                {session.ids.analysis && !snap ? <section className="wb-panel wb-loading">{stream.error ? '无法读取该运行。' : '正在读取需求运行…'}</section> :
                    <Discussion key={`discussion:${session.ids.analysis ?? ''}`} snap={snap} workspace={!!workspace && !workspace.unavailable} busy={!!busy || !!stream.error || !!workspace?.unavailable} onStop={stop} onResume={()=>run && void perform('续跑中…',async()=>{await api.resume(run.runId);stream.refresh();})} onStart={startAnalysis} onAnswer={answer} onDecision={decision} auto={auto} setAuto={setAuto} text={text} setText={setText}/>}
                <details ref={progress} className="chat-progress" key={`progress:${session.ids.analysis ?? ''}`}><summary aria-label="查看讨论进度">···</summary><aside className="wb-inspector" aria-label="需求阶段与规格"><header className="wb-pane-head"><div><h2>讨论进度</h2><p>{run ? `${phases[run.phase]} · 第 ${run.round} 次迭代 · ${status}` : status}</p><p>{run?.conversation?.discussion.at(-1)?.topic} {run?.conversation?.discussion.at(-1)?.round && `第 ${run.conversation.discussion.at(-1)?.round} 轮`}</p></div></header><div className="wb-inspector-scroll">
                    <section className="wb-section"><span className="wb-kicker">STAGES / 流程阶段</span><ol className="wb-stages">{['clarifying', 'discussing', 'reviewing', 'published'].map((phase, idx) => <li key={phase} aria-current={run?.phase === phase ? 'step' : undefined}><span>0{idx + 1}</span>{phases[phase]}</li>)}</ol></section>
                    <section className="wb-section"><span className="wb-kicker">SPEC / 正式规格</span>
                        {observedSpec ? <><h3>正式规格 · V{observedSpec.version}</h3><code>{specPath(observedSpec)}</code><p>可在工作区打开此 Markdown 文件。当前服务未提供正文读取接口。</p><button type="button" onClick={() => copy(specPath(observedSpec))}>复制相对路径</button>
                            {run?.handoff?.status === 'failed' && <><p className="wb-warning">自动交接失败：{run.handoff.error}</p><button type="button" disabled={!!busy} onClick={retryHandoff}>重试交接</button></>}
                            <button type="button" onClick={() => { const child = run?.handoff?.runId; if (child && child !== session.ids.execution) { if (session.ids.execution && !window.confirm('切换后不再在本页跟踪当前执行运行。是否打开交接运行？')) return; setRun('execution', child); } setSpecChoice('analysis'); open('execution'); }}>{run?.handoff?.runId ? '查看交接运行' : '前往执行画布'} ↗</button></> :
                            run?.conversation?.draft ? <details><summary>查看未通过审查的草稿</summary><pre style={{whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'}}>{run.conversation.draft}</pre></details> :
                                <p className="wb-muted">规格通过独立审查后才发布。默认不会启动执行。</p>}
                    </section>
                    {!!snap?.graph.agents.length && <section className="wb-section"><span className="wb-kicker">PEOPLE / 讨论角色</span><ul className="wb-people">{snap.graph.agents.map(a => <li key={a.id}>{a.role}</li>)}</ul></section>}
                </div></aside></details>
            </div> : <div className="wb-body wb-execution">
                <section className="wb-graph-panel"><header className="wb-pane-head"><div className="wb-square"><Icon name="settings" size={19}/></div><div><h2>执行画布</h2><p>{run ? `${phases[run.phase] ?? run.phase} · 第 ${run.round} 轮` : session.ids.execution ? '正在读取运行' : '正式规格 → 独立审查 → 交付'}</p></div>{snap && <div className="wb-actions wb-graph-actions">
                    <button type="button" onClick={() => {setSelection(undefined); setDraftVisible(false);}} aria-pressed={!shownDraft}>运行</button><button type="button" onClick={() => {openDraft(); setDraftVisible(true);}} aria-pressed={!!shownDraft}>模板草稿</button>
                </div>}</header>
                    {shownDraft && <div className="wb-draftbar"><span>{shownDraft.version ? '节点文件与布局保存在工作区。' : '编辑不会影响当前运行。'}</span><div className="wb-actions"><button type="button" disabled={!!busy} onClick={addTask}>＋ 执行节点</button>{shownDraft.version && <button type="button" disabled={!!busy} onClick={reloadDraft}>重新读取节点文件</button>}{snap && !shownDraft.version && <button type="button" disabled={!!busy} onClick={() => {if (window.confirm('丢弃当前编辑，重新从运行图创建草稿？')) openDraft(true);}}>重建草稿</button>}<button type="button" disabled={!!busy} onClick={saveDraft}>保存工作流</button>{!session.ids.execution && <><button type="button" disabled={!!busy} onClick={() => {setDraftVisible(false); setSelection(undefined);}}>更换规格</button><button className="wb-primary" type="button" disabled={!!busy || !workspace?.gitReady} title={!workspace?.gitReady ? '执行需要有效的 Git 工作树' : undefined} onClick={startExecution}>启动执行 ↗</button></>}</div></div>}
                    {run && !shownDraft && <div className="wb-draftbar"><code>版本 {run.graphVersion}</code><label className="wb-checkbox"><input type="checkbox" checked={folded} disabled={run.round < 2} onChange={e => {setFolded(e.target.checked);setSelection(undefined);}}/> 折叠历史轮次</label></div>}
                    {session.ids.execution && !snap && !shownDraft ? <div className="wb-loading">{stream.error ? '无法读取该运行。' : '正在读取执行运行…'}</div> : <Canvas key={`${session.ids.execution ?? ''}:${shownDraft ? 'draft' : 'view'}`} snap={snap} busy={!!busy} reviews={execution.reviews} draft={shownDraft?.diagram} positions={shownDraft?.positions ?? runtimePositions} folded={folded} selection={selection} onSelect={setSelection} onConnect={connect} onPosition={(id, position) => {
                        if (shownDraft) { if (!locked.current) setDraft(prev => prev && {...prev, positions: {...prev.positions, [id]: position}}); }
                        else setRuntimePositions(prev => ({...prev, [id]: position}));
                    }}/>}
                    <footer className="wb-graph-foot"><span><i/> 阶段 / 依赖</span><span><i/> 审查退回</span><small>{run && !shownDraft ? '可移动节点；实际运行记录不可改写。' : '生成不启动执行，也不修改项目代码。'}</small></footer>
                </section>
                {session.ids.execution || shownDraft ? <Inspector snap={snap} selection={selection} draft={shownDraft?.diagram} paths={shownDraft?.version?.paths} checks={shownDraft?.version?.checks} reviews={execution.reviews} workspacePath={run?.workspaceId === workspace?.workspaceId ? workspace?.path : undefined} busy={!!busy || !!stream.error} onAnswer={answer} onDecision={decision} onCopy={copy}
                    onRole={(id, field, value) => updateDraft(d => ({...d, agents: d.agents.map(a => a.id === id ? {...a, [field]: value} : a)}))}
                    onControl={(id, field, value) => updateDraft(d => ({...d, nodes: d.nodes.map(n => n.id === id ? {...n, [field]: value} : n)}))}
                    onDelete={id => {updateDraft(d => ({...d, nodes: d.nodes.filter(n => n.id !== id), agents: d.agents.filter(a => a.id !== id), edges: d.edges.filter(e => e.from !== id && e.to !== id)})); setSelection(undefined);}}
                    onRemoveLink={(from, to) => {updateDraft(d => ({...d, edges: d.edges.filter(e => e.from !== from || e.to !== to)})); setSelection(undefined);}}/> :
                    <aside className="wb-inspector" aria-label="执行输入"><header className="wb-pane-head"><div className="wb-square"><Icon name="panel" size={18}/></div><div><h2>启动配置</h2><p>选择一版正式规格</p></div></header><div className="wb-inspector-scroll">
                        <section className="wb-section"><span className="wb-kicker">SPEC / 正式规格</span><h3>从规格生成工作流</h3>
                            <label>来源<select value={specChoice} disabled={!!busy} onChange={e => setSpecChoice(e.target.value === 'analysis' ? 'analysis' : 'import')}><option value="analysis">{observedSpec ? `需求讨论发布 · V${observedSpec.version}` : '需求讨论（尚未发布）'}</option><option value="import">导入 Markdown</option></select></label>
                            {specChoice === 'import' && <><label>Markdown 正文<textarea rows={8} disabled={!!busy} value={markdown} onChange={e => {++fileLoad.current; setMarkdown(e.target.value); setReadingMarkdown(false);}} placeholder="# 正式设计规格"/></label>
                            <label className="wb-file">从 Markdown 文件载入<input type="file" disabled={!!busy} accept=".md,.markdown,text/markdown,text/plain" onChange={e => {
                                const file = e.target.files?.[0]; e.target.value = ''; if (!file) return; const gen = ++fileLoad.current; setReadingMarkdown(false);
                                if (file.size > 1_800_000) return explain('Markdown 文件过大，请精简后再导入。', true);
                                setReadingMarkdown(true);
                                void file.arrayBuffer().then(decodeMarkdown).then(value => {if (fileLoad.current === gen) {setMarkdown(value); explain(`已载入 ${file.name}，可生成工作流。`);}}, () => {if (fileLoad.current === gen) explain('无法读取 Markdown。请使用非空的 UTF-8 或带 BOM 的 UTF-16 文本。', true);}).finally(() => {if (fileLoad.current === gen) setReadingMarkdown(false);});
                            }}/></label>{imported?.text === markdown && <button type="button" onClick={() => download(imported.text, imported.ref)}>下载已登记的 Markdown</button>}</>}
                            <p className="wb-muted">生成后可编辑任务、依赖和位置。启动执行时才检查 Git 工作树。</p>
                            <button className="wb-primary" type="button" disabled={!workspace || !!busy || readingMarkdown || (specChoice === 'import' ? !markdown.trim() : !observedSpec)} onClick={() => generateWorkflow(specChoice)}>生成工作流 ↗</button>
                            {(draft?.version || session.prepared) && <button type="button" disabled={!!busy} onClick={draft?.version ? () => setDraftVisible(true) : restorePrepared}>打开上次保存的工作流</button>}
                        </section>
                    </div></aside>}
            </div>}
        </main>
        {workspacePickerOpen && <WorkspaceDialog trigger={pickerTrigger} onCancel={() => setWorkspacePickerOpen(false)} onBind={bindWorkspace}/>}
    </div>;
}
function download(text: string, ref: SpecRef) {
    const url = URL.createObjectURL(new Blob([text], {type: 'text/markdown;charset=utf-8'}));
    const a = document.createElement('a'); a.href = url; a.download = `spec-${ref.specId}-v${ref.version}.md`; a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
