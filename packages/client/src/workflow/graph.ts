import type { Graph, Node, Edge, Workflow, Shape, Ports } from '@weave/contracts';
import { discussionPorts, prepareTextGraph, textParameters, type TextGraph, portTypes, source, target, executionEdges, memoryAccess, validateMemoryEdge, type MemoryEdge } from '@weave/workflow/graph';
import type { NodeCatalog } from '../api/index';
import { supervisorKind, supervisorTitle } from './teamNodes';
import { resolveAgentDefinition } from '../library/agentLogic';
import {
  resolveCallTarget,
  safeGraphEndpoints,
} from './moduleLogic';
const placeholder = /\{\{\s*([\p{L}\p{N}_:.-]+)(\?)?\s*\}\}/gu;
export function templatePorts(n: Node): Ports {
  const derived: Ports = {};
  for (const match of String(n.config.template ?? '').matchAll(placeholder)) {
    const key = match[1],
      opt = match[2] === '?';
    if (!Object.hasOwn(derived, key)) derived[key] = opt ? 'String?' : 'String';
    else if (derived[key] === 'String?' && !opt) derived[key] = 'String';
  }
  return derived;
}
export function layerLayout(layout: Workflow['layout'], path: string[]) {
  const prefix = path.length ? path.join('/') + '/' : '';
  return Object.fromEntries(
    Object.entries(layout ?? {})
      .filter(([id]) => id.startsWith(prefix) && !id.slice(prefix.length).includes('/'))
      .map(([id, pos]) => [id.slice(prefix.length), pos]),
  );
}
export const from = (e: Edge) => Array.isArray(e.from) ? e.from[0] : source(e);
export const to = (e: Edge) => Array.isArray(e.to) ? e.to[0] : target(e);
export const binaryNode = (n: Node) => n.config.mode === 'judge' || (n.type === 'condition' && (Array.isArray(n.config.inputs) || n.config.binary === true));
export function textBranch(e: Edge) {
  return e.kind === 'control' ? (e as {branch?:string}).branch : e.kind === 'feedback' && Array.isArray(e.from) ? e.from[1] : undefined;
}
export function validateTextLinks(g: Graph, types: NodeCatalog) {
  const tools = new Map(types.nodes.filter(t => t.type === 'tool' && t.form).map(t => [t.name, textParameters(t.name, t.form!)]));
  const workflows = new Map(types.projectWorkflows?.map(w => [w.id, w.value.graph as TextGraph]));
  prepareTextGraph(g as TextGraph, { tools, workflows }, 'draft');
}
export const memoryHandle = '$memory';
export const memoryHandleFor = (access: string) => memoryHandle + ':' + access;
export const memoryAccessLabel = { read: '只读', write: '只写', readwrite: '读写' };
export function canvasEdge(e: Edge, binary: boolean) {
  let branch = textBranch(e);
  let when = e.when;
  let sourceHandle = e.kind === 'memory' ? memoryHandleFor(e.from[1]) : Array.isArray(e.from) ? e.from[1] : '$control';
  let targetHandle = e.kind === 'memory' ? memoryHandle : Array.isArray(e.to) ? e.to[1] : '$control';
  // Text graph compilation moves the feedback endpoints into a target -> source map.
  if (binary && when !== undefined) {
    const output = when ? 'yes' : 'no';
    if (e.kind === 'feedback' && !Array.isArray(e.from)) {
      const entries = Object.entries(e.map);
      if (entries.length === 1 && entries[0][1] === output) {
        branch = sourceHandle = output;
        targetHandle = entries[0][0];
      }
    } else if (e.kind === 'control') branch = output;
    else if (e.kind === 'data' && sourceHandle === output) when = undefined;
  }
  const selectedCase = 'case' in e ? e.case : undefined;
  const name = e.kind === 'data' ? e.from[1] : e.kind === 'memory' ? memoryAccessLabel[e.from[1]] :
    e.kind === 'feedback' ? '反馈' : '控制';
  const label = branch
    ? (branch === 'yes' ? '是' : '否') + (e.kind === 'feedback' ? ' · 退回 · 上限 ' + (e.limit ?? 3) : ' · 控制')
    : e.kind === 'data' && when === undefined && selectedCase === undefined
      ? ''
      : name + (when === undefined ? '' : when ? ' · 是' : ' · 否') +
        (selectedCase === undefined ? '' : ' · ' + selectedCase) +
        (e.kind === 'feedback' && e.limit !== undefined ? ' · 上限 ' + e.limit : '');
  return { sourceHandle, targetHandle, label };
}
export function nextMemoryName(nodes: readonly Node[]) {
  const names = new Set(nodes.filter(({ type }) => type === 'memory').map(({ config }) => String(config.name).trim()));
  let number = 1;
  while (names.has('记忆池 ' + number)) number++;
  return '记忆池 ' + number;
}
export function ports(n: Node, types: NodeCatalog): Shape {
  const config = n.config;
  if (['normal','supervisor'].includes(String(config.mode)) && n.type==='agent') return {inputs:portTypes(config.inputs),outputs:{text:'String'}};
  if (binaryNode(n)) return {inputs: portTypes(config.inputs), outputs:{yes:'String?',no:'String?'}};
  if (n.type === 'merge' && (Array.isArray(config.inputs) || config.textJoin)) return {inputs:portTypes(config.inputs),outputs:{text:'String'}};
  if (n.type === 'module' && config.kind === 'atomic') return discussionPorts(config);
  if (n.type === 'module' && config.kind === 'composite') return safeGraphEndpoints(config.graph as Graph);
  if (n.type === 'tool' && config.params) {
    const inputs: Ports = {};
    for (const [key, param] of Object.entries(config.params as Record<string, {source: string}>))
      if (param.source === 'edge') inputs[key] = 'String';
    return { inputs, outputs: { text: 'String' } };
  }
  if (n.type === 'memory') return { inputs: {}, outputs: {} };
  if (String(n.type) === 'call') {
    const target = resolveCallTarget(config, types.projectWorkflows);
    return target.resource
      ? safeGraphEndpoints(target.resource.value.graph)
      : { inputs: {}, outputs: {} };
  }
  if (n.type === 'start') return { inputs: {}, outputs: portTypes(config.outputs) };
  if (n.type === 'end') return { inputs: portTypes(config.inputs), outputs: {} };
  if (n.type === 'input' || n.type === 'constant') return { inputs: {}, outputs: { value: 'String' } };
  if (n.type === 'template') return { inputs: templatePorts(n), outputs: { text: 'String' } };
  if (n.type === 'concat') return { inputs: portTypes(config.inputs), outputs: { text: 'String' } };
  if (n.type === 'wait') {
    const inputs = portTypes(config.inputs);
    return { inputs, outputs: inputs };
  }
  if (n.type === 'question') return { inputs: {}, outputs: { answer: 'String' } };
  if (n.type === 'confirm') return { inputs: {}, outputs: { answer: 'String' } };
  if (n.type === 'subgraph') {
    const g = config.graph as Graph;
    return {
      inputs: (g?.nodes?.find((n) => n.type === 'start')?.config.outputs as Ports) ?? {},
      outputs: (g?.nodes?.find((n) => n.type === 'end')?.config.inputs as Ports) ?? {},
    };
  }
  const meta = types.nodes.find(
    (t) => t.type === n.type && (n.type === 'agent' || t.name === n.config.name),
  );
  return {
    inputs: n.type === 'tool' ? ((config.inputs as Ports) ?? {}) : (meta?.inputs ?? {}),
    outputs: meta?.outputs ?? {},
  };
}
export function checkReplacement(g: Graph, index: number, edge: Edge, types: NodeCatalog) {
  checkEdge({ nodes: g.nodes, edges: g.edges.filter((_, i) => i !== index) }, edge, types);
}
export type EdgeConnection = {
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
};
export function memoryConnection(connection: EdgeConnection): MemoryEdge | undefined {
  const { sourceHandle, targetHandle } = connection;
  if (!sourceHandle?.startsWith(memoryHandle + ':') && targetHandle !== memoryHandle) return undefined;
  const access = memoryAccess.find((value) => sourceHandle === memoryHandleFor(value));
  if (!access || targetHandle !== memoryHandle) throw Error('记忆授权只能连接记忆端口。');
  return { kind: 'memory', from: [connection.source, access], to: [connection.target, 'memory'] };
}
export function reconnectEdge(
  g: Graph,
  index: number,
  connection: EdgeConnection,
  types: NodeCatalog,
): Edge {
  const old = g.edges[index];
  if (!old) throw Error('连线不存在。');
  if (old.kind === 'feedback') throw Error('请先断开反馈连线，再重新连接。');
  if (!connection.source || !connection.target) throw Error('请选择有效的起点和终点。');
  let next: Edge;
  if (old.kind === 'memory') {
    const access = memoryConnection(connection);
    if (!access) throw Error('请选择记忆端口。');
    next = { ...old,...access };
  } else if (old.kind === 'control') {
    if (connection.sourceHandle !== '$control' || connection.targetHandle !== '$control')
      throw Error('控制连线只能连接控制端口。');
    next = { ...old, from: connection.source, to: connection.target };
  } else {
    const { sourceHandle, targetHandle } = connection;
    if (!sourceHandle || !targetHandle || sourceHandle === '$control' || targetHandle === '$control')
      throw Error('数据连线只能连接数据端口。');
    next = {
      ...old,
      from: [connection.source, sourceHandle],
      to: [connection.target, targetHandle],
    };
  }
  checkReplacement(g, index, next, types);
  return next;
}
export function checkEdge(g: Graph, e: Edge, types: NodeCatalog) {
  validateTextLinks({...g,edges:[...g.edges, {...e, id:(e as {id?:string}).id ?? crypto.randomUUID()}]}, types);
}
function editorRowHeight(node: Node, types: NodeCatalog) {
  const p = ports(node, types);
  return 150 + Math.max(Object.keys(p.inputs ?? {}).length, Object.keys(p.outputs ?? {}).length) * 42;
}

