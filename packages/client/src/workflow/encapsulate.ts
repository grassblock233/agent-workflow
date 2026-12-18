import type { Edge, Graph, Node, Ports, ProjectModule, Shape, Workflow } from '@weave/core/public';
import type { NodeCatalog } from '../api/index';
import { from, ports, subgraph, to } from './graph';

export type Point = { x: number; y: number };

export const ENCAPSULATE_PORT_NAME = /^[\p{L}\p{N}_:.-]+$/u;

export function encapsulatePortNameOk(name: string): boolean {
  return ENCAPSULATE_PORT_NAME.test(name) && !Object.hasOwn(Object.prototype, name);
}

function uniquePortName(base: string, used: Set<string>): string {
  const clean = encapsulatePortNameOk(base) ? base : 'port';
  let name = clean;
  let index = 2;
  while (used.has(name)) name = clean + '_' + index++;
  used.add(name);
  return name;
}

function edgeNodes(edge: Edge): {
  source: string;
  target: string;
  fromPort?: string;
  toPort?: string;
} {
  if (edge.kind === 'data')
    return { source: edge.from[0], target: edge.to[0], fromPort: edge.from[1], toPort: edge.to[1] };
  return { source: from(edge), target: to(edge) };
}

/** Reasons the current selection cannot be encapsulated at all. */
export function selectionProblem(graph: Graph, selection: readonly string[]): string | undefined {
  if (!selection.length) return '请先选择要封装的节点。';
  const nodes = selection.map((id) => graph.nodes.find((node) => node.id === id));
  if (nodes.some((node) => !node)) return '选中的节点已不存在，请重新选择。';
  if (nodes.some((node) => node!.type === 'start' || node!.type === 'end'))
    return '开始/结束节点不能封装；请取消选择它们后再试。';
  return undefined;
}

export function canEncapsulateSelection(graph: Graph, selection: readonly string[]): boolean {
  return selectionProblem(graph, selection) === undefined;
}

export type EncapsulateBoundaryInput = {
  key: string;
  edgeIndex: number;
  source: [string, string];
  target: [string, string];
  type: string;
  name: string;
};

export type EncapsulateBoundaryOutput = {
  key: string;
  edgeIndices: number[];
  source: [string, string];
  targets: [string, string][];
  type: string;
  name: string;
};

export type EncapsulateBlockingEdge = {
  edgeIndex: number;
  edge: Edge;
  message: string;
};

export type EncapsulationPlan = {
  selection: string[];
  nodes: Node[];
  internalEdges: Edge[];
  internalEdgeIndices: number[];
  boundaryInputs: EncapsulateBoundaryInput[];
  boundaryOutputs: EncapsulateBoundaryOutput[];
  blockers: string[];
  blockingEdges: EncapsulateBlockingEdge[];
  positions: Record<string, Point>;
  moduleNodePosition: Point;
  canApply: boolean;
};

export type EncapsulatePlanOptions = {
  labels?: Record<string, string>;
};

/**
 * Derive the public boundary and internal graph for a selection. Boundary control,
 * feedback and condition-carrying output data edges are reported as blockers instead
 * of being dropped silently.
 */
