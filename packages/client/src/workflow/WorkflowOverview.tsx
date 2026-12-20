import { useLayoutEffect } from 'react';
import { Handle, Position, ViewportPortal, useUpdateNodeInternals, type Node as FlowNode, type NodeProps } from '@xyflow/react';
import type { Values } from '@weave/contracts';
import { status } from '../api';
import { discussionGroups } from '../conversation/discussionRows';
import TeamView from '../run/TeamView';
import { runFrames, shortRunId } from '../run/runLogic';
import {
  flatten,
  type OverviewLayer,
  type OverviewItem,
  type OverviewSource,
  type OverviewLayout,
} from './overview';
import { from, to, nodeTitle, ports } from './graph';
import type { NodeCatalog } from '../api';
import Icon from '../primitives/Icon';

export type OverviewState = {
  layout: OverviewLayout;
  selection?: string;
  edge?: { path: string; index: number };
  rounds?: Record<string, number>;
  runId?: string;
  trail?: string[];
  focus?: { key: string };
};
export type OverviewView = {
  state: OverviewState;
  root: OverviewLayer;
  source: OverviewSource;
  change: (patch: Partial<OverviewState>) => void;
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
        style={{
          top: 'calc(50% + ' + (index - (ids.length - 1) / 2) * 20 + 'px)',
          opacity: id === '$control' ? 0 : 1,
        }}
      />
    ));
  });
}

