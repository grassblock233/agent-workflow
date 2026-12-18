import type {
  Graph,
  NodeType,
  Ports,
  ProjectInfo,
  ProjectModule,
  Resource,
  Shape,
  Workflow,
} from '@weave/core/public';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mergeHistory<T>(
  history: readonly Resource<T>[] | undefined,
  latest: readonly Resource<T>[] | undefined,
) {
  const map = new Map<string, Resource<T>>();
  for (const row of [...(history ?? []), ...(latest ?? [])]) {
    if (!row || typeof row.id !== 'string') continue;
    map.set(row.id + '@' + row.version, row);
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version);
}

/** All versions of project modules, falling back to the latest list on older servers. */
export function projectModuleHistory(project: ProjectInfo): Resource<ProjectModule>[] {
  return mergeHistory(project.moduleHistory, project.modules);
}

/**
 * Client mirror of workflow `endpoints(graph)`: start.outputs are public inputs and
 * first end.inputs are public outputs. Multiple exits must agree.
 */
export function graphEndpoints(graph: Graph | undefined): Shape {
  if (!graph || !Array.isArray(graph.nodes)) return { inputs: {}, outputs: {} };
  const ends = graph.nodes.filter((node) => node?.type === 'end');
  const inputs = (graph.nodes.find((node) => node?.type === 'start')?.config.outputs as Ports) ?? {};
  const outputs = (ends[0]?.config.inputs as Ports) ?? {};
  for (const end of ends.slice(1)) {
    if (
      JSON.stringify(Object.entries(end.config.inputs ?? {}).sort()) !==
      JSON.stringify(Object.entries(outputs).sort())
    )
      throw Error('SUBGRAPH_EXIT_SHAPE');
  }
  return { inputs: { ...inputs }, outputs: { ...outputs } };
}

export function safeGraphEndpoints(graph: Graph | undefined): Shape {
  try {
    return graphEndpoints(graph);
  } catch {
    return { inputs: {}, outputs: {} };
  }
}