export function planEncapsulation(
  graph: Graph,
  selection: readonly string[],
  positions: Record<string, Point>,
  types: NodeCatalog,
  options: EncapsulatePlanOptions = {},
): EncapsulationPlan {
  const selectedNodes = graph.nodes.filter((node) => selection.includes(node.id));
  const selectedSet = new Set(selectedNodes.map((node) => node.id));
  const label = (id: string) => options.labels?.[id] || id;
  const blockers: string[] = [];
  const blockingEdges: EncapsulateBlockingEdge[] = [];
  const problem = selectionProblem(graph, selection);
  if (problem) blockers.push(problem);
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const shapeOf = (id: string): Shape => {
    const node = nodeById.get(id);
    if (!node) return { inputs: {}, outputs: {} };
    try {
      return ports(node, types);
    } catch {
      return { inputs: {}, outputs: {} };
    }
  };
  const resolvedPositions: Record<string, Point> = {};
  for (const node of selectedNodes) resolvedPositions[node.id] = positions[node.id] ?? { x: 0, y: 0 };
  const moduleNodePosition = selectedNodes.length
    ? {
        x: Math.min(...selectedNodes.map((node) => resolvedPositions[node.id].x)),
        y: Math.min(...selectedNodes.map((node) => resolvedPositions[node.id].y)),
      }
    : { x: 0, y: 0 };
  const internalEdgeIndices: number[] = [];
  const inputParts: Omit<EncapsulateBoundaryInput, 'name' | 'key'>[] = [];
  const outputGroups = new Map<
    string,
    {
      source: [string, string];
      targets: [string, string][];
      edgeIndices: number[];
      type: string;
    }
  >();
  graph.edges.forEach((edge, edgeIndex) => {
    const { source, target, fromPort, toPort } = edgeNodes(edge);
    const sourceSelected = selectedSet.has(source);
    const targetSelected = selectedSet.has(target);
    if (!sourceSelected && !targetSelected) return;
    if (sourceSelected && targetSelected) {
      internalEdgeIndices.push(edgeIndex);
      return;
    }
    const fromLabel = fromPort ? `${label(source)}.${fromPort}` : label(source);
    const toLabel = toPort ? `${label(target)}.${toPort}` : label(target);
    if (edge.kind !== 'data') {
      const kind = edge.kind === 'control' ? '控制' : edge.kind === 'memory' ? '记忆授权' : '反馈';
      const message = edge.kind === 'memory'
        ? `记忆授权 ${fromLabel} → ${toLabel} 跨封装边界，请将两端同时选入或先断开连线。`
        : `${kind}连线 ${fromLabel} → ${toLabel} 跨封装边界，无法自动保留；请先移除或调整后再封装。`;
      blockers.push(message);
      blockingEdges.push({ edgeIndex, edge, message });
      return;
    }
    if (!fromPort || !toPort) return;
    if (sourceSelected) {
      if (edge.when !== undefined || edge.case !== undefined) {
        const message = `带条件/分支标记的数据连线 ${fromLabel} → ${toLabel} 无法自动保留；请先移除条件连线后再封装。`;
        blockers.push(message);
        blockingEdges.push({ edgeIndex, edge, message });
        return;
      }
      const key = source + '\u0000' + fromPort;
      let group = outputGroups.get(key);
      if (!group) {
        const type = shapeOf(source).outputs[fromPort] ?? shapeOf(target).inputs[toPort] ?? 'String';
        group = { source: [source, fromPort], targets: [], edgeIndices: [], type };
        outputGroups.set(key, group);
      }
      group.targets.push([target, toPort]);
      group.edgeIndices.push(edgeIndex);
      return;
    }
    const targetNode = nodeById.get(target);
    const type =
      (targetNode ? shapeOf(target).inputs[toPort] : undefined) ??
      shapeOf(source).outputs[fromPort] ??
      'String';
    inputParts.push({ edgeIndex, source: [source, fromPort], target: [target, toPort], type });
  });
  const usedInputs = new Set<string>();
  const usedOutputs = new Set<string>();
  const boundaryInputs: EncapsulateBoundaryInput[] = inputParts.map((part) => ({
    key: 'in:' + part.edgeIndex,
    ...part,
    name: uniquePortName(part.target[1], usedInputs),
  }));
  const boundaryOutputs: EncapsulateBoundaryOutput[] = [...outputGroups.values()]
    .map((group) => ({
      key: 'out:' + group.source[0] + ':' + group.source[1],
      source: group.source,
      targets: group.targets,
      edgeIndices: group.edgeIndices,
      type: group.type,
      name: uniquePortName(group.source[1], usedOutputs),
    }))
    .sort((a, b) => Math.min(...a.edgeIndices) - Math.min(...b.edgeIndices));
  return {
    selection: selectedNodes.map((node) => node.id),
    nodes: selectedNodes,
    internalEdges: internalEdgeIndices.map((index) => graph.edges[index]),
    internalEdgeIndices,
    boundaryInputs,
    boundaryOutputs,
    blockers,
    blockingEdges,
    positions: resolvedPositions,
    moduleNodePosition,
    canApply: blockers.length === 0,
  };
}

