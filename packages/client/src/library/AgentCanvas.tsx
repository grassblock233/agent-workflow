import { CanvasControls, canvasDots, canvasDefaults, DisconnectButton, NodeActionToolbar, type NodeActions } from '../workflow/CanvasActions';
import { canvasFit, useCanvasGeometry } from '../workflow/useCanvasGeometry';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ReactFlow,
  Background,
  Handle,
  Position,
  useReactFlow,
  ReactFlowProvider,
  type Node,
  type NodeProps,
  type Viewport,
  type XYPosition,
} from '@xyflow/react';
import type { Layout } from '../workflow/graph';
import type { Part } from './agentAssembly';

type Card = Node<Part & { detached: boolean; count: number; actions?: NodeActions }, 'part'>;
function PartCard({ data, selected }: NodeProps<Card>) {
  const role = data.id === 'role';
  const left = data.category === '角色' || data.category === '推理';
  return (
    <div
      className={
        'node-card assembly-part' +
        (selected ? ' selected' : '') +
        (role ? ' core' : '') +
        (data.detached ? ' off' : '')
      }
    >
      {selected && data.actions && <NodeActionToolbar id={data.id} actions={data.actions} />}
      <header>
        <span className="flex min-w-0 flex-1 items-center gap-1">
          <data.icon aria-hidden="true" className="inline size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{data.label}</span>
        </span>
        <small className="shrink-0">
          {role ? data.count + ' 项接入' : data.detached ? '已断开' : data.category}
        </small>
      </header>
      <strong title={data.summary}>{data.summary}</strong>
      {role ? (
        <>
          <Handle id="config" type="target" position={Position.Left} />
          <Handle id="ability" type="target" position={Position.Right} />
          <div className="assembly-ports mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>配置</span>
            <span>能力</span>
          </div>
        </>
      ) : (
        <Handle type="source" position={left ? Position.Right : Position.Left} />
      )}
    </div>
  );
}
const nodeTypes = { part: PartCard };
type Props = {
  parts: Part[];
  actions: NodeActions;
  positions: Layout;
  move: (changes: Layout) => void;
  viewport?: Viewport;
  onViewport: (view: Viewport) => void;
  selected: string;
  detached: Set<string>;
  select: (id: string) => void;
  connect: (id: string, enabled: boolean) => void;
};
function Board({ positions, move, viewport, onViewport, parts, actions, selected, detached, select, connect }: Props) {
  const backgroundId = useId();
  const [edge, setEdge] = useState<{ source: string; anchor?: XYPosition }>();
  const { fitView, screenToFlowPosition } = useReactFlow();
  const { sizes, readChanges } = useCanvasGeometry();
  useEffect(() => {
    if (selected) setEdge(undefined);
  }, [selected]);
  const previousCount = useRef(parts.length);
  useEffect(() => {
    const added = parts.length > previousCount.current;
    previousCount.current = parts.length;
    if (added) void fitView(canvasFit);
  }, [parts.length, fitView]);
  const linked = parts.slice(1).filter(p => !detached.has(p.id));
  const chosen = !selected ? linked.find(p => p.id === edge?.source) : undefined;
  const count = linked.length;
  const nodes: Card[] = parts.map((part, i) => ({
    id: part.id,
    type: 'part',
    selected: chosen ? part.id === 'role' || part.id === chosen.id : part.id === selected,
    ariaLabel: part.label,
    deletable: false,
    // 能力目录可能在首轮测量前刷新，先用卡片的固定尺寸保留端口缓存。
    measured: sizes[part.id] ?? { width: 236, height: i === 0 ? 128 : 100 },
    position: positions[part.id],
    data: { ...part, count, actions: !chosen && part.id !== 'role' ? actions : undefined, detached: detached.has(part.id) },
  }));
  function port(id: string) {
    return ['角色', '推理'].includes(parts.find(p => p.id === id)?.category ?? '') ? 'config' : 'ability';
  }
  const edges = linked
    .map((p) => ({
      id: 'link-' + p.id,
      selected: chosen?.id === p.id,
      source: p.id,
      target: 'role',
      targetHandle: port(p.id),
      style: {
        stroke: 'var(--primary)',
        strokeWidth: chosen?.id === p.id ? 3 : 1.6,
      },
      ariaLabel: p.label + ' 接入角色',
    }));
  return (
    <div className="flow assembly-board">
      <ReactFlow<Card>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        defaultViewport={viewport}
        fitView={!viewport}
        onMoveEnd={(_, view) => onViewport(view)}
        {...canvasDefaults}
        onNodesChange={(changes) => {
          const { positions } = readChanges(changes);
          if (Object.keys(positions).length) move(positions);
        }}
        onNodeClick={(_, node) => {
          setEdge(undefined);
          select(node.id);
        }}
        onPaneClick={() => {
          setEdge(undefined);
          select('');
        }}
        onEdgeClick={(event, edge) => {
          select('');
          setEdge({
            source: edge.source,
            anchor: event.clientX || event.clientY
              ? screenToFlowPosition({ x: event.clientX, y: event.clientY })
              : undefined,
          });
        }}
        onEdgeDoubleClick={(_, edge) => {
          setEdge(undefined);
          connect(edge.source, false);
        }}
        isValidConnection={(edge) =>
          edge.target === 'role' && detached.has(edge.source) && edge.targetHandle === port(edge.source)
        }
        onConnect={(edge) => connect(edge.source, true)}
      >
        {chosen && (
          <DisconnectButton index={'link-' + chosen.id} anchor={edge?.anchor} disconnect={() => {
            setEdge(undefined);
            connect(chosen.id, false);
          }} />
        )}
        <Background id={backgroundId} {...canvasDots} />
        <CanvasControls />
      </ReactFlow>
    </div>
  );
}
export default function AgentCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <Board {...props} />
    </ReactFlowProvider>
  );
}
