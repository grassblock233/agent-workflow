import type { Edge, Graph, Node } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { binaryNode, from, memoryAccessLabel, nodeTitle, ports, textBranch, to } from './graph';
import { resolveCallTarget } from './moduleLogic';

type Link = { kind: string; source: string; target: string };
export type DeleteImpact = {
  names: string[];
  links: Link[];
  missing: string[];
};

// The outer inputs of a composite or a workflow call are its entry's outputs.
function portList(node: Node, input: boolean, types: NodeCatalog) {
  const child = node.config.kind === 'composite' || node.type === 'subgraph'
    ? node.config.graph as Graph | undefined
    : node.type === 'call' ? resolveCallTarget(node.config, types.projectWorkflows).resource?.value.graph : undefined;
  const list = child
    ? child.nodes.find((n) => n.type === (input ? 'start' : 'end'))?.config[input ? 'outputs' : 'inputs']
    : node.config[input || node.type === 'wait' ? 'inputs' : 'outputs'];
  return Array.isArray(list) ? list : [];
}

function inputKey(edge: Extract<Edge, { kind: 'data' }>) {
  return JSON.stringify(edge.to);
}

/** Only report inputs that lose their last connection in this deletion. */
export function deleteImpact(graph: Graph, ids: string[], types: NodeCatalog): DeleteImpact {
  const removed = new Set(ids);
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const titles = new Map(graph.nodes.map((n) => [n.id, nodeTitle(n, types) || n.id]));
  const counts = new Map<string, number>();
  for (const title of titles.values()) counts.set(title, (counts.get(title) ?? 0) + 1);
  function name(id: string) {
    const title = titles.get(id) ?? id;
    return (counts.get(title) ?? 0) > 1 ? title + '（' + id + '）' : title;
  }
  function endpoint(id: string, input: boolean, port: string) {
    const node = nodes.get(id);
    if (!node) return name(id);
    const label = !input && binaryNode(node) && (port === 'yes' || port === 'no')
      ? port === 'yes' ? '是' : '否'
      : portList(node, input, types).find((p) => p.id === port)?.label;
    return name(id) + ' · ' + (label || port);
  }

  const remaining = new Set<string>();
  const affected = graph.edges.filter((edge) => {
    if (removed.has(from(edge)) || removed.has(to(edge))) return true;
    if (edge.kind === 'data') remaining.add(inputKey(edge));
    return false;
  });
  const missing = new Map<string, string>();
  const links = affected.map((edge): Link => {
    const a = from(edge);
    const b = to(edge);
    if (edge.kind === 'data') {
      const port = edge.to[1];
      const target = endpoint(b, true, port);
      const node = nodes.get(b);
      if (node && !removed.has(b) && !node.config.disabled && !remaining.has(inputKey(edge))) {
        const field = portList(node, true, types).find((p) => p.id === port);
        const type = ports(node, types).inputs[port];
        const constants = node.config.constants;
        const fixed = constants && typeof constants === 'object' && Object.hasOwn(constants, port);
        if (type && !type.endsWith('?') && field?.default === undefined && !fixed)
          missing.set(inputKey(edge), target);
      }
      return { kind: '数据', source: endpoint(a, false, edge.from[1]), target };
    }
    if (edge.kind === 'memory')
      return { kind: '记忆授权 · ' + memoryAccessLabel[edge.from[1]], source: name(a), target: name(b) };
    const branch = textBranch(edge);
    return {
      kind: edge.kind === 'feedback' ? '回边' : '控制',
      source: branch ? endpoint(a, false, branch) : name(a),
      target: Array.isArray(edge.to) ? endpoint(b, true, edge.to[1]) : name(b),
    };
  });
  return { names: [...removed].map(name), links, missing: [...missing.values()] };
}
