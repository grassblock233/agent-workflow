import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { Conflict } from '@weave/dao';
import {
  baseType,
  checkValue,
  checkValues,
  executionEdges,
  shape,
  source as edgeSource,
  target as edgeTarget,
  terminal,
  type Describe,
  type Frame,
  type Graph,
  type Slot,
  type Values,
} from '@weave/workflow';
import { getWorkspace, type Job } from '@weave/runtime/host';
import type {
  Catalog,
  Operation,
  RerunOptions,
  RerunPreview,
  RerunPreviewIssue,
  RerunPreviewInput,
  RerunPreviewNode,
  RerunPreviewOperation,
  RerunRequest,
  RerunOrigin,
  Resource,
  Summary,
  Trace,
  Workspace,
} from '../public';

export type RerunPlanDeps = {
  workspace(projectId: string): Resource<Workspace>;
  workflowVersion(projectId: string, workflowId: string): number;
  describe(catalog: Catalog): Describe;
  records?: Record<string, (v: unknown) => boolean>;
  /** MCP tool names whose presence, definition or loading mode differ from the original run. */
  mcpTools?(projectId: string, job: Job): string[];
};

export type RerunPreviewDeps = RerunPlanDeps & {
  load(projectId: string, runId: string): { job: Job; version: number };
  clean<T>(value: T): T;
};

export type RerunExecuteDeps = RerunPlanDeps & {
  load(projectId: string, runId: string): { job: Job; version: number };
  launch(job: Job): Summary & { runId: string };
};

type GraphNode = Graph['nodes'][number];
type RerunPlan = {
  job: Job;
  target: Slot;
  node: GraphNode;
  label?: string;
  only: boolean;
  reset: Set<string>;
  reusable: Set<string>;
  onlySkipped: Set<string>;
  converted: Set<string>;
  candidateInput: Values;
  currentWorkspace?: Resource<Workspace>;
  copiedOperations: Record<string, Operation>;
  preview: RerunPreview;
};
const REUSABLE_SLOT = new Set(['completed', 'skipped']);
const CONVERTIBLE_SLOT = new Set(['failed', 'blocked', 'cancelled']);
function nodeLabel(node: GraphNode | undefined) {
  const label = typeof node?.label === 'string' ? node.label.trim() : '';
  return label || undefined;
}
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((value, index) => sameJson(value, other[index]));
  }
  const left = a as Values,
    right = b as Values;
  const keys = Object.keys(left).sort();
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
  );
}
function collectFrame(frame: Frame, into: Slot[]) {
  for (const slot of Object.values(frame.slots)) {
    into.push(slot);
    if (slot.child) collectFrame(slot.child, into);
    for (const prior of slot.past ?? []) collectFrame(prior, into);
  }
  for (const slot of frame.history) {
    into.push(slot);
    if (slot.child) collectFrame(slot.child, into);
    for (const prior of slot.past ?? []) collectFrame(prior, into);
  }
}
function slotSubtree(slot: Slot): Slot[] {
  const out: Slot[] = [slot];
  if (slot.child) collectFrame(slot.child, out);
  for (const prior of slot.past ?? []) collectFrame(prior, out);
  return out;
}
function slotInSubtree(slot: Slot, slotId: string): boolean {
  return slotSubtree(slot).some((item) => item.id === slotId);
}
function reachable(start: string, links: Map<string, string[]>) {
  const seen = new Set<string>();
  const pending = [start];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of links.get(id) ?? []) pending.push(next);
  }
  return seen;
}
export function rerunOptions(input: unknown, needsVersion: boolean) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw Error('INVALID_REQUEST');
  const body = input as Record<string, unknown>;
  if (typeof body.slotId !== 'string' || !body.slotId.trim()) throw Error('INVALID_REQUEST');
  if (body.only !== undefined && typeof body.only !== 'boolean') throw Error('INVALID_REQUEST');
  if (
    body.inputs !== undefined &&
    (!body.inputs || typeof body.inputs !== 'object' || Array.isArray(body.inputs))
  )
    throw Error('INVALID_INPUTS');
  if (
    needsVersion &&
    (typeof body.expectedVersion !== 'number' ||
      !Number.isSafeInteger(body.expectedVersion) ||
      body.expectedVersion < 0)
  )
    throw Error('INVALID_VERSION');
  return {
    slotId: body.slotId.trim(),
    only: body.only === true,
    inputs: body.inputs === undefined ? {} : structuredClone(body.inputs as Values),
    expectedVersion: body.expectedVersion as number | undefined,
  };
}

