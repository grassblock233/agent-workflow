import {useEffect, useMemo, useRef, useState} from 'react';
import {
    Background, BaseEdge, Controls, Handle, MarkerType, Panel, Position, ReactFlow,
    type Edge, type EdgeProps, type Node, type NodeProps, type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import Icon from '../../shared/components/Icon';
import {
    active, api, invocationRound, nodeNames, phases, statuses, visibleLinks,
    type GraphNode, type Review, type Run, type Snapshot,
} from './model';
import type {useRun} from './useRun';
import {ApprovalCard} from './RequirementsStage';
import PanelResize from './PanelResize';

const stateLabels: Record<string, string> = {
    active: '处理中', stopped: '运行已停止', done: '调用已完成', pending: '等待开始',
    observed: '已创建实例', failed: '未通过', changes_requested: '审查未通过', passed: '审查通过', delivered: '已交付',
};
const kindLabels: Record<string, string> = {spec: '规格', executor: '任务', merge: '汇总', review: '审查', deliver: '交付'};

type CardData = {idLabel: string; kind: string; title: string; detail?: string; state: string; round?: number; waiting?: number};
type Card = Node<CardData, 'card'>;
type ExecutionLink = Edge<{laneX?: number; feedback: boolean}>;

const nodeTypes = {card: CardNode};
const edgeTypes = {routed: RoutedEdge};
const cardWidth = 216;
const cardHeight = 110;
const columnWidth = 252;
const rowHeight = 156;
const fitOptions = {padding: 0.18, maxZoom: 1};
const detailMinWidth = 200;

function detailMaxWidth(panel: HTMLElement) {
    const available = panel.parentElement?.clientWidth ?? 0;
    return Math.max(detailMinWidth, Math.min(480, available - 220));
}

function stateTone(state: string) {
    switch (state) {
        case 'active': return 'active';
        case 'done':
        case 'observed':
        case 'passed':
        case 'delivered': return 'done';
        case 'failed':
        case 'changes_requested':
        case 'stopped': return 'failed';
        default: return 'pending';
    }
}

function CardNode({data, selected}: NodeProps<Card>) {
    return <article className={`exec-card${selected ? ' is-selected' : ''}`} data-tone={stateTone(data.state)}>
        <Handle type="target" position={Position.Top}/>
        <div className="exec-card-head">
            <span className="exec-card-id">{data.idLabel}</span>
            <span className="exec-card-kind">{kindLabels[data.kind] ?? data.kind}</span>
            {data.round && <span className="exec-card-round">R{data.round}</span>}
        </div>
        <strong className="exec-card-title">{data.title}</strong>
        {data.detail && <p className="exec-card-detail">{data.detail}</p>}
        <div className="exec-card-foot">
            <span className="exec-card-state"><i/>{stateLabels[data.state] ?? data.state}</span>
            {!!data.waiting && <span className="exec-card-wait">{data.waiting} 项待处理</span>}
        </div>
        <Handle type="source" id="forward" position={Position.Bottom}/>
        {data.kind === 'review' && <Handle type="source" id="feedback" position={Position.Right}/>}
    </article>;
}

function RoutedEdge({id, data, sourceX, sourceY, targetX, targetY, markerEnd, label, style}: EdgeProps<ExecutionLink>) {
    const laneX = data?.laneX ?? sourceX;
    const exitY = data?.feedback ? sourceY : sourceY + 18;
    const turnY = targetY - 24;
    const path = `M ${sourceX} ${sourceY} V ${exitY} H ${laneX} V ${turnY} H ${targetX} V ${targetY}`;
    return <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd}
        label={label} labelX={laneX} labelY={(exitY + turnY) / 2}/>;
}

function layout(tasks: GraphNode[], links: {from: string; to: string}[]) {
    const ranks = new Map<string, number>();
    const remaining = new Set(tasks.map(task => task.id));
    while (remaining.size) {
        const ready = [...remaining].filter(id => !links.some(link => link.to === id && remaining.has(link.from)));
        if (!ready.length) {
            for (const id of remaining) ranks.set(id, 0);
            break;
        }
        for (const id of ready) {
            ranks.set(id, Math.max(0, ...links.filter(link => link.to === id && ranks.has(link.from)).map(link => ranks.get(link.from)! + 1)));
            remaining.delete(id);
        }
    }
    const rows: GraphNode[][] = [];
    for (const task of tasks) {
        const row = ranks.get(task.id) ?? 0;
        (rows[row] ??= []).push(task);
    }
    return rows;
}

