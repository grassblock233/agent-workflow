import {useLayoutEffect, useRef, useState} from 'react';
import {Background, Controls, ReactFlow, type Edge, type Node} from '@xyflow/react';
import {api, ApiError, decodeMarkdown, nodeNames, specPath, validateConnection,
    type Diagram, type Positions, type Snapshot, type SpecRef, type Workflow} from './model';

type WorkspaceSource = {workspaceId: string; workspacePath: string};
export type EditorSource = WorkspaceSource & (
    {kind: 'import'} |
    {kind: 'analysis'; specRef: SpecRef; analysisId: string; onHandoff: (id: string) => void} |
    {kind: 'copy'; specRef: SpecRef; snapshot: Snapshot}
);

type Saved = {graphVersion: string; specRef: SpecRef};
type Draft = {diagram: Diagram; positions: Positions; specRef: SpecRef; version?: Workflow; dirty: boolean};

function fromVersion(version: Workflow, specRef: SpecRef): Draft {
    return {diagram: version.diagram, positions: version.positions, specRef, version, dirty: false};
}

export function copyRuntimeGraph({run, graph}: Snapshot, specRef: SpecRef): Draft {
    const later = new Set(graph.instances.filter(instance => {
        if (!instance.id.startsWith(`${run.runId}/`)) return false;
        const match = /^exec\/(\d+)\//.exec(instance.id.slice(run.runId.length + 1));
        return !!match && Number(match[1]) > 1;
    }).map(instance => instance.agentId));
    for (const [round, ids] of Object.entries(graph.rounds ?? {})) {
        if (Number(round) > 1) for (const id of ids) later.add(id);
    }
    for (const id of graph.rounds?.[1] ?? []) later.delete(id);
    const nodes = graph.nodes.filter(node => node.kind !== 'executor' || !later.has(node.id))
        .map(({id, kind, agentId, label, detail}) => ({id, kind, agentId, label, detail}));
    const ids = new Set(nodes.map(node => node.id));
    const agentIds = new Set(nodes.map(node => node.agentId ?? node.id));
    const diagram = {nodes, edges: graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)),
        agents: graph.agents.filter(agent => agentIds.has(agent.id)), maxRoundsPerTopic: graph.maxRoundsPerTopic};
    const positions = Object.fromEntries(Object.entries(graph.positions ?? {}).filter(([id]) => ids.has(id)));
    return {diagram, positions, specRef, dirty: false};
}

function storageKey(source: EditorSource) {
    const origin = source.kind === 'analysis' ? `${source.analysisId}/${source.specRef.specId}/${source.specRef.version}` :
        source.kind === 'copy' ? source.snapshot.run.runId : 'markdown';
    return `weave-tasks-workflow/${source.workspaceId}/${source.kind}/${origin}`;
}

function readSaved(source: EditorSource): Saved | undefined {
    try {
        const value = JSON.parse(sessionStorage.getItem(storageKey(source)) ?? 'null');
        const legacy = JSON.parse(sessionStorage.getItem('weave-workbench-v1') ?? 'null');
        const saved = value ?? (source.kind !== 'copy' && legacy?.workspace?.workspaceId === source.workspaceId ? legacy.prepared : undefined);
        if (typeof saved?.graphVersion !== 'string' || typeof saved?.specRef?.specId !== 'string' ||
            !Number.isSafeInteger(saved.specRef.version) || saved.specRef.version < 1) return;
        if (source.kind !== 'import' && (saved.specRef.specId !== source.specRef.specId || saved.specRef.version !== source.specRef.version)) return;
        return saved;
    } catch { /* Storage is optional. */ }
}

