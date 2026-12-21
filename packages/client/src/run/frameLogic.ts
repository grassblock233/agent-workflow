import type { Edge, FramePolicy, GraphEditRecord, Node, PublicFrame, PublicSlot } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { supervisorTitle } from '../workflow/teamNodes';
import { nodeTitle } from '../workflow/graph';

export type RunFrameKind = 'root' | 'child';

/** One frame of a run snapshot: the root frame or a node slot with a child frame. */
export type RunFrameEntry = {
  /** Stable key so live snapshot reloads keep per-frame UI state. */
  key: string;
  kind: RunFrameKind;
  title: string;
  /** Slot id of the node whose child frame this is; absent for the root frame. */
  nodeInvocationId?: string;
  /** Node id in the parent frame; absent for the root frame. */
  parentNodeId?: string;
  path: string[];
  slot?: PublicSlot;
  frame: PublicFrame;
};

/** Title used for a node slot: explicit label, otherwise the catalog title or node type. */
export function runFrameTitle(node: Node | undefined, fallbackId: string, nodes?: NodeCatalog): string {
  if (!node) return fallbackId;
  if (node.type === 'agent' && node.config.mode === 'supervisor') return supervisorTitle(node.label);
  const label = typeof node.label === 'string' ? node.label.trim() : '';
  if (label) return label;
  if (!nodes) return String(node.type);
  try {
    const title = nodeTitle(node, nodes);
    return title && title.trim() ? title : String(node.type);
  } catch {
    return String(node.type);
  }
}

/**
 * Depth-first list of the root frame and every slot that currently owns a child frame.
 * Only current children are collected; superseded frames stay out of the run view.
 */
export function collectRunFrames(
  root: PublicFrame,
  nodes?: NodeCatalog,
  rootTitle = '根图',
): RunFrameEntry[] {
  const entries: RunFrameEntry[] = [];
  const visit = (frame: PublicFrame, key: string, path: string[], title: string, slot?: PublicSlot) => {
    entries.push({
      key,
      kind: slot ? 'child' : 'root',
      title,
      ...(slot ? { nodeInvocationId: slot.id, parentNodeId: slot.node, slot } : {}),
      path,
      frame,
    });
    for (const childSlot of frame.slots ?? []) {
      if (!childSlot?.child) continue;
      const node = frame.graph?.nodes?.find((item) => item.id === childSlot.node);
      visit(
        childSlot.child,
        key + '/slot:' + childSlot.id,
        [...path, childSlot.node],
        runFrameTitle(node, childSlot.node, nodes),
        childSlot,
      );
    }
  };
  visit(root, 'root', [], rootTitle.trim() || '根图');
  return entries;
}

export function frameGraphCounts(frame: PublicFrame): { nodes: number; edges: number } {
  return {
    nodes: Array.isArray(frame.graph?.nodes) ? frame.graph.nodes.length : 0,
    edges: Array.isArray(frame.graph?.edges) ? frame.graph.edges.length : 0,
  };
}

/** Default module name for a frame, derived from its title. */
export function defaultModuleName(title: string): string {
  const base = title.trim() || '运行图';
  return /模块$/.test(base) ? base : base + ' 模块';
}

function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(record[key]))
      .join(',') +
    '}'
  );
}

function changedConfigKeys(before: unknown, after: unknown): string[] {
  const left =
    before && typeof before === 'object' && !Array.isArray(before)
      ? (before as Record<string, unknown>)
      : {};
  const right =
    after && typeof after === 'object' && !Array.isArray(after) ? (after as Record<string, unknown>) : {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => canonical(left[key]) !== canonical(right[key])).sort();
}

function nodeSummary(node: { id: string; type: string; label?: string }): string {
  const label = typeof node.label === 'string' ? node.label.trim() : '';
  const type = node.type || 'unknown';
  return label ? `${label}（${node.id} · ${type}）` : `${node.id}（${type}）`;
}

/** Human-readable endpoint summary for one graph edge. */
export function graphEdgeText(edge: Edge): string {
  const base =
    edge.kind === 'data'
      ? `${edge.from[0]}.${edge.from[1]} → ${edge.to[0]}.${edge.to[1]}`
      : `${edge.from} → ${edge.to}`;
  const notes: string[] = [];
  if (edge.kind === 'feedback') {
    notes.push('when=' + String(edge.when));
    const targets = Object.keys(edge.map ?? {});
    if (targets.length) notes.push('映射 ' + targets.join('、'));
    if (typeof edge.limit === 'number') notes.push('上限 ' + edge.limit);
  } else {
    if (edge.when !== undefined) notes.push('when=' + String(edge.when));
    if (typeof edge.case === 'string' && edge.case) notes.push('case=' + edge.case);
  }
  return notes.length ? `${base}（${notes.join('，')}）` : base;
}

/** Chinese change lines for one runtime graph edit record. */
export function graphEditLines(edit: GraphEditRecord): string[] {
  const changes = edit.changes;
  const lines: string[] = [];
  for (const node of changes?.addedNodes ?? []) lines.push(`新增节点 ${nodeSummary(node)}`);
  for (const node of changes?.updatedNodes ?? []) {
    const details: string[] = [];
    const beforeLabel = node.before?.label?.trim() ?? '';
    const afterLabel = node.after?.label?.trim() ?? '';
    if (beforeLabel !== afterLabel) {
      details.push(`名称 ${beforeLabel || '（无）'} → ${afterLabel || '（无）'}`);
    }
    const configKeys = changedConfigKeys(node.before?.config, node.after?.config);
    if (configKeys.length) details.push(`配置字段 ${configKeys.join('、')}`);
    const title = afterLabel || beforeLabel;
    const head = title ? `修改节点 ${title}（${node.id}）` : `修改节点 ${node.id}`;
    lines.push(head + (details.length ? '：' + details.join('；') : ''));
  }
  for (const node of changes?.removedNodes ?? []) lines.push(`删除节点 ${nodeSummary(node)}`);
  for (const edge of changes?.addedEdges ?? []) lines.push(`新增连线 ${graphEdgeText(edge)}`);
  for (const edge of changes?.removedEdges ?? []) lines.push(`删除连线 ${graphEdgeText(edge)}`);
  if (!lines.length) lines.push('节点与连线没有变化');
  return lines;
}

/** Compact description of a frame policy; empty when no limit is declared. */
export function framePolicySummary(policy: FramePolicy | undefined): string {
  if (!policy) return '';
  const parts: string[] = [];
  if (typeof policy.members === 'number') parts.push(`成员上限 ${policy.members}`);
  if (typeof policy.depth === 'number') parts.push(`嵌套深度 ${policy.depth}`);
  if (Array.isArray(policy.templates) && policy.templates.length)
    parts.push(`可用模板 ${policy.templates.join('、')}`);
  if (Array.isArray(policy.models) && policy.models.length)
    parts.push(`可用模型 ${policy.models.join('、')}`);
  return parts.join(' · ');
}
