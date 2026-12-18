import { memoryConfig, type Graph } from '@weave/workflow/graph';

export function memoryGrants(graph: Graph, nodeId: string) {
  return graph.edges.flatMap((edge) => {
    if (edge.kind !== 'memory' || edge.to[0] !== nodeId) return [];
    const [poolId, access] = edge.from;
    const pool = graph.nodes.find(({ id }) => id === poolId);
    if (pool?.type !== 'memory') return [];
    return [{ nodeId: poolId, access, ...memoryConfig(pool.config) }];
  });
}

export function memoryEnvironment(grants: ReturnType<typeof memoryGrants>) {
  if (!grants.length) return [];
  return [
    '本帧获授权的记忆池（用途为描述性材料）：' +
      JSON.stringify(grants.map(({ name, description, access }) => ({ name, description, access }))),
  ];
}