export function overviewScene(view: OverviewView, types: NodeCatalog, cards: FlowNode[]) {
  const { state, root, change } = view;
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
      const back = edge.kind === 'feedback' || edge.kind === 'memory' || b.item.rank <= a.item.rank;
      const dx = offset(from(edge), from, index),
        dy = offset(to(edge), to, index);
      const x = left + a.x + (inner && !back ? a.width / 2 + dx : a.width);
      const y = top + a.y + (inner && !back ? a.height : a.height / 2 + dx);
      const u = left + b.x + (inner ? (back ? b.width : b.width / 2 + dy) : 0);
      const v = top + b.y + (inner && !back ? 0 : b.height / 2 + dy);
      let d;
      if (back) {
        const track = inner
          ? left + layout.width - 8 - 20 * lane++
          : top + Math.max(...layout.boxes.map((b) => b.y + b.height)) + 32 + 24 * lane++;
        d = inner
          ? 'H' + track + ' V' + v + ' H' + u
          : 'h18 V' + track + ' H' + (u - 18) + ' V' + v + ' H' + u;
      } else if (inner) d = 'C' + [x, (y + v) / 2, u, (y + v) / 2, u, v].join(' ');
      else d = 'C' + [(x + u) / 2, y, (x + u) / 2, v, u, v].join(' ');
      const label = from(edge) + ' → ' + to(edge) + ' · ' + (index + 1);
      lines.push(
        <g
          key={path + index}
          className={'overview-link' + (selected ? ' selected' : '') + (back ? ' back' : '')}
          onClick={(event) => {
            event.stopPropagation();
            change({ edge: { path, index }, selection: undefined });
          }}
        >
          <title>{label}</title>
          {edge.kind === 'feedback' && (
            <text x={x + 4} y={y - 6} stroke="none" fontSize={12}>
              回边 {current.get(pathKey(a.item))?.used ?? 0}/{edge.limit ?? 3}
            </text>
          )}
          <path d={'M' + x + ' ' + y + d} fill="none" />
          <circle cx={x} cy={y} r={4} />
          <polygon
            transform={'translate(' + u + ' ' + v + ') rotate(' + (inner ? (back ? 180 : 90) : 0) + ')'}
            points="0,0 -9,-5 -9,5"
          />
          <path
            d={'M' + x + ' ' + y + d}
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
              <button
                type="button"
                aria-label={name}
                title={item.issue ?? name}
                onClick={(e) => {
                  e.stopPropagation();
                  change({ selection: key, edge: undefined });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (item.child) change({ trail: item.path, selection: undefined, edge: undefined });
                }}
              >
                <Icon
                  name={item.child ? 'diagram-3' : node.type === 'agent' ? 'person' : 'square'}
                  size={15}
                />
                <strong>{name}</strong>
                {item.issue ? <small>!</small> : slot && <small>{status(slot.status)}</small>}
              </button>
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

export function OverviewDetails({ view, properties }: { view: OverviewView; properties: boolean }) {
  const { state, root, source, change } = view;
  const { run } = source;
  const rounds = state.rounds ?? {};
  const setRounds = (next: Record<string, number>) => change({ rounds: next, runId: run?.id });
  const all = flatten(root);
  const current = new Map(all.map((i) => [JSON.stringify(i.path), i]));
  const displayPath = (i: OverviewItem) =>
    i.path.slice(1).map((id, n) => current.get(JSON.stringify(i.path.slice(0, n + 2)))?.node.label || id);
  const locate = (i: OverviewItem) =>
    change({
      trail: undefined,
      selection: pathKey(i),
      edge: undefined,
      focus: { key: i.path.length === 2 ? i.node.id : pathKey(i) },
    });
  const item = current.get(state.selection ?? '');
  const active = all.filter((i) => i.active && !i.child);
  const edgeLayer =
    state.edge?.path === JSON.stringify([source.id]) ? root : current.get(state.edge?.path ?? '')?.child;
  const edge = state.edge && edgeLayer?.graph.edges[state.edge.index];
  const visibleFrames = new Set(all.map((i) => i.slot?.child?.id));
  const frames = run ? runFrames(run.graph).filter((f) => f === run.graph || visibleFrames.has(f.id)) : [];
  const groups = discussionGroups(run?.discussion.filter((d) => d.nodeInvocationId === item?.slot?.id) ?? []);
  return (
    <section className="overview-details stack">
      {edge && (
        <>
          <h3>
            {from(edge)} → {to(edge)}
          </h3>
          <pre>{JSON.stringify(edge, null, 2)}</pre>
        </>
      )}
      {properties ? (
        item && (
          <>
            <h3>{item.node.label || item.node.id}</h3>
            {item.issue && <p>{item.issue}</p>}
            <pre>{JSON.stringify(item.node.config, null, 2)}</pre>
          </>
        )
      ) : (
        <>
          {active.length > 0 && (
            <button
              className="proj-btn"
              onClick={() => locate(active[(active.findIndex((i) => i === item) + 1) % active.length])}
            >
              定位当前执行
            </button>
          )}
          {frames
            .filter((f) => f.history.length)
            .map((f) => (
              <label key={f.id}>
                {all.find((i) => i.slot?.child?.id === f.id)?.node.label ||
                  f.graph.nodes.find((n) => n.type === 'start')?.label ||
                  source.workflow.name}{' '}
                · 帧 {shortRunId(f.id)}
                <select
                  value={rounds[f.id] ?? ''}
                  onChange={(e) => {
                    const next = { ...rounds };
                    if (e.target.value) next[f.id] = Number(e.target.value);
                    else delete next[f.id];
                    setRounds(next);
                  }}
                >
                  <option value="">当前轮</option>
                  {[...new Set([...f.history, ...f.slots].map((s) => s.round))].map((r) => (
                    <option value={r} key={r}>
                      第 {r} 轮
                    </option>
                  ))}
                </select>
              </label>
            ))}
          <select
            aria-label="定位节点路径"
            value={item?.key ?? ''}
            onChange={(e) => {
              const target = all.find((i) => i.key === e.target.value);
              if (target) locate(target);
            }}
          >
            <option value="">选择节点</option>
            {all.map((i) => (
              <option key={i.key} value={i.key}>
                {displayPath(i).join(' / ')} · {i.node.id}
              </option>
            ))}
          </select>
          {[
            ...root.issues,
            ...all.flatMap((i) => [
              ...(i.child?.issues ?? []),
              ...(i.issue ? [i.path.join('/') + ' · ' + i.issue] : []),
            ]),
          ].map((s, n) => (
            <p key={n}>{s}</p>
          ))}
          {item && (
            <>
              <nav>
                {item.path.slice(1).map((id, n) => (
                  <button
                    key={n}
                    onClick={() =>
                      locate(
                        all.find(
                          (i) => i.path.length === n + 2 && i.path.every((s, j) => s === item.path[j]),
                        )!,
                      )
                    }
                  >
                    › {displayPath(item)[n]}
                  </button>
                ))}
              </nav>
              <h3>{item.node.label || item.node.id}</h3>
              {item.board ? (
                <TeamView key={item.key} board={item.board} />
              ) : (
                item.node.config.mode === 'supervisor' && <p>尚未生成团队</p>
              )}
              {item.unpublished && <p>本轮尚未发布结果</p>}
              {!item.unpublished && item.slot && (
                <>
                  <p>
                    {status(item.slot.status)} · 第 {item.slot.round} 轮 {item.slot.reason}
                  </p>
                  {groups.map((g, n) => (
                    <section key={n}>
                      <strong>{g.title}</strong>
                      {g.rows.map((r) => {
                        const d = r.detail as Values;
                        return (
                          <p key={r.id}>
                            {String(d.role ?? d.speaker ?? '')} {String(d.text ?? d.conclusion ?? '')}
                          </p>
                        );
                      })}
                    </section>
                  ))}
                  {Object.entries(item.slot.output ?? {}).map(([k, v]) => (
                    <p key={k}>
                      {k} · {typeof v === 'string' ? v : JSON.stringify(v)}
                    </p>
                  ))}
                </>
              )}
              {item.used !== undefined && <p>已退回 {item.used} 次</p>}
              {!run && (item.node.type === 'input' || item.node.type === 'constant') && (
                <p>{String(item.node.config.value ?? '')}</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
