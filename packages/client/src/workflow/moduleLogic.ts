import { portTypes } from '@weave/workflow/graph';
import type {
  Graph,
  NodeType,
  Ports,
  ProjectInfo,
  ProjectModule,
  Resource,
  Shape,
  Workflow,
} from '@weave/contracts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Current project module definitions. Resources are single current definitions; `version` is an
 * internal concurrency token and is never a selectable history.
 */
export function currentProjectModules(project: ProjectInfo): Resource<ProjectModule>[] {
  const map = new Map<string, Resource<ProjectModule>>();
  for (const row of project.modules ?? []) {
    if (!row || typeof row.id !== 'string') continue;
    const existing = map.get(row.id);
    if (!existing || row.version >= existing.version) map.set(row.id, row);
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Client mirror of workflow `endpoints(graph)`: start.outputs are public inputs and
 * first end.inputs are public outputs. Multiple exits must agree.
 */
export function graphEndpoints(graph: Graph | undefined): Shape {
  if (!graph || !Array.isArray(graph.nodes)) return { inputs: {}, outputs: {} };
  const ends = graph.nodes.filter((node) => node?.type === 'end');
  const inputs = portTypes(graph.nodes.find((node) => node?.type === 'start')?.config.outputs);
  const outputs = portTypes(ends[0]?.config.inputs);
  for (const end of ends.slice(1)) {
    if (
      JSON.stringify(Object.entries(portTypes(end.config.inputs)).sort()) !==
      JSON.stringify(Object.entries(outputs).sort())
    )
      throw Error('SUBGRAPH_EXIT_SHAPE');
  }
  return { inputs: { ...inputs }, outputs: { ...outputs } };
}

/** 模块公开端口有额外约束，通用工作流校验允许没有入口的图。 */
export function checkModuleEndpoints(graph: Graph) {
  const count = graph.nodes.filter((node) => node.type === 'start').length;
  if (!count) throw Error('模块缺少入口。请从“基础”分类添加一个入口节点。');
  if (count > 1) throw Error(`模块中有 ${count} 个入口。请删除多余的入口，只保留 1 个。`);
  const exits = graph.nodes.filter((node) => node.type === 'end').length;
  if (!exits) throw Error('模块缺少出口。请从“基础”分类添加一个出口节点。');
  if (exits > 1) throw Error(`模块中有 ${exits} 个出口。请删除多余的出口，只保留 1 个。`);
  graphEndpoints(graph);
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
  resource?: Resource<ProjectModule>;
  known: boolean;
  missing: boolean;
};

/** Resolve a module node to its current project module definition. Only callable graphs count. */
export function resolveProjectModuleTarget(
  config: Record<string, unknown>,
  modules: readonly Resource<ProjectModule>[] | undefined,
): ProjectModuleTarget {
  const name = typeof config.name === 'string' ? config.name.trim() : '';
  if(config.kind==='atomic'||config.kind==='composite') return {name,moduleName:name,known:false,missing:false};
  const explicit = config.projectModule === true;
  const valid = (modules ?? []).filter((row) => row && row.id === name && !!moduleGraphOf(row.value));
  const resource = valid.reduce<Resource<ProjectModule> | undefined>(
    (best, row) => (!best || row.version >= best.version ? row : best),
    undefined,
  );
  // Generated internal stage nodes (design-check, plan-author, ...) embed their own public
  // ports in config and must not be reported as a missing project module.
  const embedded = isRecord(config.inputs) || isRecord(config.outputs);
  const known = explicit || valid.length > 0;
  if (!known && embedded) return { name, moduleName: name, known: false, missing: false };
  if (!known)
    return {
      name,
      moduleName: name,
      known: false,
      missing: true,
    };
  return {
    name,
    moduleName: resource?.value?.name || name,
    ...(resource ? { resource } : {}),
    known: true,
    missing: !resource,
  };
}

/**
 * Inject callable project modules into the node palette. A project module shadows a
 * built-in module with the same resource id so ports are never ambiguous.
 */
export function withProjectModuleTypes(
  nodes: readonly NodeType[],
  modules: readonly Resource<ProjectModule>[] | undefined,
): NodeType[] {
  const current = new Map<string, Resource<ProjectModule>>();
  for (const row of modules ?? []) {
    if (!row || !moduleGraphOf(row.value)) continue;
    const existing = current.get(row.id);
    if (!existing || row.version > existing.version) current.set(row.id, row);
  }
  if (!current.size) return [...nodes];
  const ids = new Set(current.keys());
  const result = nodes.filter((node) => !(node.type === 'module' && !node.defaults?.kind && ids.has(node.name)));
  for (const [id, resource] of current) {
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
      { id: 'start', type: 'start', config: { outputs: [{ id: 'task', label: '正文' }] } },
      { id: 'end', type: 'end', config: { inputs: [{ id: 'task', label: '正文' }] } },
    ],
    edges: [{ id: 'body', kind: 'data', from: ['start', 'task'], to: ['end', 'task'] }],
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
