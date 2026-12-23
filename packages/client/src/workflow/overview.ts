import type {
  Graph,
  Node,
  PublicFrame,
  PublicSlot,
  Snapshot,
  TeamBoardView,
  Workflow,
} from '@weave/contracts';
import { buildTeamGraphModel, resolveTeamSelection } from '../run/teamLogic';

export type OverviewItem = {
  key: string;
  path: string[];
  node: Node;
  /** Frame that owns this node; used when entering the team view from the overview. */
  frameId?: string;
  slot?: PublicSlot;
  board?: TeamBoardView;
  child?: OverviewLayer;
  issue?: string;
  /** Short ordinary-status label for synthesized team-layer nodes. */
  status?: string;
  active: number;
  pending: number;
  rank: number;
  used?: number;
  unpublished?: boolean;
};
export type OverviewLayer = {
  portLabels?: PublicFrame['portLabels'];
  items: OverviewItem[];
  graph: Graph;
  issues: string[];
  earlier?: boolean;
  /** Marker for a synthesized team member layer expanded inside its orchestrator box. */
  team?: {
    owner: string;
    frame: string;
    planVersion?: number;
    teamId?: string;
    generation?: number;
    preview: boolean;
  };
};
export type OverviewSource = {
  id: string;
  workflow: Workflow;
  resolve?: (id: string) => Workflow | undefined;
  run?: Snapshot;
  rounds?: Record<string, number>;
};
const endpoint = (v: string | string[]) => (typeof v === 'string' ? v : v[0]);
function roundSlots(graph: Graph, frame?: PublicFrame, requested?: number) {
  const selected = new Map(frame?.slots.map((s) => [s.node, s]));
  if (frame && requested !== undefined) {
    for (const s of frame.history) {
      const current = selected.get(s.node);
      if (s.round <= requested && (!current || current.round > requested || current.round < s.round))
        selected.set(s.node, s);
    }
    // A downstream slot can have round 1 even when it only ran after a later loop exit.
    const hidden = new Set<string>();
    for (const s of frame.slots) if ((selected.get(s.node)?.round ?? 0) > requested) hidden.add(s.node);
    const queue = frame.slots
      .filter((s) => selected.get(s.node) !== s || hidden.has(s.node))
      .map((s) => s.node);
    const visited = new Set(queue);
    for (const id of queue)
      for (const e of graph.edges) {
        if (e.kind === 'feedback' || e.kind === 'memory' || endpoint(e.from) !== id) continue;
        const next = endpoint(e.to);
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
        hidden.add(next);
      }
    for (const id of hidden) selected.delete(id);
  }
  return selected;
}

