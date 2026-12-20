import type { Graph, Node, Workflow } from '@weave/contracts';
import { type TextPort } from '@weave/workflow/graph';
import type { NodeCatalog } from '../api/index';
import { from, to, subgraph, ports, place } from './graph';

const fresh = () => 'id-' + crypto.randomUUID();

/** Preserve explicit interfaces. Only lift local inputs that have no scheduling dependencies. */
export function workflowModule(source: Workflow, name: string): Workflow {
  const { graph, layout } = structuredClone(source);
  if (!graph.nodes.some(n => n.type === 'start')) {
    const scheduled = new Set(graph.edges.filter(e => e.kind !== 'data').flatMap(e => [from(e), to(e)]));
    const inputs = graph.nodes.filter(n => n.type === 'input' && !scheduled.has(n.id));
    const ids = new Set(inputs.map(n => n.id));
    const start = inputs[0]?.id ?? fresh();
    const labels = new Set<string>();
    const outputs: TextPort[] = inputs.map(({ id, label, config }) => {
      const base = label?.trim().normalize('NFC') || '用户输入';
      let title = base;
      for (let i = 2; labels.has(title); i++) title = base + ' ' + i;
      labels.add(title);
      if (layout && id !== start) delete layout[id];
      return {
        id, label: title, default: config.value as string,
        ...(typeof config.description === 'string' && { description: config.description }),
      };
    });
    graph.nodes = graph.nodes.filter(n => !ids.has(n.id));
    graph.nodes.unshift({ id: start, type: 'start', config: { outputs } });
    for (const edge of graph.edges) {
      if (edge.kind === 'data' && ids.has(edge.from[0])) edge.from = [start, edge.from[0]];
    }
  }
  return { name, graph, layout };
}

function assertNoCycle(graph: Graph) {
  const next = new Map(graph.nodes.map((n) => [n.id, new Set<string>()]));
  for (const edge of graph.edges) {
    if (edge.kind === 'feedback' || edge.kind === 'memory') continue;
    next.get(from(edge))?.add(to(edge));
  }
  const stack = new Set<string>();
  function visit(id: string) {
    if (stack.has(id)) throw Error('封装后会形成循环依赖，请扩选中间节点。');
    stack.add(id);
    for (const child of next.get(id) ?? []) visit(child);
    next.delete(id);
    stack.delete(id);
  }
  for (const id of next.keys()) visit(id);
}

