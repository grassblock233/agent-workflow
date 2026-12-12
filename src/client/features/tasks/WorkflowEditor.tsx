import {useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Background, MarkerType, Panel, Position, ReactFlow, type Edge, type Node, type ReactFlowInstance} from '@xyflow/react';
import CanvasControls from './CanvasControls';
import CanvasNodes from './CanvasNodes';
import {executionLink} from '../../../shared/execution-routes';
import WorkflowNodeFields from './WorkflowNodeFields';
import {addExecutor, fromVersion, validateDraft, type Draft} from './workflowDraft';
import {api, ApiError, decodeMarkdown, executionRows, nodeNames, removeExecutor, specPath, validateConnection,
    type Diagram, type Positions, type SpecRef, type Workflow} from './model';

type WorkspaceSource = {workspaceId: string; workspacePath: string};
export type EditorSource = WorkspaceSource & (
    {kind: 'import'} |
    {kind: 'analysis'; specRef: SpecRef; analysisId: string; onHandoff: (id: string) => void}
);

type Saved = {graphVersion: string; specRef: SpecRef};
const edgeId = (edge: Diagram['edges'][number]) => JSON.stringify([edge.from, edge.to, edge.outcome]);

function storageKey(source: EditorSource) {
    const origin = source.kind === 'analysis' ? `${source.analysisId}/${source.specRef.specId}/${source.specRef.version}` :
        'markdown';
    return `weave-tasks-workflow/${source.workspaceId}/${source.kind}/${origin}`;
}