export function planRerun(
  job: Job,
  projectId: string,
  slotId: string,
  only: boolean,
  overrides: Values,
  deps: RerunPlanDeps,
): RerunPlan {
  const root = job.run.root;
  const target = Object.values(root.slots).find((slot) => slot.id === slotId);
  if (!target) {
    if (root.history.some((slot) => slotInSubtree(slot, slotId)))
      throw Error('UNSUPPORTED_FRAME');
    if (Object.values(root.slots).some((slot) => slotInSubtree(slot, slotId)))
      throw Error('SLOT_NOT_IN_ROOT');
    throw Error('SLOT_NOT_FOUND');
  }
  const node = root.graph.nodes.find((item) => item.id === target.node);
  if (!node) throw Error('UNSUPPORTED_FRAME');
  if (node.type === 'memory') throw Error('RERUN_CONFIGURATION_NODE');
  const label = nodeLabel(node);
  const nodes = new Map(root.graph.nodes.map((item) => [item.id, item]));
  const ordered = Object.values(root.slots);
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const edge of executionEdges(root.graph)) {
    const from = edgeSource(edge),
      to = edgeTarget(edge);
    outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
    incoming.set(to, [...(incoming.get(to) ?? []), from]);
  }
  const descendants = reachable(target.node, outgoing);
  const reset = only ? new Set([target.node]) : descendants;
  const onlySkipped = only
    ? new Set([...descendants].filter((id) => id !== target.node))
    : new Set<string>();
  const upstream = reachable(target.node, incoming);
  upstream.delete(target.node);
  const reusable = new Set<string>();
  const converted = new Set<string>();
  const skippedNodes = new Set<string>();
  const active: Slot[] = [];
  for (const slot of ordered) {
    if (reset.has(slot.node)) continue;
    if (onlySkipped.has(slot.node)) {
      skippedNodes.add(slot.node);
      continue;
    }
    if (REUSABLE_SLOT.has(slot.status)) {
      reusable.add(slot.node);
      continue;
    }
    if (CONVERTIBLE_SLOT.has(slot.status)) {
      converted.add(slot.node);
      skippedNodes.add(slot.node);
      continue;
    }
    active.push(slot);
  }
  const issues: RerunPreviewIssue[] = [];
  if (!terminal(job.run.status) && !active.length)
    issues.push({
      code: 'RUN_ACTIVE',
      message: '原运行仍在执行或等待，请先结束或暂停后再重跑',
    });
  for (const slot of active)
    issues.push({
      code: 'RUN_ACTIVE',
      message: `节点 ${slot.node} 仍处于 ${slot.status}，请先结束或暂停原运行后再重跑`,
      node: slot.node,
    });
  const originalWorkspace = getWorkspace(job);
  let currentWorkspace: Resource<Workspace> | undefined;
  try {
    currentWorkspace = deps.workspace(projectId);
  } catch {
    // The workspace grant may have been removed; reported below.
  }
  if (!currentWorkspace) {
    issues.push({
      code: 'WORKSPACE_REVOKED',
      message: '当前工程工作区授权已失效，请重新授权后再重跑',
    });
  } else {
    try {
      const real = realpathSync(currentWorkspace.value.path);
      if (real !== currentWorkspace.value.path)
        issues.push({
          code: 'WORKSPACE_REVOKED',
          message: `工作区目录已变化：${currentWorkspace.value.path}；请重新授权工作区`,
        });
      else if (!statSync(real).isDirectory())
        issues.push({
          code: 'INVALID_DIRECTORY',
          message: `工作区路径不是目录：${currentWorkspace.value.path}`,
        });
    } catch {
      issues.push({
        code: 'INVALID_DIRECTORY',
        message: `工作区目录不存在或不可访问：${currentWorkspace.value.path}`,
      });
    }
  }
  let workflowCurrent: number | undefined;
  try {
    workflowCurrent = deps.workflowVersion(projectId, job.workflowId);
  } catch {
    // A removed workflow is only a change hint; the original graph is still reused.
  }
  const changes: RerunPreview['changes'] = {
    workflowVersion: {
      original: job.workflowVersion,
      ...(workflowCurrent !== undefined ? { current: workflowCurrent } : {}),
      changed: workflowCurrent !== job.workflowVersion,
    },
  };
  if (currentWorkspace) {
    const current = currentWorkspace.value;
    const workspaceChanged: string[] = [];
    if (current.path !== originalWorkspace.path) workspaceChanged.push('path');
    if (!sameJson(current.grants, originalWorkspace.grants)) workspaceChanged.push('grants');
    const writeChanged = (current.write !== false) !== (originalWorkspace.write !== false);
    if (writeChanged) workspaceChanged.push('write');
    if (!sameJson(current.disabledSkills ?? [], originalWorkspace.disabledSkills ?? []))
      workspaceChanged.push('skills');
    if (!sameJson(current.mcpBindings ?? {}, originalWorkspace.mcpBindings ?? {}))
      workspaceChanged.push('mcpBindings');
    if (!sameJson(current.mcpGrants ?? {}, originalWorkspace.mcpGrants ?? {}))
      workspaceChanged.push('mcpGrants');
    if (!sameJson(current.readOnlyMcpExceptions ?? [], originalWorkspace.readOnlyMcpExceptions ?? []))
      workspaceChanged.push('mcpExceptions');
    if (workspaceChanged.length) changes.workspace = workspaceChanged;
    const skillChanges = new Set<string>();
    for (const key of new Set([
      ...(originalWorkspace.disabledSkills ?? []).map((entry) => entry.source + '/' + entry.id),
      ...(current.disabledSkills ?? []).map((entry) => entry.source + '/' + entry.id),
    ]))
      if (
        (originalWorkspace.disabledSkills ?? []).some((entry) => entry.source + '/' + entry.id === key) !==
        (current.disabledSkills ?? []).some((entry) => entry.source + '/' + entry.id === key)
      )
        skillChanges.add(key);
    if (skillChanges.size) changes.skills = [...skillChanges].sort();
    const mcpGrantChanges = new Set<string>();
    const grantRows = (value: Workspace['mcpGrants']) =>
      new Map(
        Object.entries(value ?? {}).flatMap(([server, tools]) =>
          Object.entries(tools ?? {}).map(([tool, grant]) => [server + '/' + tool, grant] as const),
        ),
      );
    const beforeGrants = grantRows(originalWorkspace.mcpGrants);
    const afterGrants = grantRows(current.mcpGrants);
    for (const key of new Set([...beforeGrants.keys(), ...afterGrants.keys()]))
      if ((beforeGrants.get(key) ?? 'deny') !== (afterGrants.get(key) ?? 'deny'))
        mcpGrantChanges.add(key);
    if (mcpGrantChanges.size) changes.mcpGrants = [...mcpGrantChanges].sort();
    const mcpToolChanges = deps.mcpTools?.(projectId, job) ?? [];
    if (mcpToolChanges.length) changes.mcpTools = [...new Set(mcpToolChanges)].sort();
    const grantChanges = new Set<string>();
    for (const key of new Set([
      ...Object.keys(originalWorkspace.grants),
      ...Object.keys(current.grants),
    ])) {
      if ((originalWorkspace.grants[key] ?? 'deny') !== (current.grants[key] ?? 'deny'))
        grantChanges.add(key);
    }
    if (writeChanged) grantChanges.add('write');
    if (grantChanges.size) changes.grants = [...grantChanges].sort();
  }
  const registry = deps.describe(job.catalog);
  const targetShape = shape(node, registry);
  const candidate: Values = {};
  const sources = new Map<string, RerunPreviewInput['source']>();
  if (target.input !== undefined) {
    for (const [port, value] of Object.entries(structuredClone(target.input))) {
      candidate[port] = value;
      sources.set(port, 'original');
    }
  } else {
    const constants = node.config.constants;
    if (constants && typeof constants === 'object' && !Array.isArray(constants)) {
      for (const [port, value] of Object.entries(constants as Values)) {
        candidate[port] = structuredClone(value);
        sources.set(port, 'constant');
      }
    }
    for (const edge of root.graph.edges) {
      if (edge.kind !== 'data' || edgeTarget(edge) !== node.id) continue;
      const parent = root.slots[edgeSource(edge)];
      if (!parent || reset.has(parent.node) || parent.status !== 'completed') continue;
      if (edge.when !== undefined && parent.output?.result !== edge.when) continue;
      if (edge.case !== undefined && parent.output?.result !== edge.case) continue;
      if (!parent.output || !Object.hasOwn(parent.output, edge.from[1])) continue;
      const port = edge.to[1];
      candidate[port] = structuredClone(parent.output[edge.from[1]]);
      sources.set(port, 'upstream');
    }
  }
  for (const [port, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete candidate[port];
      sources.delete(port);
    } else {
      candidate[port] = structuredClone(value);
      sources.set(port, 'override');
    }
  }
  const inputPorts: RerunPreviewInput[] = Object.entries(targetShape.inputs).map(
    ([port, type]) => {
      const supplied = Object.hasOwn(candidate, port) && candidate[port] !== undefined;
      return {
        port,
        type,
        required: !type.endsWith('?'),
        supplied,
        ...(supplied && sources.has(port) ? { source: sources.get(port)! } : {}),
      };
    },
  );
  const missing = inputPorts
    .filter((port) => port.required && !port.supplied)
    .map((port) => port.port);
  if (missing.length)
    issues.push({
      code: 'MISSING_INPUT',
      message: `目标节点缺少必填输入：${missing.join('、')}；可在 inputs 中补充后重试`,
      node: node.id,
      ports: missing,
    });
  const records = deps.records ?? {};
  const invalid: string[] = [];
  const extra = Object.keys(candidate).filter((port) => !Object.hasOwn(targetShape.inputs, port));
  if (extra.length) invalid.push('UNDECLARED_PORT ' + extra.join(', '));
  for (const [port, type] of Object.entries(targetShape.inputs)) {
    if (!Object.hasOwn(candidate, port) || candidate[port] === undefined) continue;
    try {
      checkValue(port, type, candidate[port], records);
    } catch (error) {
      invalid.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (!missing.length && !extra.length) {
    try {
      checkValues(targetShape.inputs, candidate, false, records);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!invalid.includes(message)) invalid.push(message);
    }
  }
  if (invalid.length)
    issues.push({ code: 'INVALID_INPUTS', message: invalid.join('; '), node: node.id });
  const workspacePath = currentWorkspace?.value.path ?? originalWorkspace.path;
  const missingFile = (value: unknown, nodeId: string, port: string, type: string) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const kind = baseType(type);
    if (kind !== 'File' && kind !== 'Directory') return;
    const path = isAbsolute(value) ? value : resolve(workspacePath, value);
    let readable = false;
    try {
      const real = realpathSync(path);
      accessSync(real, fsConstants.R_OK);
      statSync(real);
      readable = true;
    } catch {
      // Missing or unreadable paths are reported below.
    }
    if (!readable)
      issues.push({
        code: 'MISSING_FILE',
        message: `文件或目录不存在或不可读：${value}；可在 inputs 中覆盖目标输入，或改从上游节点重跑`,
        node: nodeId,
        port,
        path: value,
      });
  };
  for (const [port, type] of Object.entries(targetShape.inputs))
    if (Object.hasOwn(candidate, port))
      missingFile(candidate[port], node.id, port, type);
  for (const slot of ordered) {
    if (!reusable.has(slot.node)) continue;
    const outputNode = nodes.get(slot.node);
    if (!outputNode || !slot.output) continue;
    for (const [port, type] of Object.entries(shape(outputNode, registry).outputs)) {
      if (Object.hasOwn(slot.output, port))
        missingFile(slot.output[port], slot.node, port, type);
    }
  }
  const resetSlotRoot = new Map<string, string>();
  const resetSlotActual = new Map<string, string>();
  for (const slot of ordered) {
    if (!reset.has(slot.node)) continue;
    for (const item of slotSubtree(slot)) {
      resetSlotRoot.set(item.id, slot.node);
      resetSlotActual.set(item.id, item.node);
    }
  }
  for (const slot of root.history) {
    if (!reset.has(slot.node)) continue;
    for (const item of slotSubtree(slot)) {
      resetSlotRoot.set(item.id, slot.node);
      resetSlotActual.set(item.id, item.node);
    }
  }
  const preserved = new Set<string>();
  for (const slot of ordered) {
    if (reset.has(slot.node) || onlySkipped.has(slot.node)) continue;
    if (reusable.has(slot.node))
      for (const item of slotSubtree(slot)) preserved.add(item.id);
    else if (converted.has(slot.node)) preserved.add(slot.id);
  }
  const unresolved: RerunPreviewOperation[] = [];
  const repeated: RerunPreviewOperation[] = [];
  const copiedOperations: Record<string, Operation> = {};
  for (const operation of Object.values(job.operations)) {
    const source =
      typeof operation.source === 'string'
        ? operation.source
        : typeof operation.intent?.source === 'string'
          ? operation.intent.source
          : undefined;
    if (!source) continue;
    if (resetSlotRoot.has(source)) {
      const rootNode = resetSlotRoot.get(source)!;
      const sourceNode = resetSlotActual.get(source)!;
      const entry: RerunPreviewOperation = {
        id: operation.id,
        kind: operation.kind,
        node: rootNode,
        ...(sourceNode !== rootNode ? { sourceNode } : {}),
        status: operation.status,
      };
      if (operation.status === 'confirmed') repeated.push(entry);
      else if (operation.status !== 'absent') {
        unresolved.push(entry);
        issues.push({
          code: 'UNRESOLVED_OPERATION',
          message: `外部操作 ${operation.id}（${operation.kind}）状态为 ${operation.status}，请先核对后再重跑`,
          node: rootNode,
          ...(sourceNode !== rootNode ? { sourceNode } : {}),
          operation: operation.id,
          kind: operation.kind,
          status: operation.status,
        });
      }
    } else if (preserved.has(source)) {
      copiedOperations[operation.id] = structuredClone(operation);
    }
  }
  for (const edge of root.graph.edges) {
    if (edge.kind !== 'feedback') continue;
    if (reset.has(edge.from) && !reset.has(edge.to))
      issues.push({
        code: 'FEEDBACK_PARTIAL_RERUN',
        message: `反馈边 ${edge.from} → ${edge.to} 的源节点在重置集合内、目标节点不在；请改为从反馈环上游重跑或包含整环`,
        node: edge.from,
      });
  }
  const previewNode = (slot: Slot): RerunPreviewNode => {
    const item = nodes.get(slot.node);
    const itemLabel = nodeLabel(item);
    return {
      node: slot.node,
      ...(itemLabel ? { label: itemLabel } : {}),
      status: slot.status,
    };
  };
  const preview: RerunPreview = {
    projectId,
    runId: job.run.id,
    slotId: target.id,
    node: node.id,
    ...(label ? { label } : {}),
    only,
    reusable: ordered.filter((slot) => reusable.has(slot.node)).map(previewNode),
    reset: ordered.filter((slot) => reset.has(slot.node)).map(previewNode),
    skipped: ordered.filter((slot) => skippedNodes.has(slot.node)).map(previewNode),
    upstream: ordered.filter((slot) => upstream.has(slot.node)).map(previewNode),
    inputs: inputPorts,
    input: structuredClone(candidate),
    issues,
    changes,
    operations: { unresolved, repeated },
    executable: issues.length === 0,
  };
  return {
    job,
    target,
    node,
    ...(label ? { label } : {}),
    only,
    reset,
    reusable,
    onlySkipped,
    converted,
    candidateInput: candidate,
    ...(currentWorkspace ? { currentWorkspace } : {}),
    copiedOperations,
    preview,
  };
}
export function rerunJob(plan: RerunPlan): Job {
  const {
    job,
    target,
    node,
    label,
    only,
    reset,
    reusable,
    onlySkipped,
    converted,
    candidateInput,
    currentWorkspace,
    copiedOperations,
  } = plan;
  if (!currentWorkspace) throw Error('WORKSPACE_REVOKED');
  const oldRoot = job.run.root;
  const now = new Date().toISOString();
  const slots: Record<string, Slot> = {};
  for (const [key, slot] of Object.entries(oldRoot.slots)) {
    if (reset.has(slot.node)) {
      slots[key] = {
        id: randomUUID(),
        node: slot.node,
        status: 'pending',
        revision: 0,
        round: 1,
        state: {},
        ...(slot.node === target.node ? { input: structuredClone(candidateInput) } : {}),
      };
    } else if (onlySkipped.has(slot.node)) {
      slots[key] = {
        id: randomUUID(),
        node: slot.node,
        status: 'skipped',
        revision: 0,
        round: 1,
        state: {},
      };
    } else if (reusable.has(slot.node)) {
      slots[key] = structuredClone(slot);
    } else if (converted.has(slot.node)) {
      const next = structuredClone(slot);
      next.status = 'skipped';
      delete next.waits;
      delete next.child;
      delete next.past;
      slots[key] = next;
    } else {
      throw Error('RUN_ACTIVE');
    }
  }
  const root: Frame = {
    id: oldRoot.id,
    graph: structuredClone(oldRoot.graph),
    input: structuredClone(oldRoot.input),
    slots,
    history: [],
    iteration: 0,
    status: 'running',
    ...(oldRoot.limit !== undefined ? { limit: oldRoot.limit } : {}),
    ...(oldRoot.policy ? { policy: structuredClone(oldRoot.policy) } : {}),
    ...(oldRoot.edits?.length ? { edits: structuredClone(oldRoot.edits) } : {}),
  };
  const run: Job['run'] = {
    id: randomUUID(),
    revision: 0,
    root,
    status: 'running',
    feedbackLimit: job.run.feedbackLimit ?? 100,
  };
  const catalog = structuredClone(job.catalog);
  const workspace = currentWorkspace;
  const index = catalog.workspaces.findIndex((row) => row.id === job.workspaceId);
  const refreshed: Resource<Workspace> = {
    id: workspace.id,
    version: workspace.version,
    value: structuredClone(workspace.value),
  };
  if (index >= 0) catalog.workspaces[index] = refreshed;
  else catalog.workspaces.push(refreshed);
  const descriptor = label ?? node.id;
  const suffix = only ? ' · 试跑「' + descriptor + '」' : ' · 从「' + descriptor + '」重跑';
  const title = ((job.title || job.workflow.name || job.workflowId) + suffix).slice(0, 160);
  const rerunOf: RerunOrigin = {
    runId: job.run.id,
    slotId: target.id,
    node: node.id,
    ...(label ? { label } : {}),
    ...(only ? { only: true } : {}),
  };
  const newTarget = slots[node.id];
  const entry: Trace = {
    id: randomUUID(),
    nodeInvocationId: newTarget.id,
    time: now,
    type: 'rerun.created',
    detail: {
      runId: job.run.id,
      slotId: target.id,
      newSlotId: newTarget.id,
      node: node.id,
      ...(label ? { label } : {}),
      only,
      reusable: plan.preview.reusable.map((item) => item.node),
      reset: plan.preview.reset.map((item) => item.node),
      skipped: plan.preview.skipped.map((item) => item.node),
    },
  };
  return {
    format: job.format,
    workflowId: job.workflowId,
    workflowVersion: job.workflowVersion,
    workflow: structuredClone(job.workflow),
    workspaceId: job.workspaceId,
    version: 0,
    seq: 0,
    createdAt: now,
    updatedAt: now,
    run,
    catalog,
    interactions: {},
    agents: {},
    operations: structuredClone(copiedOperations),
    trace: [entry],
    title,
    ...(job.startInputs !== undefined ? { startInputs: structuredClone(job.startInputs) } : {}),
    ...(job.shellPolicy !== undefined ? { shellPolicy: job.shellPolicy } : {}),
    ...(job.handoff !== undefined ? { handoff: structuredClone(job.handoff) } : {}),
    rerunOf,
  };
}


export function previewRerun(
  projectId: string,
  runId: string,
  input: RerunOptions,
  deps: RerunPreviewDeps,
): RerunPreview {
  const options = rerunOptions(input, false);
  const { job } = deps.load(projectId, runId);
  const plan = planRerun(job, projectId, options.slotId, options.only, options.inputs, deps);
  return deps.clean(plan.preview);
}

export function executeRerun(
  projectId: string,
  runId: string,
  input: RerunRequest,
  deps: RerunExecuteDeps,
): Summary & { runId: string } {
  const options = rerunOptions(input, true);
  const { job, version } = deps.load(projectId, runId);
  if (options.expectedVersion !== version) throw new Conflict('VERSION_CONFLICT', version);
  const plan = planRerun(job, projectId, options.slotId, options.only, options.inputs, deps);
  if (plan.preview.issues.length) {
    const issue = plan.preview.issues[0];
    throw Error(issue.code + (issue.message ? ': ' + issue.message : ''));
  }
  return deps.launch(rerunJob(plan));
}