export function overview(source: OverviewSource) {
  const { run } = source;
  const pending = new Set(run?.interactions.filter((i) => i.status === 'Pending').map((i) => i.source));
  function visit(
    graph: Graph,
    frame: PublicFrame | undefined,
    path: string[],
    calls: string[],
    layout: Workflow['layout'],
    prefix: string,
    portLabels = frame?.portLabels,
  ): OverviewLayer {
    const issues: string[] = [];
    const requested = frame && source.rounds?.[frame.id];
    const selected = roundSlots(graph, frame, requested);
    const items = graph.nodes.map((node): OverviewItem => {
      const trail = [...path, node.id];
      const slot = selected.get(node.id);
      const back = graph.edges.find((e) => e.kind === 'feedback' && e.from === node.id);
      const record = run?.boards?.find((b) => b.frame === frame?.id && b.owner === node.id);
      const plans = record?.plans.filter((p) => p.slot === slot?.id) ?? [];
      const versions = new Set(plans.map((p) => p.version));
      const board = record &&
        slot && {
          ...record,
          plans,
          teams: record.teams.filter((t) => versions.has(t.version)),
          trees: record.trees.filter((t) => versions.has(t.version)),
        };
      const key = JSON.stringify([run?.id, frame?.id, slot?.id, slot?.round, ...trail]);
      let child: OverviewLayer | undefined, issue: string | undefined;
      const nested = node.config.graph as Graph | undefined;
      const supervisor = node.type === 'agent' && node.config?.mode === 'supervisor';
      if (run) {
        if (supervisor && board) {
          // Reuse the team graph model. Member dependency cycles are legal because the task graph
          // (not the member graph) is authoritative; the layer ranks are cycle-safe and never
          // reported as a dependency cycle.
          const selection = resolveTeamSelection(board, { follow: true });
          const model = buildTeamGraphModel({
            board,
            plan: selection.plan,
            team: selection.team,
            ownerNode: node,
            frame,
            runStatus: run.status,
            preview: selection.preview,
          });
          if (model.members.length) {
            child = {
              items: model.members.map((member) => {
                const overlay = member.overlay;
                return {
                  key: JSON.stringify([
                    run.id,
                    frame?.id,
                    slot?.id,
                    slot?.round,
                    ...trail,
                    member.id,
                  ]),
                  path: [...trail, member.id],
                  ...(frame?.id ? { frameId: frame.id } : {}),
                  node: member.node,
                  rank: model.memberRanks[member.id] ?? 0,
                  ...(overlay ? { status: overlayStatusLabel(overlay) } : {}),
                  active: overlay?.status === 'running' || overlay?.status === 'waiting' ? 1 : 0,
                  pending: 0,
                };
              }),
              graph: model.memberGraph,
              issues: [],
              team: {
                owner: board.owner,
                frame: board.frame,
                ...(selection.planVersion !== undefined ? { planVersion: selection.planVersion } : {}),
                ...(selection.teamId ? { teamId: selection.teamId } : {}),
                ...(selection.generation !== undefined ? { generation: selection.generation } : {}),
                preview: selection.preview,
              },
            };
          }
        } else if (slot?.child)
          child = visit(slot.child.graph, slot.child, trail, calls, layout, prefix + node.id + '/');
        else if (
          (node.config.kind === 'composite' || node.type === 'subgraph') &&
          Array.isArray(nested?.nodes) &&
          nested.nodes.length &&
          Array.isArray(nested.edges)
        )
          child = visit(nested, undefined, trail, calls, layout, prefix + node.id + '/', portLabels?.[node.id]?.child);
        else if (node.type === 'call' || node.config.kind === 'composite' || node.type === 'subgraph')
          issue = '没有记录执行帧';
        if (supervisor && !child && slot) issue = '尚无团队记录';
      } else if (node.type === 'call') {
        const id = String(node.config.workflowId ?? '');
        const target = source.resolve?.(id);
        if (calls.includes(id)) issue = '递归调用 ' + id;
        else if (!target) issue = '缺少工作流 ' + id;
        else child = visit(target.graph, undefined, trail, [...calls, id], target.layout, '');
      } else if (node.config.kind === 'composite' || node.type === 'subgraph') {
        if (Array.isArray(nested?.nodes) && Array.isArray(nested.edges))
          child = visit(nested, undefined, trail, calls, layout, prefix + node.id + '/');
        else issue = '缺少实例定义';
      }
      const active = child
        ? child.items.reduce((sum, i) => sum + i.active, 0)
        : Number(slot?.status === 'running' || slot?.status === 'waiting');
      return {
        key,
        node,
        ...(frame?.id ? { frameId: frame.id } : {}),
        slot,
        path: trail,
        board,
        child,
        issue,
        rank: 0,
        used:
          back?.kind === 'feedback'
            ? (selected.get(back.to)?.feedbackUsed ?? frame?.feedbackCounts?.[node.id] ?? 0)
            : undefined,
        active,
        pending:
          Number(!!slot && pending.has(slot.id)) + (child?.items.reduce((sum, i) => sum + i.pending, 0) ?? 0),
      };
    });
    const index = new Map(items.map((i) => [i.node.id, i]));
    const deps = new Map(items.map((i) => [i, new Set<OverviewItem>()]));
    for (const e of graph.edges) {
      const a = index.get(endpoint(e.from)),
        b = index.get(endpoint(e.to));
      if (!a || !b) {
        issues.push(path.join('/') + ' · 断线 ' + endpoint(e.from) + ' → ' + endpoint(e.to));
        continue;
      }
      if (e.kind !== 'memory' && e.kind !== 'feedback') deps.get(b)!.add(a);
    }
    const parentsByItem = new Map(deps);
    while (deps.size) {
      const ready = [...deps].filter(([, parents]) => ![...parents].some((p) => deps.has(p)));
      if (!ready.length) {
        issues.push(path.join('/') + ' · 依赖成环');
        break;
      }
      for (const [item, parents] of ready) {
        item.rank = Math.max(0, ...[...parents].map((p) => p.rank + 1));
        deps.delete(item);
      }
    }
    // Keep the public exit on the outer edge even when several paths terminate independently.
    const lastRank = Math.max(0, ...items.map((i) => i.rank));
    for (const item of items) if (item.node.type === 'end') item.rank = lastRank;
    items.sort(
      (a, b) =>
        a.rank - b.rank || (layout?.[prefix + a.node.id]?.y ?? 0) - (layout?.[prefix + b.node.id]?.y ?? 0),
    );
    // A child only publishes once. An earlier iteration cannot expose its final result
    // or any successor that consumes it, even if the parent itself never looped.
    const earlier = requested !== undefined && frame?.slots.some((s) => s.round > requested);
    const blocked = new Set(items.filter((i) => i.child?.earlier).map((i) => i.node.id));
    const nestedReplay = blocked.size > 0;
    for (const item of items) {
      if ([...parentsByItem.get(item)!].some((parent) => blocked.has(parent.node.id))) {
        blocked.add(item.node.id);
        item.slot = undefined;
        item.child = undefined;
        item.board = undefined;
        item.active = item.pending = 0;
      }
      if (blocked.has(item.node.id)) {
        item.unpublished = true;
        if (item.slot) item.slot = { ...item.slot, output: undefined };
      }
    }
    return { items, issues, graph, portLabels, earlier: earlier || nestedReplay };
  }
  return visit(
    run?.graph.graph ?? source.workflow.graph,
    run?.graph,
    [source.id],
    [source.id],
    source.workflow.layout,
    '',
  );
}