// 连线决定列深，同列节点决定居中偏移。始终从编辑前的图补齐未拖动节点的坐标。
export function preservePositions(graph: Graph, path: string[], types: NodeCatalog, layout: Layout) {
  let fallback: Layout | undefined;
  for (const { id } of graph.nodes) {
    const key = [...path, id].join('/');
    layout[key] ??= (fallback ??= place(graph, types, false))[id];
  }
}

export function draftForEdit(draft: Workflow, path: string[], types: NodeCatalog) {
  const next = structuredClone(draft);
  const layout = next.layout ?? {};
  preservePositions(subgraph(draft, path), path, types, layout);
  return { ...next, layout };
}

export function nextNodePosition(graph: Graph, layout: Layout, types: NodeCatalog) {
  // 卡片宽 252px，至少留出两行端口的高度，容纳记忆池等自定义卡片。
  const cardWidth = 252;
  const minimumStep = 150 + 2 * 42;
  let y = 0;
  for (const node of graph.nodes) {
    const pos = layout[node.id];
    if (Math.abs(pos.x) < cardWidth)
      y = Math.max(y, pos.y + Math.max(minimumStep, editorRowHeight(node, types)));
  }
  return { x: 0, y };
}

export function place(g: Graph, types: NodeCatalog, runtime: boolean) {
  const depth = new Map<string, number>();
  for (let i = 0; i < g.nodes.length; i++) {
    let changed = false;
    for (const e of g.edges)
      if (e.kind !== 'feedback') {
        const next = (depth.get(from(e)) ?? 0) + 1;
        if ((depth.get(to(e)) ?? 0) < next) {
          depth.set(to(e), next);
          changed = true;
        }
      }
    if (!changed) break;
  }
  const widths = new Map<number, number>(),
    heights = new Map<number, number>(),
    top = new Map<number, number>();
  for (const n of g.nodes) {
    const level = depth.get(n.id) ?? 0;
    widths.set(level, (widths.get(level) ?? 0) + 1);
    heights.set(level, Math.max(heights.get(level) ?? 0, runtime ? 152 : editorRowHeight(n, types)));
  }
  let y = 0;
  for (const l of [...widths.keys()].sort((a, b) => a - b)) {
    top.set(l, y);
    y += heights.get(l)!;
  }
  const offsets = new Map<number, number>();
  return Object.fromEntries(
    g.nodes.map((n) => {
      const level = depth.get(n.id) ?? 0;
      const step = runtime ? 288 : 340;
      const x = offsets.get(level) ?? (-(widths.get(level)! - 1) * step) / 2;
      offsets.set(level, x + step);
      const pos = runtime
        ? { x, y: top.get(level)! }
        : { x: level * 370, y: (x / step) * heights.get(level)! };
      return [n.id, pos];
    }),
  );
}

