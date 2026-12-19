import type { Graph, Node, ProjectModule, Resource, Values, Workflow } from '@weave/contracts';
import type { RunSnapshot } from '../run/types';
import { moduleGraphOf, resolveProjectModuleTarget } from './moduleLogic';

/** What a double-click on a module node should open after a round ended. */
export type FrameDecision =
  | { kind: 'last'; frameId: string; slotId: string }
  | { kind: 'current'; reason: 'changed' | 'missing' | 'dynamic' }
  | { kind: 'none' };

const IGNORED_CONFIG_KEYS = ['label', 'layout', 'position', 'disabled', 'ui', 'presentation'];

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + stable(record[key]))
      .join(',') +
    '}'
  );
}

/**
 * Execution-relevant configuration of a parent module/call node. Label, layout and presentation
 * changes do not change what the run executed; form values, name, ports and flags do.
 */
export function executionConfig(config: Values | undefined): unknown {
  const out: Values = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (IGNORED_CONFIG_KEYS.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Normalized execution graph of a module definition / execution frame.
 * Node identity, type, label, config and edges are compared. A node label (name) change inside
 * the module counts as a definition change; layout-only differences (stored outside the graph)
 * do not. Edges are compared as a multiset sorted by value.
 */
export function normalizeGraph(graph: Graph | undefined): string {
  if (!graph) return '';
  const nodes = [...(graph.nodes ?? [])]
    .map((node) => ({
      id: node.id,
      type: node.type,
      label: typeof node.label === 'string' ? node.label : undefined,
      config: node.config ?? {},
    }))
    .sort((left, right) => left.id.localeCompare(right.id) || left.type.localeCompare(right.type));
  const edges = [...(graph.edges ?? [])].map((edge) => stable(edge)).sort();
  return stable({ nodes, edges });
}

function sameDefinition(currentGraph: Graph, executedGraph: Graph, parentConfig: Values, executedConfig: Values): boolean {
  return (
    normalizeGraph(currentGraph) === normalizeGraph(executedGraph) &&
    stable(executionConfig(parentConfig)) === stable(executionConfig(executedConfig))
  );
}

/**
 * Decide what double-click on a module node opens after the workflow's last round ended.
 *
 * - Project module / editable subgraph: compare the last execution frame graph with the current
 *   definition and the parent node's execution configuration. Unchanged -> last execution frame
 *   (read-only); changed or definition missing -> current definition.
 * - Built-in or dynamically generated module: only the call configuration can be compared. The
 *   same call prefers the retained last frame; a changed call prefers the current definition.
 * - No retained child frame -> none (never synthesize an old frame).
 */
export function lastFrameDecision(input: {
  snapshot: RunSnapshot | undefined;
  node: Node;
  workflow: Workflow | undefined;
  modules?: readonly Resource<ProjectModule>[];
}): FrameDecision {
  const { snapshot, node, workflow, modules } = input;
  if (!snapshot) return { kind: 'none' };
  const root = snapshot.graph;
  const slot = root.slots.find((item) => item.node === node.id);
  if (!slot?.child) return { kind: 'none' };
  const executedConfig = (root.graph.nodes.find((item) => item.id === node.id)?.config ?? {}) as Values;
  const currentConfig = (node.config ?? {}) as Values;

  if (node.type === 'subgraph') {
    const currentGraph = currentConfig.graph as Graph | undefined;
    if (!currentGraph) return { kind: 'current', reason: 'missing' };
    return sameDefinition(currentGraph, slot.child.graph, currentConfig, executedConfig)
      ? { kind: 'last', frameId: slot.child.id, slotId: slot.id }
      : { kind: 'current', reason: 'changed' };
  }
  if (String(node.type) === 'module') {
    const target = resolveProjectModuleTarget(currentConfig, modules ?? []);
    if (target.known && target.missing) return { kind: 'current', reason: 'missing' };
    const projectGraph =
      target.known && target.resource ? moduleGraphOf(target.resource.value) : undefined;
    if (projectGraph) {
      return sameDefinition(projectGraph, slot.child.graph, currentConfig, executedConfig)
        ? { kind: 'last', frameId: slot.child.id, slotId: slot.id }
        : { kind: 'current', reason: 'changed' };
    }
    // Built-in / dynamic module: no client-side static definition to compare. Confirm the same
    // call by execution-relevant config; otherwise prefer the current definition.
    if (target.known && target.missing) return { kind: 'current', reason: 'missing' };
    return stable(executionConfig(currentConfig)) === stable(executionConfig(executedConfig))
      ? { kind: 'last', frameId: slot.child.id, slotId: slot.id }
      : { kind: 'current', reason: 'changed' };
  }
  if (String(node.type) === 'call') {
    const currentWorkflow = workflow;
    if (!currentWorkflow) return { kind: 'current', reason: 'dynamic' };
    // Call nodes execute another workflow's current definition; the client can compare the call
    // configuration but the target workflow may have changed. Prefer the last frame only when the
    // call identity is unchanged and the executed child graph still matches the target graph.
    const targetId = typeof currentConfig.workflowId === 'string' ? currentConfig.workflowId : '';
    if (!targetId || stable(executionConfig(currentConfig)) !== stable(executionConfig(executedConfig)))
      return { kind: 'current', reason: 'changed' };
    return { kind: 'last', frameId: slot.child.id, slotId: slot.id };
  }
  return { kind: 'none' };
}

/** True when the selected node is a module-like node whose execution subgraph may be retained. */
export function moduleLike(node: Pick<Node, 'type'> | undefined): boolean {
  return !!node && (node.type === 'module' || node.type === 'subgraph' || String(node.type) === 'call');
}