function readSaved(source: EditorSource): Saved | undefined {
    try {
        const value = JSON.parse(sessionStorage.getItem(storageKey(source)) ?? 'null');
        const legacy = JSON.parse(sessionStorage.getItem('weave-workbench-v1') ?? 'null');
        const saved = value ?? (legacy?.workspace?.workspaceId === source.workspaceId ? legacy.prepared : undefined);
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
    const canvas = useRef<HTMLDivElement>(null);
    const flow = useRef<ReactFlowInstance | null>(null);
    const operation = useRef(false);
    const fileLoad = useRef(0);
    const [busy, setBusy] = useState(false);
    const [reading, setReading] = useState(false);
    const [draft, setDraft] = useState<Draft>();
    const [saved, setSaved] = useState(() => readSaved(source));
    const [markdown, setMarkdown] = useState('');
    const [imported, setImported] = useState<{text: string; specRef: SpecRef}>();
    const [selection, setSelection] = useState('');
    const [selectedEdge, setSelectedEdge] = useState('');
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
        validateDraft(current.diagram);
        if (!current.version) throw new Error('请先生成工作流。');
        const version = await api.save({workspaceId: source.workspaceId, sourceVersion: current.version.graphVersion,
            sourceRevision: current.version.revision}, current.diagram, current.positions);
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
            setSelectedEdge('');
        });
    }

    function update(change: (current: Draft) => Draft) {
        if (!operation.current) setDraft(current => current && {...change(current), dirty: true});
    }

    const diagram = draft?.diagram;
    const positions = draft?.positions;
    const node = diagram?.nodes.find(item => item.id === selection);
    const labels = useMemo(() => {
        const roles = new Map(diagram?.agents.map(item => [item.id, item.role]));
        return new Map(diagram?.nodes.map(item => [
            item.id, roles.get(item.agentId ?? '') || item.label || nodeNames[item.id] || item.id,
        ]));
    }, [diagram?.agents, diagram?.nodes]);
    const nodes = useMemo<Node[]>(() => {
        if (!diagram) return [];
        const tasks = executionRows(diagram.nodes.filter(node => node.kind === 'executor'), diagram.edges);
        const rowForKind = (kind: string) => diagram.nodes.filter(node => node.kind === kind);
        const rows = [rowForKind('planner'), ...tasks, ...['merge', 'review', 'deliver'].map(rowForKind)];
        return rows.flatMap((row, index) => row.map(({id}, column) => ({
            id, position: positions?.[id] ?? {x: (column - (row.length - 1) / 2) * 200, y: (index - 1) * 156},
            sourcePosition: Position.Bottom, targetPosition: Position.Top,
            data: {label: labels.get(id)}, selected: selection === id,
        })));
    }, [diagram, labels, positions, selection]);
    const edges = useMemo<Edge[]>(() => (diagram?.edges ?? []).map(edge => {
        const id = edgeId(edge);
        const selected = selectedEdge === id;
        const highlighted = selected || edge.from === selection || edge.to === selection;
        const color = highlighted ? '#0f766e' : '#789590';
        return {id, source: edge.from, target: edge.to, selected, zIndex: highlighted ? 1 : 0,
            label: edge.outcome === 'changes_requested' ? '返工' : undefined,
            style: {stroke: color, strokeWidth: selected ? 3.5 : highlighted ? 2.8 : 1.5,
                strokeDasharray: edge.outcome ? '5 4' : undefined},
            markerEnd: {type: MarkerType.ArrowClosed, color}};
    }), [diagram?.edges, selectedEdge, selection]);
    const removableNode = node?.kind === 'executor' && diagram!.nodes.some(item => item.kind === 'executor' && item.id !== node.id);
    const removableEdge = diagram?.edges.find(edge => edgeId(edge) === selectedEdge);

    function selectNode(id: string) {
        setSelection(id);
        setSelectedEdge('');
    }

    function addNode() {
        if (!diagram || operation.current) return;
        const id = `task_${crypto.randomUUID().replaceAll('-', '')}`;
        const bounds = canvas.current?.getBoundingClientRect();
        const center = bounds && flow.current?.screenToFlowPosition({
            x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2,
        });
        const position = center ? {x: center.x - 75, y: center.y - 20} : {x: 0, y: 0};
        while (nodes.some(item => Math.abs(item.position.x - position.x) < 160 && Math.abs(item.position.y - position.y) < 80)) {
            position.y += 90;
        }
        update(value => ({...value, positions: {...value.positions, [id]: position}, diagram: addExecutor(value.diagram, id)}));
        selectNode(id);
        if (center && position.y !== center.y - 20 && flow.current) {
            void flow.current.setCenter(position.x + 75, position.y + 20, {zoom: flow.current.getZoom()});
        }
    }

    function removeNode() {
        if (!node || !removableNode) return;
        update(value => ({...value,
            positions: Object.fromEntries(nodes.filter(item => item.id !== node.id)
                .map(item => [item.id, value.positions[item.id] ?? item.position])),
            diagram: removeExecutor(value.diagram, node.id)}));
        selectNode('');
    }

    function removeEdge(edge: Diagram['edges'][number]) {
        update(value => ({...value, diagram: {...value.diagram, edges: value.diagram.edges.filter(item => item !== edge)}}));
        setSelectedEdge('');
    }

    function connect(parent: string | null, child: string | null) {
        if (!diagram || !parent || !child || operation.current) return;
        const error = validateConnection(diagram, parent, child);
        if (error) return setNotice({text: error, error: true});
        update(value => ({...value, diagram: {...value.diagram, edges: [...value.diagram.edges, executionLink(parent, child)]}}));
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
                <p>粘贴设计规格或载入文件。生成后可编辑执行图，不会立即启动任务。</p>
                <label>Markdown 正文<textarea placeholder="粘贴项目目标、功能范围与验收要求…" rows={8} value={markdown} disabled={busy} onChange={event => {
                    ++fileLoad.current;
                    setReading(false);
                    setMarkdown(event.target.value);
                }}/></label>
                <label className="import-file">从文件载入 · 当前 {markdown.length} 字符<input type="file" accept=".md,.markdown,text/markdown,text/plain" disabled={busy} onChange={event => {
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
                <div ref={canvas} className="tasks-editor-canvas" aria-label="执行图画布">
                    <ReactFlow defaultNodes={nodes} edges={edges} fitView minZoom={0.2} deleteKeyCode={null}
                        multiSelectionKeyCode={null} selectionKeyCode={null} onInit={instance => {flow.current = instance;}}
                        nodesDraggable={!busy} nodesConnectable={!busy} onConnect={({source, target}) => connect(source, target)}
                        onNodeClick={(_event, item) => selectNode(item.id)}
                        onPaneClick={() => selectNode('')}
                        onEdgeClick={(_event, edge) => {setSelection(''); setSelectedEdge(edge.id);}}
                        onNodesChange={changes => {
                            const moved: Positions = {};
                            for (const change of changes) {
                                if (change.type === 'position' && change.position && !change.dragging) moved[change.id] = change.position;
                                if (change.type === 'select' && change.selected) selectNode(change.id);
                            }
                            if (Object.keys(moved).length) update(value => ({...value, positions: {...value.positions, ...moved}}));
                        }}
                        onEdgesChange={changes => {
                            const change = changes.find(item => item.type === 'select' && item.selected);
                            if (change?.type === 'select') {setSelection(''); setSelectedEdge(change.id);}
                        }}>
                        <CanvasNodes nodes={nodes}/>
                        <Background/><CanvasControls editor/>
                        <Panel position="top-left" className="tasks-canvas-tools">
                            <div role="group" aria-label="节点与连线操作">
                                <button type="button" className="tasks-ghost" disabled={busy} onClick={addNode}>新增执行节点</button>
                                <button type="button" className="tasks-ghost" disabled={busy || !removableNode}
                                    title={node?.kind === 'executor' && !removableNode ? '至少保留一个执行节点' : undefined}
                                    onClick={removeNode}>删除节点</button>
                                <button type="button" className="tasks-ghost" disabled={busy || !removableEdge}
                                    onClick={() => removableEdge && removeEdge(removableEdge)}>删除连线</button>
                            </div>
                        </Panel>
                        <Panel position="bottom-right" className="tasks-canvas-hint">拖动节点端口建立连线</Panel>
                    </ReactFlow>
                </div>
                <div className="tasks-editor-inspector">
                    <WorkflowNodeFields diagram={draft.diagram} selection={selection} disabled={busy} onSelect={selectNode}
                        onChange={change => update(value => ({...value, diagram: change(value.diagram)}))}
                        onConnect={connect} onRemove={removeEdge}/>
                </div>
            </div>
            <footer className="tasks-editor-actions">
                {saved && (conflict || !draft.version) && <button type="button" className="tasks-ghost" disabled={busy} onClick={() => restore(saved)}>重新读取已保存的执行图</button>}
                <button type="button" className="tasks-ghost" disabled={busy} onClick={() => void perform(async () => {
                    await persist(draft);
                    setNotice({text: '执行图已保存。'});
                })}>保存执行图</button>
                <button type="button" className="tasks-primary" disabled={busy} onClick={() => start(draft)}>
                    启动执行</button>
            </footer>
        </>}
        {busy && <p className="tasks-editor-progress" role="status">正在处理…</p>}
    </dialog>;
}
