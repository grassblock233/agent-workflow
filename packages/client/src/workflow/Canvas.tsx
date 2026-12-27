import { CanvasControls, canvasDots, canvasDefaults, DisconnectButton } from './CanvasActions';
import { canvasFit, useCanvasGeometry } from './useCanvasGeometry';
import { useLayoutEffect, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { overviewScene, OverviewNode, OverviewLines, type OverviewView } from './WorkflowOverview';
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BaseEdge,
  EdgeLabelRenderer,
  type EdgeProps,
  type FinalConnectionState,
  SelectionMode,
  MarkerType,
  useNodesInitialized,
  getBezierPath,
  useReactFlow,
  type XYPosition,
  type Connection,
} from '@xyflow/react';
import type { Graph, Edge, Workflow, PublicFrame, MemoryPoolView } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import type { TeamGraphEdge } from '../run/teamLogic';
import PanelResize from '../layout/PanelResize';
import { memoryConfig, type MemoryConfig } from '@weave/workflow/graph';
import { binaryNode, canvasEdge, from, to, checkEdge, ports, place, nodeKind, nodeTitle, memoryConnection, memoryHandle } from './graph';
import { resolveCallTarget, resolveProjectModuleTarget } from './moduleLogic';
import MemoryDialog from './MemoryDialog';
function memoryDisplayConfig(config: Parameters<typeof memoryConfig>[0]) {
  try {
    return memoryConfig(config);
  } catch {
    return undefined;
  }
}
export { layerLayout } from './graph';
import { PortCard, portColor, type Card } from './PortCard';
import { useCanvasMemory, type CanvasMemory } from './viewport';
import type { NodeOverlay } from './nodeStatus';
export type { CanvasMemory } from './viewport';
const nodeTypes = { card: PortCard, overview: OverviewNode };
function LabeledEdge({
  id,
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
}: EdgeProps) {
  const [path, centerX, centerY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });
  const label = data?.label as string | undefined;
  return (
    <>
      <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} />
      {label && (
        <EdgeLabelRenderer>
          <div
            className="flow-edge-label"
            style={{ transform: `translate(-50%, -50%) translate(${centerX}px, ${centerY}px)` }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
/**
 * Resolve offsets against React Flow's measured handles. Keep the arrow on the shifted endpoint.
 */
export function teamEdgePath(
  x: number, y: number, u: number, v: number,
  route: Pick<TeamGraphEdge['team'], 'side' | 'lane' | 'startGap' | 'endGap'> = {},
) {
  if (route.side && route.lane !== undefined) {
    const lane = x + route.lane;
    const bend = lane + (route.side === 'left' ? 10 : -10);
    return `M ${x} ${y} H ${bend} Q ${lane} ${y} ${lane} ${y - 10} V ${v + 10} Q ${lane} ${v} ${bend} ${v} H ${u}`;
  }
  if (route.lane !== undefined) {
    const lane = x + route.lane;
    const dx = Math.sign(route.lane) * 10;
    const dy = Math.sign(v - y) * 10;
    const start = y + 24 + (route.startGap ?? 0), end = v - 20 - (route.endGap ?? 0);
    return [
      `M ${x} ${y} V ${start - 10} Q ${x} ${start} ${x + dx} ${start}`,
      `H ${lane - dx} Q ${lane} ${start} ${lane} ${start + dy}`,
      `V ${end - dy} Q ${lane} ${end} ${lane - dx} ${end}`,
      `H ${u + dx} Q ${u} ${end} ${u} ${end + 10} V ${v}`,
    ].join(' ');
  }
  if (x === u) return `M ${x} ${y} V ${v}`;
  const mid = (y + v) / 2;
  return `M ${x} ${y} C ${x} ${mid}, ${u} ${mid}, ${u} ${v}`;
}
function TeamEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  style,
  data,
}: EdgeProps) {
  const route = data as TeamGraphEdge['team'];
  const direction = route.side === 'left' ? -1 : route.side === 'right' ? 1 : 0;
  const out = route.out ?? 0, into = route.into ?? 0;
  const x = sourceX + (direction ? 0 : out), y = sourceY + (direction ? out : 0);
  const u = targetX + (direction ? 0 : into), v = targetY + (direction ? into : 0);
  const path = teamEdgePath(x, y, u + direction * 10, v - (direction ? 0 : 10), {
    ...route,
    lane: route.lane === undefined ? undefined : route.lane - (x - sourceX),
  });
  return (
    <>
      <BaseEdge id={id} path={path} style={style} interactionWidth={18} />
      <polygon
        transform={`translate(${u} ${v}) rotate(${direction * 90})`}
        points="0,0 -6,-12 6,-12"
        fill={style?.stroke}
        pointerEvents="none"
      />
    </>
  );
}
const edgeTypes = { labeled: LabeledEdge, team: TeamEdge };
export type CanvasProps = {
  retryAction?: (node: string) => { reason?: string; execute?: () => void };
  overview?: OverviewView;
  viewKey?: string;
  graph: Graph;
  types: NodeCatalog;
  layout?: Workflow['layout'];
  fitPaddingX?: number;
  frame?: PublicFrame;
  portLabels?: PublicFrame['portLabels'];
  selected?: string;
  selection?: string[];
  edge?: number;
  onEdge?: (index: number) => void;
  onSelection?: (ids: string[]) => void;
  onSearch?: (position: XYPosition) => void;
  onEnter?: (id: string) => void;
  memory?: Map<string, CanvasMemory>;
  layer?: string;
  onSelect: (id?: string) => void;
  onMove?: (positions: NonNullable<Workflow['layout']>) => void;
  onLink?: (e: Edge) => void;
  onParameter?: (source: [string,string], target: [string,string]) => void;
  onReconnect?: (index: number, connection: Connection) => void;
  onAdd?: (i: number, pos: { x: number; y: number }) => void;
  onError?: (message: string) => void;
  onNodeAction?: (action: 'duplicate' | 'remove', id: string) => void;
  onDisconnect?: (index: number) => void;
  memoryPools?: readonly MemoryPoolView[];
  onMemoryChange?: (id: string, value: MemoryConfig) => void;
  /** Explicit edit lock: pan/zoom/select/enter stay available while all mutations are disabled. */
  readOnly?: boolean;
  dependenciesOnly?: boolean;
  /** Execution status overlay keyed by node id (current frame, or previous round projected on draft). */
  statusByNode?: Map<string, NodeOverlay>;
  visible?: boolean;
  children?: ReactNode;
};
function View(props: CanvasProps) {
  const { types, graph: g, layout, frame, selected, onSelect, onMove, onLink, onAdd } = props;
  const readOnly = props.readOnly === true;
  const fit = useMemo(() => props.fitPaddingX ? {
    ...canvasFit,
    padding: { x: Math.max(canvasFit.padding, props.fitPaddingX), y: canvasFit.padding },
  } : canvasFit, [props.fitPaddingX]);
  const { memory, remember } = useCanvasMemory(undefined, props.memory, props.layer);
  const overview=props.overview;
  const { sizes, readChanges } = useCanvasGeometry();
  const [local, setLocal] = useState(memory.positions ?? {});
  const reconnecting = useRef(false);
  function move(positions: Record<string, XYPosition>) {
    if (readOnly || frame) return;
    setLocal({});
    onMove?.(positions);
  }
  const [source, connecting] = useState<[string, string]>();
  const [runtimeEdge, setEdge] = useState<number>();
  const [edgeAnchor, setEdgeAnchor] = useState<XYPosition>();
  const [openPool, setOpenPool] = useState<{ id: string; layer?: string }>();
  const layer = frame?.id ?? props.layer;
  const selectedPool = props.visible !== false && openPool?.layer === layer
    ? g.nodes.find((node) => node.type === 'memory' && node.id === openPool?.id)
    : undefined;
  const selectedPoolConfig = selectedPool && memoryDisplayConfig(selectedPool.config);
  const pools = new Map(props.memoryPools?.filter(({ frameId }) => frameId === frame?.id).map((pool) => [pool.nodeId, pool]));
  function openMemory(id: string) {
    setOpenPool({ id, layer });
  }
  useEffect(() => {
    if (openPool && !selectedPool) setOpenPool(undefined);
  }, [openPool, selectedPool]);
  // Run frames accept a controlled edge selection from the run inspector; editing uses local state.
  const edge = frame ? (props.edge !== undefined ? props.edge : runtimeEdge) : props.edge;
  const panel = useRef<HTMLElement>(null);
  const board = useRef<HTMLDivElement>(null);
  // Hidden tabs stay mounted and share the document's SVG pattern IDs.
  const backgroundId = useId();
  const [backdrop, setBackdrop] = useState<Element | null>(null);
  useLayoutEffect(() => {
    setBackdrop(props.visible === false ? null : board.current?.closest('.studio-canvas-area') ?? null);
  }, [props.visible]);
  const flow = useReactFlow();
  const [menu, setMenu] = useState<{ id: string; x: number; y: number }>();
  const retry = menu && props.retryAction?.(menu.id);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(undefined);
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', escape);
    };
  }, [menu]);
  const surface = useRef<HTMLDivElement>(null);
  const manual = useRef(!!memory.viewport);
  const viewKey = props.viewKey ?? '';
  const previousView = useRef(viewKey);
  const viewports = useRef(new Map<string, ReturnType<typeof flow.getViewport>>());
  useLayoutEffect(() => {
    const previous = previousView.current;
    if (props.visible === false || previous === viewKey) return;
    const viewport = flow.getViewport();
    viewports.current.set(previous, viewport);
    previousView.current = viewKey;
    manual.current = true;
    const saved = viewports.current.get(viewKey);
    if (saved) void flow.setViewport(saved);
    else if (viewKey && viewKey !== 'overview') {
      const raf = requestAnimationFrame(() => void flow.fitView(canvasFit));
      return () => cancelAnimationFrame(raf);
    }
    if (!viewKey) viewports.current.clear();
  }, [viewKey, flow, props.visible]);
  useEffect(() => {
    if (readOnly) {
      connecting(undefined);
      setLocal({});
    }
  }, [readOnly]);
  const markFit = () => {
    manual.current = readOnly;
  };
  const initialized = useNodesInitialized();
  const initialFit = useRef(!memory.viewport);
  const teamLayout = props.dependenciesOnly ? JSON.stringify([layout, props.fitPaddingX]) : '';
  const previousLayout = useRef(teamLayout);
  useEffect(() => {
    if (!initialized || props.visible === false) return;
    if (!initialFit.current && previousLayout.current === teamLayout) return;
    previousLayout.current = teamLayout;
    initialFit.current = false;
    if (!manual.current && !overview) void flow.fitView(fit);
  }, [initialized, props.visible, flow, overview, teamLayout, fit]);
  // Refit an initial view when its container settles, including the read-only team canvas whose
  // surrounding panels can change size during the first render. A manual pan/zoom disables this.
  const autoResize = useRef(false);
  autoResize.current = props.visible !== false;
  useEffect(() => {
    const el = surface.current;
    if (!el) return;
    let width = el.clientWidth,
      height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const changed = width !== el.clientWidth || height !== el.clientHeight;
      width = el.clientWidth;
      height = el.clientHeight;
      if (changed && width && height && autoResize.current && !manual.current && !overview)
        void flow.fitView(fit);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [flow, fit]);
  const positions = useMemo(() => place(g, types, false), [g, types]);
  const nodeSet = useMemo(() => g.nodes.map((n) => n.id).join('\u0000'), [g]);
  useEffect(() => {
    if (selected) setEdge(undefined);
  }, [selected]);
  const previousCount = useRef(g.nodes.length);
  useEffect(() => {
    const added = g.nodes.length > previousCount.current;
    previousCount.current = g.nodes.length;
    if (readOnly || !added || manual.current) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        if (manual.current) return;
        const el = surface.current;
        if (added && el) {
          const bounds = flow.getNodesBounds(flow.getNodes());
          const { x, y, zoom } = flow.getViewport();
          const left = x + bounds.x * zoom;
          const top = y + bounds.y * zoom;
          if (
            left >= 0 && top >= 0 &&
            left + bounds.width * zoom <= el.clientWidth &&
            top + bounds.height * zoom <= el.clientHeight
          ) return;
        }
        void flow.fitView(canvasFit);
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [nodeSet, g.nodes.length, readOnly, flow]);
  const picked = (id: string) => props.selection?.includes(id) ?? selected === id;
  const chosen = edge !== undefined ? g.edges[edge] : undefined;
  const nodes = g.nodes.map((n) => {
    const slot = frame?.slots.find((s) => s.node === n.id);
    const overlay = props.statusByNode?.get(n.id);
    const pool = n.type === 'memory' ? memoryDisplayConfig(n.config) : undefined;
    const callTarget =
      String(n.type) === 'call' ? resolveCallTarget(n.config, types.projectWorkflows) : undefined;
    const moduleTarget =
      n.type === 'module' ? resolveProjectModuleTarget(n.config, types.projectModules) : undefined;
    const callName = callTarget?.known
      ? `${callTarget.workflowName || callTarget.workflowId}${callTarget.missing ? '（不可用）' : ''}`
      : undefined;
    const moduleName = moduleTarget?.known
      ? `${moduleTarget.moduleName || moduleTarget.name || '模块'}${moduleTarget.missing ? '（不可用）' : ''}`
      : undefined;
    const child = n.config.kind === 'composite' ? n.config.graph as Graph : callTarget?.resource?.value.graph;
    const labels = (list: unknown) => Object.fromEntries(Array.isArray(list) ? list.map(p => [p.id, p.label]) : []);
    const runLabels = (frame?.portLabels ?? props.portLabels)?.[n.id];
    const data: Card = {
      dependenciesOnly: props.dependenciesOnly,
      labels: {
        inputs: runLabels?.inputs ?? labels(child ? child.nodes.find(v => v.type === 'start')?.config.outputs : n.config.inputs),
        outputs: binaryNode(n) ? { yes: '是', no: '否' } : runLabels?.outputs ??
          labels(child ? child.nodes.find(v => v.type === 'end')?.config.inputs : n.config.outputs),
      },
      memoryAllowed: !n.config.stage && (!n.config.mode || n.config.mode === 'normal'),
      id: n.id,
      label: moduleTarget?.known ? '工程模块' : nodeKind(n, types),
      name: moduleName ?? callName ?? pool?.name ?? nodeTitle(n, types),
      memoryConfig: pool,
      memoryView: pools.get(n.id),
      activeInput: chosen?.kind === 'data' && to(chosen) === n.id ? chosen.to[1] : undefined,
      activeOutput: chosen?.kind === 'data' && from(chosen) === n.id ? chosen.from[1] : undefined,
      kind: n.type,
      ...(overlay ? { overlay } : {}),
      shape: ports(n, types),
      compatible: source
        ? Object.keys(ports(n, types).inputs ?? {}).filter((port) => {
            try {
              checkEdge(g, { kind: 'data', from: source, to: [n.id, port] }, types);
              return true;
            } catch {
              return false;
            }
          })
        : undefined,
      selected: picked(n.id) || (!!chosen && [from(chosen), to(chosen)].includes(n.id)),
      disabled: n.config.disabled === true,
      multi: (props.selection?.length ?? 0) > 1,
      actions: !readOnly && !chosen && props.onNodeAction
        ? {
            duplicate: () => props.onNodeAction!('duplicate', n.id),
            remove: () => props.onNodeAction!('remove', n.id),
          }
        : undefined,
    };
    return {
      id: n.id,
      type: 'card',
      measured: sizes[n.id],
      selected: picked(n.id),
      data: { ...data, binary: binaryNode(n) },
      position: local?.[n.id] ?? layout?.[n.id] ?? positions[n.id],
      ariaLabel: data.name,
    };
  });
  const byId = new Map(nodes.map((n) => [n.id, n.data]));
  const scene=overview?overviewScene(overview,types,nodes):undefined;
  const edges = g.edges.map((e, i) => {
    const teamMeta = (e as Partial<TeamGraphEdge>).team;
    const entry = teamMeta?.kind === 'entry';
    const teamHandle = teamMeta?.side ? '$return-' + teamMeta.side : '$control';
    const origin = byId.get(from(e))!;
    const running =
      !teamMeta &&
      e.kind !== 'memory' &&
      (origin.overlay?.status === 'running' || byId.get(to(e))?.overlay?.status === 'running');
    const stroke =
      teamMeta
        ? edge === i
          ? 'var(--accent)'
          : 'var(--muted-2)'
        : e.kind === 'memory'
        ? 'var(--port-resource)'
        : edge === i || running
          ? 'var(--accent)'
          : e.kind === 'feedback'
            ? 'var(--amber)'
            : e.kind === 'data'
              ? portColor(origin.shape.outputs[e.from[1]])
              : 'var(--muted-2)';
    const { label, sourceHandle, targetHandle } = canvasEdge(e, origin.binary);
    return {
      id: String(i),
      reconnectable: !readOnly && !frame && !!props.onReconnect && e.kind !== 'feedback',
      source: from(e),
      target: to(e),
      type: teamMeta ? 'team' : 'labeled',
      animated: running && e.kind === 'control',
      data: teamMeta ?? { label },
      sourceHandle: teamMeta ? teamHandle : sourceHandle,
      targetHandle: teamMeta ? teamHandle : targetHandle,
      markerEnd: teamMeta ? undefined : { type: MarkerType.ArrowClosed, color: stroke },
      ariaLabel: teamMeta?.label,
      selectable: !entry,
      focusable: !entry,
      labelStyle: { fill: 'var(--ink-2)' },
      labelBgStyle: { fill: 'var(--surface)' },
      ...(teamMeta ? {} : { label }),
      className: teamMeta ? 'team-edge team-' + teamMeta.kind : e.kind === 'memory' ? 'memory-edge' : undefined,
      style: {
        strokeWidth: teamMeta ? (edge === i ? 2.8 : 1.8) : edge === i || running ? 3 : 1.7,
        stroke,
        strokeDasharray: teamMeta
          ? entry ? undefined : '7 5'
          : e.kind === 'memory'
            ? '2 5'
            : e.kind === 'control'
              ? '6 4'
              : undefined,
        strokeLinecap: e.kind === 'memory' ? ('round' as const) : undefined,
      },
    };
  });
  const connect = (c: Connection) => {
    if (readOnly) return;
    if (!c.sourceHandle || !c.targetHandle) return;
    try {
      const authorization = memoryConnection(c);
      if (authorization) return onLink?.(authorization);
    } catch (error) {
      return props.onError?.((error as Error).message);
    }
    if ((c.sourceHandle === '$control') !== (c.targetHandle === '$control'))
      return props.onError?.('数据与控制端口不能互连。');
    onLink?.(
      c.sourceHandle === '$control'
        ? { kind: 'control', from: c.source, to: c.target }
        : { kind: 'data', from: [c.source, c.sourceHandle], to: [c.target, c.targetHandle] },
    );
  };
  function connectEnd(event: MouseEvent | TouchEvent, state: FinalConnectionState) {
    connecting(undefined);
    const { fromNode, fromHandle, toNode } = state;
    const handle = fromHandle?.id;
    if (
      readOnly ||
      reconnecting.current ||
      frame ||
      !props.onParameter ||
      !fromNode ||
      toNode ||
      fromHandle?.type !== 'source' ||
      !handle ||
      handle === '$control' ||
      handle.startsWith(memoryHandle + ':')
    )
      return;
    const point = 'changedTouches' in event ? event.changedTouches[0] : event;
    if (!point) return;
    const row = document.elementFromPoint(point.clientX, point.clientY)?.closest<HTMLElement>('[data-tool-parameter]');
    if (!row) return;
    const sourceNode = g.nodes.find((n) => n.id === fromNode.id);
    if (sourceNode && ports(sourceNode, types).outputs[handle]?.replace(/\?$/, ''))
      props.onParameter([sourceNode.id, handle], [row.dataset.toolNode!, row.dataset.toolParameter!]);
  }
  return (
    <div className="board" ref={board}>
      {menu && createPortal(
        <div role="menu" aria-label="节点操作" onPointerDown={e => e.stopPropagation()}
          style={{ position: 'fixed', left: menu.x, top: menu.y, width: 240, padding: 10,
            zIndex: 9999, background: 'Canvas', color: 'CanvasText', borderRadius: 8, boxShadow: '0 4px 20px #0003' }}>
          <button type="button" role="menuitem" className="proj-btn" disabled={!retry?.execute}
            onClick={() => { setMenu(undefined); retry?.execute?.(); }}>从此节点重新执行</button>
          {!retry?.execute && <div style={{ marginTop: 6, fontSize: 13 }}>{retry?.reason ?? '请先打开失败的运行记录。'}</div>}
        </div>, document.body)}
      <section className="graph-area">
        <div
          className="flow"
          ref={surface}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Enter' || !(event.target instanceof HTMLElement)) return;
            const id = event.target.closest<HTMLElement>('.react-flow__node')?.dataset.id;
            if (!id || byId.get(id)?.kind !== 'memory') return;
            event.preventDefault();
            event.stopPropagation();
            openMemory(id);
          }}
          onDoubleClick={(e) => {
            if (!readOnly && (e.target as HTMLElement).classList.contains('react-flow__pane'))
              props.onSearch?.(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            if (readOnly) return;
            const index = e.dataTransfer.getData('application/weave');
            if (index && types.nodes[Number(index)])
              onAdd?.(Number(index), flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
          }}
        >
          <ReactFlow
            ariaLabelConfig={{
              'controls.ariaLabel': '画布控制',
              'controls.zoomIn.ariaLabel': '放大',
              'controls.zoomOut.ariaLabel': '缩小',
              'controls.fitView.ariaLabel': '适应全图',
              'node.a11yDescription.default': readOnly
                ? '按 Enter 或空格选择节点。'
                : '按 Enter 或空格选择节点，方向键移动节点。',
            }}
            nodes={scene?.nodes ?? nodes}
            edges={scene ? edges.filter((_,i)=>g.edges[i].kind!=='feedback') : edges}
            {...canvasDefaults}
            fitViewOptions={fit}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            fitView={!memory.viewport && !scene}
            defaultViewport={memory.viewport}
            // A pointer-down on a read-only node also starts a pan gesture. Only pin the
            // viewport once it actually moves, so a click still allows fitting beside the card.
            onMove={(event) => {
              if (event) manual.current = true;
            }}
            onMoveEnd={(_, viewport) => {
              // Only user-adjusted team views should pin a later layout to this viewport.
              if (!viewKey && (!props.dependenciesOnly || manual.current)) remember({ viewport });
            }}
            zoomOnDoubleClick={!readOnly && !props.onSearch}
            onPaneContextMenu={
              props.onSearch && !readOnly
                ? (e) => {
                    e.preventDefault();
                    props.onSearch?.(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
                  }
                : undefined
            }
            selectionMode={SelectionMode.Partial}
            multiSelectionKeyCode={readOnly ? null : frame ? null : ['Control', 'Meta']}
            selectionKeyCode={readOnly ? null : frame ? null : 'Shift'}
            nodesDraggable={!readOnly && !frame}
            nodesConnectable={!readOnly && !!onLink}
            onConnectStart={(_, p) => {
              if (readOnly) return;
              if (p.nodeId && p.handleType === 'source' && p.handleId && p.handleId !== '$control' && !p.handleId.startsWith(memoryHandle + ':'))
                connecting([p.nodeId, p.handleId]);
            }}
            onConnectEnd={connectEnd}
            onConnect={connect}
            edgesReconnectable={!readOnly && !frame && !!props.onReconnect}
            onReconnectStart={() => { reconnecting.current = true; }}
            onReconnectEnd={() => { reconnecting.current = false; }}
            onReconnect={props.onReconnect && !frame && !readOnly
              ? (edge, connection) => props.onReconnect?.(Number(edge.id), connection)
              : undefined}
            onNodeContextMenu={(event, n) => {
              event.preventDefault();
              setMenu({ id: n.id, x: Math.max(0, Math.min(event.clientX, window.innerWidth - 268)),
                y: Math.max(0, Math.min(event.clientY, window.innerHeight - 130)) });
            }}
            onNodeClick={(event, n) => {
              if(scene&&n.type==='overview')return;
              setEdge(undefined);
              if (frame || (!event.ctrlKey && !event.metaKey)) onSelect(n.id);
            }}
            onNodeDoubleClick={(_, n) => {
              if(scene&&n.type==='overview')return;
              if (n.data.kind === 'memory') {
                openMemory(n.id);
                return;
              }
              const origin = g.nodes.find((item) => item.id === n.id);
              const supervisor = origin?.type === 'agent' && origin.config?.mode === 'supervisor';
              const moduleEntry = ['module','subgraph','call'].includes(String(n.data.kind));
              if (moduleEntry || supervisor || frame?.slots.some(s=>s.node===n.id&&s.child) || overview?.root.items.some(i=>i.node.id===n.id&&i.child))
                props.onEnter?.(n.id);
            }}
            onEdgeClick={(event, e) => {
              if (!e.selectable) return;
              if (!readOnly && !frame) {
                setEdgeAnchor(event.clientX || event.clientY
                  ? flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
                  : undefined);
              }
              (props.onEdge ?? setEdge)(Number(e.id));
            }}
            onNodesChange={(changes) => {
              const ids = new Set(props.selection);
              let changed = false;
              const { positions, dragging } = readChanges(changes);
              for (const c of changes) {
                if (c.type === 'select') {
                  if (c.selected) ids.add(c.id);
                  else ids.delete(c.id);
                  changed = true;
                }
              }
              if (changed && !readOnly && props.onSelection) props.onSelection([...ids]);
              if (!readOnly && !frame && Object.keys(positions).length) {
                if (dragging) setLocal((old) => ({ ...old, ...positions }));
                else move(positions);
              }
            }}
            onPaneClick={() => {
              setEdge(undefined);
              if(props.overview)props.overview.change({selection:undefined,edge:undefined});
              else onSelect();
            }}
          >
            {scene && <OverviewLines lines={scene.lines}/>}
            {!readOnly && !frame && chosen && edge !== undefined && props.onDisconnect && (
              <DisconnectButton index={edge} anchor={edgeAnchor} disconnect={() => props.onDisconnect?.(edge)} />
            )}
            <Background id={backgroundId} {...canvasDots} />
            {/* Keep the side card gutters on the same viewport without resizing the interactive canvas. */}
            {backdrop && createPortal(<Background id={backgroundId + '-backdrop'} {...canvasDots} />, backdrop)}
            <CanvasControls fit={fit} onZoom={() => { manual.current = true; }} onFit={markFit} />
          </ReactFlow>
        </div>
      </section>
      {props.children && (
        <aside id="detail" ref={panel} className="details">
          <PanelResize
            controls="detail"
            className="left-resize"
            side="left"
            panel={panel}
            widthProperty="--panel"
            label="调整详情宽度"
            minWidth={200}
            maxWidth={(el) => Math.min(480, (el.parentElement?.offsetWidth ?? 700) - 220)}
          />
          <div className="detail-scroll">{props.children}</div>
        </aside>
      )}
      {selectedPool && selectedPoolConfig && (
        <MemoryDialog
          key={selectedPool.id}
          config={pools.get(selectedPool.id) ?? selectedPoolConfig}
          view={pools.get(selectedPool.id)}
          save={!readOnly && !frame && props.onMemoryChange ? (value) => props.onMemoryChange!(selectedPool.id, value) : undefined}
          onClose={() => setOpenPool(undefined)}
        />
      )}
    </div>
  );
}
export default function Canvas(p: CanvasProps) {
  return (
    <ReactFlowProvider>
      <View {...p} />
    </ReactFlowProvider>
  );
}
