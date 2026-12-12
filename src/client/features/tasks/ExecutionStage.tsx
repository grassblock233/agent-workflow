import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {
    useStore, Background, BaseEdge, Handle, MarkerType, Position, ReactFlow,
    type Edge, type EdgeProps, type Node, type NodeProps, type OnNodesChange, type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import Icon from '../../shared/components/Icon';
import {executionLink} from '../../../shared/execution-routes';
import {
    active, api, ApiError, executionRows, executionRoundTasks, invocationRound, nodeNames, phases, removeExecutor, statuses, validateConnection, visibleLinks,
    type Diagram, type GraphNode, type Link, type Positions, type Review, type Run, type Snapshot,
} from './model';
import type {useRun} from './useRun';
import {ApprovalCard} from './RequirementsStage';
import PanelResize from './PanelResize';
import CanvasControls from './CanvasControls';
import CanvasNodes from './CanvasNodes';
import ExecutionQuestions from './ExecutionQuestions';
import NodeReport from './NodeReport';
import ExecutionNodeResult from './ExecutionNodeResult';
import ExecutionResumeButton from './ExecutionResumeButton';
import ReviewReport from './ReviewReport';
import WorkflowNodeFields from './WorkflowNodeFields';
import {addExecutor, copyRuntimeGraph, fromVersion, validateDraft, type Draft} from './workflowDraft';
import {readRuntimeLayout, runtimeLayoutKey, saveRuntimeLayout} from './runtimeLayout';
import {arrangeDraftPositions, effectivePosition, followHandles, layoutSignature, routePlacedEdges, settleCurrentLayout,
    type LayoutEdge, type LayoutResult, type PlacedNode, type Point} from './executionLayout';
import {requestExecutionLayout} from './executionLayoutWorker';

const stateLabels: Record<string, string> = {
    active: '处理中', stopped: '运行已停止', done: '调用已完成', pending: '等待开始',
    observed: '已创建实例', failed: '未通过', changes_requested: '审查未通过', passed: '审查通过', delivered: '已交付', draft: '待执行',
};
const kindLabels: Record<string, string> = {spec: '规格', planner: '编排器', executor: '任务', merge: '汇总', review: '审查', deliver: '交付'};

type CardData = {idLabel: string; kind: string; title: string; detail?: string; state: string; round?: number; waiting?: number};
type Card = Node<CardData, 'card'>;
type ExecutionLink = Edge<{route?: Point[]; feedback: boolean}>;
type RuntimeDraft = Draft & {baseline: Diagram};

const nodeTypes = {card: CardNode};
const edgeTypes = {routed: RoutedEdge};
const cardWidth = 216;
const cardHeight = 110;
const columnWidth = 252;
const rowHeight = 156;
const fitOptions = {padding: 0.12, maxZoom: 1};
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
    const compact = useStore(state => state.transform[2] < 0.78);
    return <article className={`exec-card${compact ? ' compact' : ''}${selected ? ' is-selected' : ''}`} data-tone={stateTone(data.state)}>
        <Handle type="target" position={Position.Top}/>
        <div className="exec-card-head">
            <span className="exec-card-id">{data.idLabel}</span>
            <span className="exec-card-kind">{kindLabels[data.kind] ?? data.kind}</span>
            {data.round && <span className="exec-card-round">R{data.round}</span>}
        </div>
        <strong className="exec-card-title">{data.title}</strong>
        {data.detail && <p className="exec-card-detail">{data.detail}</p>}
        <div className="exec-card-foot">
            <span className="exec-card-state"><Icon name="circle-fill" size={7}/>{stateLabels[data.state] ?? data.state}</span>
            {!!data.waiting && <span className="exec-card-wait">{data.waiting} 项待处理</span>}
        </div>
        <Handle type="source" id="forward" position={Position.Bottom}/>
        {data.kind === 'review' && <Handle type="source" id="feedback" position={Position.Right}/>}
    </article>;
}

function RoutedEdge({id, data, sourceX, sourceY, targetX, targetY, markerEnd, label, style}: EdgeProps<ExecutionLink>) {
    const points = followHandles(data?.route, {x: sourceX, y: sourceY}, {x: targetX, y: targetY}, !!data?.feedback);
    const path = points.map(({x, y}, index) => `${index ? 'L' : 'M'} ${x} ${y}`).join(' ');
    let labelAt = points[0];
    let longest = 0;
    for (let i = 1; label && i < points.length; i++) {
        const [a, b] = [points[i - 1], points[i]];
        const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
        if (data?.feedback) {
            if (a.x !== b.x || (longest > 0 && (a.x < labelAt.x || a.x === labelAt.x && length <= longest))) continue;
        } else if (length <= longest) continue;
        labelAt = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
        longest = length;
    }
    return <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd}
        label={label} labelX={labelAt.x} labelY={labelAt.y}/>;
}