function build(snapshot: Snapshot, reviews: Record<number, Review>, round: number) {
    const {run, graph} = snapshot;
    const tasks = graph.nodes.filter(node => node.kind === 'executor');
    if (!tasks.length) return {nodes: [] as Card[], edges: [] as ExecutionLink[]};
    const current = round === run.round;
    const planned = graph.rounds?.[round];
    const observed = new Set(graph.instances.filter(instance => invocationRound(run.runId, instance.id) === round).map(instance => instance.agentId));
    const visible = tasks.filter(task => (planned ? planned.includes(task.id) : observed.has(task.id)));
    const pool = visible.length ? visible : tasks;
    const rows = layout(pool, graph.edges.filter(link => link.outcome !== 'changes_requested'));
    const agents = new Map(graph.agents.map(agent => [agent.id, agent]));
    const nodes: Card[] = [];
    const push = (node: GraphNode, x: number, row: number) => {
        const y = row * rowHeight;
        const agent = agents.get(node.agentId ?? '');
        const waiting = current ? snapshot.questions.filter(question => (question.agentId ?? question.taskId) === node.id).length : 0;
        const review = reviews[round];
        const state = node.kind === 'review' && review ? review.verdict
            : node.kind === 'deliver' && observed.has(node.id) ? (current ? 'delivered' : 'observed')
                : observed.has(node.id) ? (current ? (node.state === 'active' && !active(run) ? 'stopped' : node.state ?? 'observed') : 'observed') : 'pending';
        nodes.push({
            id: node.id, type: 'card', position: {x, y}, style: {width: cardWidth, height: cardHeight},
            extent: [[-Infinity, y], [Infinity, y + cardHeight]],
            data: {
                idLabel: node.kind === 'executor' ? `T${pool.indexOf(node) + 1}` : node.kind === 'merge' ? 'M' : node.kind === 'review' ? 'R' : 'D',
                kind: node.kind, title: agent?.role ?? node.label ?? nodeNames[node.kind] ?? node.id,
                detail: agent?.task ?? node.detail, state: state ?? 'pending', round, waiting,
            },
        });
    };
    rows.forEach((tasks, row) => tasks.forEach((task, column) => {
        push(task, (column - (tasks.length - 1) / 2) * columnWidth, row);
    }));
    for (const [offset, kind] of ['merge', 'review', 'deliver'].entries()) {
        const node = graph.nodes.find(item => item.kind === kind);
        if (node) push(node, 0, rows.length + offset);
    }
    const positions = new Map(nodes.map(node => [node.id, node.position]));
    const edges: ExecutionLink[] = visibleLinks(graph, pool).flatMap(link => {
        const from = positions.get(link.from);
        const to = positions.get(link.to);
        if (!from || !to) return [];
        const feedback = link.outcome === 'changes_requested';
        const skipsRow = to.y - from.y > rowHeight;
        const color = feedback ? '#b26a17' : link.outcome === 'passed' ? '#137a56' : '#a8c2bc';
        return [{
            id: `${link.from}>${link.to}`, source: link.from, target: link.to,
            type: feedback || skipsRow ? 'routed' : 'smoothstep',
            sourceHandle: feedback ? 'feedback' : 'forward',
            data: feedback || skipsRow ? {feedback} : undefined,
            label: feedback ? '返工' : link.outcome === 'passed' ? '通过' : undefined,
            style: {stroke: color, strokeWidth: 1.6, strokeDasharray: feedback ? '6 4' : undefined},
            markerEnd: {type: MarkerType.ArrowClosed, width: 14, height: 14, color},
        }];
    });
    return {nodes, edges};
}