export default function WorkflowEditor({source, onClose, onStarted}: {
    source: EditorSource;
    onClose: () => void;
    onStarted: (id: string, title: string) => void;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const operation = useRef(false);
    const fileLoad = useRef(0);
    const [busy, setBusy] = useState(false);
    const [reading, setReading] = useState(false);
    const [draft, setDraft] = useState<Draft | undefined>(() => source.kind === 'copy' ? copyRuntimeGraph(source.snapshot, source.specRef) : undefined);
    const [saved, setSaved] = useState(() => readSaved(source));
    const [markdown, setMarkdown] = useState('');
    const [imported, setImported] = useState<{text: string; specRef: SpecRef}>();
    const [selection, setSelection] = useState('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [conflict, setConflict] = useState(false);

    useLayoutEffect(() => {
        const trigger = document.activeElement;
        const element = dialog.current!;
        element.showModal();
        return () => {
            ++fileLoad.current;
            element.close();
            if (trigger instanceof HTMLElement) trigger.focus();
        };
    }, []);

    function close() {
        if (!operation.current && (!draft?.dirty || window.confirm('放弃尚未保存的执行图修改？'))) onClose();
    }

    async function perform(action: () => Promise<void>) {
        if (operation.current) return;
        operation.current = true;
        setBusy(true);
        setNotice(undefined);
        setConflict(false);
        try { await action(); }
        catch (error) {
            setConflict(error instanceof ApiError && error.status === 409);
            setNotice({text: error instanceof Error ? error.message : String(error), error: true});
        } finally {
            operation.current = false;
            setBusy(false);
        }
    }

    function remember(version: Workflow, specRef: SpecRef) {
        const value = {graphVersion: version.graphVersion, specRef};
        setSaved(value);
        try { sessionStorage.setItem(storageKey(source), JSON.stringify(value)); } catch { /* Storage is optional. */ }
    }

    function generate() {
        void perform(async () => {
            let specRef: SpecRef;
            if (source.kind === 'import') {
                if (reading || !markdown.trim() || markdown.includes('\0')) throw new Error('请输入有效的 Markdown 正文。');
                if (new TextEncoder().encode(JSON.stringify({markdown})).byteLength >= 2 * 1024 * 1024) throw new Error('Markdown 正文过大，请精简后再导入。');
                specRef = imported?.text === markdown ? imported.specRef : (await api.importSpec(source.workspaceId, markdown)).specRef;
                setImported({text: markdown, specRef});
            } else specRef = source.specRef;
            const version = await api.generate(source.workspaceId, specRef);
            setDraft(fromVersion(version, specRef));
            remember(version, specRef);
        });
    }

    async function persist(current: Draft) {
        if (current.version && !current.dirty) return current.version;
        const invalid = current.diagram.agents.find(agent => !agent.role.trim() || !agent.task.trim() || !agent.prompt.trim());
        if (invalid) throw new Error(`请填写 ${invalid.role.trim() || invalid.id} 的显示名、任务说明和提示词。`);
        if (!current.diagram.nodes.some(node => node.kind === 'executor')) throw new Error('至少保留一个执行节点。');
        const origin = current.version ? {workspaceId: source.workspaceId, sourceVersion: current.version.graphVersion,
            sourceRevision: current.version.revision} : source.kind === 'copy' ? {sourceRunId: source.snapshot.run.runId,
            sourceRevision: source.snapshot.graph.revision} : undefined;
        if (!origin) throw new Error('请先生成工作流。');
        const version = await api.save(origin, current.diagram, current.positions);
        setDraft(fromVersion(version, current.specRef));
        remember(version, current.specRef);
        return version;
    }

    function start(current: Draft) {
        void perform(async () => {
            const workspace = await api.workspace(source.workspaceId);
            if (!workspace.gitReady || workspace.unavailable) throw new Error('启动执行需要可用的 Git 工作树根目录。');
            const version = await persist(current);
            const {graphVersion, revision: graphRevision} = version;
            if (source.kind === 'analysis') {
                const result = await api.handoff(source.analysisId, {graphVersion, graphRevision});
                if (result.status !== 'started' || !result.runId) throw new Error(result.error ?? '交接暂未成功。');
                source.onHandoff(result.runId);
                onStarted(result.runId, '');
            } else {
                const {runId} = await api.start(source.workspaceId, 'execution', {specRef: current.specRef}, graphVersion, graphRevision);
                const title = markdown.split(/\r?\n/).find(line => line.trim())?.replace(/^\s*#+\s*/, '').trim() || `规格 ${current.specRef.specId}`;
                onStarted(runId, title);
            }
        });
    }

    function restore(value: Saved) {
        if (draft?.dirty && !window.confirm('重新读取会放弃尚未保存的修改。继续？')) return;
        void perform(async () => {
            const version = await api.workflow(source.workspaceId, value.graphVersion, value.specRef);
            setDraft(fromVersion({...version, graphVersion: value.graphVersion}, value.specRef));
            setSelection('');
        });
    }

    function update(change: (current: Draft) => Draft) {
        if (!operation.current) setDraft(current => current && {...change(current), dirty: true});
    }

    const diagram = draft?.diagram;
    const node = diagram?.nodes.find(item => item.id === selection);
    const agent = diagram?.agents.find(item => item.id === node?.agentId);
    const label = (id: string) => {
        const item = diagram?.nodes.find(candidate => candidate.id === id);
        return diagram?.agents.find(candidate => candidate.id === item?.agentId)?.role || item?.label || nodeNames[id] || id;
    };
    const nodes: Node[] = (diagram?.nodes ?? []).map((item, index) => ({id: item.id,
        position: draft?.positions[item.id] ?? {x: (index % 3) * 200, y: Math.floor(index / 3) * 90},
        data: {label: label(item.id)}, selected: selection === item.id}));
    const edges: Edge[] = (diagram?.edges ?? []).map(edge => ({id: `${edge.from}>${edge.to}:${edge.outcome ?? ''}`,
        source: edge.from, target: edge.to, label: edge.outcome === 'changes_requested' ? '返工' : undefined,
        style: edge.outcome ? {strokeDasharray: '5 4'} : undefined}));

    function connect(parent: string | null, child: string | null) {
        if (!diagram || !parent || !child || operation.current) return;
        const error = validateConnection(diagram, parent, child);
        if (error) return setNotice({text: error, error: true});
        update(value => ({...value, diagram: {...value.diagram, edges: [...value.diagram.edges, {from: parent, to: child}]}}));
        setNotice(undefined);
    }

    return <dialog ref={dialog} className="tasks-editor" aria-labelledby="tasks-editor-title" onCancel={event => {event.preventDefault(); close();}}>
        <header className="tasks-editor-head">
            <div><h2 id="tasks-editor-title">{draft || source.kind !== 'import' ? '编辑执行图' : '导入 Markdown'}</h2>
                <p>{source.workspacePath}{draft && <> · <code>{specPath(draft.specRef)}</code></>}</p></div>
            <button type="button" className="tasks-ghost" disabled={busy} onClick={close}>关闭</button>
        </header>
        {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
        {!draft ? <div className="tasks-editor-input">
            {source.kind === 'import' ? <>
                <label>Markdown 正文<textarea rows={8} value={markdown} disabled={busy} onChange={event => {
                    ++fileLoad.current;
                    setReading(false);
                    setMarkdown(event.target.value);
                }}/></label>
                <label>从文件载入<input type="file" accept=".md,.markdown,text/markdown,text/plain" disabled={busy} onChange={event => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (!file) return;
                    const token = ++fileLoad.current;
                    setReading(false);
                    if (file.size > 1_800_000) {setNotice({text: 'Markdown 文件过大，请精简后再导入。', error: true}); return;}
                    setReading(true);
                    setNotice(undefined);
                    void file.arrayBuffer().then(decodeMarkdown).then(text => {
                        if (fileLoad.current === token) setMarkdown(text);
                    }, () => {
                        if (fileLoad.current === token) setNotice({text: '无法读取 Markdown，请使用非空的 UTF-8 或带 BOM 的 UTF-16 文本。', error: true});
                    }).finally(() => {if (fileLoad.current === token) setReading(false);});
                }}/></label>
                {reading && <p role="status">正在读取文件…</p>}
            </> : <p>从已发布的规格生成一份可编辑的执行图。</p>}
            <div className="tasks-editor-actions">
                {saved && <button type="button" className="tasks-ghost" disabled={busy || reading} onClick={() => restore(saved)}>恢复已保存的执行图</button>}
                <button type="button" className="tasks-primary" disabled={busy || reading || (source.kind === 'import' && !markdown.trim())} onClick={generate}>生成执行图</button>
            </div>
        </div> : <>
            <div className="tasks-editor-grid">
                <div className="tasks-editor-canvas" aria-label="执行图画布">
                    <ReactFlow nodes={nodes} edges={edges} fitView minZoom={0.2} deleteKeyCode={null}
                        nodesDraggable={!busy} nodesConnectable={!busy} onConnect={({source, target}) => connect(source, target)}
                        onNodeClick={(_event, item) => setSelection(item.id)} onNodesChange={changes => {
                            for (const change of changes) {
                                if (change.type === 'position' && change.position) {
                                    const position = change.position;
                                    update(value => ({...value, positions: {...value.positions, [change.id]: position}}));
                                }
                                if (change.type === 'select' && change.selected) setSelection(change.id);
                            }
                        }}><Background/><Controls showInteractive={false}/></ReactFlow>
                </div>
                <fieldset disabled={busy} className="tasks-editor-inspector">
                    <legend>节点与依赖</legend>
                    <button type="button" className="tasks-ghost" onClick={() => {
                        const id = `task_${crypto.randomUUID().replaceAll('-', '')}`;
                        update(value => ({...value, diagram: {...value.diagram,
                            nodes: [...value.diagram.nodes, {id, kind: 'executor', agentId: id}],
                            agents: [...value.diagram.agents, {id, role: '新执行 Agent', task: '填写任务与预期产出', prompt: '根据正式规格完成分配的任务。'}],
                            edges: [...value.diagram.edges, {from: 'planner', to: id}, {from: id, to: 'merge'}]}}));
                        setSelection(id);
                    }}>添加执行节点</button>
                    <label>选择节点<select value={selection} onChange={event => setSelection(event.target.value)}><option value="">选择…</option>
                        {nodes.map(item => <option key={item.id} value={item.id}>{label(item.id)}</option>)}</select></label>
                    {agent && ([['role', '角色显示名'], ['task', '任务说明'], ['prompt', '角色提示词']] as const).map(([key, name]) =>
                        <label key={key}>{name}<textarea rows={key === 'role' ? 1 : 3} value={agent[key]} onChange={event => {
                            const text = event.target.value;
                            update(value => ({...value, diagram: {...value.diagram, agents: value.diagram.agents.map(item => item.id === agent.id ? {...item, [key]: text} : item)}}));
                        }}/></label>)}
                    {node && !agent && ([['label', '显示名'], ['detail', '说明']] as const).map(([key, name]) =>
                        <label key={key}>{name}<textarea rows={key === 'label' ? 1 : 3} value={node[key] ?? ''} onChange={event => {
                            const text = event.target.value;
                            update(value => ({...value, diagram: {...value.diagram, nodes: value.diagram.nodes.map(item => item.id === node.id ?
                                {...item, [key]: key === 'label' && !text.trim() ? undefined : text} : item)}}));
                        }}/></label>)}
                    {node?.kind === 'executor' && <button type="button" className="tasks-ghost" onClick={() => {
                        update(value => ({...value, positions: Object.fromEntries(Object.entries(value.positions).filter(([id]) => id !== node.id)),
                            diagram: {...value.diagram, nodes: value.diagram.nodes.filter(item => item.id !== node.id),
                                agents: value.diagram.agents.filter(item => item.id !== node.agentId),
                                edges: value.diagram.edges.filter(edge => edge.from !== node.id && edge.to !== node.id)}}));
                        setSelection('');
                        if (from === node.id) setFrom('');
                        if (to === node.id) setTo('');
                    }}>移除执行节点</button>}
                    <details><summary>编辑依赖</summary>
                        <label>前置节点<select value={from} onChange={event => setFrom(event.target.value)}><option value="">选择…</option>
                            {nodes.map(item => <option key={item.id} value={item.id}>{label(item.id)}</option>)}</select></label>
                        <label>后续节点<select value={to} onChange={event => setTo(event.target.value)}><option value="">选择…</option>
                            {nodes.map(item => <option key={item.id} value={item.id}>{label(item.id)}</option>)}</select></label>
                        <button type="button" className="tasks-ghost" disabled={!from || !to} onClick={() => connect(from, to)}>添加依赖</button>
                        {diagram?.edges.filter(edge => !edge.outcome && (edge.from === selection || edge.to === selection)).map(edge =>
                            <button key={`${edge.from}>${edge.to}`} type="button" className="tasks-ghost" onClick={() => update(value => ({...value,
                                diagram: {...value.diagram, edges: value.diagram.edges.filter(item => item !== edge)}}))}>
                                移除 {label(edge.from)} → {label(edge.to)}</button>)}
                    </details>
                </fieldset>
            </div>
            <footer className="tasks-editor-actions">
                {source.kind === 'copy' && <p>编辑副本，当前运行使用已启动时的执行图。</p>}
                {saved && (conflict || !draft.version) && <button type="button" className="tasks-ghost" disabled={busy} onClick={() => restore(saved)}>重新读取已保存的执行图</button>}
                {conflict && !saved && source.kind === 'copy' && <button type="button" className="tasks-ghost" disabled={busy} onClick={() => {
                    if (!draft.dirty || window.confirm('关闭并放弃当前修改？')) onClose();
                }}>关闭并从执行页重试</button>}
                <button type="button" className="tasks-ghost" disabled={busy} onClick={() => void perform(async () => {
                    await persist(draft);
                    setNotice({text: '执行图已保存。'});
                })}>保存执行图</button>
                <button type="button" className="tasks-primary" disabled={busy} onClick={() => start(draft)}>
                    {source.kind === 'copy' ? '使用副本启动新运行' : '启动执行'}</button>
            </footer>
        </>}
        {busy && <p className="tasks-editor-progress" role="status">正在处理…</p>}
    </dialog>;
}