function build(snapshot: Snapshot, reviews: Record<number, Review>, round: number, draft?: Draft, editable?: boolean) {
    const {run, graph: runtime} = snapshot;
    const graph = draft?.diagram ?? runtime;
    const pool = draft ? graph.nodes.filter(node => node.kind === 'executor') : executionRoundTasks(snapshot, round);
    const current = !draft && round === run.round;
    const observed = new Set(runtime.instances.filter(instance => invocationRound(run.runId, instance.id) === round).map(instance => instance.agentId));
    const rows = executionRows(pool, graph.edges);
    const agents = new Map(graph.agents.map(agent => [agent.id, agent]));
    const nodes: Card[] = [];
    const push = (node: GraphNode, x: number, row: number) => {
        const y = row * rowHeight;
        const agent = agents.get(node.agentId ?? '');
        const waiting = current ? snapshot.questions.filter(question => (question.agentId ?? question.taskId) === node.id).length : 0;
        const review = runtime.reviewResults?.[round] ?? reviews[round];
        const state = draft ? 'draft' : node.kind === 'planner' && pool.length ? 'done'
            : node.kind === 'planner' && current && observed.has(node.id) && node.state === 'active' && run.status === 'failed' ? 'failed'
            : node.kind === 'review' && review ? review.verdict
            : node.kind === 'deliver' && observed.has(node.id) ? (current ? 'delivered' : 'observed')
                : observed.has(node.id) ? (current ? (node.state === 'active' && !active(run) ? 'stopped' : node.state ?? 'observed') : 'observed') : 'pending';
        nodes.push({
            id: node.id, type: 'card',
            position: {x, y},
            style: {width: cardWidth, height: cardHeight},
            data: {
                idLabel: node.kind === 'executor' ? `T${pool.indexOf(node) + 1}` :
                    node.kind === 'planner' ? 'P' : node.kind === 'merge' ? 'M' : node.kind === 'review' ? 'R' : 'D',
                kind: node.kind, title: agent?.role ?? node.label ?? nodeNames[node.kind] ?? node.id,
                detail: agent?.task ?? node.detail, state: state ?? 'pending', round, waiting,
            },
        });
    };
    const planner = graph.nodes.find(node => node.kind === 'planner');
    if (planner) push(planner, 0, -1);
    rows.forEach((tasks, row) => tasks.forEach((task, column) => {
        push(task, (column - (tasks.length - 1) / 2) * columnWidth, row);
    }));
    if (draft || pool.length) {
        for (const [offset, kind] of ['merge', 'review', 'deliver'].entries()) {
            const node = graph.nodes.find(item => item.kind === kind);
            if (node) push(node, 0, rows.length + offset);
        }
    }
    const nodeIds = new Set(nodes.map(node => node.id));
    const edges: ExecutionLink[] = (draft ? graph.edges : visibleLinks(graph, pool)).flatMap(link => {
        if (!nodeIds.has(link.from) || !nodeIds.has(link.to)) return [];
        const feedback = link.outcome === 'changes_requested';
        const color = feedback ? '#b26a17' : link.outcome === 'passed' ? '#137a56' : '#a8c2bc';
        return [{
            id: `${link.from}>${link.to}`, source: link.from, target: link.to,
            type: 'routed', selectable: !!editable,
            sourceHandle: feedback ? 'feedback' : 'forward',
            data: {feedback},
            label: feedback ? '返工' : link.outcome === 'passed' ? '通过' : undefined,
            style: {stroke: color, strokeWidth: 1.6, strokeDasharray: feedback ? '6 4' : undefined},
            markerEnd: {type: MarkerType.ArrowClosed, width: 14, height: 14, color},
        }];
    });
    return {nodes, edges};
}