/** A project module is callable only when it has a complete graph with start and end. */
export function moduleGraphOf(value: unknown): Graph | undefined {
  if (!isRecord(value)) return undefined;
  const graph = value.graph;
  if (!isRecord(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return undefined;
  if (!graph.nodes.some((node) => isRecord(node) && node.type === 'start')) return undefined;
  if (!graph.nodes.some((node) => isRecord(node) && node.type === 'end')) return undefined;
  try {
    graphEndpoints(graph as unknown as Graph);
  } catch {
    return undefined;
  }
  return graph as unknown as Graph;
}

export function modulePortsOf(value: unknown): Shape | undefined {
  const graph = moduleGraphOf(value);
  if (!graph) return undefined;
  return safeGraphEndpoints(graph);
}

export type CallTarget = {
  workflowId: string;
  workflowName: string;
  resource?: Resource<Workflow>;
  known: boolean;
  missing: boolean;
};

export function workflowChoices(resources: readonly Resource<Workflow>[]) {
  return resources
    .map(({ id, value }) => ({ id, name: value.name || id }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function resolveCallTarget(
  config: Record<string, unknown>,
  workflows: readonly Resource<Workflow>[] | undefined,
): CallTarget {
  const workflowId = typeof config.workflowId === 'string' ? config.workflowId.trim() : '';
  const resource = workflows?.find((row) => row.id === workflowId);
  return {
    workflowId,
    workflowName: resource?.value.name || workflowId,
    resource,
    known: !!workflowId,
    missing: !resource,
  };
}

export type ProjectModuleTarget = {
  name: string;
  moduleName: string;
  versions: number[];
  latest?: number;
  version?: number;
  pinned: boolean;
  resource?: Resource<ProjectModule>;
  known: boolean;
  missing: boolean;
};

/** Resolve a module node's project module/version. Only callable graphs are considered. */
export function resolveProjectModuleTarget(
  config: Record<string, unknown>,
  modules: readonly Resource<ProjectModule>[] | undefined,
): ProjectModuleTarget {
  const name = typeof config.name === 'string' ? config.name.trim() : '';
  const explicit = config.projectModule === true;
  const valid = (modules ?? []).filter((row) => row && row.id === name && !!moduleGraphOf(row.value));
  const versions = [...new Set(valid.map((row) => row.version))].sort((a, b) => b - a);
  const latest = versions[0];
  const latestRow = valid.find((row) => row.version === latest);
  const rawVersion = config.implementation;
  const pinned = rawVersion !== undefined && rawVersion !== null && rawVersion !== '';
  const requested = pinned ? Number(rawVersion) : undefined;
  const resource = pinned ? valid.find((row) => row.version === requested) : latestRow;
  const known = explicit || valid.length > 0;
  if (!known)
    return {
      name,
      moduleName: name,
      versions: [],
      pinned,
      known: false,
      missing: true,
    };
  const version = resource?.version ?? (pinned && Number.isFinite(requested) ? requested : latest);
  return {
    name,
    moduleName: resource?.value?.name || latestRow?.value?.name || name,
    versions,
    ...(latest !== undefined ? { latest } : {}),
    ...(version !== undefined ? { version } : {}),
    pinned,
    ...(resource ? { resource } : {}),
    known: true,
    missing: !resource,
  };
}

export function moduleVersions(
  modules: readonly Resource<ProjectModule>[] | undefined,
  id: string,
  validOnly = false,
): number[] {
  return [
    ...new Set(
      (modules ?? [])
        .filter((row) => row && row.id === id && (!validOnly || !!moduleGraphOf(row.value)))
        .map((row) => row.version),
    ),
  ].sort((a, b) => b - a);
}

/**
 * Inject callable project modules into the node palette. A project module shadows a
 * built-in module with the same resource id so ports are never ambiguous.
 */
export function withProjectModuleTypes(
  nodes: readonly NodeType[],
  modules: readonly Resource<ProjectModule>[] | undefined,
): NodeType[] {
  const latest = new Map<string, Resource<ProjectModule>>();
  for (const row of modules ?? []) {
    if (!row || !moduleGraphOf(row.value)) continue;
    const existing = latest.get(row.id);
    if (!existing || row.version > existing.version) latest.set(row.id, row);
  }
  if (!latest.size) return [...nodes];
  const ids = new Set(latest.keys());
  const result = nodes.filter((node) => !(node.type === 'module' && ids.has(node.name)));
  for (const [id, resource] of latest) {
    const shape = safeGraphEndpoints(moduleGraphOf(resource.value));
    result.push({
      type: 'module',
      name: id,
      title: resource.value.name || id,
      version: resource.version,
      inputs: shape.inputs,
      outputs: shape.outputs,
      form: {},
      defaults: { projectModule: true },
    });
  }
  return result;
}

export function blankModuleGraph(): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { task: 'String' } } },
    ],
    edges: [{ kind: 'data', from: ['start', 'task'], to: ['end', 'task'] }],
  };
}

export function blankModuleValue(name = '新模块', description?: string): ProjectModule {
  return {
    name: name.trim() || '新模块',
    ...(description?.trim() ? { description: description.trim() } : {}),
    graph: blankModuleGraph(),
    layout: {
      start: { x: 40, y: 40 },
      end: { x: 420, y: 40 },
    },
  };
}

export function copyModuleId(baseId: string, existing: Iterable<string>): string {
  const used = new Set(existing);
  let id = baseId + '-copy';
  if (!used.has(id)) return id;
  for (let index = 2; ; index++) {
    id = baseId + '-copy-' + index;
    if (!used.has(id)) return id;
  }
}

/** Human-readable public port changes between two module graphs, for save confirmation. */
export function modulePortChanges(before: Graph | undefined, after: Graph | undefined): string[] {
  const previous = safeGraphEndpoints(before);
  const next = safeGraphEndpoints(after);
  const changes: string[] = [];
  for (const direction of ['inputs', 'outputs'] as const) {
    const label = direction === 'inputs' ? '输入' : '输出';
    const oldPorts = previous[direction];
    const newPorts = next[direction];
    for (const [key, type] of Object.entries(oldPorts)) {
      if (!Object.hasOwn(newPorts, key)) changes.push(`${label}端口“${key}”（${type}）已移除`);
      else if (newPorts[key] !== type)
        changes.push(`${label}端口“${key}”类型由 ${type} 变为 ${newPorts[key]}`);
    }
    for (const [key, type] of Object.entries(newPorts)) {
      if (!Object.hasOwn(oldPorts, key)) changes.push(`${label}端口“${key}”（${type}）新增`);
    }
  }
  return changes;
}