/** Build an isolated candidate. The editor owns confirmation and a single history entry. */
export function wrapSelection(source: Workflow, path: string[], selection: string[], types: NodeCatalog) {
  const draft = structuredClone(source),
    parent = subgraph(draft, path);
  const picked = new Set(selection);
  const nodes = parent.nodes.filter((n) => picked.has(n.id));
  if (
    !nodes.length ||
    nodes.length !== picked.size ||
    nodes.some((n) => n.type === 'start' || n.type === 'end')
  )
    throw Error('请选择同一层内的普通节点，入口和出口不能封装。');
  for (const n of parent.nodes) {
    const owner = n.config.ownerNodeId;
    if (typeof owner === 'string' && picked.has(owner) !== picked.has(n.id))
      throw Error('请同时选择编排器与总结节点 ' + owner + '、' + n.id);
  }
  const id = fresh(),
    start = fresh(),
    end = fresh();
  const inputs: TextPort[] = [],
    outputs: TextPort[] = [];
  const inner: Graph = {
    nodes: [
      { id: start, type: 'start', config: { outputs: inputs } },
      ...nodes,
      { id: end, type: 'end', config: { inputs: outputs } },
    ],
    edges: [],
  };
  const outer: Graph['edges'] = [];
  const groups = new Map<string, string>();
  for (const edge of parent.edges) {
    const a = picked.has(from(edge)),
      b = picked.has(to(edge));
    if (a === b) {
      (a ? inner.edges : outer).push(edge);
      continue;
    }
    if (edge.kind !== 'data' || edge.when !== undefined || edge.case !== undefined)
      throw Error('不能跨层保留这条依赖，请扩选 ' + from(edge) + '、' + to(edge));
    const list = a ? outputs : inputs;
    const key = JSON.stringify(edge.from);
    let port = groups.get(key);
    if (!port) {
      const [nodeId, name] = edge.from;
      const origin = parent.nodes.find((n) => n.id === nodeId)!;
      const type = ports(origin, types).outputs[name];
      if (type !== 'String' && type !== 'String?') throw Error('无法封装非文本端口 ' + key);
      let label = name,
        suffix = 2;
      while (list.some((p) => p.label === label)) label = name + ' ' + suffix++;
      port = fresh();
      list.push({ id: port, label, required: type === 'String' });
      groups.set(key, port);
      if (a) inner.edges.push({ id: fresh(), kind: 'data', from: edge.from, to: [end, port] });
      else outer.push({ id: fresh(), kind: 'data', from: edge.from, to: [id, port] });
    }
    if (a) outer.push({ ...edge, from: [id, port] });
    else inner.edges.push({ ...edge, from: [start, port] });
  }
  const layout = (draft.layout ??= {}),
    prefix = path.length ? path.join('/') + '/' : '';
  const fallback = place(parent, types, false);
  const positions = nodes.map((n) => layout[prefix + n.id] ?? fallback[n.id]);
  const x = Math.min(...positions.map((p) => p.x)),
    y = Math.min(...positions.map((p) => p.y));
  const local = prefix + id + '/';
  for (const [k, pos] of Object.entries(layout)) {
    if (!k.startsWith(prefix) || !picked.has(k.slice(prefix.length).split('/')[0])) continue;
    layout[local + k.slice(prefix.length)] = pos;
    delete layout[k];
  }
  nodes.forEach((n, i) => {
    layout[local + n.id] = { x: positions[i].x - x + 370, y: positions[i].y - y };
  });
  layout[local + start] = { x: 0, y: 0 };
  layout[local + end] = { x: Math.max(...positions.map((p) => p.x)) - x + 740, y: 0 };
  layout[prefix + id] = { x, y };
  const instance: Node = {
    id,
    type: 'module',
    label: '组合模块',
    config: { kind: 'composite', graph: inner },
  };
  parent.nodes = [...parent.nodes.filter((n) => !picked.has(n.id)), instance];
  parent.edges = outer;
  assertNoCycle(parent);
  assertNoCycle(inner);
  return { draft, id, inputs, outputs };
}

export function removePort(
  source: Workflow,
  path: string[],
  nodeId: string,
  port: string,
  replacement?: string,
) {
  const draft = structuredClone(source),
    layer = subgraph(draft, path);
  const node = layer.nodes.find((n) => n.id === nodeId);
  if (!node || !['start', 'end', 'concat', 'agent', 'condition', 'merge', 'wait'].includes(node.type)) throw Error('找不到端口节点');
  const start = node.type === 'start',
    key = start ? 'outputs' : 'inputs';
  const list = node.config[key] as TextPort[];
  if (
    !list.some((p) => p.id === port) ||
    replacement === port ||
    (replacement && !list.some((p) => p.id === replacement))
  )
    throw Error('请选择有效的替代端口');
  node.config[key] = list.filter((p) => p.id !== port);
  const effects: string[] = [];
  const predicate = node.config.predicate as Record<string, unknown> | undefined;
  if (predicate?.input === port || node.config.passThrough === port) {
    if (!replacement) throw Error('请先改选判断和透传端口，或指定替代端口。');
    if (predicate?.input === port) predicate.input = replacement;
    if (node.config.passThrough === port) node.config.passThrough = replacement;
    effects.push('判断或透传来源 ' + port + ' → ' + replacement);
  }
  function remap(graph: Graph, id: string, side: 'from' | 'to', scope: string) {
    const occupied = new Set<string>();
    graph.edges = graph.edges.filter((e) => {
      if (!Array.isArray(e.from) || !Array.isArray(e.to) || e.kind === 'memory') return true;
      if (e[side][0] === id && e[side][1] === port) {
        effects.push(scope + ' ' + e.from.join('.') + ' → ' + e.to.join('.'));
        if (!replacement) return false;
        (e[side] as [string,string])[1] = replacement;
      }
      const target = JSON.stringify(e.to);
      if (occupied.has(target)) throw Error('替代端口已经接线，请选择其他端口。');
      occupied.add(target);
      return true;
    });
  }
  remap(layer, nodeId, start ? 'from' : 'to', '当前图');
  if (node.type === 'wait') remap(layer, nodeId, 'from', '等待输出');
  if (path.length && (start || node.type === 'end'))
    remap(subgraph(draft, path.slice(0, -1)), path.at(-1)!, start ? 'to' : 'from', '父图');
  return { draft, effects };
}
