import type { Graph, Node, Edge, Workflow, Shape, Ports, Values } from '@weave/contracts';
import { discussionPorts, hasTextPorts, prepareTextGraph, textParameters, type TextGraph, portTypes, source, target, executionEdges, memoryAccess, validateMemoryEdge, type MemoryEdge } from '@weave/workflow/graph';
import type { NodeCatalog } from '../api/index';
import { agentPortsFromConfig, resolveAgentDefinition } from '../library/agentLogic';
import {
  resolveCallTarget,
  resolveProjectModuleTarget,
  safeGraphEndpoints,
} from './moduleLogic';
const placeholder = /\{\{\s*([\p{L}\p{N}_:.-]+)(\?)?\s*\}\}/gu;
function configuredInputs(n: Node, fallback: Ports): Ports {
  const value = n.config.inputs;
  if (value === undefined) return fallback;
  if (Array.isArray(value)) return portTypes(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const result: Ports = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string') result[k] = v;
  return result;
}
function optionalInput(n: Node) {
  return n.config.required === false && n.config.defaultValue === undefined;
}
export function templatePorts(n: Node): Ports {
  if (n.config.inputs !== undefined) return configuredInputs(n, {});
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
export function nextMemoryName(nodes: readonly Node[]) {
  const names = new Set(nodes.filter(({ type }) => type === 'memory').map(({ config }) => String(config.name).trim()));
  let number = 1;
  while (names.has('记忆池 ' + number)) number++;
  return '记忆池 ' + number;
}
export function ports(n: Node, types: NodeCatalog): Shape {
  const config = n.config;
  if (['normal','summary','supervisor'].includes(String(config.mode)) && n.type==='agent') return {inputs:portTypes(config.inputs),outputs:{text:'String'}};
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
  if (n.type === 'agent' && config.execution)
    return { inputs: { work: 'JSON' }, outputs: { submission: 'JSON' } };
  if (n.type === 'agent') {
    const derived = agentPortsFromConfig(config, types.agents);
    if (derived) return derived;
    return { inputs: { task: 'String' }, outputs: { text: 'String', data: 'JSON' } };
  }
  if (String(n.type) === 'call') {
    const target = resolveCallTarget(config, types.projectWorkflows);
    return target.resource
      ? safeGraphEndpoints(target.resource.value.graph)
      : { inputs: {}, outputs: {} };
  }
  if (n.type === 'module') {
    const target = resolveProjectModuleTarget(config, types.projectModules);
    if (target.known)
      return target.resource
        ? safeGraphEndpoints(target.resource.value.graph)
        : { inputs: {}, outputs: {} };
    // Generated stage nodes (design-check / plan-author / ...) embed their ports in config.
    const embedded = embeddedPorts(config);
    if (embedded) return embedded;
  }
  if (n.type === 'module' && config.name === 'task-prepare')
    return {
      inputs: {
        base: 'String',
        ...Object.fromEntries(((config.dependencies as string[]) ?? []).map((id) => [id, 'JSON'])),
      },
      outputs: { work: 'JSON' },
    };
  if (n.type === 'module' && config.name === 'task-collect')
    return { inputs: { submission: 'JSON' }, outputs: { result: 'JSON' } };
  if (n.type === 'start') return { inputs: {}, outputs: portTypes(config.outputs) };
  if (n.type === 'end') return { inputs: portTypes(config.inputs), outputs: {} };
  if (n.type === 'condition')
    return {
      inputs: (config.inputs as Ports) ?? {},
      outputs: { ...(config.inputs as Ports), result: 'Boolean' },
    };
  if (n.type === 'input' || n.type === 'file' || n.type === 'directory') {
    const type =
      n.type === 'file'
        ? 'File'
        : n.type === 'directory'
          ? 'Directory'
          : String(config.inputType ?? 'String');
    return { inputs: {}, outputs: { value: type + (optionalInput(n) ? '?' : '') } };
  }
  if (n.type === 'text') return { inputs: {}, outputs: { text: 'String' } };
  if (n.type === 'template') return { inputs: templatePorts(n), outputs: { text: 'String' } };
  if (n.type === 'result')
    return { inputs: configuredInputs(n, { text: 'String?', data: 'JSON?' }), outputs: {} };
  if (n.type === 'concat')
    return {
      inputs: configuredInputs(n, { a: 'String', b: 'String' }),
      outputs: { text: 'String' },
    };
  if (n.type === 'extract')
    return { inputs: { value: 'JSON' }, outputs: { value: 'JSON', text: 'String' } };
  if (n.type === 'branch') {
    const inputs = configuredInputs(n, { value: 'String' });
    return { inputs, outputs: { ...inputs, result: 'String' } };
  }
  if (n.type === 'merge' || n.type === 'wait' || n.type === 'loop') {
    const inputs = configuredInputs(n, { a: 'String?', b: 'String?' });
    return { inputs, outputs: inputs };
  }
  if (n.type === 'question') return { inputs: {}, outputs: { answer: 'String' } };
  if (n.type === 'confirm') return { inputs: {}, outputs: { confirmed: 'Boolean', answer: 'String' } };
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
  if (old.kind === 'feedback') throw Error('反馈连线请使用改接表单修改。');
  if (!connection.source || !connection.target) throw Error('请选择有效的起点和终点。');
  let next: Edge;
  if (old.kind === 'memory') {
    const access = memoryConnection(connection);
    if (!access) throw Error('请选择记忆端口。');
    next = access;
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
  if (hasTextPorts(g)) {
    validateTextLinks({...g,edges:[...g.edges, {...e, id:(e as {id?:string}).id ?? crypto.randomUUID()}]}, types);
    return;
  }
  if (e.kind === 'memory') return validateMemoryEdge(g, e);
  const a = g.nodes.find((n) => n.id === from(e)),
    b = g.nodes.find((n) => n.id === to(e));
  if (!a || !b || a === b || a.type === 'end' || b.type === 'start')
    throw Error('请选择有效的起点和终点。');
  if (a.type === 'memory' || b.type === 'memory') throw Error('记忆池只接受记忆授权连线。');
  const choice = 'case' in e ? e.case : undefined;
  if (choice !== undefined) {
    if (e.kind === 'feedback' || a.type !== 'branch') throw Error('仅分支节点可以按分支出口连接。');
    if (e.when !== undefined) throw Error('分支出口不能同时设置条件分支。');
    const cases = Array.isArray(a.config.cases)
      ? (a.config.cases as { name?: unknown }[])
          .map((c) => c?.name)
          .filter((n): n is string => typeof n === 'string')
      : [];
    if (!cases.includes(choice) && choice !== String(a.config.fallback ?? 'none'))
      throw Error('分支出口“' + choice + '”不存在。');
  }
  if (e.kind !== 'feedback' && e.when !== undefined && a.type !== 'condition')
    throw Error('仅条件节点可以按是/否分支连接。');
  if (e.kind === 'data') {
    const output = ports(a, types).outputs[e.from[1]],
      input = ports(b, types).inputs[e.to[1]];
    if (!input || !output || output.replace(/\?$/, '') !== input.replace(/\?$/, ''))
      throw Error(e.from.join('.') + ' 输出为 ' + output + '，' + e.to.join('.') + ' 需要 ' + input);
    if (g.edges.some((edge) => edge.kind === 'data' && edge.to[0] === b.id && edge.to[1] === e.to[1]))
      throw Error('该输入已连接，请先移除原连线。');
  }
  if (e.kind === 'feedback' && a.type !== 'condition') throw Error('仅条件节点可以返回上一轮。');
  if (e.kind !== 'feedback') {
    const seen = new Set([b.id]);
    const edges = executionEdges(g);
    for (const id of seen)
      for (const edge of edges) if (edge.kind !== 'feedback' && from(edge) === id) seen.add(to(edge));
    if (seen.has(a.id)) throw Error('普通连线不能形成环。');
  }
  if (g.edges.some((edge) =>
    edge.kind === 'control' && e.kind === 'control'
      ? edge.from === e.from && edge.to === e.to && edge.when === e.when && edge.case === e.case
      : JSON.stringify(edge) === JSON.stringify(e),
  )) throw Error('连线已存在。');
}
function editorRowHeight(node: Node, types: NodeCatalog) {
  const p = ports(node, types);
  return 150 + Math.max(Object.keys(p.inputs ?? {}).length, Object.keys(p.outputs ?? {}).length) * 42;
}

// 在改图前固定当前层的隐式坐标，避免新增节点改变同列的居中偏移。
export function draftForAddition(draft: Workflow, path: string[], types: NodeCatalog) {
  const next = structuredClone(draft);
  const graph = subgraph(next, path);
  const layout: Layout = next.layout ?? {};
  let fallback: Layout | undefined;
  for (const { id } of graph.nodes) {
    const key = [...path, id].join('/');
    layout[key] ??= (fallback ??= place(graph, types, false))[id];
  }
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
    const owner = n.config.ownerNodeId;
    if (typeof owner === 'string' && ids.has(owner)) n.config.ownerNodeId = ids.get(owner);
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
  const meta = types.nodes.find(
    (t) => t.type === n.type && ((n.type !== 'module' && n.type !== 'tool') || n.config.name === t.name),
  );
  // Internal generated stage modules carry their own embedded ports and display label.
  if (!meta && n.type === 'module' && n.label?.trim() && embeddedPorts(n.config)) return n.label.trim();
  return meta
    ? titleFor(meta)
    : ({ 'task-prepare': '准备任务', 'task-collect': '收集成果' }[String(n.config.name)] ?? '模块');
}

/** Embedded public ports of internal stage module nodes; absent for user payload configs. */
function embeddedPorts(config: Values): Shape | undefined {
  const inputs = config.inputs;
  const outputs = config.outputs;
  const valid = (value: unknown): value is Ports =>
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((item) => typeof item === 'string');
  if (inputs === undefined && outputs === undefined) return undefined;
  if (inputs !== undefined && !valid(inputs)) return undefined;
  if (outputs !== undefined && !valid(outputs)) return undefined;
  return { inputs: { ...(inputs as Ports | undefined) }, outputs: { ...(outputs as Ports | undefined) } };
}

export function nodeTitle(n: Node, types: NodeCatalog) {
  if (n.type === 'memory' && typeof n.config.name === 'string') return n.config.name.trim();
  if (String(n.type) === 'call') {
    const target = resolveCallTarget(n.config, types.projectWorkflows);
    if (target.resource) return target.workflowName;
    return n.label || nodeKind(n, types);
  }
  if (n.type === 'module') {
    const target = resolveProjectModuleTarget(n.config, types.projectModules);
    if (target.known) return target.moduleName || n.label || nodeKind(n, types);
    if (n.label && n.label.trim()) return n.label.trim();
  }
  if (n.label) return n.label;
  if (n.type === 'agent') {
    const definition = resolveAgentDefinition(n.config, types.agents);
    if (definition && typeof definition.name === 'string' && definition.name) return definition.name;
  }
  return String((n.config.definition as Record<string, unknown>)?.name || nodeKind(n, types));
}
