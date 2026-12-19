import { portTypes, endpoints, type Graph, type Ports } from '@weave/workflow';
import type { Catalog, ProjectModule, Resource, Workflow } from '@weave/contracts';

export type ProjectModuleTarget = {
  id: string;
  version: number;
  value: ProjectModule;
  graph: Graph;
};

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
    const shape=endpoints(graph);
    return {inputs:portTypes(shape.inputs),outputs:portTypes(shape.outputs)};
  } catch {
    return;
  }
}

export function resolveProjectModule(
  catalog: Catalog,
  name: unknown,
): ProjectModuleTarget | undefined {
  if (typeof name !== 'string' || !name.trim()) return;
  const id = name.trim();
  const found = (catalog.projectModules ?? []).find(
    (row) => row.id === id && !!moduleGraphOf(row.value),
  );
  if (!found) return;
  return { id, version: found.version, value: found.value, graph: moduleGraphOf(found.value)! };
}

export function resolveProjectWorkflow(
  catalog: Catalog,
  workflowId: unknown,
): Resource<Workflow> {
  if (typeof workflowId !== 'string' || !workflowId.trim()) throw Error('INVALID_WORKFLOW');
  const id = workflowId.trim();
  const list = (catalog.projectWorkflows ?? []).filter((row) => row.id === id);
  if (!list.length) throw Error('RESOURCE_NOT_FOUND workflow/' + id);
  return list.reduce((best, row) => (row.version > best.version ? row : best));
}

function named(name: unknown, id: string): string {
  return typeof name === 'string' && name.trim() && name.trim() !== id
    ? name.trim() + ' (' + id + ')'
    : id;
}
export function workflowCallLabel(id: string, name?: unknown): string {
  return named(name, id);
}
export function moduleCallLabel(id: string, name?: unknown): string {
  const base = named(name, id);
  return base === id ? '模块 ' + id : '模块 ' + base;
}

export type RecursionRoot = { id: string; name?: string; graph: Graph };

/**
 * Detect call/module recursion before a workflow starts. Missing targets and versions are
 * reported with the same codes used by normal graph validation.
 */
export function checkWorkflowRecursion(catalog: Catalog, root: RecursionRoot): void {
  type Frame = { key: string; kind: 'workflow' | 'module'; id: string; label: string };
  const active: Frame[] = [
    { key: `workflow:${root.id}`, kind: 'workflow', id: root.id, label: workflowCallLabel(root.id, root.name) },
  ];
  const done = new Set<string>();
  const visit = (graph: Graph | undefined) => {
    if (!Array.isArray(graph?.nodes)) return;
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object' || node.config?.disabled === true) continue;
      if (node.type === 'subgraph' && node.config?.graph) {
        visit(node.config.graph as Graph);
        continue;
      }
      if (node.type === 'call') {
        const target = resolveProjectWorkflow(catalog, node.config?.workflowId);
        enter({
          kind: 'workflow',
          id: target.id,
          label: workflowCallLabel(target.id, target.value?.name),
          graph: target.value?.graph as Graph,
        });
        continue;
      }
      if (node.type === 'module' && node.config.kind !== 'atomic') {
        if (node.config?.implementation !== undefined) throw Error('INVALID_VERSION');
        const target = resolveProjectModule(catalog, node.config?.name);
        if (!target) continue;
        enter({
          kind: 'module',
          id: target.id,
          label: moduleCallLabel(target.id, target.value?.name),
          graph: target.graph,
        });
      }
    }
  };
  const enter = (next: { kind: 'workflow' | 'module'; id: string; label: string; graph: Graph }) => {
    const key = `${next.kind}:${next.id}`;
    const at = active.findIndex((entry) => entry.key === key);
    if (at >= 0) {
      const path = [...active.map((entry) => entry.label), next.label];
      throw Error('WORKFLOW_RECURSION ' + path.join(' -> '));
    }
    if (done.has(key)) return;
    active.push({ key, kind: next.kind, id: next.id, label: next.label });
    visit(next.graph);
    active.pop();
    done.add(key);
  };
  visit(root.graph);
}