export function encapsulationFormErrors(
  name: string,
  inputNames: readonly string[],
  outputNames: readonly string[],
): string[] {
  const errors: string[] = [];
  if (!name.trim()) errors.push('请输入模块名称。');
  for (const [label, names] of [
    ['输入', inputNames],
    ['输出', outputNames],
  ] as const) {
    const used = new Set<string>();
    names.forEach((raw, index) => {
      const value = raw.trim();
      if (!value) errors.push(`${label}端口 ${index + 1} 的名称不能为空。`);
      else if (!encapsulatePortNameOk(value))
        errors.push(
          `${label}端口名“${value}”只能包含字母、数字、下划线、冒号、点和连字符，且不能是保留字。`,
        );
      else if (used.has(value)) errors.push(`${label}端口名“${value}”重复。`);
      if (value) used.add(value);
    });
  }
  return errors;
}

function uniqueNodeId(base: string, used: Set<string>): string {
  let id = base;
  let index = 2;
  while (used.has(id)) id = base + '-' + index++;
  used.add(id);
  return id;
}

export type EncapsulateBuildOptions = {
  name: string;
  description?: string;
  inputNames: readonly string[];
  outputNames: readonly string[];
  nestedLayout?: Record<string, Point>;
};

export type EncapsulateModuleBuild = {
  value: ProjectModule;
  graph: Graph;
  layout: Record<string, Point>;
  startId: string;
  endId: string;
};

/** Build the project module value (internal graph + layout) from a selection plan. */
export function buildModuleValue(
  plan: EncapsulationPlan,
  options: EncapsulateBuildOptions,
): EncapsulateModuleBuild {
  if (!plan.canApply) throw Error(plan.blockers.join(' '));
  const inputNames = plan.boundaryInputs.map(
    (part, index) => options.inputNames[index]?.trim() || part.name,
  );
  const outputNames = plan.boundaryOutputs.map(
    (part, index) => options.outputNames[index]?.trim() || part.name,
  );
  const used = new Set(plan.nodes.map((node) => node.id));
  const startId = uniqueNodeId('module-start', used);
  const endId = uniqueNodeId('module-end', used);
  const inputs: Ports = {};
  const outputs: Ports = {};
  plan.boundaryInputs.forEach((part, index) => {
    inputs[inputNames[index]] = part.type;
  });
  plan.boundaryOutputs.forEach((part, index) => {
    outputs[outputNames[index]] = part.type;
  });
  const graph: Graph = {
    nodes: [
      { id: startId, type: 'start', config: { outputs: inputs } },
      ...plan.nodes.map((node) => structuredClone(node)),
      { id: endId, type: 'end', config: { inputs: outputs } },
    ],
    edges: [
      ...plan.internalEdges.map((edge) => structuredClone(edge)),
      ...plan.boundaryInputs.map((part, index): Edge => ({
        kind: 'data',
        from: [startId, inputNames[index]],
        to: structuredClone(part.target),
      })),
      ...plan.boundaryOutputs.map((part, index): Edge => ({
        kind: 'data',
        from: structuredClone(part.source),
        to: [endId, outputNames[index]],
      })),
    ],
  };
  const xs = plan.nodes.map((node) => plan.positions[node.id]?.x ?? 0);
  const ys = plan.nodes.map((node) => plan.positions[node.id]?.y ?? 0);
  const minX = xs.length ? Math.min(...xs) : 0;
  const minY = ys.length ? Math.min(...ys) : 0;
  const layout: Record<string, Point> = { [startId]: { x: 40, y: 40 } };
  let maxX = 360;
  for (const node of plan.nodes) {
    const source = plan.positions[node.id] ?? { x: 0, y: 0 };
    const position = { x: source.x - minX + 360, y: source.y - minY + 40 };
    layout[node.id] = position;
    maxX = Math.max(maxX, position.x);
  }
  layout[endId] = { x: maxX + 360, y: 40 };
  for (const [key, position] of Object.entries(options.nestedLayout ?? {}))
    layout[key] = structuredClone(position);
  const value: ProjectModule = {
    name: options.name.trim() || '新模块',
    ...(options.description?.trim() ? { description: options.description.trim() } : {}),
    graph,
    layout,
  };
  return { value, graph, layout, startId, endId };
}