const overlayStatusLabels: Record<string, string> = {
  pending: '未开始',
  running: '执行中',
  waiting: '等待中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  blocked: '阻塞',
  skipped: '已跳过',
  cancelled: '已取消',
  superseded: '已替换',
  expanded: '子图执行中',
};

function overlayStatusLabel(overlay: { status: string; waiting?: string }): string | undefined {
  if (overlay.waiting === 'approval') return '等待审批';
  if (overlay.waiting === 'question') return '等待回答';
  return overlayStatusLabels[overlay.status] ?? overlay.status;
}

export function flatten(layer: OverviewLayer, open?: ReadonlySet<string>): OverviewItem[] {
  return layer.items.flatMap((i) => [
    i,
    ...(i.child && (!open || open.has(i.key)) ? flatten(i.child, open) : []),
  ]);
}

export type OverviewBox = {
  item: OverviewItem;
  x: number;
  y: number;
  width: number;
  height: number;
  child?: OverviewLayout;
};
export type OverviewLayout = {
  boxes: OverviewBox[];
  routes?: Map<number, OverviewRoute>;
  width: number;
  height: number;
  layer: OverviewLayer;
};
type Point = { x: number; y: number };
type OverviewRoute = {
  start: Point;
  end: Point;
  bends: Point[];
  angle: number;
  back: boolean;
  label?: Point & { width: number };
};

