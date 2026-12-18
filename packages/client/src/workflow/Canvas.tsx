import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BaseEdge,
  EdgeLabelRenderer,
  EdgeToolbar,
  type EdgeProps,
  type FinalConnectionState,
  Controls,
  MiniMap,
  SelectionMode,
  MarkerType,
  getBezierPath,
  useNodesInitialized,
  useReactFlow,
  useStore,
  type XYPosition,
  type Connection,
} from '@xyflow/react';
import type { Graph, Edge, Workflow, PublicFrame, NodeType, MemoryPoolView } from '@weave/core/public';
import { status, type NodeCatalog } from '../api/index';
import PanelResize from '../layout/PanelResize';
import { executionEdges, memoryConfig, type MemoryConfig } from '@weave/workflow/graph';
import { from, to, checkEdge, ports, place, nodeKind, nodeTitle, titleFor, memoryConnection, memoryAccessLabel, memoryHandle, memoryHandleFor } from './graph';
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
export type { CanvasMemory } from './viewport';
const nodeTypes = { card: PortCard };
type EdgeInfo = {
  index: number;
  label?: string;
  selected?: boolean;
  onAction?: (action: 'edit' | 'reconnect' | 'insert' | 'remove', index: number) => void;
};
function ToolbarEdge({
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
  const transform = useStore((s) => s.transform);
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  const screenX = centerX * transform[2] + transform[0];
  const screenY = centerY * transform[2] + transform[1];
  const alignX = screenX < 130 ? 'left' : screenX > width - 130 ? 'right' : 'center';
  const alignY = screenY < 52 ? 'top' : screenY > height - 52 ? 'bottom' : 'center';
  const info = data as EdgeInfo | undefined;
  if (!info) return <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} />;
  return (
    <>
      <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} />
      {info.label && (
        <EdgeLabelRenderer>
          <div
            className="flow-edge-label"
            style={{ transform: `translate(-50%, -50%) translate(${centerX}px, ${centerY}px)` }}
          >
            {info.label}
          </div>
        </EdgeLabelRenderer>
      )}
      <EdgeToolbar
        edgeId={id}
        x={centerX}
        y={centerY}
        isVisible={!!info.selected}
        alignX={alignX}
        alignY={alignY}
      >
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            info.onAction?.('edit', info.index);
          }}
        >
          编辑
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            info.onAction?.('reconnect', info.index);
          }}
        >
          改接
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            info.onAction?.('insert', info.index);
          }}
        >
          插入节点
        </button>
        <button
          type="button"
          className="danger"
          onClick={(event) => {
            event.stopPropagation();
            info.onAction?.('remove', info.index);
          }}
        >
          断开
        </button>
      </EdgeToolbar>
    </>
  );
}
function Bypass({
  sourceX: x,
  sourceY: y,
  targetX: tx,
  targetY: ty,
  style,
  markerEnd,
  data,
  id,
}: EdgeProps) {
  const lane = Number(data?.lane);
  return (
    <BaseEdge
      id={id}
      style={style}
      markerEnd={markerEnd}
      path={['M', x, y, 'V', y + 15, 'H', lane, 'V', ty - 15, 'H', tx, 'V', ty].join(' ')}
    />
  );
}
const edgeTypes = { bypass: Bypass, toolbar: ToolbarEdge };
type Props = {
  graph: Graph;
  types: NodeCatalog;
  layout?: Workflow['layout'];
  frame?: PublicFrame;
  selected?: string;
  selection?: string[];
  edge?: number;
  revision?: Workflow;
  onEdge?: (index: number) => void;
  onSelection?: (ids: string[]) => void;
  onSearch?: (position: XYPosition) => void;
  onEnter?: (id: string) => void;
  memory?: Map<string, CanvasMemory>;
  layer?: string;
  onSelect: (id?: string) => void;
  onMove?: (positions: NonNullable<Workflow['layout']>) => void;
  onLink?: (e: Edge) => void;
  onReconnect?: (index: number, connection: Connection) => void;
  onAdd?: (i: number, pos: { x: number; y: number }) => void;
  onError?: (message: string) => void;
  onNodeAction?: (action: 'edit' | 'duplicate' | 'remove' | 'toggleDisabled', id: string) => void;
  onEdgeAction?: (action: 'edit' | 'reconnect' | 'insert' | 'remove', index: number) => void;
  memoryPools?: readonly MemoryPoolView[];
  onMemoryChange?: (id: string, value: MemoryConfig) => void;
  onConnectCreate?: (
    typeIndex: number,
    position: { x: number; y: number },
    source: { node: string; port: string; control: boolean },
    targetPort?: string,
  ) => void;
  visible?: boolean;
  children?: ReactNode;
};
function View(props: Props) {
  const { types, graph: g, layout, frame, selected, onSelect, onMove, onLink, onAdd } = props;
  const { memory, remember } = useCanvasMemory(frame?.id, props.memory, props.layer);
  const narrow = matchMedia('(max-width:700px)').matches;
  const [list, setList] = useState(memory.narrow === narrow ? (memory.list ?? narrow) : narrow);
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number }>>({});
  const [local, setLocal] = useState(memory.positions ?? {});
  const [busy, arrange] = useState(false);
  const [error, fail] = useState('');
  const reconnecting = useRef(false);
  const request = useRef(0);
  useEffect(() => {
    arrange(false);
    return () => {
      request.current++;
    };
  }, [g, props.revision]);
  function move(positions: Record<string, XYPosition>) {
    if (frame) {
      const next = { ...local, ...positions };
      setLocal(next);
      remember({ positions: next });
    } else {
      setLocal({});
      onMove?.(positions);
    }
  }
  function switchMode(value: boolean) {
    remember({ list: value, narrow });
    setList(value);
  }
  useEffect(() => {
    const media = matchMedia('(max-width:700px)');
    const change = () => setList(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  const [source, connecting] = useState<[string, string]>();
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    position: { x: number; y: number };
    source: { node: string; port: string; control: boolean };
    candidates: { typeIndex: number; title: string; port?: string }[];
  }>();
  const [runtimeEdge, setEdge] = useState<number>();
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
  const active = frame?.slots.find((s) => s.status === 'running' || s.status === 'waiting');
  const panel = useRef<HTMLElement>(null);
  const board = useRef<HTMLDivElement>(null);
  // Hidden tabs stay mounted and share the document's SVG pattern IDs.
  const backgroundId = useId();
  const previous = useRef<string>(undefined);
  useEffect(() => {
    if (previous.current && !selected && frame) {
      const name = CSS.escape(previous.current);
      board.current?.querySelector<HTMLElement>('[data-id="' + name + '"]')?.focus();
    }
    previous.current = selected;
  }, [selected, frame]);
  const flow = useReactFlow();
  const surface = useRef<HTMLDivElement>(null);
  const manual = useRef(!!memory.viewport);
  const visible = props.visible !== false;
  const shown = useRef(visible);
  const runtime = frame !== undefined;
  const nodesInitialized = useNodesInitialized();
  const fitAutomatically = useCallback(() => {
    const options = { maxZoom: 1, padding: 0.08 };
    const viewport = surface.current;
    const nodes = flow.getNodes();
    if (runtime && viewport && nodes.length) {
      const bounds = flow.getNodesBounds(nodes);
      const readableZoom = 0.8;
      if (
        bounds.width * readableZoom > viewport.clientWidth * 0.9 ||
        bounds.height * readableZoom > viewport.clientHeight * 0.9
      ) {
        const anchor = nodes.find((node) => node.selected) ??
          nodes.find((node) => node.data.kind === 'start' || node.data.kind === 'input') ??
          nodes[0];
        return flow.fitView({ nodes: [anchor], ...options });
      }
    }
    return flow.fitView(options);
  }, [flow, runtime]);
  useEffect(() => {
    if (runtime && visible && nodesInitialized && !manual.current) void fitAutomatically();
  }, [runtime, visible, nodesInitialized, fitAutomatically]);
  const markFit = () => {
    manual.current = runtime;
    if (!runtime) remember({ viewport: undefined });
  };
  const fit = () => {
    markFit();
    return flow.fitView({ maxZoom: 1, padding: 0.08 });
  };
  function focusNode(id: string) {
    manual.current = true;
    void flow.fitView({ nodes: [{ id }], maxZoom: 1.25, padding: 0.15 });
  }
  useEffect(() => {
    const el = surface.current;
    if (!el || list) return;
    let pending = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        if (!manual.current) void fitAutomatically();
      });
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(pending);
      observer.disconnect();
    };
  }, [fitAutomatically, list]);
  useEffect(() => {
    if (!visible) {
      shown.current = false;
      return;
    }
    if (shown.current) return;
    shown.current = true;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        if (manual.current && memory.viewport) void flow.setViewport(memory.viewport);
        else void fitAutomatically();
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [visible, flow, memory, fitAutomatically]);
  useEffect(() => {
    if (!menu) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(undefined);
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [menu]);
  const positions = useMemo(() => place(g, types, !!frame), [g, types, !!frame]);
  const nodeSet = useMemo(() => g.nodes.map((n) => n.id).join('\u0000'), [g]);
  const previousCount = useRef(g.nodes.length);
  useEffect(() => {
    const added = g.nodes.length > previousCount.current;
    previousCount.current = g.nodes.length;
    if (frame || list || manual.current) return;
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
        void fitAutomatically();
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [nodeSet, g.nodes.length, frame, list, flow, fitAutomatically]);
  const picked = (id: string) => props.selection?.includes(id) ?? selected === id;
  const chosen = edge !== undefined ? g.edges[edge] : undefined;
  const nodes = g.nodes.map((n) => {
    const slot = frame?.slots.find((s) => s.node === n.id);
    const state = slot?.status;
    const pool = n.type === 'memory' ? memoryDisplayConfig(n.config) : undefined;
    const callTarget =
      String(n.type) === 'call' ? resolveCallTarget(n.config, types.projectWorkflows) : undefined;
    const moduleTarget =
      n.type === 'module' ? resolveProjectModuleTarget(n.config, types.projectModules) : undefined;
    const callName = callTarget?.known
      ? `${callTarget.workflowName || callTarget.workflowId}${callTarget.missing ? '（不可用）' : ''}`
      : undefined;
    const moduleName = moduleTarget?.known
      ? `${moduleTarget.moduleName || moduleTarget.name || '模块'}${moduleTarget.version != null ? ' · v' + moduleTarget.version : ''}${moduleTarget.missing ? '（不可用）' : ''}`
      : undefined;
    const data: Card = {
      id: n.id,
      round: slot?.round,
      reason: slot?.reason,
      label: moduleTarget?.known ? '工程模块' : nodeKind(n, types),
      name: moduleName ?? callName ?? pool?.name ?? nodeTitle(n, types),
      memoryConfig: pool,
      memoryView: pools.get(n.id),
      activeInput: chosen?.kind === 'data' && to(chosen) === n.id ? chosen.to[1] : undefined,
      activeOutput: chosen?.kind === 'data' && from(chosen) === n.id ? chosen.from[1] : undefined,
      kind: n.type,
      state,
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
      actions: !chosen && props.onNodeAction
        ? {
            edit: () => n.type === 'memory' ? openMemory(n.id) : props.onNodeAction!('edit', n.id),
            duplicate: () => props.onNodeAction!('duplicate', n.id),
            remove: () => props.onNodeAction!('remove', n.id),
            toggleDisabled: () => props.onNodeAction!('toggleDisabled', n.id),
          }
        : undefined,
    };
    return {
      id: n.id,
      type: 'card',
      measured: sizes[n.id],
      selected: picked(n.id),
      data: { ...data },
      position: local?.[n.id] ?? layout?.[n.id] ?? positions[n.id],
      ariaLabel: data.name,
    };
  });
  const byId = new Map(nodes.map((n) => [n.id, n.data]));
  const positionsById = new Map(nodes.map((n) => [n.id, n.position]));
  const right = Math.max(...nodes.map((n) => n.position.x)) + 250;
  const paths = new Set<string>();
  let lane = 0;
  const edges = g.edges.flatMap((e, i) => {
    const selectedCase = 'case' in e ? e.case : undefined;
    const key = JSON.stringify([e.kind, from(e), to(e), e.when, selectedCase, e.kind === 'memory' ? e.from[1] : null]);
    if (frame && paths.has(key)) return [];
    paths.add(key);
    const origin = byId.get(from(e))!;
    const running = e.kind !== 'memory' && (origin.state === 'running' || byId.get(to(e))?.state === 'running');
    const stroke =
      e.kind === 'memory'
        ? 'var(--port-resource)'
        : edge === i || running
          ? 'var(--accent)'
          : e.kind === 'feedback'
            ? 'var(--amber)'
            : !frame && e.kind === 'data'
              ? portColor(origin.shape.outputs[e.from[1]])
              : 'var(--muted-2)';
    const bypass = e.kind !== 'memory' && frame && Math.abs(positionsById.get(from(e))!.y - positionsById.get(to(e))!.y) > 200;
    const label =
      e.kind === 'data' && e.when === undefined && selectedCase === undefined
        ? ''
        : (e.kind === 'data' ? e.from[1] : e.kind === 'memory' ? memoryAccessLabel[e.from[1]] : e.kind === 'feedback' ? '反馈' : '控制') +
          (e.when === undefined ? '' : e.when ? ' · 是' : ' · 否') +
          (selectedCase === undefined ? '' : ' · ' + selectedCase) +
          (e.kind === 'feedback' && e.limit !== undefined ? ' · 上限 ' + e.limit : '');
    return [
      {
        id: String(i),
        reconnectable: !frame && !!props.onReconnect && e.kind !== 'feedback',
        source: from(e),
        target: to(e),
        type: bypass ? 'bypass' : frame ? 'smoothstep' : 'toolbar',
        animated: running && e.kind === 'control',
        data: bypass
          ? { lane: right + 12 * lane++ }
          : frame
            ? undefined
            : {
                index: i,
                label,
                selected: edge === i,
                onAction: props.onEdgeAction,
              },
        sourceHandle: frame ? 'out' : e.kind === 'memory' ? memoryHandleFor(e.from[1]) : e.kind === 'data' ? e.from[1] : '$control',
        targetHandle: frame ? 'in' : e.kind === 'memory' ? memoryHandle : e.kind === 'data' ? e.to[1] : '$control',
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
        labelStyle: { fill: 'var(--ink-2)' },
        labelBgStyle: { fill: 'var(--surface)' },
        label,
        className: e.kind === 'memory' ? 'memory-edge' : undefined,
        style: {
          strokeWidth: edge === i || running ? 3 : 1.7,
          stroke,
          strokeDasharray: e.kind === 'memory' ? '2 5' : e.kind === 'control' ? '6 4' : undefined,
          strokeLinecap: e.kind === 'memory' ? ('round' as const) : undefined,
        },
      },
    ];
  });
  const connect = (c: Connection) => {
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
  function candidateConfig(type: NodeType): Record<string, unknown> | undefined {
    if (String(type.type) === 'call') return undefined;
    if (type.type === 'module')
      return { name: type.name, implementation: type.version, ...(type.defaults ?? {}) };
    if (type.defaults) return structuredClone(type.defaults);
    if (type.type === 'agent')
      return {
        definition: { name: '分析员', systemPrompt: '根据输入给出分析结论。' },
        tools: [],
      };
    if (type.type === 'condition')
      return {
        inputs: { value: 'Boolean' },
        predicate: { op: 'exists', input: 'value' },
      };
    return undefined;
  }
  function connectEnd(event: MouseEvent | TouchEvent, state: FinalConnectionState) {
    connecting(undefined);
    if (reconnecting.current || frame || !props.onConnectCreate || !state.fromNode || !state.fromHandle || state.toNode) return;
    if (state.fromHandle.id?.startsWith(memoryHandle + ':')) return;
    const sourceId = state.fromNode.id;
    const sourceNode = g.nodes.find((n) => n.id === sourceId);
    if (!sourceNode) return;
    const handle = state.fromHandle.id ?? '';
    const control = handle === '$control';
    const sourceType = control ? undefined : ports(sourceNode, types).outputs[handle]?.replace(/\?$/, '');
    if (!control && !sourceType) return;
    const candidates: { typeIndex: number; title: string; port?: string }[] = [];
    types.nodes.forEach((type, typeIndex) => {
      const config = candidateConfig(type);
      if (!config) return;
      let port: string | undefined;
      if (!control) {
        let inputs: Record<string, string> = {};
        try {
          inputs = ports({ id: '__candidate__', type: type.type, config }, types).inputs ?? {};
        } catch {
          return;
        }
        port = Object.keys(inputs).find((key) => inputs[key].replace(/\?$/, '') === sourceType);
        if (!port) return;
      }
      candidates.push({ typeIndex, title: titleFor(type), ...(port ? { port } : {}) });
    });
    if (!candidates.length) return;
    const point =
      'changedTouches' in event ? (event.changedTouches[0] ?? { clientX: 0, clientY: 0 }) : event;
    const rect = surface.current?.getBoundingClientRect();
    const flowPosition = flow.screenToFlowPosition({ x: point.clientX, y: point.clientY });
    setMenu({
      x: point.clientX - (rect?.left ?? 0),
      y: point.clientY - (rect?.top ?? 0),
      position: { x: flowPosition.x - 126, y: flowPosition.y + 18 },
      source: { node: sourceId, port: handle, control },
      candidates,
    });
  }
  async function relayout() {
    const token = ++request.current;
    arrange(true);
    fail('');
    try {
      let next = positions;
      if (!frame) {
        const { default: ELK } = await import('elkjs/lib/elk.bundled.js');
        const result = await new ELK().layout({
          id: '$root',
          layoutOptions: {
            'elk.algorithm': 'layered',
            'elk.direction': 'RIGHT',
            'elk.layered.spacing.nodeNodeBetweenLayers': '110',
            'elk.spacing.nodeNode': '52',
          },
          children: flow
            .getNodes()
            .map((n) => ({ id: n.id, width: n.measured?.width ?? 252, height: n.measured?.height ?? 140 })),
          edges: g.edges
            .filter((e) => e.kind !== 'feedback')
            .map((e, i) => ({ id: '$edge' + i, sources: [from(e)], targets: [to(e)] })),
        });
        next = Object.fromEntries((result.children ?? []).map((n) => [n.id, { x: n.x!, y: n.y! }]));
      }
      if (token !== request.current) return;
      move(next);
      requestAnimationFrame(() => void fit());
    } catch {
      if (token === request.current) fail('布局失败，已保留当前坐标。');
    } finally {
      if (token === request.current) arrange(false);
    }
  }
  return (
    <div className="board" ref={board}>
      <section className="graph-area">
        <div className="graph-bar">
          <div className="switch">
            <button aria-pressed={!list} onClick={() => switchMode(false)}>
              画布
            </button>
            <button aria-pressed={list} onClick={() => switchMode(true)}>
              列表
            </button>
          </div>
          <small>
            {g.nodes.length} 个节点 · {g.edges.length} 条连线
          </small>
          {error && <small role="alert">{error}</small>}
          {!list && g.edges.some((edge) => edge.kind === 'memory') && (
            <small className="graph-key">
              <span className="graph-key-memory">点线 记忆授权</span>
            </small>
          )}
          {!list && (
            <div className="row">
              {selected && <button onClick={() => focusNode(selected)}>定位</button>}
              {active && active.node !== selected && (
                <button
                  onClick={() => {
                    onSelect(active.node);
                    requestAnimationFrame(() => focusNode(active.node));
                  }}
                >
                  定位当前
                </button>
              )}
              <button disabled={busy} onClick={relayout}>
                {busy ? '布局中…' : '重新布局'}
              </button>
              <button onClick={fit}>适应</button>
            </div>
          )}
        </div>
        {list ? (
          <div
            className="node-list"
            ref={(el) => {
              if (el && memory.scroll) el.scrollTop = memory.scroll;
            }}
            onScroll={(e) => remember({ scroll: e.currentTarget.scrollTop })}
          >
            {nodes.map((n) => (
              <button
                data-id={n.id}
                className={n.data.selected ? 'picked' : 'node-item'}
                key={n.id}
                onDoubleClick={() => n.data.kind === 'memory' && openMemory(n.id)}
                onKeyDown={(event) => {
                  if (n.data.kind === 'memory' && event.key === 'Enter') {
                    event.preventDefault();
                    openMemory(n.id);
                  }
                }}
                onClick={(e) => {
                  if ((e.ctrlKey || e.metaKey) && props.onSelection && props.selection)
                    props.onSelection(
                      picked(n.id)
                        ? props.selection.filter((id) => id !== n.id)
                        : [...props.selection, n.id],
                    );
                  else onSelect(n.id);
                }}
              >
                <span>
                  {n.data.label === n.data.name ? n.data.name : n.data.label + ' · ' + n.data.name}
                </span>
                <small>
                  {n.data.state && '第 ' + n.data.round + ' 轮 · ' + status(n.data.state) + '　'}
                  {executionEdges(g).some((e) => to(e) === n.id) && '依赖 '}
                  {executionEdges(g)
                    .filter((e) => to(e) === n.id)
                    .map(from)
                    .join('、')}
                </small>
              </button>
            ))}
          </div>
        ) : (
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
              if ((e.target as HTMLElement).classList.contains('react-flow__pane'))
                props.onSearch?.(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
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
                'node.a11yDescription.default': '按 Enter 或空格选择节点，方向键移动节点。',
              }}
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              fitView={!runtime && !memory.viewport}
              defaultViewport={memory.viewport}
              onMoveStart={(event) => {
                if (event) manual.current = true;
              }}
              onMoveEnd={(_, viewport) => {
                if (manual.current) remember({ viewport });
              }}
              zoomOnDoubleClick={!props.onSearch}
              onPaneContextMenu={
                props.onSearch
                  ? (e) => {
                      e.preventDefault();
                      props.onSearch?.(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
                    }
                  : undefined
              }
              selectionMode={SelectionMode.Partial}
              multiSelectionKeyCode={frame ? null : ['Control', 'Meta']}
              selectionKeyCode={frame ? null : 'Shift'}
              fitViewOptions={{ maxZoom: 1, padding: 0.08 }}
              minZoom={0.1}
              maxZoom={2}
              nodesConnectable={!!onLink}
              onConnectStart={(_, p) => {
                setMenu(undefined);
                if (p.nodeId && p.handleType === 'source' && p.handleId && p.handleId !== '$control' && !p.handleId.startsWith(memoryHandle + ':'))
                  connecting([p.nodeId, p.handleId]);
              }}
              onConnectEnd={connectEnd}
              onConnect={connect}
              edgesReconnectable={!frame && !!props.onReconnect}
              onReconnectStart={() => { reconnecting.current = true; }}
              onReconnectEnd={() => { reconnecting.current = false; }}
              onReconnect={props.onReconnect && !frame
                ? (edge, connection) => props.onReconnect?.(Number(edge.id), connection)
                : undefined}
              deleteKeyCode={null}
              onNodeClick={(event, n) => {
                setEdge(undefined);
                if (frame || (!event.ctrlKey && !event.metaKey)) onSelect(n.id);
              }}
              onNodeDoubleClick={(_, n) => {
                if (n.data.kind === 'memory') {
                  openMemory(n.id);
                  return;
                }
                if (
                  frame ? frame.slots.some((s) => s.node === n.id && s.child) : n.data.kind === 'subgraph'
                )
                  props.onEnter?.(n.id);
              }}
              onEdgeClick={(_, e) => (props.onEdge ?? setEdge)(Number(e.id))}
              onNodesChange={(changes) => {
                const ids = new Set(props.selection);
                let changed = false;
                const positions: Record<string, XYPosition> = {};
                const measured: typeof sizes = {};
                let dragging = false;
                for (const c of changes) {
                  if (c.type === 'dimensions' && c.dimensions) measured[c.id] = c.dimensions;
                  if (c.type === 'select') {
                    if (c.selected) ids.add(c.id);
                    else ids.delete(c.id);
                    changed = true;
                  }
                  if (c.type === 'position' && c.position) {
                    positions[c.id] = c.position;
                    if (c.dragging) dragging = true;
                  }
                }
                if (Object.keys(measured).length) setSizes((old) => ({ ...old, ...measured }));
                if (changed && props.onSelection) props.onSelection([...ids]);
                if (Object.keys(positions).length) {
                  if (dragging) setLocal((old) => ({ ...old, ...positions }));
                  else move(positions);
                }
              }}
              onPaneClick={() => {
                setEdge(undefined);
                setMenu(undefined);
                onSelect();
              }}
            >
              <Background id={backgroundId} gap={22} size={1.2} color="var(--canvas-dot)" />
              <MiniMap
                ariaLabel="画布缩略图"
                pannable
                zoomable
                style={{ width: 138, height: 90 }}
                position={frame ? 'bottom-left' : 'bottom-right'}
                nodeColor={(n) => (n.selected ? 'var(--accent)' : 'var(--muted-2)')}
                nodeBorderRadius={9}
              />
              <Controls
                position={frame ? 'bottom-right' : 'bottom-left'}
                orientation={frame ? 'horizontal' : 'vertical'}
                onZoomIn={() => {
                  manual.current = true;
                }}
                onZoomOut={() => {
                  manual.current = true;
                }}
                onFitView={markFit}
                fitViewOptions={{ maxZoom: 1, padding: 0.08 }}
                showInteractive={false}
              />
            </ReactFlow>
            {menu && (
              <div
                className="connect-menu"
                role="menu"
                aria-label="连接到空白处"
                style={{ left: menu.x, top: menu.y }}
              >
                <small>连接到空白处 · 选择兼容节点</small>
                {menu.candidates.map((candidate) => (
                  <button
                    key={candidate.typeIndex}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      props.onConnectCreate?.(
                        candidate.typeIndex,
                        menu.position,
                        menu.source,
                        candidate.port,
                      );
                      setMenu(undefined);
                    }}
                  >
                    {candidate.title}
                    {candidate.port ? <small>{candidate.port}</small> : null}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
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
          save={!frame && props.onMemoryChange ? (value) => props.onMemoryChange!(selectedPool.id, value) : undefined}
          onClose={() => setOpenPool(undefined)}
        />
      )}
    </div>
  );
}
export default function Canvas(p: Props) {
  return (
    <ReactFlowProvider>
      <View {...p} />
    </ReactFlowProvider>
  );
}