export type Layout = NonNullable<Workflow['layout']>;
export type Selection = { graph: Graph; layout: Layout };

export function subgraph(draft: Workflow, path: string[]) {
  return path.reduce((g, id) => g.nodes.find((n) => n.id === id)!.config.graph as Graph, draft.graph);
}

export function copyNodes(draft: Workflow, path: string[], ids: string[], positions: Layout): Selection {
  const current = subgraph(draft, path);
  const graph = {
    nodes: current.nodes.filter((n) => ids.includes(n.id)),
    edges: current.edges.filter((e) => ids.includes(from(e)) && ids.includes(to(e))),
  };
  const prefix = path.length ? path.join('/') + '/' : '';
  const layout: Layout = {};
  for (const [key, pos] of Object.entries(draft.layout ?? {})) {
    if (!key.startsWith(prefix)) continue;
    const local = key.slice(prefix.length);
    if (ids.includes(local.split('/')[0])) layout[local] = pos;
  }
  for (const id of ids) layout[id] ??= positions[id];
  return structuredClone({ graph, layout });
}

// Only top-level IDs change. A child graph owns its own IDs, edges and coordinates.
export function pasteNodes(draft: Workflow, path: string[], selection: Selection, offset: number) {
  const { graph, layout } = structuredClone(selection);
  const current = subgraph(draft, path);
  const ids = new Map(graph.nodes.map((n) => [n.id, n.type + '-' + crypto.randomUUID().slice(0, 8)]));
  const names = [...current.nodes];
  for (const n of graph.nodes) {
    n.id = ids.get(n.id)!;
    if (n.type === 'memory') {
      n.config.name = nextMemoryName(names);
      names.push(n);
    }
  }
  for (const e of graph.edges) {
    if (e.id) e.id = crypto.randomUUID();
    if (Array.isArray(e.from) && Array.isArray(e.to)) {
      e.from[0] = ids.get(e.from[0])!;
      e.to[0] = ids.get(e.to[0])!;
    } else {
      e.from = ids.get(from(e))!;
      e.to = ids.get(to(e))!;
    }
  }
  current.nodes.push(...graph.nodes);
  current.edges.push(...graph.edges);
  draft.layout ??= {};
  for (const [key, pos] of Object.entries(layout)) {
    const [top, ...rest] = key.split('/');
    draft.layout[[...path, ids.get(top), ...rest].join('/')] = rest.length
      ? pos
      : { x: pos.x + offset, y: pos.y + offset };
  }
  return [...ids.values()];
}