// Keep edge indices stable for selection. Only adjacent rows share the central ports.
function arrangeRows(layer: OverviewLayer, boxes: OverviewBox[]): OverviewLayout {
  const rows = new Map<number, OverviewBox[]>();
  const byId = new Map(boxes.map((box) => [box.item.node.id, box]));
  for (const box of boxes) {
    const rank = box.item.rank;
    if (!rows.has(rank)) rows.set(rank, []);
    rows.get(rank)!.push(box);
  }
  const rowWidth = (row: OverviewBox[]) => row.reduce((w, b) => w + b.width + 36, -36);
  const body = Math.max(196, ...Array.from(rows.values(), rowWidth));
  const routes = new Map<number, OverviewRoute>();
  const ports = new Map<OverviewBox, Map<string, number[]>>();
  function port(box: OverviewBox, side: string, index: number) {
    if (!ports.has(box)) ports.set(box, new Map());
    const sides = ports.get(box)!;
    if (!sides.has(side)) sides.set(side, []);
    const group = sides.get(side)!;
    const position = group.push(index) - 1;
    return () => (position - (group.length - 1) / 2) * 14;
  }
  let left = 0, right = 0;
  const links = layer.graph.edges.flatMap((edge, index) => {
    const a = byId.get(endpoint(edge.from)), b = byId.get(endpoint(edge.to));
    if (!a || !b) return [];
    const distance = b.item.rank - a.item.rank;
    const back = edge.kind === 'feedback' || edge.kind === 'memory' || distance <= 0;
    const side = back ? 'right' : distance > 1 ? 'left' : undefined;
    const feedback = edge.kind === 'feedback';
    const space = feedback ? Math.max(80, 52 + String(edge.limit ?? 3).length * 16) : 24;
    const lane = (back ? right : left) + space / 2 + (feedback ? 0 : 8);
    if (back) right += space;
    else if (side) left += space;
    return [{ a, b, index, back, side, lane, feedback, space,
      out: port(a, side ?? 'bottom', index), into: port(b, side ?? 'top', index) }];
  });
  let y = 12;
  const gap = 40;
  const bottoms = new Map<number, number>();
  for (const [rank, row] of [...rows].sort(([a], [b]) => a - b)) {
    let x = left + (body - rowWidth(row)) / 2;
    for (const box of row) {
      const sides = ports.get(box);
      const count = Math.max(sides?.get('left')?.length ?? 0, sides?.get('right')?.length ?? 0);
      box.height = Math.max(box.height, count * 14 + 16);
      box.x = x;
      box.y = y;
      x += box.width + 36;
    }
    y += Math.max(...row.map((b) => b.height));
    bottoms.set(rank, y);
    y += gap;
  }
  for (const { a, b, index, side, back, lane, feedback, space, out, into } of links) {
    if (!side) {
      routes.set(index, {
        start: { x: a.x + a.width / 2 + out(), y: a.y + a.height },
        end: { x: b.x + b.width / 2 + into(), y: b.y },
        bends: [], angle: 90, back,
      });
      continue;
    }
    const track = back ? left + body + lane : left - lane;
    // Leave an interior column through the gap between rows, clear of its siblings.
    function arm(box: OverviewBox, offset: number, source: boolean) {
      const row = rows.get(box.item.rank)!;
      const x = box.x + (back ? box.width : 0);
      const y = box.y + box.height / 2 + offset;
      const points = [{ x, y }];
      let turn = y;
      if (box !== (back ? row.at(-1) : row[0])) {
        const elbow = x + (back ? 16 : -16);
        turn = source ? bottoms.get(box.item.rank)! + 14 : box.y - 14;
        points.push({ x: elbow, y }, { x: elbow, y: turn });
      }
      points.push({ x: track, y: turn });
      return points;
    }
    const [start, ...outward] = arm(a, out(), true);
    const [end, ...inward] = arm(b, into(), false);
    routes.set(index, {
      start, end, bends: [...outward, ...inward.reverse()], back, angle: back ? 180 : 0,
      label: feedback ? { x: track, y: start.y - 26, width: space - 12 } : undefined,
    });
  }
  return { boxes, routes, width: left + body + right, height: Math.max(52, y - gap + 8), layer };
}
export function arrange(
  layer: OverviewLayer,
  open: ReadonlySet<string>,
  positions: Record<string, Point> = {},
  sizes: Record<string, { width: number; height: number }> = {},
  inner = false,
): OverviewLayout {
  const boxes: OverviewBox[] = layer.items.map((item) => {
    const child = item.child && open.has(item.key) ? arrange(item.child, open, {}, {}, true) : undefined;
    const size = inner ? { width: 196, height: 48 } : (sizes[item.node.id] ?? { width: 252, height: 104 });
    const count = Math.max(
      ...(['from', 'to'] as const).map(
        (side) => layer.graph.edges.filter((e) => endpoint(e[side]) === item.node.id).length,
      ),
    );
    const width = child ? child.width + 32 : Math.max(size.width, inner ? count * 18 : 0);
    const height = child ? child.height + 54 : Math.max(size.height, inner ? 0 : count * 18);
    const point = positions[item.node.id] ?? { x: item.rank * 370, y: 0 };
    return {
      item,
      child,
      width,
      height,
      x: point.x + (size.width - width) / 2,
      y: point.y + (size.height - height) / 2,
    };
  });
  if (inner) return arrangeRows(layer, boxes);
  // Resolve collisions in original column order. Only the temporary boxes move.
  const columns = new Map<number, OverviewBox[]>();
  for (const box of [...boxes].sort((a, b) => a.x + a.width / 2 - b.x - b.width / 2)) {
    const center = box.x + box.width / 2;
    const key = [...columns.keys()].find((x) => center - x < 126) ?? center;
    const column = columns.get(key) ?? [];
    column.push(box);
    columns.set(key, column);
  }
  let right = -Infinity;
  for (const [center, column] of columns) {
    const width = Math.max(...column.map((box) => box.width));
    const shift = Math.max(0, right + 48 - center + width / 2);
    let bottom = -Infinity;
    for (const box of column.sort((a, b) => a.y + a.height / 2 - b.y - b.height / 2)) {
      box.x = center + shift - box.width / 2;
      box.y = Math.max(box.y, bottom + 32);
      bottom = box.y + box.height;
    }
    right = center + shift + width / 2;
  }
  return {
    boxes,
    layer,
    width: Math.max(0, ...boxes.map((b) => b.x + b.width)) - Math.min(0, ...boxes.map((b) => b.x)),
    height: Math.max(0, ...boxes.map((b) => b.y + b.height)) - Math.min(0, ...boxes.map((b) => b.y)),
  };
}