export default function ExecutionStage({runId, live, workspacePath, visible = true, view, onBackToGraph, onBackToRequirements, onStarted, onStatusChange, onDirtyChange}: {
    runId?: string;
    live: ReturnType<typeof useRun>;
    workspacePath?: string;
    onBackToRequirements: () => void;
    visible?: boolean;
    view: 'graph' | 'delivery';
    onBackToGraph: () => void;
    onStarted: (runId: string) => void;
    onStatusChange: () => void;
    onDirtyChange: (dirty: boolean) => void;
}) {
    const run = live.snapshot?.run;
    const status = run?.status;
    const phase = run?.phase;
    useEffect(() => { if (status) onStatusChange(); }, [status, phase, onStatusChange]);

    const [busy, setBusy] = useState(false);
    const [autoApprove, setAutoApprove] = useState(false);
    const [notice, setNotice] = useState<{text: string; error?: boolean}>();
    const [selected, setSelected] = useState<string>();
    const [selectedLink, setSelectedLink] = useState<string>();
    const [round, setRound] = useState<number>();
    const [sessionLayouts, setSessionLayouts] = useState(() => new Map<string, Positions>());
    const [draft, setDraft] = useState<RuntimeDraft>();
    const dirty = !!draft?.dirty;
    useEffect(() => {
        onDirtyChange(dirty);
        if (!dirty) return;
        function confirmUnload(event: BeforeUnloadEvent) {event.preventDefault(); event.returnValue = '';}
        window.addEventListener('beforeunload', confirmUnload);
        return () => {
            onDirtyChange(false);
            window.removeEventListener('beforeunload', confirmUnload);
        };
    }, [dirty, onDirtyChange]);
    const [savedVersion, setSavedVersion] = useState<string>();
    const activeRound = Math.min(round ?? run?.round ?? 1, run?.round ?? 1);
    const layoutKey = run ? runtimeLayoutKey(run.workspaceId, run.runId, activeRound) : undefined;
    const storedLayout = useMemo(() => layoutKey ? readRuntimeLayout(layoutKey) : undefined, [layoutKey]);
    const runtimeLayout = (layoutKey ? sessionLayouts.get(layoutKey) : undefined) ?? storedLayout;
    const flow = useRef<ReactFlowInstance<Card, ExecutionLink> | null>(null);
    const canvas = useRef<HTMLDivElement>(null);
    const detail = useRef<HTMLElement>(null);
    const operation = useRef(false);
    const dragRevision = useRef(0);
    const autoApprovalRequests = useRef(new Set<string>());
    const autoApprovalRun = useRef<string | undefined>(undefined);
    useEffect(() => {
        autoApprovalRun.current = undefined;
        if (!runId) {
            setAutoApprove(false);
            return;
        }
        try {
            const enabled = sessionStorage.getItem(`weave-auto-approve/${runId}`) === 'true';
            setAutoApprove(enabled);
            autoApprovalRun.current = runId;
        } catch {
            setAutoApprove(false);
            autoApprovalRun.current = runId;
        }
        autoApprovalRequests.current.clear();
    }, [runId]);
    useEffect(() => {
        if (!autoApprove || autoApprovalRun.current !== runId) return;
        const requests = (live.snapshot?.questions ?? []).filter(question => question.kind === 'tool_approval');
        for (const request of requests) {
            if (autoApprovalRequests.current.has(request.id)) continue;
            autoApprovalRequests.current.add(request.id);
            void api.answer(request, {allow: true}).then(() => live.refresh()).catch(error => {
                autoApprovalRequests.current.delete(request.id);
                if (error instanceof ApiError && error.status === 409) {
                    live.refresh();
                    return;
                }
                setNotice({text: `自动审批失败：${error instanceof Error ? error.message : String(error)}`, error: true});
                live.refresh();
            });
        }
    }, [autoApprove, live.snapshot, runId]);
    const snapshot = live.snapshot;
    const baseline = useMemo(() => snapshot?.run.specRef ? copyRuntimeGraph(snapshot, snapshot.run.specRef) : undefined, [snapshot]);
    const editingDraft = activeRound === 1 ? draft : undefined;
    const [narrow, setNarrow] = useState(false);
    const [preferList, setPreferList] = useState<boolean>();
    useLayoutEffect(() => {
        const media = window.matchMedia('(max-width: 700px)');
        const update = () => setNarrow(media.matches);
        update();
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
    }, []);
    const listView = !editingDraft && (preferList ?? narrow);
    const editable = !!baseline && !!editingDraft;
    const diagram = editable ? editingDraft?.diagram ?? baseline.diagram : undefined;
    const storageKey = run ? 'weave-tasks-workflow/' + run.workspaceId + '/copy/' + run.runId : undefined;
    const restoredVersion = useMemo(() => {
        if (!storageKey || !baseline) return;
        try {
            const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
            if (typeof saved?.graphVersion === 'string' && saved.specRef?.specId === baseline.specRef.specId &&
                saved.specRef?.version === baseline.specRef.version) return saved.graphVersion as string;
        } catch { /* Storage is optional. */ }
    }, [baseline, storageKey]);
    const saved = savedVersion ?? restoredVersion;

    const built = useMemo(() => snapshot ? build(snapshot, live.reviews, activeRound, editingDraft, editable) : {nodes: [], edges: []},
        [snapshot, live.reviews, activeRound, editingDraft, editable]);
    const signature = useMemo(() => layoutSignature(built.nodes.map(({id}) => ({id, width: cardWidth, height: cardHeight})),
        built.edges.map(edge => ({...edge, feedback: edge.data?.feedback}))), [built]);
    const canLayout = !listView && visible && view === 'graph' && !!built.nodes.length;
    const scope = useMemo(() => ({}), [canLayout, layoutKey, signature, editingDraft, runtimeLayout]);
    const scopeRef = useRef<object | undefined>(undefined);
    useLayoutEffect(() => {
        scopeRef.current = scope;
        return () => {scopeRef.current = undefined;};
    }, [scope]);
    const [layout, setLayout] = useState<{signature: string; result?: LayoutResult}>();
    useEffect(() => {
        if (!canLayout) return;
        let current = true;
        void settleCurrentLayout(requestExecutionLayout(signature), () => current, result => {
            setLayout({signature, result});
        }, () => {
            setLayout(previous => previous?.signature === signature && previous.result ? previous : {signature});
        });
        return () => {current = false;};
    }, [canLayout, signature, layoutKey]);
    const automatic = layout?.signature === signature ? layout.result : undefined;
    const graphPositions = editingDraft ? editingDraft.positions : activeRound === 1 ? snapshot?.graph.positions : undefined;
    const draftBaseNodes = useMemo(() => built.nodes.map(node => ({...node,
        position: effectivePosition(node.id, node.position, graphPositions, automatic?.positions),
    })), [built.nodes, graphPositions, automatic]);
    const nodes = useMemo(() => draftBaseNodes.map(node => ({
        ...node, position: effectivePosition(node.id, node.position, editingDraft ? undefined : runtimeLayout),
        selected: node.id === selected,
    })), [draftBaseNodes, runtimeLayout, editingDraft, selected]);
    const waitingForLayout = canLayout && layout?.signature !== signature &&
        !built.nodes.some(node => Object.hasOwn(graphPositions ?? {}, node.id) || (!editingDraft && Object.hasOwn(runtimeLayout ?? {}, node.id)));
    const geometry = JSON.stringify({nodes: nodes.map(({id, position}) => ({id, position, width: cardWidth, height: cardHeight})),
        edges: built.edges.map(({id, source, target, data}) => ({id, source, target, feedback: data?.feedback}))});
    const routes = useMemo(() => {
        const placed: {nodes: PlacedNode[]; edges: LayoutEdge[]} = JSON.parse(geometry);
        return routePlacedEdges(placed.nodes, placed.edges, automatic);
    }, [geometry, automatic]);
    const edges = useMemo(() => built.edges.map(raw => {
        const edge = {...raw, data: raw.data && {...raw.data, route: routes[raw.id]}};
        const linkSelected = edge.id === selectedLink;
        if (!linkSelected && edge.source !== selected && edge.target !== selected) return edge;
        const color = edge.data?.feedback ? '#b26a17' : '#0f766e';
        return {...edge, selected: linkSelected, zIndex: 1, style: {...edge.style, stroke: color, strokeWidth: linkSelected ? 3.5 : 2.8},
            markerEnd: {type: MarkerType.ArrowClosed, width: 14, height: 14, color}};
    }), [routes, built.edges, selected, selectedLink]);

    const [arranging, setArranging] = useState<object>();
    const [fitRequested, setFitRequested] = useState<{key?: string}>();
    useEffect(() => {
        if (!fitRequested) return;
        if (fitRequested.key !== layoutKey || !canLayout) {setFitRequested(undefined); return;}
        const frame = requestAnimationFrame(() => {
            setFitRequested(undefined);
            void flow.current?.fitView(fitOptions);
        });
        return () => cancelAnimationFrame(frame);
    }, [fitRequested, layoutKey, canLayout]);

    function inspectNode(id: string) {
        selectNode(id);
        requestAnimationFrame(() => {
            if (!detail.current) return;
            detail.current.scrollTop = 0;
            if (narrow) {
                detail.current.focus({preventScroll: true});
                detail.current.scrollIntoView({block: 'start'});
            }
        });
    }

    function selectNode(id?: string) {
        setSelected(id || undefined);
        setSelectedLink(undefined);
    }

    function updateDraft(change: (draft: RuntimeDraft) => RuntimeDraft) {
        if (!baseline || operation.current) return;
        setDraft(previous => {
            if (previous) return change(previous);
            const positions = activeRound === 1 ? Object.fromEntries(draftBaseNodes.map(node => [node.id, node.position])) : {};
            return change({...baseline, baseline: baseline.diagram, positions: {...baseline.positions, ...positions}});
        });
        setNotice(undefined);
    }

    function editDiagram(change: (current: Diagram) => Diagram) {
        updateDraft(current => ({...current, diagram: change(current.diagram), dirty: true}));
    }

    function addNode() {
        const id = 'task_' + crypto.randomUUID().replaceAll('-', '');
        const bounds = canvas.current?.querySelector('.react-flow')?.getBoundingClientRect();
        const center = bounds && editable ? flow.current?.screenToFlowPosition({
            x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2,
        }) : undefined;
        const position = center ? {x: center.x - cardWidth / 2, y: center.y - cardHeight / 2} : undefined;
        if (position) {
            while (draftBaseNodes.some(node => Math.abs(node.position.x - position.x) < cardWidth + 16 &&
                Math.abs(node.position.y - position.y) < cardHeight + 16)) position.x += columnWidth;
        }
        updateDraft(current => ({...current, dirty: true, diagram: addExecutor(current.diagram, id),
            positions: position ? {...current.positions, [id]: position} : current.positions}));
        setRound(1);
        selectNode(id);
        if (position && flow.current) void flow.current.setCenter(position.x + cardWidth / 2, position.y + cardHeight / 2,
            {zoom: flow.current.getZoom()});
    }

    const canRemoveNode = !!diagram?.nodes.some(node => node.id === selected && node.kind === 'executor') &&
        !!diagram?.nodes.some(node => node.id !== selected && node.kind === 'executor');
    const removableLink = diagram?.edges.find(edge => edge.from + '>' + edge.to === selectedLink);

    function removeNode() {
        if (!selected || !canRemoveNode) return;
        updateDraft(current => {
            const positions = {...current.positions};
            delete positions[selected];
            return {...current, positions, dirty: true, diagram: removeExecutor(current.diagram, selected)};
        });
        selectNode();
    }

    function connect(from: string | null, to: string | null) {
        if (!diagram || !from || !to) return;
        const error = validateConnection(diagram, from, to);
        if (error) return setNotice({text: error, error: true});
        editDiagram(current => ({...current, edges: [...current.edges, executionLink(from, to)]}));
    }

    function removeLink(edge: Link) {
        editDiagram(current => ({...current, edges: current.edges.filter(item => item.from !== edge.from || item.to !== edge.to)}));
        setSelectedLink(undefined);
    }

    const onNodesChange: OnNodesChange<Card> = changes => {
        const focused = changes.find(change => change.type === 'select' && change.selected);
        if (focused?.type === 'select') selectNode(focused.id);
        const moved = changes.flatMap(change => change.type === 'position' && change.position && !change.dragging
            ? [[change.id, change.position] as const] : []);
        if (!moved.length) return;
        if (editingDraft) {
            updateDraft(current => ({...current, dirty: true, positions: {...current.positions, ...Object.fromEntries(moved)}}));
            return;
        }
        saveRuntimePositions(Object.fromEntries(moved));
    };

    function saveRuntimePositions(positions: Positions) {
        if (!layoutKey) return;
        const next = saveRuntimeLayout(layoutKey, positions, runtimeLayout);
        setSessionLayouts(previous => new Map(previous).set(layoutKey, next));
    }

    async function arrange() {
        if (!canLayout || arranging === scope || operation.current) return;
        setArranging(scope);
        setNotice(undefined);
        const dragAtRequest = dragRevision.current;
        try {
            const isCurrent = () => scopeRef.current === scope && !operation.current && dragRevision.current === dragAtRequest;
            await settleCurrentLayout(requestExecutionLayout(signature), isCurrent, result => {
                setLayout({signature, result});
                if (editingDraft) setDraft(arrangeDraftPositions(editingDraft, nodes, result.positions));
                else saveRuntimePositions(result.positions);
                setFitRequested({key: layoutKey});
            }, () => setNotice({text: '自动排布失败，原有坐标未更改。请重试。', error: true}));
        } finally {
            setArranging(current => current === scope ? undefined : current);
        }
    }

    async function perform(action: () => Promise<unknown>) {
        if (operation.current) return false;
        operation.current = true;
        setBusy(true);
        setNotice(undefined);
        try {
            await action();
            live.refresh();
            return true;
        } catch (error) {
            setNotice({text: error instanceof Error ? error.message : String(error), error: true});
            if (error instanceof ApiError && error.status === 409) live.refresh();
            return false;
        } finally {
            operation.current = false;
            setBusy(false);
        }
    }

    async function persist(current: RuntimeDraft) {
        if (current.version && !current.dirty) return current.version;
        if (!run || !snapshot || !baseline) throw new Error('执行图正在读取，请稍后再试。');
        validateDraft(current.diagram);
        if (!current.version && JSON.stringify(baseline.diagram) !== JSON.stringify(current.baseline)) {
            throw new Error('原执行图已更新，请回到运行画布查看后重新编辑。');
        }
        const origin = current.version ? {workspaceId: run.workspaceId, sourceVersion: current.version.graphVersion,
            sourceRevision: current.version.revision} : {sourceRunId: run.runId, sourceRevision: snapshot.graph.revision};
        const version = await api.save(origin, current.diagram, current.positions);
        setDraft({...fromVersion(version, current.specRef), baseline: current.baseline});
        setSavedVersion(version.graphVersion);
        if (storageKey) {
            try {
                sessionStorage.setItem(storageKey, JSON.stringify({graphVersion: version.graphVersion, specRef: current.specRef}));
            } catch { /* Storage is optional. */ }
        }
        return version;
    }

    function restoreDraft() {
        if (!saved || !baseline || !run || (draft?.dirty && !window.confirm('放弃未保存的修改并重新读取执行图？'))) return;
        void perform(async () => {
            const version = await api.workflow(run.workspaceId, saved, baseline.specRef);
            setDraft({...fromVersion({...version, graphVersion: saved}, baseline.specRef), baseline: baseline.diagram});
            setRound(1);
            selectNode();
            setNotice({text: '已读取保存的执行图。'});
        });
    }

    function startDraft(current: RuntimeDraft) {
        if (!run) return;
        void perform(async () => {
            const workspace = await api.workspace(run.workspaceId);
            if (!workspace.gitReady || workspace.unavailable) throw new Error('启动执行需要可用的 Git 工作树根目录。');
            const version = await persist(current);
            const result = await api.start(run.workspaceId, 'execution', {specRef: current.specRef}, version.graphVersion, version.revision);
            onStarted(result.runId);
        });
    }

    if (!visible) return null;
    if (!runId) {
        return <div className="exec-empty">
            <Icon name="stars" size={18}/>
            <div>
                <h2>{view === 'delivery' ? '还没有交付' : '还没有开始执行'}</h2>
                <p>设计规格确认后才会创建执行运行；执行时会逐项检查工作区，遇到写操作会请求你批准。</p>
                <button type="button" className="tasks-ghost" onClick={onBackToRequirements}>回到需求与讨论</button>
            </div>
        </div>;
    }

    const approvals = (live.snapshot?.questions ?? []).filter(question => question.kind === 'tool_approval');
    const selectedNode = built.nodes.find(node => node.id === selected);

    return <section className="exec" aria-label="执行与交付">
        <header className="exec-head">
            <div className="exec-head-right">
                {approvals.length > 0 && <span className="exec-wait">{approvals.length} 项等你批准</span>}
                {view === 'graph' && run && run.round > 1 && <label className="exec-round-pick">轮次
                    <select value={activeRound} disabled={busy} aria-label="选择执行轮次"
                        onChange={event => {selectNode(); setRound(Number(event.target.value));}}>
                        {Array.from({length: run.round}, (_, index) => run.round - index).map(value =>
                            <option key={value} value={value}>第 {value} 轮{value === run.round ? '（当前）' : ''}</option>)}
                    </select>
                </label>}
                {view === 'graph' && snapshot && <span className="exec-status">{executionRoundTasks(snapshot, activeRound).length} 个任务节点</span>}
                <span className="exec-status">{run ? `${phases[run.phase] ?? run.phase} · 第 ${run.round} 轮 · ${statuses[run.status]}` : '正在读取运行…'}</span>
            </div>
            <button className="tasks-ghost" onClick={live.refresh}>刷新</button>
        </header>

        {notice && <p className={`tasks-notice${notice.error ? ' tasks-notice-error' : ''}`} role="status">{notice.text}</p>}
        {live.error && <p className="tasks-notice tasks-notice-error" role="alert">运行状态读取失败：{live.error}</p>}
        {run?.error && <p className="tasks-notice tasks-notice-error" role="status">{run.error}</p>}
        <ExecutionQuestions key={runId} snapshot={snapshot} busy={busy} perform={perform}/>

        {view === 'graph' ? <div className="exec-body">
            <div ref={canvas} className="exec-canvas">
                <div className="exec-canvas-toolbar" role="group" aria-label="执行视图">
                    {!editingDraft && <div className="disc-stage-switch">
                        <button className={`disc-stage-tab${listView ? '' : ' is-active'}`} aria-pressed={!listView} onClick={() => setPreferList(false)}>画布</button>
                        <button className={`disc-stage-tab${listView ? ' is-active' : ''}`} aria-pressed={listView} onClick={() => setPreferList(true)}>列表</button>
                    </div>}
                    {!editingDraft && run && active(run) && <div className={`exec-auto-approval${autoApprove ? ' is-enabled' : ''}`}>
                        <button type="button" className="exec-auto-approval-toggle" aria-pressed={autoApprove}
                            onClick={() => {
                                const enabled = !autoApprove;
                                setAutoApprove(enabled);
                                autoApprovalRun.current = runId;
                                if (runId) {
                                    try { sessionStorage.setItem(`weave-auto-approve/${runId}`, String(enabled)); }
                                    catch { /* Storage is optional. */ }
                                }
                            }}>
                            <Icon name={autoApprove ? 'toggle-on' : 'toggle-off'} size={25}/>
                            <span>{autoApprove ? '自动审批：开' : '自动审批：关'}</span>
                        </button>
                        <p>开启后自动批准本次运行的所有工具请求</p>
                    </div>}
                    {!listView && !!built.nodes.length && !waitingForLayout && <div className="exec-fit-panel">
                        <button type="button" className="tasks-ghost" disabled={busy || arranging === scope}
                            onClick={() => void arrange()}>{arranging === scope ? '排布中…' : '自动排布'}</button>
                        <button type="button" className="tasks-ghost" onClick={() => {
                            const target = nodes.find(node => node.id === selected) ?? nodes.find(node => node.data.state === 'active') ?? nodes[0];
                            if (target) void flow.current?.setCenter(target.position.x + cardWidth / 2, target.position.y + cardHeight / 2, {zoom: 1});
                        }}>100%</button>
                        <button type="button" className="tasks-ghost"
                            onClick={() => void flow.current?.fitView(fitOptions)}>适应全图</button>
                    </div>}
                    {baseline && !editingDraft && <button type="button" className="tasks-ghost edit-entry" disabled={busy} onClick={() => {
                        selectNode();
                        setRound(1);
                        if (!draft) updateDraft(current => current);
                    }}>{draft ? '返回草稿' : activeRound === 1 ? '编辑执行图' : '编辑首轮执行图'}</button>}
                    {editingDraft && <>
                        <button type="button" className="tasks-ghost" disabled={busy} onClick={addNode}>新增执行节点</button>
                        <button type="button" className="tasks-ghost" disabled={busy || !canRemoveNode} onClick={removeNode}>删除节点</button>
                        <button type="button" className="tasks-ghost" disabled={busy || !removableLink}
                            onClick={() => removableLink && removeLink(removableLink)}>删除连线</button>

                        <span className="exec-draft-status">{editingDraft.dirty ? '执行图草稿 · 未保存' : '执行图草稿'}</span>
                        <button type="button" className="tasks-ghost" disabled={busy} onClick={() => {
                            if (draft?.dirty && !window.confirm('放弃未保存的修改并查看运行记录？')) return;
                            setDraft(undefined);
                            selectNode();
                            setNotice(undefined);
                        }}>查看运行记录</button>
                    </>}
                </div>
                {listView ? <div className="execution-list" aria-label="本轮节点">
                    {!built.nodes.length && <p>{live.error ? '读取失败，请刷新。' : '暂无节点'}</p>}
                    {built.nodes.map(({id, data}) => <button type="button" key={id} aria-pressed={selected === id}
                        onClick={() => inspectNode(id)} data-tone={stateTone(data.state)}>
                        <span>{data.idLabel}</span><strong>{data.title}</strong>
                        <span className="exec-detail-state"><Icon name="circle-fill" size={7}/>{stateLabels[data.state] ?? data.state}</span>
                    </button>)}
                </div> : <div className="exec-flow-surface">
                    {built.nodes.length > 0 && !waitingForLayout ? <ReactFlow<Card, ExecutionLink>
                        key={`${layoutKey}/${built.nodes.length === 1 ? 'planning' : 'planned'}`}
                        defaultNodes={nodes}
                        edges={edges}
                        nodeTypes={nodeTypes}
                        edgeTypes={edgeTypes}
                        fitView fitViewOptions={fitOptions}
                        minZoom={0.1} maxZoom={1.8}
                        nodesConnectable={editable && !busy}
                        nodesDraggable={!busy}
                        edgesFocusable={editable}
                        multiSelectionKeyCode={null}
                        selectionKeyCode={null}
                        deleteKeyCode={null}
                        onNodesChange={onNodesChange}
                        onNodeDragStart={() => {dragRevision.current++;}}
                        onInit={instance => {flow.current = instance;}}
                        onConnect={({source, target}) => connect(source, target)}
                        onEdgeClick={(_, edge) => {
                            if (edge.selectable) {setSelected(undefined); setSelectedLink(edge.id);}
                        }}
                        onEdgesChange={changes => {
                            const focused = changes.find(change => change.type === 'select' && change.selected);
                            if (focused?.type === 'select') {setSelected(undefined); setSelectedLink(focused.id);}
                        }}
                        onNodeClick={(_, node) => inspectNode(node.id)}
                        onPaneClick={() => selectNode()}
                    >
                        <CanvasNodes nodes={nodes}/>
                        <Background gap={22} size={1.2} color="#dfe8e5"/>
                        <CanvasControls/>
                    </ReactFlow> : <div className="exec-canvas-empty">
                        <Icon name="stars" size={18}/>
                        <p>{waitingForLayout ? '正在排布执行图…' : live.error ? '请刷新后重试。' : run && !active(run)
                            ? '本次运行没有可显示的节点。' : '正在读取执行画布…'}</p>
                    </div>}
                    {built.nodes.length > 0 && !editingDraft && <div className="exec-legend">
                        <span data-tone="active"><Icon name="circle-fill" size={7}/>处理中</span>
                        <span data-tone="done"><Icon name="circle-fill" size={7}/>已完成</span>
                        <span data-tone="pending"><Icon name="circle-fill" size={7}/>等待</span>
                        <span data-tone="failed"><Icon name="circle-fill" size={7}/>未通过</span>
                    </div>}
                </div>}
                <PanelResize panel={detail} side="left" label="调整节点说明宽度" className="exec-detail-resize"
                    minWidth={detailMinWidth} maxWidth={detailMaxWidth} widthProperty="--exec-detail-width" controls="exec-detail"/>
            </div>

            <aside ref={detail} tabIndex={-1} id="exec-detail" className="exec-detail" aria-label="节点说明">
                {selectedNode ? <>
                    <header>
                        <span className="exec-card-id">{selectedNode.data.idLabel}</span>
                        <span className="exec-card-kind">{kindLabels[selectedNode.data.kind] ?? selectedNode.data.kind}</span>
                        <button type="button" className="tasks-ghost" aria-label="关闭节点说明" onClick={() => {
                            selectNode();
                            if (narrow) canvas.current?.scrollIntoView({block: 'start'});
                        }}><Icon name="x-lg" size={13}/></button>
                    </header>
                    <h3>{selectedNode.data.title}</h3>
                    {!editingDraft && selectedNode.data.kind === 'review' && <ReviewReport review={live.reviews[activeRound]}/>}
                    <p className="exec-detail-state" data-tone={stateTone(selectedNode.data.state)}><Icon name="circle-fill" size={7}/>{stateLabels[selectedNode.data.state] ?? selectedNode.data.state}</p>
                    {!editingDraft && selectedNode.data.kind !== 'review' && <ExecutionNodeResult graph={snapshot?.graph} round={activeRound}
                        kind={selectedNode.data.kind} nodeId={selectedNode.id}/>}
                    <details className="node-definition" key={selectedNode.id} open={!!editingDraft || undefined}>
                        <summary>任务说明与依赖</summary>
                        <dl>
                            <div><dt>说明</dt><dd>{selectedNode.data.detail ?? '—'}</dd></div>
                            {!editingDraft && <div><dt>轮次</dt><dd>第 {selectedNode.data.round ?? run?.round} 轮</dd></div>}
                            <div><dt>依赖</dt><dd>{dependencyText(selectedNode.id, built.edges, built.nodes)}</dd></div>
                        </dl>
                    </details>
                    {diagram && <WorkflowNodeFields diagram={diagram} selection={selected} disabled={busy}
                        onSelect={id => {
                            if (id && !nodes.some(node => node.id === id)) updateDraft(current => current);
                            selectNode(id);
                        }} onChange={editDiagram} onConnect={connect} onRemove={removeLink}/>}
                </> : editingDraft ? <>
                    <h3>执行图草稿</h3>
                    <p className="exec-detail-hint">选择画布节点编辑内容和依赖。</p>
                </> : <>
                    <header><span className="exec-card-kind">运行</span></header>
                    <h3>执行概览</h3>
                    <p className="exec-detail-state" data-tone={stateTone(run ? active(run) ? 'active' : run.status === 'completed' ? 'done' : 'stopped' : 'pending')}>
                        <Icon name="circle-fill" size={7}/>{run ? run.phase === 'delivered' && run.status === 'completed' ? '已交付' : statuses[run.status] : '读取中'}
                    </p>
                    <dl>
                        <div><dt>阶段</dt><dd>{run ? phases[run.phase] ?? run.phase : '—'}</dd></div>
                        <div><dt>轮次</dt><dd>第 {run?.round ?? '—'} 轮</dd></div>
                        <div><dt>工作区</dt><dd>{workspacePath ?? '—'}</dd></div>
                    </dl>
                    <details className="node-definition"><summary>运行标识</summary><code>{runId}</code></details>
                    <p className="exec-detail-hint">{editable ? '选择画布节点编辑内容和依赖。' : '选择节点查看执行结果、依赖和报告。'}</p>
                </>}

                {!editingDraft && run && <NodeReport key={`${runId}:${selected ?? 'all'}:${activeRound}`} runId={runId}
                    agentId={selectedNode ? live.snapshot?.graph.nodes.find(node => node.id === selectedNode.id)?.agentId ?? selectedNode.id : undefined}
                    round={activeRound}/>}
                {(editingDraft || saved) && <div className="exec-draft-actions">
                    {saved && <button type="button" className="tasks-ghost" disabled={busy} onClick={restoreDraft}>读取已保存执行图</button>}
                    {editingDraft && <>
                        <button type="button" className="tasks-ghost" disabled={busy} onClick={() => void perform(async () => {
                            await persist(editingDraft);
                            setNotice({text: '执行图已保存。'});
                        })}>保存执行图</button>
                        <button type="button" className="tasks-primary" disabled={busy}
                            onClick={() => startDraft(editingDraft)}>启动新运行</button>
                        <p className="exec-detail-hint">此草稿用于下一次运行。</p>
                    </>}
                </div>}

                {approvals.map(question => <ApprovalCard key={question.id} q={question} busy={busy}
                    onDecision={(target, allow) => void perform(() => api.answer(target, {allow}))}/>)}

            {run && (active(run) || run.canResume) && <footer className="exec-detail-foot">
                    {run && active(run) && <button type="button" className="tasks-ghost" disabled={busy}
                        onClick={() => { if (window.confirm('取消会停止后续调度，已合入的文件保留。确认取消？')) void perform(() => api.cancel(runId)); }}>取消运行</button>}
                    <ExecutionResumeButton run={run} busy={busy} perform={perform}/>
            </footer>}
            </aside>
        </div> : <DeliveryResult snapshot={live.snapshot} workspacePath={workspacePath} onBackToGraph={onBackToGraph}/>}
    </section>;
}