export function removeNodes(draft: Workflow, path: string[], ids: string[]) {
  const current = subgraph(draft, path);
  current.nodes = current.nodes.filter((n) => !ids.includes(n.id));
  current.edges = current.edges.filter((e) => !ids.includes(from(e)) && !ids.includes(to(e)));
  const keys = ids.map((id) => [...path, id].join('/'));
  for (const key of Object.keys(draft.layout ?? {}))
    if (keys.some((k) => key === k || key.startsWith(k + '/'))) delete draft.layout![key];
}

const toolTitles: Record<string, string> = {
  read_file: '读取文件',
  write_file: '写入文件',
  glob: '查找文件',
  grep: '搜索内容',
  apply_patch: '应用补丁',
  ask_user: '询问用户',
  shell: '终端命令',
};
export function titleFor(t: { type: string; title: string; name: string }) {
  return t.type === 'tool' ? (toolTitles[t.name] ?? t.title) : t.title;
}

export function nodeKind(n: Node, types: NodeCatalog) {
  if (n.type === 'agent' && n.config.mode === 'supervisor') return supervisorKind;
  const meta = types.nodes.find(
    (t) => t.type === n.type && ((n.type !== 'module' && n.type !== 'tool') || n.config.name === t.name),
  );
  return meta ? titleFor(meta) : '模块';
}

export function nodeTitle(n: Node, types: NodeCatalog) {
  if (n.type === 'agent' && n.config.mode === 'supervisor') return supervisorTitle(n.label);
  if (n.type === 'memory' && typeof n.config.name === 'string') return n.config.name.trim();
  if (String(n.type) === 'call') {
    const target = resolveCallTarget(n.config, types.projectWorkflows);
    if (target.resource) return target.workflowName;
    return n.label || nodeKind(n, types);
  }
  if (n.type === 'module') {
    if (n.label && n.label.trim()) return n.label.trim();
  }
  if (n.label) return n.label;
  if (n.type === 'agent') {
    const definition = resolveAgentDefinition(n.config, types.agents);
    if (definition && typeof definition.name === 'string' && definition.name) return definition.name;
  }
  return String((n.config.definition as Record<string, unknown>)?.name || nodeKind(n, types));
}
