import { endpoints, type Graph, type Ports } from '@weave/workflow';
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
    return endpoints(graph);
  } catch {
    return;
  }
}

export function resolveProjectModule(
  catalog: Catalog,
  name: unknown,
  version?: unknown,
): ProjectModuleTarget | undefined {
  if (typeof name !== 'string' || !name.trim()) return;
  const id = name.trim();
  const valid = (catalog.projectModules ?? []).filter(
    (row) => row.id === id && !!moduleGraphOf(row.value),
  );
  if (!valid.length) return;
  if (version !== undefined) {
    if (
      !Number.isSafeInteger(version) ||
      (version as number) < 1 ||
      !valid.some((row) => row.version === version)
    )
      throw Error('VERSION_UNAVAILABLE ' + id + '@' + String(version));
    const found = valid.find((row) => row.version === version)!;
    return {
      id,
      version: found.version,
      value: found.value,
      graph: moduleGraphOf(found.value)!,
    };
  }
  const latest = valid.reduce((best, row) => (row.version > best.version ? row : best));
  return {
    id,
    version: latest.version,
    value: latest.value,
    graph: moduleGraphOf(latest.value)!,
  };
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

export type RecursionRoot = { id: string; name?: string; version?: number; graph: Graph };

/**
 * Detect call/module recursion before a workflow starts. Missing targets and versions are
 * reported with the same codes used by normal graph validation.
 */
export function checkWorkflowRecursion(catalog: Catalog, root: RecursionRoot): void {
  type Frame = {
    key: string;
    kind: 'workflow' | 'module';
    id: string;
    version?: number;
    label: string;
  };
  const active: Frame[] = [{ key: '', kind: 'workflow', id: root.id, version: root.version, label: workflowCallLabel(root.id, root.name) }];
  active[0].key = `workflow:${root.id}@${root.version ?? '*'}`;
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
          version: target.version,
          label: workflowCallLabel(target.id, target.value?.name),
          graph: target.value?.graph as Graph,
        });
        continue;
      }
      if (node.type === 'module') {
        const target = resolveProjectModule(catalog, node.config?.name, node.config?.implementation);
        if (!target) continue;
        enter({
          kind: 'module',
          id: target.id,
          version: target.version,
          label: moduleCallLabel(target.id, target.value?.name),
          graph: target.graph,
        });
      }
    }
  };
  const enter = (next: {
    kind: 'workflow' | 'module';
    id: string;
    version?: number;
    label: string;
    graph: Graph;
  }) => {
    const key = `${next.kind}:${next.id}@${next.version}`;
    let at = active.findIndex((entry) => entry.key === key);
    if (
      at < 0 &&
      root.version === undefined &&
      next.kind === 'workflow' &&
      next.id === root.id
    )
      at = active.findIndex(
        (entry) => entry.kind === 'workflow' && entry.id === root.id && entry.version === undefined,
      );
    if (at >= 0) {
      const path = [...active.map((entry) => entry.label), next.label];
      throw Error('WORKFLOW_RECURSION ' + path.join(' -> '));
    }
    if (done.has(key)) return;
    active.push({ key, kind: next.kind, id: next.id, version: next.version, label: next.label });
    visit(next.graph);
    active.pop();
    done.add(key);
  };
  visit(root.graph);
}
