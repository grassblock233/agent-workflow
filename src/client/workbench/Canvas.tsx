import {useMemo, useState} from 'react';
import {Background, BaseEdge, Controls, getSmoothStepPath, Handle, MarkerType, Position, ReactFlow, type Edge, type EdgeProps, type Node, type NodeProps, type ReactFlowInstance, type XYPosition} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import Icon from '../components/Icon';
import {invocationRound, nodeNames, repairRounds, roundKey, type Agent, type Diagram, type GraphNode, type Reviews, type Snapshot} from './model';

type Card = Node<{label: string; detail?: string; kind: string; state?: string; round?: number; editable?: boolean; requests?: number}, 'card'>;
export type CanvasSelection = {type: 'node' | 'edge'; id: string};
const stateLabels: Record<string, string> = {active: '处理中', done: '调用已完成', pending: '未观察到启动', observed: '已创建实例', failed: '审查未通过', passed: '审查通过', delivered: '已交付'};
function CardNode({data, selected}: NodeProps<Card>) {
    return <article className={`wb-node ${selected ? 'selected' : ''}`} data-kind={data.kind}>
        {data.kind !== 'spec' && <Handle type="target" position={Position.Left} isConnectable={!!data.editable}/>}
        <div className="wb-node-head"><span>{nodeNames[data.kind] ?? data.kind}</span>{data.round && <small>#{data.round}</small>}</div>
        <strong>{data.label}</strong>{data.detail && <p>{data.detail}</p>}
        {(data.state || !!data.requests) && <div className="wb-node-status" data-state={data.state}>{data.requests ? `${data.requests} 项待处理` : stateLabels[data.state!] ?? data.state}</div>}
        {data.kind !== 'deliver' && <Handle type="source" position={Position.Right} isConnectable={!!data.editable}/>}
    </article>;
}
function LinkEdge({id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, label, style, data}: EdgeProps) {
    const [path, x, y] = getSmoothStepPath({sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 14, offset: data?.feedback ? 40 : 18});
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
    return {id: `${source}>${target}`, source, target, type: 'link', label, data: {feedback},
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
const placeholder: Diagram = {
    nodes: ['planner', 'merge', 'review', 'deliver'].map(id => ({id, kind: id})), agents: [], maxRoundsPerTopic: 3,
    edges: [{from: 'planner', to: 'merge', outcome: 'all_tasks_finished'}, {from: 'merge', to: 'review', outcome: 'merged'}, {from: 'review', to: 'deliver', outcome: 'passed'}, {from: 'review', to: 'planner', outcome: 'changes_requested'}],
};
function build(diagram: Diagram, snap?: Snapshot, reviews: Reviews = {}, editable = false, folded = false) {
    const nodes: Card[] = [], edges: Edge[] = [];
    const run = snap?.run;
    const occurrences = new Map<string, Set<number>>();
    for (const instance of snap?.graph.instances ?? []) {
        const round = invocationRound(run!.runId, instance.id);
        if (round === undefined) continue;
        if (!occurrences.has(instance.agentId)) occurrences.set(instance.agentId, new Set());
        occurrences.get(instance.agentId)!.add(round);
    }
    const agents = new Map<string, Agent>(diagram.agents.map(a => [a.id, a]));
    const fixed = new Map(diagram.nodes.filter(n => n.kind !== 'executor').map(n => [n.kind, n]));
    const repairs = snap ? repairRounds(snap.run, snap.graph, reviews) : [];
    const lastRound = run?.round ?? 1;
    let y = 0;
    function push(n: GraphNode, x: number, offset: number, round: number, state?: string) {
        const id = run ? roundKey(round, n.id) : n.id;
        const agent = n.agentId ? agents.get(n.agentId) : undefined;
        const requests = round === lastRound ? snap?.questions.filter(q => (q.agentId ?? q.taskId) === n.id && invocationRound(run!.runId, q.id) === round).length : 0;
        nodes.push({id, type: 'card', position: {x, y: y + offset}, data: {kind: n.kind, label: agent?.role ?? nodeNames[n.kind] ?? n.id,
            detail: agent?.task, round: run ? round : undefined, state, editable: editable && n.kind !== 'spec', requests}});
    }
    for (let round = 1; round <= lastRound; round++) {
        const current = round === lastRound;
        const compact = !!run && !current && folded;
        const planned = diagram.nodes.filter(n => {
            if (n.kind !== 'executor') return false;
            if (!run) return true;
            if (occurrences.has(n.id)) return occurrences.get(n.id)!.has(round);
            return n.id.startsWith(`r${round}_`) || (round === 1 && !/^r[2-9]_|^r[1-9]\d+_/.test(n.id));
        });
        const taskLayout = layout(compact ? [] : planned, diagram.edges);
        const tasks = planned.filter(n => !run || occurrences.get(n.id)?.has(round));
        const doc: GraphNode = {id: 'spec', kind: 'spec'};
        const rr = reviews[round];
        for (const [kind, col] of [['spec', 0], ['planner', 1], ['merge', taskLayout.width + 2], ['review', taskLayout.width + 3], ['deliver', taskLayout.width + 4]] as const) {
            const n = kind === 'spec' ? doc : fixed.get(kind);
            if (!n || compact && kind !== 'planner' && kind !== 'review') continue;
            if (run && kind === 'deliver' && !(current && run.status === 'completed' && run.phase === 'delivered')) continue;
            if (run && kind !== 'deliver' && kind !== 'spec' && !occurrences.get(n.id)?.has(round)) continue;
            let state = run && kind !== 'spec' ? current ? n.state : 'observed' : undefined;
            if (rr && kind === 'review') state = rr.verdict === 'passed' ? 'passed' : 'failed';
            if (run && kind === 'deliver') state = 'delivered';
            push(n, col * columnWidth, 0, round, state);
        }
        for (const {node, col, row} of taskLayout.positions) if (tasks.includes(node)) push(node, (col + 2) * columnWidth, row * rowHeight, round, current ? node.state : 'observed');
        const key = (id: string) => run ? roundKey(round, id) : id;
        const visible = new Set(nodes.map(n => n.id));
        if (!compact && visible.has(key('spec')) && visible.has(key('planner'))) edges.push(edge(key('spec'), key('planner')));
        for (const e of diagram.edges) {
            if (!visible.has(key(e.from)) || !visible.has(key(e.to))) continue;
            if (run && (e.outcome === 'changes_requested' || compact || e.outcome === 'all_tasks_finished' && tasks.length)) continue;
            if (!run && tasks.length && e.outcome === 'all_tasks_finished') continue;
            edges.push(edge(key(e.from), key(e.to), e.outcome, e.outcome === 'passed' ? '通过' : e.outcome === 'changes_requested' ? '不通过' : undefined));
        }
        y += (taskLayout.height + 1) * rowHeight;
    }
    for (const {from, to} of repairs) {
        const source = roundKey(from, 'review'), target = roundKey(to, 'planner');
        if (nodes.some(n => n.id === source) && nodes.some(n => n.id === target)) edges.push(edge(source, target, 'changes_requested', '打回修复'));
    }
    return {nodes, edges};
}

export default function Canvas({snap, reviews, draft, folded, selection, positions, onPosition, onSelect, onConnect}: {
    snap?: Snapshot; reviews?: Reviews; draft?: Diagram; folded?: boolean; selection?: CanvasSelection;
    positions: Record<string, XYPosition>; onPosition: (id: string, position: XYPosition) => void;
    onSelect: (selection?: CanvasSelection) => void; onConnect: (from: string, to: string) => void;
}) {
    const [flow, setFlow] = useState<ReactFlowInstance<Card, Edge>>();
    const [dragPositions, setDragPositions] = useState<Record<string, XYPosition>>({});
    const {nodes, edges} = useMemo(() => build(draft ?? snap?.graph ?? placeholder, draft ? undefined : snap, reviews, !!draft, folded), [snap, reviews, draft, folded]);
    const current = nodes.find(n => n.id === selection?.id) ?? nodes.find(n => n.data.round === snap?.run.round && n.data.state === 'active') ?? nodes.findLast(n => n.data.round === snap?.run.round);
    return <div className="wb-canvas" aria-label={draft ? '执行模板画布' : '执行运行画布'}>
        <ReactFlow colorMode="system" nodes={nodes.map(n => ({...n, position: draft ? dragPositions[n.id] ?? positions[n.id] ?? n.position : n.position, selected: selection?.id === n.id, width: cardWidth}))}
            edges={edges.map(e => ({...e, selected: selection?.id === e.id}))} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
            nodesDraggable={!!draft} nodesConnectable={!!draft} deleteKeyCode={null} onInit={setFlow} fitView fitViewOptions={{padding: .16, maxZoom: 1}}
            minZoom={.15} maxZoom={1.6} onNodeClick={(_, n) => onSelect({type: 'node', id: n.id})}
            onEdgeClick={(_, e) => onSelect({type: 'edge', id: e.id})} onPaneClick={() => onSelect()}
            onConnect={c => onConnect(c.source, c.target)}
            onNodesChange={changes => {
                if (!draft) return;
                const updates = changes.flatMap(c => c.type === 'position' && c.position && c.dragging ? [[c.id, c.position] as const] : []);
                if (updates.length) setDragPositions(prev => ({...prev, ...Object.fromEntries(updates)}));
                for (const c of changes) if (c.type === 'position' && c.position && c.dragging === undefined) onPosition(c.id, c.position);
            }}
            onNodeDragStop={(_, node, moved) => {
                if (!draft) return;
                for (const n of moved.length ? moved : [node]) onPosition(n.id, n.position);
                setDragPositions({});
            }}>
            <Background gap={22} size={1} color="var(--wb-canvas-grid)"/>
            <Controls showInteractive={false} aria-label="画布缩放"/>
        </ReactFlow>
        <div className="wb-canvas-tools"><span>{draft ? 'TEMPLATE / 草稿' : snap ? 'RUN / 只读' : 'FLOW / 流程示意'}</span><button type="button" onClick={() => void flow?.fitView({padding: .16})}><Icon name="expand" size={14}/>适应全图</button><button type="button" disabled={!current} onClick={() => current && void flow?.fitView({nodes: [{id: current.id}], maxZoom: 1, padding: .5})}>定位节点</button></div>
    </div>;
}