function routeEdges(nodes: Card[], edges: ExecutionLink[]) {
    if (!nodes.length) return edges;
    const positions = new Map(nodes.map(node => [node.id, node.position.x]));
    const left = Math.min(...positions.values());
    const right = Math.max(...positions.values());
    return edges.map(edge => {
        const {data} = edge;
        if (!data) return edge;
        const from = positions.get(edge.source)!;
        const laneX = data.feedback ? right + cardWidth + 48
            : from - left < right - from ? left - 28 : right + cardWidth + 28;
        return {...edge, data: {...data, laneX}};
    });
}

export default function ExecutionStage({runId, live, workspacePath, onBackToRequirements, onCopyGraph, onStatusChange}: {
    runId?: string;
    live: ReturnType<typeof useRun>;
    workspacePath?: string;
    onBackToRequirements: () => void;
    onCopyGraph: (snapshot: Snapshot) => void;
    onStatusChange: () => void;
}) {
    const run = live.snapshot?.run;
    const status = run?.status;
    const phase = run?.phase;
    useEffect(() => { if (status) onStatusChange(); }, [status, phase, onStatusChange]);
    const [view, setView] = useState<'graph' | 'delivery'>('graph');
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [selected, setSelected] = useState<string>();
    const [round, setRound] = useState<number>();
    const [cardPositions, setCardPositions] = useState(() => new Map<string, number>());
    const activeRound = Math.min(round ?? run?.round ?? 1, run?.round ?? 1);
    const flow = useRef<{fitView: (options?: {padding?: number}) => Promise<boolean>} | null>(null);
    const detail = useRef<HTMLElement>(null);

    const built = useMemo(() => live.snapshot ? build(live.snapshot, live.reviews, activeRound) : {nodes: [], edges: []}, [live.snapshot, live.reviews, activeRound]);
    const nodes = useMemo(() => built.nodes.map(node => {
        const x = cardPositions.get(`${activeRound}/${node.id}`);
        return x === undefined ? node : {...node, position: {...node.position, x}};
    }), [activeRound, built.nodes, cardPositions]);
    const edges = useMemo(() => routeEdges(nodes, built.edges), [nodes, built.edges]);

    const onNodesChange: OnNodesChange<Card> = changes => {
        const positions = changes.flatMap(change => change.type === 'position' && change.position
            ? [[`${activeRound}/${change.id}`, change.position.x] as const] : []);
        if (!positions.length) return;
        setCardPositions(previous => {
            if (positions.every(([key, x]) => previous.get(key) === x)) return previous;
            const next = new Map(previous);
            for (const [key, x] of positions) next.set(key, x);
            return next;
        });
    };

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

    if (!runId) {
        return <div className="exec-empty">
            <Icon name="sparkles" size={18}/>
            <div>
                <h2>还没有开始执行</h2>
                <p>设计规格确认后才会创建执行运行；执行时会逐项检查工作区，遇到写操作会请求你批准。</p>
                <button type="button" className="tasks-ghost" onClick={onBackToRequirements}>回到需求与讨论</button>
            </div>
        </div>;
    }

    const approvals = (live.snapshot?.questions ?? []).filter(question => question.kind === 'tool_approval');
    const selectedNode = built.nodes.find(node => node.id === selected);

    return <section className="exec" aria-label="执行与交付">
        <header className="exec-head">
            <div className="exec-tabs" role="tablist" aria-label="执行视图">
                <button type="button" role="tab" aria-selected={view === 'graph'} className={view === 'graph' ? 'is-active' : ''}
                        onClick={() => setView('graph')}>执行画布</button>
                <button type="button" role="tab" aria-selected={view === 'delivery'} className={view === 'delivery' ? 'is-active' : ''}
                        onClick={() => setView('delivery')}>交付结果</button>
            </div>
            <div className="exec-head-right">
                {approvals.length > 0 && <span className="exec-wait">{approvals.length} 项等你批准</span>}
                {run && run.round > 1 && <label className="exec-round-pick">轮次
                    <select value={activeRound} aria-label="选择执行轮次" onChange={event => setRound(Number(event.target.value))}>
                        {Array.from({length: run.round}, (_, index) => run.round - index).map(value =>
                            <option key={value} value={value}>第 {value} 轮{value === run.round ? '（当前）' : ''}</option>)}
                    </select>
                </label>}
                <span className="exec-status">{run ? `${phases[run.phase] ?? run.phase} · 第 ${run.round} 轮 · ${statuses[run.status]}` : '正在读取运行…'}</span>
                {live.snapshot?.run.specRef && <button type="button" className="tasks-ghost"
                    onClick={() => onCopyGraph(live.snapshot!)}>另存执行图</button>}
            </div>
        </header>

        {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
        {run?.error && <p className="tasks-notice tasks-notice-error" role="status">{run.error}</p>}

        {view === 'graph' ? <div className="exec-body">
            <div className="exec-canvas">
                {built.nodes.length ? <ReactFlow
                    key={activeRound}
                    nodes={nodes.map(node => ({...node, selected: node.id === selected}))}
                    edges={edges}
                    nodeTypes={nodeTypes}
                    edgeTypes={edgeTypes}
                    fitView fitViewOptions={fitOptions}
                    minZoom={0.1} maxZoom={1.8}
                    nodesConnectable={false}
                    onNodesChange={onNodesChange}
                    onInit={instance => { flow.current = {fitView: options => instance.fitView(options)}; }}
                    onNodeClick={(_, node) => setSelected(node.id)}
                    onPaneClick={() => setSelected(undefined)}
                >
                    <Background gap={22} size={1.2} color="#dfe8e5"/>
                    <Controls position="bottom-left" showInteractive={false} showFitView={false}/>
                    <Panel position="bottom-right" className="exec-fit-panel">
                        <button type="button" className="tasks-ghost"
                            onClick={() => void flow.current?.fitView(fitOptions)}>适应全图</button>
                    </Panel>
                </ReactFlow> : <div className="exec-canvas-empty">
                    <Icon name="sparkles" size={18}/>
                    <p>{live.error ? `运行状态读取失败：${live.error}` : run && !active(run)
                        ? '本次运行没有可显示的执行任务。' : '任务还在编排中，画布会在首个任务开始时出现。'}</p>
                </div>}
                {built.nodes.length > 0 && <div className="exec-legend">
                    <span data-tone="active"><i/>处理中</span>
                    <span data-tone="done"><i/>已完成</span>
                    <span data-tone="pending"><i/>等待</span>
                    <span data-tone="failed"><i/>未通过</span>
                </div>}
                <PanelResize panel={detail} side="left" label="调整节点说明宽度" className="exec-detail-resize"
                    minWidth={detailMinWidth} maxWidth={detailMaxWidth} widthProperty="--exec-detail-width" controls="exec-detail"/>
            </div>

            <aside ref={detail} id="exec-detail" className="exec-detail" aria-label="节点说明">
                {selectedNode ? <>
                    <header>
                        <span className="exec-card-id">{selectedNode.data.idLabel}</span>
                        <span className="exec-card-kind">{kindLabels[selectedNode.data.kind] ?? selectedNode.data.kind}</span>
                        <button type="button" className="tasks-ghost" aria-label="关闭节点说明" onClick={() => setSelected(undefined)}>×</button>
                    </header>
                    <h3>{selectedNode.data.title}</h3>
                    <p className="exec-detail-state" data-tone={stateTone(selectedNode.data.state)}><i/>{stateLabels[selectedNode.data.state] ?? selectedNode.data.state}</p>
                    <dl>
                        <div><dt>说明</dt><dd>{selectedNode.data.detail ?? '—'}</dd></div>
                        <div><dt>轮次</dt><dd>第 {selectedNode.data.round ?? run?.round} 轮</dd></div>
                        <div><dt>依赖</dt><dd>{dependencyText(selectedNode.id, built.edges, built.nodes)}</dd></div>
                    </dl>
                </> : <>
                    <header><span className="exec-card-kind">运行</span></header>
                    <h3>执行概览</h3>
                    <p className="exec-detail-state" data-tone={stateTone(run ? active(run) ? 'active' : run.status === 'completed' ? 'done' : 'stopped' : 'pending')}>
                        <i/>{run ? statuses[run.status] : '读取中'}
                    </p>
                    <dl>
                        <div><dt>阶段</dt><dd>{run ? phases[run.phase] ?? run.phase : '—'}</dd></div>
                        <div><dt>轮次</dt><dd>第 {run?.round ?? '—'} 轮</dd></div>
                        <div><dt>工作区</dt><dd>{workspacePath ?? '—'}</dd></div>
                        <div><dt>运行标识</dt><dd><code>{runId}</code></dd></div>
                    </dl>
                    <p className="exec-detail-hint">点画布上的任务卡片查看状态与依赖。</p>
                </>}

                {approvals.map(question => <ApprovalCard key={question.id} q={question} busy={busy}
                    onDecision={(target, allow) => void perform(() => api.answer(target, {allow}))}/>)}

            {run && (active(run) || run.canResume) && <footer className="exec-detail-foot">
                    {run && active(run) && <button type="button" className="tasks-ghost" disabled={busy}
                        onClick={() => { if (window.confirm('取消会停止后续调度，已合入的文件保留。确认取消？')) void perform(() => api.cancel(runId)); }}>取消运行</button>}
                    {run?.canResume && <button type="button" className="tasks-primary" disabled={busy}
                        onClick={() => void perform(() => api.resume(runId))}>继续执行</button>}
            </footer>}
            </aside>
        </div> : <DeliveryResult snapshot={live.snapshot} workspacePath={workspacePath} onBackToGraph={() => setView('graph')}/>}
    </section>;
}

function dependencyText(id: string, edges: Edge[], nodes: Card[]) {
    const label = (nodeId: string) => nodes.find(node => node.id === nodeId)?.data.idLabel ?? nodeId;
    const from = edges.filter(edge => edge.target === id).map(edge => label(edge.source));
    return from.length ? from.join('、') : '无';
}

function DeliveryResult({snapshot, workspacePath, onBackToGraph}: {
    snapshot?: Snapshot;
    workspacePath?: string;
    onBackToGraph: () => void;
}) {
    const run: Run | undefined = snapshot?.run;
    const delivered = run?.status === 'completed' && run.phase === 'delivered';
    if (!delivered) {
        return <div className="exec-delivery">
            <section className="exec-delivery-pending">
                <Icon name="sparkles" size={18}/>
                <div>
                    <h2>还没有交付</h2>
                    <p>{run ? `当前停在「${phases[run.phase] ?? run.phase}」，完成后这里会显示验证结果和交付摘要。` : '正在读取运行状态…'}</p>
                    <button type="button" className="tasks-ghost" onClick={onBackToGraph}>回到执行画布</button>
                </div>
            </section>
        </div>;
    }
    const review = run.review;
    return <div className="exec-delivery">
        <section className="exec-delivery-head">
            <span className="exec-delivery-icon">✓</span>
            <div>
                <h2>已交付</h2>
                <p>{run.round} 轮执行完成，独立审查通过{review?.reviewedCommit ? `，审查提交 ${review.reviewedCommit.slice(0, 8)}` : ''}。</p>
            </div>
        </section>
        <div className="exec-delivery-grid">
            <section>
                <h3>验证结果</h3>
                {review ? <ul className="exec-checks">
                    {review.verdict === 'passed' ? <li><span>✓</span>独立审查通过</li> : null}
                    {(review.issues ?? []).map(issue => <li key={issue}><span className="exec-fail">!</span>{issue}</li>)}
                    {(review.suggestions ?? []).slice(0, 3).map(item => <li key={item}><span>·</span>{item}</li>)}
                    {review.noTestsReason && <li><span>·</span>未运行测试：{review.noTestsReason}</li>}
                </ul> : <p className="exec-muted">本轮没有留下审查记录。</p>}
            </section>
            <section>
                <h3>交付信息</h3>
                <dl>
                    <div><dt>规格</dt><dd>{run.specRef ? `V${run.specRef.version}` : '—'}</dd></div>
                    <div><dt>合入提交</dt><dd><code>{run.mergedCommit?.slice(0, 10) ?? '—'}</code></dd></div>
                    <div><dt>工作区</dt><dd>{workspacePath ?? '—'}</dd></div>
                    <div><dt>运行标识</dt><dd><code>{run.runId}</code></dd></div>
                </dl>
            </section>
        </div>
    </div>;
}