function dependencyText(id: string, edges: Edge[], nodes: Card[]) {
    const label = (nodeId: string) => nodes.find(node => node.id === nodeId)?.data.idLabel ?? nodeId;
    const from = edges.filter(edge => edge.target === id && edge.sourceHandle !== 'feedback').map(edge => label(edge.source));
    return from.length ? from.join('、') : '无';
}

function DeliveryResult({snapshot, workspacePath, onBackToGraph}: {
    snapshot?: Snapshot;
    workspacePath?: string;
    onBackToGraph: () => void;
}) {
    const run: Run | undefined = snapshot?.run;
    const [copyStatus, setCopyStatus] = useState('');
    if (!run) return <div className="exec-empty" role="status">正在读取交付信息…</div>;
    const delivered = run.status === 'completed' && run.phase === 'delivered';
    if (!delivered) {
        return <div className="exec-delivery">
            <section className="exec-delivery-pending">
                <Icon name="stars" size={18}/>
                <div>
                    <h2>还没有交付</h2>
                    <p>当前停在「{phases[run.phase] ?? run.phase}」，完成后这里会显示验证结果和交付摘要。</p>
                    <button type="button" className="tasks-ghost" onClick={onBackToGraph}>回到执行画布</button>
                </div>
            </section>
        </div>;
    }
    const review = run.review;
    return <div className="exec-delivery">
        <section className="exec-delivery-head">
            <span className="exec-delivery-icon"><Icon name="check-lg" size={19}/></span>
            <div>
                <h2>已交付</h2>
                <p>{run.round} 轮执行完成{review?.verdict === 'passed' ? '，独立审查通过' : '，请核对下方审查记录'}{typeof review?.reviewedCommit === 'string' && review.reviewedCommit ? `，审查提交 ${review.reviewedCommit.slice(0, 8)}` : ''}。</p>
            </div>
            {typeof review?.reviewedCommit === 'string' && review.reviewedCommit && <button className="tasks-ghost" type="button" onClick={async () => {
                try {
                    await navigator.clipboard.writeText(review.reviewedCommit);
                    setCopyStatus('已复制');
                } catch {
                    setCopyStatus('请从审查记录手动复制');
                }
            }}><Icon name="copy" size={13}/>{copyStatus || '复制受审提交'}</button>}
        </section>
        <div className="exec-delivery-grid">
            <section>
                <h3>验证结果</h3>
                <dl>
                    <div><dt>独立审查</dt><dd>{review?.verdict === 'passed' ? '通过' : review?.verdict === 'failed' ? '未通过' : '未确认'}</dd></div>
                    <div><dt>验收项</dt><dd>{review?.items?.length ?? '未记录'}</dd></div>
                    <div><dt>测试命令</dt><dd>{review?.evidence?.length ?? '未记录'}</dd></div>
                    <div><dt>阻塞问题</dt><dd>{review?.issues?.length ?? '未记录'}</dd></div>
                </dl>
            </section>
            <section>
                <h3>交付信息</h3>
                <dl>
                    <div><dt>规格</dt><dd>{run.specRef ? `V${run.specRef.version}` : '—'}</dd></div>
                    <div><dt>合入提交</dt><dd>{run.mergedCommit ? <details><summary>{run.mergedCommit.slice(0, 8)}…</summary><code>{run.mergedCommit}</code></details> : '—'}</dd></div>
                    <div><dt>工作区</dt><dd>{workspacePath ?? '—'}</dd></div>
                    <div><dt>运行标识</dt><dd><details><summary>{run.runId.slice(0, 8)}…</summary><code>{run.runId}</code></details></dd></div>
                </dl>
            </section>
        </div>
        <section className="delivery-review"><h3>审查记录</h3><ReviewReport review={review}/></section>
    </div>;
}