export type EncapsulateApplyOptions = {
  moduleId: string;
  version: number;
  nodeId?: string;
  label?: string;
  inputNames: readonly string[];
  outputNames: readonly string[];
};

/**
 * Replace the selected nodes with a project module node in one workflow snapshot.
 * Callers commit the returned workflow once so one undo restores nodes, edges and layout.
 */
export function applyEncapsulation(
  draft: Workflow,
  path: string[],
  plan: EncapsulationPlan,
  options: EncapsulateApplyOptions,
): { draft: Workflow; nodeId: string } {
  if (!plan.canApply) throw Error(plan.blockers.join(' '));
  const next = structuredClone(draft);
  const graph = subgraph(next, path);
  if (!graph) throw Error('当前层不存在，无法封装。');
  const selected = new Set(plan.nodes.map((node) => node.id));
  const nodeId = options.nodeId ?? 'module-' + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  if (graph.nodes.some((node) => !selected.has(node.id) && node.id === nodeId))
    throw Error('模块节点 ID 已被占用，请重试。');
  if (!graph.nodes.some((node) => selected.has(node.id))) throw Error('选中的节点已不存在，请重新选择。');
  const inputByEdge = new Map<number, string>();
  plan.boundaryInputs.forEach((part, index) =>
    inputByEdge.set(part.edgeIndex, options.inputNames[index]?.trim() || part.name),
  );
  const outputByEdge = new Map<number, string>();
  plan.boundaryOutputs.forEach((part, index) => {
    const name = options.outputNames[index]?.trim() || part.name;
    for (const edgeIndex of part.edgeIndices) outputByEdge.set(edgeIndex, name);
  });
  const edges: Edge[] = [];
  graph.edges.forEach((edge, index) => {
    const { source, target } = edgeNodes(edge);
    const sourceSelected = selected.has(source);
    const targetSelected = selected.has(target);
    if (sourceSelected && targetSelected) return;
    if (!sourceSelected && !targetSelected) {
      edges.push(edge);
      return;
    }
    if (edge.kind !== 'data') throw Error('边界控制或反馈连线无法安全转换，请先在画布中处理。');
    if (sourceSelected) {
      const name = outputByEdge.get(index);
      if (!name) throw Error('输出边界端口映射缺失，无法封装。');
      const copy = { ...edge, from: [nodeId, name] as [string, string] };
      delete (copy as { when?: boolean }).when;
      delete (copy as { case?: string }).case;
      edges.push(copy as Edge);
    } else {
      const name = inputByEdge.get(index);
      if (!name) throw Error('输入边界端口映射缺失，无法封装。');
      edges.push({ ...edge, to: [nodeId, name] as [string, string] } as Edge);
    }
  });
  const firstIndex = graph.nodes.findIndex((node) => selected.has(node.id));
  const remaining = graph.nodes.filter((node) => !selected.has(node.id));
  const moduleNode: Node = {
    id: nodeId,
    type: 'module',
    ...(options.label ? { label: options.label } : {}),
    config: {
      name: options.moduleId,
      implementation: options.version,
      projectModule: true,
    },
  };
  remaining.splice(Math.min(firstIndex, remaining.length), 0, moduleNode);
  graph.nodes = remaining;
  graph.edges = edges;
  const prefix = path.length ? path.join('/') + '/' : '';
  const layout = { ...(next.layout ?? {}) };
  for (const key of Object.keys(layout)) {
    if (!key.startsWith(prefix)) continue;
    const top = key.slice(prefix.length).split('/')[0];
    if (selected.has(top)) delete layout[key];
  }
  layout[prefix + nodeId] = plan.moduleNodePosition;
  next.layout = layout;
  return { draft: next, nodeId };
}

/** Nested layout entries belonging to selected subgraph nodes, re-rooted at module level. */
export function selectionNestedLayout(
  draft: Workflow,
  path: string[],
  selection: readonly string[],
): Record<string, Point> {
  const prefix = path.length ? path.join('/') + '/' : '';
  const selected = new Set(selection);
  const out: Record<string, Point> = {};
  for (const [key, position] of Object.entries(draft.layout ?? {})) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const top = rest.split('/')[0];
    if (selected.has(top) && rest.includes('/')) out[rest] = position;
  }
  return out;
}