export function expand(
  layer: OverviewLayer,
  positions: Record<string, Point>,
  sizes?: Parameters<typeof arrange>[3],
) {
  return arrange(layer, new Set(flatten(layer).map((item) => item.key)), positions, sizes);
}
// Geometry depends only on the visible topology. Keep live slot data out of the cache key.
export function topology(layer: OverviewLayer, open: ReadonlySet<string>): string {
  const describe = (g: OverviewLayer): unknown => [
    g.graph.edges,
    g.items.map((i) => [i.path, i.node.type, i.rank, i.child && open.has(i.key) ? describe(i.child) : null]),
  ];
  return JSON.stringify(describe(layer));
}
export function portY(layout: OverviewLayout, box: OverviewBox, side: 'from' | 'to', port: string): number {
  const names = new Set<string>();
  for (const e of layout.layer.graph.edges) {
    const value = e[side];
    if (endpoint(value) === box.item.node.id)
      names.add(
        Array.isArray(value)
          ? value[1]
          : e.kind === 'feedback'
            ? (side === 'from' ? Object.values(e.map) : Object.keys(e.map))[0]
            : '',
      );
  }
  const index = [...names].indexOf(port);
  return box.y + box.height / 2 + (index < 0 ? 0 : (index - (names.size - 1) / 2) * 22);
}
