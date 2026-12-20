import type { Graph, Workflow } from '@weave/contracts';
import { type TextPort } from '@weave/workflow/graph';
import { from, to, subgraph } from './graph';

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
