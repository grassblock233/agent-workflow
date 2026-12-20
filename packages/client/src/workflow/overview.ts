import type {
  Graph,
  Node,
  PublicFrame,
  PublicSlot,
  Snapshot,
  TeamBoardView,
  Workflow,
} from '@weave/contracts';

export type OverviewItem = {
  key: string;
  path: string[];
  node: Node;
  slot?: PublicSlot;
  board?: TeamBoardView;
  child?: OverviewLayer;
  issue?: string;
  active: number;
  pending: number;
  rank: number;
};
export type OverviewLayer = { items: OverviewItem[]; graph: Graph; issues: string[] };
export type OverviewSource = {
  id: string;
  workflow: Workflow;
  resolve?: (id: string) => Workflow | undefined;
  run?: Snapshot;
  rounds?: Record<string, number>;
};
const endpoint = (v: string | string[]) => (typeof v === 'string' ? v : v[0]);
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
  ): OverviewLayer {
    const issues: string[] = [];
    const items = graph.nodes.map((node): OverviewItem => {
      const trail = [...path, node.id];
      const requested = frame && source.rounds?.[frame.id];
      const slot =
        frame &&
        (requested === undefined
          ? frame.slots.find((s) => s.node === node.id)
          : [...frame.history, ...frame.slots]
              .filter((s) => s.node === node.id && s.round <= requested)
              .sort((a, b) => b.round - a.round)[0]);
      const record = run?.boards?.find((b) => b.frame === frame?.id && b.owner === node.id);
      const board = record && slot && {...record, plans: record.plans.filter(p=>p.slot===slot.id)};
      const key = JSON.stringify([run?.id, frame?.id, slot?.id, slot?.round, ...trail]);
      let child: OverviewLayer | undefined, issue: string | undefined;
      const nested = node.config.graph as Graph | undefined;
      if (run) {
        if (slot?.child) child = visit(slot.child.graph, slot.child, trail, calls, undefined, '');
        else if (node.type === 'call' || node.config.kind === 'composite' || node.type === 'subgraph')
          issue = '没有记录执行帧';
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
        slot,
        path: trail,
        board,
        child,
        issue,
        rank: 0,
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
    items.sort(
      (a, b) =>
        a.rank - b.rank || (layout?.[prefix + a.node.id]?.y ?? 0) - (layout?.[prefix + b.node.id]?.y ?? 0),
    );
    return { items, issues, graph };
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
export type OverviewLayout = { boxes: OverviewBox[]; width: number; height: number; layer: OverviewLayer };
export function arrange(layer: OverviewLayer, open: ReadonlySet<string>): OverviewLayout {
  const boxes: OverviewBox[] = [];
  let x = 24,
    y = 24,
    height = 140,
    rank = -1,
    right = 24;
  for (const item of layer.items) {
    if (rank !== item.rank) {
      if (rank >= 0) x = right + 138;
      rank = item.rank;
      y = 24;
    }
    const child = item.child && open.has(item.key) ? arrange(item.child, open) : undefined;
    const width = child ? child.width + 24 : 210;
    const h = child ? child.height + 76 : 104;
    boxes.push({ item, x, y, width, height: h, child });
    right = Math.max(right, x + width);
    y += h + 48;
    height = Math.max(height, y);
  }
  return {
    boxes,
    width: right + 24,
    height: height + layer.graph.edges.filter((e) => e.kind === 'feedback').length * 32,
    layer,
  };
}
