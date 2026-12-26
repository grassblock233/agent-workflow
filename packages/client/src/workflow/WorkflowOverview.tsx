import { useLayoutEffect } from 'react';
import { Handle, Position, ViewportPortal, useUpdateNodeInternals, type Node as FlowNode, type NodeProps } from '@xyflow/react';
import { status } from '../api';
import {
  flatten,
  type OverviewLayer,
  type OverviewItem,
  type OverviewSource,
  type OverviewLayout,
} from './overview';
import { from, to, nodeTitle, ports } from './graph';
import type { NodeCatalog } from '../api';
import { cn } from 'cn';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { nodeKindIcon } from './NodeCardParts';

export type OverviewState = {
  layout: OverviewLayout;
  selection?: string;
  edge?: { path: string; index: number };
  runId?: string;
  trail?: string[];
};
export type OverviewView = {
  state: OverviewState;
  root: OverviewLayer;
  source: OverviewSource;
  change: (patch: Partial<OverviewState>) => void;
  /** Enter the main team view for an orchestrator box (or its expanded team layer). */
  onEnterTeam?: (item: OverviewItem) => void;
};
export const pathKey = (i: OverviewItem) => JSON.stringify(i.path);

function interfacesFor(item: OverviewItem, types: NodeCatalog) {
  const shape = ports(item.node, types);
  return (['source', 'target'] as const).map((side) => {
    const output = side === 'source';
    const ids = Object.keys((output ? shape.outputs : shape.inputs) ?? {});
    return [...ids, '$control'].map((id, index) => (
      <Handle
        key={side + id}
        type={side}
        id={id}
        position={output ? Position.Right : Position.Left}
        isConnectable={false}
        className={id === '$control' ? 'overview-control-port' : undefined}
        // 运行期几何：端口沿节点侧边按序号均匀排开，React Flow 据此测量全览连线端点。
        style={{ top: 'calc(50% + ' + (index - (ids.length - 1) / 2) * 20 + 'px)' }}
      />
    ));
  });
}

