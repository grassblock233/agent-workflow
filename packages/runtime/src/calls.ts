import { portTypes, endpoints, type Graph, type Ports } from '@weave/workflow';

/** A project module is callable only when its resource carries a complete start/end graph. */
export function moduleGraphOf(value: unknown): Graph | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const graph = (value as { graph?: unknown }).graph as Graph | undefined;
  if (
    !graph ||
    typeof graph !== 'object' ||
    Array.isArray(graph) ||
    !Array.isArray(graph.nodes) ||
    !Array.isArray(graph.edges)
  )
    return;
  if (
    !graph.nodes.some((node) => node && node.type === 'start') ||
    !graph.nodes.some((node) => node && node.type === 'end')
  )
    return;
  try {
    endpoints(graph);
  } catch {
    return;
  }
  return graph;
}

export function modulePortsOf(value: unknown): { inputs: Ports; outputs: Ports } | undefined {
  const graph = moduleGraphOf(value);
  if (!graph) return;
  try {
    const shape = endpoints(graph);
    return { inputs: portTypes(shape.inputs), outputs: portTypes(shape.outputs) };
  } catch {
    return;
  }
}
