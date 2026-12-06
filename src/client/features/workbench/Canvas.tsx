import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Background, BaseEdge, Controls, getSmoothStepPath, Handle, MarkerType, Position, ReactFlow, type Edge, type EdgeProps, type Node, type NodeProps, type OnNodesChange, type ReactFlowInstance, type XYPosition} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import Icon from '../../shared/components/Icon';
import {active, invocationRound, nodeNames, roundKey, visibleLinks, type Agent, type Diagram, type GraphNode, type Reviews, type Snapshot} from './model';

type Card = Node<{label: string; detail?: string; kind: string; state?: string; round?: number; editable?: boolean; requests?: number}, 'card'>;
export type CanvasSelection = {type: 'node' | 'edge'; id: string};
const stateLabels: Record<string, string> = {active: '处理中', stopped: '运行已停止', done: '调用已完成', pending: '未观察到启动', observed: '已创建实例', failed: '审查未通过', passed: '审查通过', delivered: '已交付'};
function CardNode({data, selected}: NodeProps<Card>) {
    return <article className={`wb-node ${selected ? 'selected' : ''}`} data-kind={data.kind}>
        {<Handle type="target" id="in" position={Position.Left} isConnectable={!!data.editable && (data.kind === 'executor' || data.kind === 'merge')}/>}
        {(data.kind === 'executor' || data.kind === 'review') && <Handle id="retry-in" type="target" position={Position.Top} isConnectable={false}/>}
        {data.kind === 'review' && <Handle id="retry-out" type="source" position={Position.Top} isConnectable={false}/>}
        <div className="wb-node-head"><span>{nodeNames[data.kind] ?? data.kind}</span>{data.round && <small>#{data.round}</small>}</div>
        <strong>{data.label}</strong>{data.detail && <p>{data.detail}</p>}
        {(data.state || !!data.requests) && <div className="wb-node-status" data-state={data.state}>{data.requests ? `${data.requests} 项待处理` : stateLabels[data.state!] ?? data.state}</div>}
        {data.kind !== 'deliver' && <Handle type="source" id="out" position={Position.Right} isConnectable={!!data.editable && data.kind === 'executor'}/>}
    </article>;
}
function LinkEdge({id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, label, style, data}: EdgeProps) {
    const [path, x, y] = getSmoothStepPath({sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 14, offset: data?.feedback ? 55 : 18, centerY: data?.feedback ? Math.min(sourceY, targetY) - 64 : undefined});
    return <><BaseEdge id={id} path={path} markerEnd={markerEnd} style={style}/>{label && <text x={x} y={y - 9} textAnchor="middle" className="wb-edge-text">{label}</text>}</>;
}
const nodeTypes = {card: CardNode};
const edgeTypes = {link: LinkEdge};
const cardWidth = 206;
const columnWidth = 282;
const rowHeight = 154;
function edge(source: string, target: string, outcome?: string, label?: string): Edge {
    const feedback = outcome === 'changes_requested';
    const color = feedback ? 'var(--wb-edge-feedback)' : outcome === 'passed' ? 'var(--wb-edge-passed)' : 'var(--wb-edge-normal)';
    return {id: `${source}>${target}`, source, target, sourceHandle: feedback ? 'retry-out' : 'out', targetHandle: feedback ? 'retry-in' : 'in', type: 'link', label, data: {feedback},
        style: {stroke: color, strokeWidth: 1.7, strokeDasharray: feedback ? '6 4' : undefined}, markerEnd: {type: MarkerType.ArrowClosed, width: 14, height: 14, color}};
}
function layout(tasks: GraphNode[], links: Diagram['edges']) {
    const columns = new Map<string, number>();
    const remaining = new Set(tasks.map(t => t.id));
    while (remaining.size) {
        const ready = [...remaining].filter(id => !links.some(e => e.to === id && remaining.has(e.from)));
        if (!ready.length) { for (const id of remaining) columns.set(id, 0); break; }
        for (const id of ready) {
            columns.set(id, Math.max(0, ...links.filter(e => e.to === id && columns.has(e.from)).map(e => columns.get(e.from)! + 1)));
            remaining.delete(id);
        }
    }
    const rows = new Map<number, number>();
    return {positions: tasks.map(t => {
        const col = columns.get(t.id) ?? 0, row = rows.get(col) ?? 0;
        rows.set(col, row + 1);
        return {node: t, col, row};
    }), width: Math.max(1, ...[...columns.values()].map(c => c + 1)), height: Math.max(1, ...rows.values())};
}
const empty: Diagram = {nodes: [], edges: [], agents: [], maxRoundsPerTopic: 3};
function build(diagram: Diagram, snap?: Snapshot, reviews?: Reviews, editable = false, folded = false) {
    const nodes: Card[] = [], edges: Edge[] = [];
    const run = snap?.run, lastRound = run?.round ?? 1;
    const agents = new Map<string, Agent>(diagram.agents.map(a => [a.id, a]));
    let y = 0;
    let previousReview: string | undefined;
    for (let round = 1; round <= lastRound; round++) {
        const current = round === lastRound;
        const compact = !!run && !current && folded;
        const instances = snap?.graph.instances.filter(i => invocationRound(run!.runId, i.id) === round) ?? [];
        const observed = new Set(instances.map(i => i.agentId));
        const planned = snap?.graph.rounds?.[round];
        const tasks = diagram.nodes.filter(n => n.kind === 'executor' && (!run || (planned ? planned.includes(n.id) : observed.has(n.id))));
        if (!tasks.length) continue;
        const taskLayout = layout(tasks, diagram.edges);
        const key = (id: string) => run ? roundKey(round, id) : id;
        function push(n: GraphNode, col: number, row = 0) {
            const agent = agents.get(n.agentId ?? '');
            const requests = snap?.questions.filter(q => (q.agentId ?? q.taskId) === n.id && invocationRound(run!.runId, q.id) === round).length;
            const review = reviews?.[round];
            const nodeState = n.state === 'active' && run && !active(run) ? 'stopped' : n.state;
            const state = n.kind === 'review' && review ? review.verdict : n.kind === 'deliver' && observed.has(n.id) ? 'delivered' :
                run ? observed.has(n.id) ? current ? nodeState ?? 'observed' : 'observed' : 'pending' : undefined;
            nodes.push({id: key(n.id), type: 'card', position: {x: col * columnWidth, y: y + row * rowHeight}, data: {
                kind: n.kind, label: agent?.role ?? n.label ?? nodeNames[n.kind] ?? n.id, detail: agent?.task ?? n.detail, round: run ? round : undefined,
                state, editable, requests}});
        }
        if (!compact) for (const {node, col, row} of taskLayout.positions) push(node, col, row);
        for (const [kind, col] of [['merge', taskLayout.width], ['review', taskLayout.width + 1], ['deliver', taskLayout.width + 2]] as const) {
            const node = diagram.nodes.find(n => n.kind === kind);
            if (node && (!compact || kind === 'review')) push(node, col);
        }
        const roots = tasks.filter(n => !diagram.edges.some(e => e.to === n.id && tasks.some(t => t.id === e.from)));
        if (previousReview) for (const target of compact ? [key('review')] : roots.map(n => key(n.id))) {
            edges.push(edge(previousReview, target, 'changes_requested', '打回修复'));
        }
        if (!compact) for (const e of visibleLinks(diagram, tasks)) {
            edges.push(edge(key(e.from), key(e.to), e.outcome, e.outcome === 'passed' ? '通过' : e.outcome === 'changes_requested' ? '不通过 · 返工' : undefined));
        }
        previousReview = key('review');
        y += (compact ? 2 : taskLayout.height + 1) * rowHeight;
    }
    return {nodes, edges};
}

export default function Canvas({snap, reviews, draft, folded, selection, positions, onPosition, onSelect, onConnect, busy}: {
    busy?: boolean; snap?: Snapshot; reviews?: Reviews; draft?: Diagram; folded?: boolean; selection?: CanvasSelection;
    positions: Record<string, XYPosition>; onPosition: (id: string, position: XYPosition) => void;
    onSelect: (selection?: CanvasSelection) => void; onConnect: (from: string, to: string) => void;
}) {
    const [flow, setFlow] = useState<ReactFlowInstance<Card, Edge>>();
    const [dragPositions, setDragPositions] = useState<Record<string, XYPosition>>({});
    const fitted = useRef(false);
    const {nodes, edges} = useMemo(() => build(draft ?? snap?.graph ?? empty, draft ? undefined : snap, reviews, !!draft, folded), [snap, reviews, draft, folded]);
    const savedPositions = snap?.graph.positions;
    const selectedNode = selection?.type === 'node' ? selection.id : undefined;
    const selectedEdge = selection?.type === 'edge' ? selection.id : undefined;
    const placedNodes = useMemo(() => nodes.map(n => ({
        ...n,
        position: positions[n.id] ?? (n.data.round === 1 ? savedPositions?.[n.id.split(':')[1]] : undefined) ?? n.position,
        selected: selectedNode === n.id,
        width: cardWidth,
    })), [nodes, positions, savedPositions, selectedNode]);
    const flowNodes = useMemo(() => placedNodes.map(n => {
        const position = dragPositions[n.id];
        return position ? {...n, position, dragging: true} : n;
    }), [placedNodes, dragPositions]);
    const flowEdges = useMemo(() => selectedEdge ? edges.map(e => e.id === selectedEdge ? {...e, selected: true} : e) : edges, [edges, selectedEdge]);
    const onNodesChange = useCallback<OnNodesChange<Card>>(changes => {
        const selected = changes.find(c => c.type === 'select' && c.selected);
        if (selected?.type === 'select') onSelect({type: 'node', id: selected.id});

        const moves = changes.filter(c => c.type === 'position');
        if (!moves.length) return;
        // Keep live drag updates in the canvas and hand off the final position in the same event.
        setDragPositions(prev => {
            const next = {...prev};
            for (const move of moves) {
                if (move.dragging && move.position) next[move.id] = move.position;
                else delete next[move.id];
            }
            return next;
        });
        for (const move of moves) {
            if (!move.dragging && move.position) onPosition(move.id, move.position);
        }
    }, [onPosition, onSelect]);
    const hasNodes = nodes.length > 0;
    useEffect(() => {
        if (!flow || !hasNodes || fitted.current) return;
        fitted.current = true;
        void flow.fitView({padding: .16, maxZoom: 1});
    }, [flow, hasNodes]);
    const current = nodes.find(n => n.id === selectedNode) ?? nodes.find(n => n.data.round === snap?.run.round && n.data.state === 'active') ?? nodes[0];
    return <div className="wb-canvas" aria-label={draft ? '可编辑工作流画布' : '执行运行画布'}>
        <ReactFlow colorMode="system" nodes={flowNodes} edges={flowEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
            nodesDraggable={!busy} nodesConnectable={!!draft && !busy} deleteKeyCode={null} onInit={setFlow}
            minZoom={.15} maxZoom={1.6} onNodeClick={(_, n) => onSelect({type: 'node', id: n.id})}
            onEdgeClick={(_, e) => onSelect({type: 'edge', id: e.id})} onPaneClick={() => onSelect()}
            onConnect={c => onConnect(c.source, c.target)}
            onNodesChange={onNodesChange}>
            <Background gap={22} size={1} color="var(--wb-canvas-grid)"/>
            <Controls showInteractive={false} aria-label="画布缩放"/>
        </ReactFlow>
        {!hasNodes && <p className="wb-canvas-empty">{snap ? '正在准备任务；如需信息，请查看右侧待回复事项。' : '从右侧输入正式规格，生成可编辑的工作流。'}</p>}
        <div className="wb-canvas-tools"><span>{draft ? 'WORKFLOW / 可编辑' : snap ? 'RUN / 可调整布局' : 'WORKFLOW / 等待规格'}</span><button type="button" onClick={() => void flow?.fitView({padding: .16})}><Icon name="expand" size={14}/>适应全图</button><button type="button" disabled={!current} onClick={() => current && void flow?.fitView({nodes: [{id: current.id}], maxZoom: 1, padding: .5})}>定位节点</button></div>
    </div>;
}