export function overviewScene(view: OverviewView, types: NodeCatalog, cards: FlowNode[]) {
  const { state, root, change, onEnterTeam } = view;
  const current = new Map(flatten(root).map((i) => [pathKey(i), i]));
  const nodes: FlowNode[] = [];
  const lines: React.ReactNode[] = [];
  function visit(layout: OverviewLayout, left: number, top: number, inner: boolean) {
    const boxes = new Map(layout.boxes.map((b) => [b.item.node.id, b]));
    let lane = 0;
    const edges = layout.layer.graph.edges;
    const offset = (id: string, side: typeof from, index: number) => {
      const group = edges.map((e, i) => (side(e) === id ? i : -1)).filter((i) => i >= 0);
      return (group.indexOf(index) - (group.length - 1) / 2) * 16;
    };
    edges.forEach((edge, index) => {
      if (!inner && edge.kind !== 'feedback') return;
      const a = boxes.get(from(edge)),
        b = boxes.get(to(edge));
      if (!a || !b) return;
      const path = JSON.stringify(a.item.path.slice(0, -1));
      const selected = state.edge?.path === path && state.edge.index === index;
      const route = layout.routes?.get(index);
      const back = route?.back ?? true;
      const x = left + (route?.start.x ?? a.x + a.width);
      const y = top + (route?.start.y ?? a.y + a.height / 2 + offset(from(edge), from, index));
      const u = left + (route?.end.x ?? b.x);
      const v = top + (route?.end.y ?? b.y + b.height / 2 + offset(to(edge), to, index));
      let d = `M${x} ${y}`;
      if (!route) {
        const track = top + Math.max(...layout.boxes.map((b) => b.y + b.height)) + 32 + 24 * lane++;
        d += `h18 V${track} H${u - 18} V${v} H${u}`;
      } else if (route.bends.length) {
        for (const point of route.bends) d += ` L${left + point.x} ${top + point.y}`;
        d += ` L${u} ${v}`;
      } else {
        const mid = (y + v) / 2;
        d += ` C${x} ${mid} ${u} ${mid} ${u} ${v}`;
      }
      const label = from(edge) + ' → ' + to(edge) + ' · ' + (index + 1);
      const isTeam = !!layout.layer.team;
      lines.push(
        <g
          key={path + index}
          className={
            'overview-link' +
            (isTeam ? ' team-link' : '') +
            (selected ? ' selected' : '') +
            (back ? ' back' : route?.bends.length ? ' bypass' : '')
          }
          onClick={(event) => {
            event.stopPropagation();
            change({ edge: { path, index }, selection: undefined });
          }}
        >
          <title>{label}</title>
          <path d={d} fill="none" />
          {edge.kind === 'feedback' && (
            <g transform={route?.label
              ? `translate(${left + route.label.x} ${top + route.label.y})`
              : `translate(${x + 4} ${y - 10})`}>
              {route?.label && (
                <rect x={-route.label.width / 2} y={-11} width={route.label.width} height={22} rx={7} />
              )}
              <text textAnchor={route?.label ? 'middle' : 'start'} dominantBaseline="central" fontSize={12}>
                打回 {current.get(pathKey(a.item))?.used ?? 0}/{edge.limit ?? 3}
              </text>
            </g>
          )}
          <circle cx={x} cy={y} r={2.8} />
          <polygon
            transform={'translate(' + u + ' ' + v + ') rotate(' + (route?.angle ?? 0) + ')'}
            points="0,0 -7,-4 -7,4"
          />
          <path
            d={d}
            stroke="transparent"
            strokeWidth={14}
            fill="none"
            role="button"
            aria-label={label}
          />
        </g>,
      );
    });
    for (const box of layout.boxes) {
      const key = pathKey(box.item),
        item = current.get(key);
      if (!item) continue;
      const { node, slot } = item;
      const x = left + box.x,
        y = top + box.y;
      const name = nodeTitle(node, types);
      const KindIcon = nodeKindIcon(item.child ? 'subgraph' : node.type);
      if (!inner && !box.child) {
        const card = cards.find((c) => c.id === node.id);
        if (card) nodes.push({ ...card, position: { x, y } });
        continue;
      }
      nodes.push({
        id: inner ? key : node.id,
        type: 'overview',
        position: { x, y },
        width: box.width,
        height: box.height,
        // React Flow retains measured handle bounds across controlled node updates only with measured dimensions.
        measured: {width: box.width, height: box.height},
        selectable: false,
        focusable: false,
        style: { pointerEvents: 'none' },
        data: {
          kind: node.type,
          external: !inner,
          content: (
            <div
              className={
                'overview-box' + (box.child ? ' expanded' : '') + (key === state.selection ? ' picked' : '')
              }
            >
              {!inner && interfacesFor(item, types)}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn(
                  'overview-title pointer-events-auto w-full justify-start gap-2 px-3 text-sm font-normal text-foreground hover:bg-muted',
                  box.child ? 'h-10 rounded-t-[11px] rounded-b-none' : 'h-full rounded-[11px]',
                )}
                aria-label={name}
                title={item.issue ?? name}
                onClick={(e) => {
                  e.stopPropagation();
                  change({ selection: key, edge: undefined });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  const supervisor =
                    item.node.type === 'agent' && item.node.config?.mode === 'supervisor';
                  if (onEnterTeam && (item.child?.team || supervisor)) {
                    onEnterTeam(item);
                    return;
                  }
                  if (item.child) change({ trail: item.path, selection: undefined, edge: undefined });
                }}
              >
                <KindIcon aria-hidden="true" />
                <strong>{name}</strong>
                {item.issue ? (
                  <Badge variant="destructive" className="ml-auto flex-none">
                    !
                  </Badge>
                ) : item.status ? (
                  <Badge variant="secondary" className="ml-auto flex-none">
                    {item.status}
                  </Badge>
                ) : slot ? (
                  <Badge variant="secondary" className="ml-auto flex-none">
                    {status(slot.status)}
                  </Badge>
                ) : null}
              </Button>
            </div>
          ),
        },
      });
      if (box.child && item.child) visit(box.child, x + 16, y + 42, true);
    }
  }
  visit(state.layout, 0, 0, false);
  return { nodes, lines };
}

export function OverviewNode({ id, data }: NodeProps) {
  const update = useUpdateNodeInternals();
  useLayoutEffect(() => {
    if (data.external) update(id);
  }, [id, data.external, update]);
  return data.content as React.ReactNode;
}
export function OverviewLines({ lines }: { lines: React.ReactNode[] }) {
  return (
    <ViewportPortal>
      <svg className="overview-lines">{lines}</svg>
    </ViewportPortal>
  );
}
