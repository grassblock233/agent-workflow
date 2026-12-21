import { source as edgeSource, target as edgeTarget } from '@weave/workflow/graph';
import type {
  Edge,
  Interaction,
  PublicFrame,
  PublicSlot,
  Snapshot,
  Trace,
  Values,
} from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { nodeLabel, traceLabel, traceLevel, traceSummary, type BottomLevel } from '../projects/bottomLogic';
import { all as allFrames } from '../shared/frames';
import { memoryAccessLabel } from '../workflow/graph';
import { runFrameTitle } from './frameLogic';
import type { RunFocus, TracePage, TraceQuery } from './types';

/** Re-exported so the run view and the bottom panel classify trace rows identically. */
export { traceLabel, traceLevel, traceSummary };
export type TraceLevel = BottomLevel;

function valueText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + ' 毫秒';
  if (ms < 60_000) return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + ' 秒';
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return minutes + ' 分 ' + seconds + ' 秒';
}

export function shortRunId(id: string, length = 8): string {
  return id.length > length ? id.slice(0, length) : id;
}

/* ------------------------------------------------------------------ frames */

/** Search the current execution only, never a prior round or an inactive branch. */
export function activeDiscussion(frame: PublicFrame): { frameId: string; selected: string } | undefined {
  for (const slot of frame.slots) {
    if (slot.status === 'expanded' && slot.child) {
      const nested = activeDiscussion(slot.child);
      if (nested) return nested;
    }
    if (slot.status !== 'running' && slot.status !== 'waiting') continue;
    const node = frame.graph.nodes.find((item) => item.id === slot.node);
    if (node?.type === 'module' && node.config.kind === 'atomic' &&
        (node.config.name === 'group-chat' || node.config.name === 'review-panel')) {
      return { frameId: frame.id, selected: slot.node };
    }
  }
}

/** All frames in the snapshot (root, children, superseded and history frames), deduplicated. */
export function runFrames(root: PublicFrame): PublicFrame[] {
  const seen = new Set<string>();
  const out: PublicFrame[] = [];
  for (const frame of allFrames(root)) {
    if (seen.has(frame.id)) continue;
    seen.add(frame.id);
    out.push(frame);
  }
  return out;
}

export type SlotLocation = { frame: PublicFrame; slot: PublicSlot };

/** Locate a slot invocation id across current, history and superseded frames. */
export function findSlot(root: PublicFrame, slotId: string): SlotLocation | undefined {
  for (const frame of runFrames(root)) {
    for (const slot of [...frame.slots, ...frame.history]) {
      if (slot.id === slotId) return { frame, slot };
    }
  }
  return undefined;
}

/** Locate a node by id, preferring slots in the root frame before nested frames. */
export function findSlotByNode(root: PublicFrame, nodeId: string): SlotLocation | undefined {
  const frames = runFrames(root);
  const ordered = [root, ...frames.filter((frame) => frame.id !== root.id)];
  for (const frame of ordered) {
    for (const slot of [...frame.slots, ...frame.history]) {
      if (slot.node === nodeId) return { frame, slot };
    }
  }
  return undefined;
}

export type FrameTrailEntry = { frameId: string; title: string; nodeId?: string };

/** Breadcrumb path from the root frame to a nested or superseded frame. */
export function frameTrail(
  root: PublicFrame,
  targetId: string,
  rootTitle = '根图',
  nodes?: NodeCatalog,
): FrameTrailEntry[] | undefined {
  const search = (frame: PublicFrame, path: FrameTrailEntry[]): FrameTrailEntry[] | undefined => {
    if (frame.id === targetId) return path;
    for (const slot of [...frame.slots, ...frame.history]) {
      const node = frame.graph.nodes.find((item) => item.id === slot.node);
      const title = runFrameTitle(node, slot.node, nodes);
      const children = [...(slot.child ? [slot.child] : []), ...(slot.past ?? [])];
      for (const child of children) {
        const next = [...path, { frameId: child.id, title, nodeId: slot.node }];
        const found = search(child, next);
        if (found) return found;
      }
    }
    return undefined;
  };
  return search(root, [{ frameId: root.id, title: rootTitle.trim() || '根图' }]);
}

/* ------------------------------------------------------------------- focus */

export type RunFocusTarget = {
  tab?: 'canvas' | 'run';
  frameId?: string;
  node?: string;
  slotId?: string;
  interactionId?: string;
  missing?: 'node' | 'slot' | 'interaction';
};

/**
 * Resolve a shell/deep-link focus request into a run tab, frame, node and interaction.
 * Selecting a node or question while a run is shown opens the side-card 运行 tab; pending jumps
 * also carry the interaction id so the shell can reopen the question card / pending control.
 */
export function resolveRunFocus(
  root: PublicFrame,
  focus: RunFocus | null | undefined,
  interactions: Interaction[] = [],
): RunFocusTarget {
  if (!focus) return {};
  const target: RunFocusTarget = {};
  const frames = runFrames(root);
  const explicitFrame = focus.frameId ? frames.find((frame) => frame.id === focus.frameId) : undefined;
  if (focus.tab) target.tab = focus.tab;
  if (explicitFrame) target.frameId = explicitFrame.id;
  const wantsCanvas = !!(focus.interactionId || focus.node || focus.slotId);
  let found: SlotLocation | undefined;
  let missing: RunFocusTarget['missing'];

  if (focus.interactionId) {
    target.interactionId = focus.interactionId;
    const item = interactions.find((row) => row.id === focus.interactionId);
    if (item) {
      found = findSlot(root, item.source);
      if (!found && explicitFrame) {
        const slot = explicitFrame.slots.find((row) => row.id === item.source);
        if (slot) found = { frame: explicitFrame, slot };
      }
    }
    if (!found) missing = 'interaction';
  } else if (focus.slotId) {
    found = findSlot(root, focus.slotId);
    if (!found && focus.node) found = findSlotByNode(root, focus.node);
    if (!found) missing = 'slot';
  } else if (focus.node) {
    if (explicitFrame && explicitFrame.graph.nodes.some((node) => node.id === focus.node)) {
      target.frameId = explicitFrame.id;
      target.node = focus.node;
    } else {
      found = findSlotByNode(root, focus.node);
      if (!found) {
        const frame = frames.find((item) =>
          item.graph.nodes.some((node) => node.id === focus.node),
        );
        if (frame) {
          target.frameId = frame.id;
          target.node = focus.node;
        } else missing = 'node';
      }
    }
  }

  if (found) {
    target.frameId = found.frame.id;
    target.slotId = found.slot.id;
    target.node = focus.interactionId ? found.slot.node : (focus.node ?? found.slot.node);
  }
  if (wantsCanvas) {
    if (missing) target.missing = missing;
    target.tab = focus.tab ?? 'run';
  }
  return target;
}

/* ------------------------------------------------------------------ traces */

export type TraceTool = {
  id: string;
  name: string;
  arguments?: unknown;
  status?: string;
  result?: unknown;
  modelContent?: string;
  evidenceRef?: string;
};

/* -------------------------------------------------------------------- edge */

export type EdgeEndpoint = {
  node: string;
  port?: string;
  title: string;
  status?: string;
  round?: number;
  skipped: boolean;
  input?: Values;
  output?: Values;
};

export type EdgeTransferValue = {
  sourcePort?: string;
  targetPort: string;
  sourceValue?: unknown;
  targetValue?: unknown;
  present: boolean;
};

export type EdgeCondition = { when?: boolean; case?: string; actual?: unknown; matched?: boolean };

export type EdgeTransfer = {
  index: number;
  kind: Edge['kind'];
  source: EdgeEndpoint;
  target: EdgeEndpoint;
  transfers: EdgeTransferValue[];
  condition?: EdgeCondition;
  map?: Record<string, string>;
  limit?: number;
  note: string;
  skipped: boolean;
  active: boolean;
};


function skippedSlot(slot: PublicSlot | undefined): boolean {
  return !slot || slot.status === 'skipped';
}

/** Describe the runtime value transfer for an edge in the selected frame. */
export function describeEdge(
  frame: PublicFrame,
  index: number,
  nodes?: NodeCatalog,
): EdgeTransfer | undefined {
  const edge = frame.graph.edges[index];
  if (!edge) return undefined;
  const sourceId = edgeSource(edge);
  const targetId = edgeTarget(edge);
  const sourceNode = frame.graph.nodes.find((node) => node.id === sourceId);
  const targetNode = frame.graph.nodes.find((node) => node.id === targetId);
  const sourceSlot = frame.slots.find((slot) => slot.node === sourceId);
  const targetSlot = frame.slots.find((slot) => slot.node === targetId);
  const selectedCase = edge.kind === 'feedback' ? undefined : edge.case;
  const whenValue = edge.when;
  const source: EdgeEndpoint = {
    node: sourceId,
    ...(edge.kind === 'data' ? { port: edge.from[1] } : {}),
    title: nodeLabel(sourceNode, sourceId, nodes),
    ...(sourceSlot?.status ? { status: sourceSlot.status } : {}),
    ...(sourceSlot?.round !== undefined ? { round: sourceSlot.round } : {}),
    skipped: skippedSlot(sourceSlot),
    ...(sourceSlot?.input ? { input: sourceSlot.input } : {}),
    ...(sourceSlot?.output ? { output: sourceSlot.output } : {}),
  };
  const target: EdgeEndpoint = {
    node: targetId,
    ...(edge.kind === 'data' ? { port: edge.to[1] } : {}),
    title: nodeLabel(targetNode, targetId, nodes),
    ...(targetSlot?.status ? { status: targetSlot.status } : {}),
    ...(targetSlot?.round !== undefined ? { round: targetSlot.round } : {}),
    skipped: skippedSlot(targetSlot),
    ...(targetSlot?.input ? { input: targetSlot.input } : {}),
    ...(targetSlot?.output ? { output: targetSlot.output } : {}),
  };

  let transfers: EdgeTransferValue[] = [];
  let note = '';
  if (edge.kind === 'data') {
    const sourceValue = sourceSlot?.output?.[edge.from[1]];
    const targetValue = targetSlot?.input?.[edge.to[1]];
    transfers = [
      {
        sourcePort: edge.from[1],
        targetPort: edge.to[1],
        sourceValue,
        targetValue,
        present: sourceSlot?.output !== undefined && Object.hasOwn(sourceSlot.output, edge.from[1]),
      },
    ];
    note = '数据边把源槽输出端口的值传给目标槽输入端口。';
  } else if (edge.kind === 'memory') {
    note = '访问权限：' + memoryAccessLabel[edge.from[1]] + '。执行顺序由业务连线决定。';
  } else if (edge.kind === 'control') {
    note = '控制边只表示执行顺序，不传递数据。';
  } else {
    transfers = Object.entries(edge.map ?? {}).map(([targetPort, sourcePort]) => ({
      sourcePort,
      targetPort,
      sourceValue: sourceSlot?.output?.[sourcePort],
      targetValue: targetSlot?.input?.[targetPort],
      present: sourceSlot?.output !== undefined && Object.hasOwn(sourceSlot.output, sourcePort),
    }));
    note =
      '反馈边在条件满足时重置目标及其下游，并把条件输出映射为目标下一轮输入（快照展示目标输入）。' +
      (edge.limit !== undefined ? '迭代上限 ' + edge.limit + '。' : '');
  }

  let condition: EdgeCondition | undefined;
  if (whenValue !== undefined || selectedCase !== undefined) {
    const actual = sourceSlot?.output?.result;
    const matched = whenValue !== undefined ? actual === whenValue : actual === selectedCase;
    condition = {
      ...(whenValue !== undefined ? { when: whenValue } : {}),
      ...(selectedCase !== undefined ? { case: selectedCase } : {}),
      actual,
      matched,
    };
    if (!matched) note += ' 当前条件未命中，该边本次未生效。';
  }
  const skipped =
    source.skipped || target.skipped || (condition !== undefined && condition.matched === false);
  return {
    index,
    kind: edge.kind,
    source,
    target,
    transfers,
    ...(condition ? { condition } : {}),
    ...(edge.kind === 'feedback'
      ? { map: { ...edge.map }, ...(edge.limit !== undefined ? { limit: edge.limit } : {}) }
      : {}),
    note,
    skipped,
    active: !skipped,
  };
}

/* -------------------------------------------------------------------- tabs */

export type RunOutput = { label: string; text: string };

/** Result-node outputs for workflows without an end node (or with an empty root output). */
function* resultSlots(root: PublicFrame) {
  const slots = new Map(root.slots.map((slot) => [slot.node, slot]));
  for (const node of root.graph.nodes) {
    if (node.type !== 'result') continue;
    const slot = slots.get(node.id);
    if (!slot || slot.status === 'pending' || slot.status === 'skipped') continue;
    yield { node, slot };
  }
}

export function hasResultOutput(root: PublicFrame): boolean {
  return !resultSlots(root).next().done;
}

export function runResultOutputs(root: PublicFrame): RunOutput[] {
  const outputs: RunOutput[] = [];
  for (const { node, slot } of resultSlots(root)) {
    const input = slot.input ?? {};
    const body =
      input.text !== undefined
        ? valueText(input.text)
        : input.data !== undefined
          ? valueText(input.data)
          : '（无值）';
    outputs.push({ label: String(node.label ?? node.config.name ?? node.id), text: body });
  }
  return outputs;
}

/** True when the run has any result, delivery, unresolved operation or cleanup to inspect. */
export function deliveryAvailable(view: Snapshot): boolean {
  return (
    !!view.deliveries?.length ||
    (view.output !== undefined && Object.keys(view.output).length > 0) ||
    view.operations.some((operation) => operation.status === 'unknown' || operation.status === 'partial') ||
    (view.cleanup?.length ?? 0) > 0 ||
    hasResultOutput(view.graph)
  );
}

/* --------------------------------------------------------------------- SSE */

/** EventSource event names consumed by the run view live stream. */
export const RUN_STREAM_EVENTS = [
  'snapshot.required',
  'stream.gap',
  'stream.delta',
  'delivery.changed',
  'workspace.policy',
  'run.created',
  'run.updated',
  'run.completed',
  'run.waiting',
  'run.running',
  'run.pausing',
  'run.paused',
  'run.cancelling',
  'run.cancelled',
  'run.failed',
  'run.blocked',
  'agent.created',
  'agent.injection',
  'node.ready',
  'node.completed',
  'node.waiting',
  'node.running',
  'node.failed',
  'node.blocked',
  'node.paused',
  'node.cancelled',
  'node.skipped',
  'node.claimed',
  'node.expanded',
  'node.checkpoint',
  'interaction.answered',
  'interaction.draft',
  'tool.checkpoint',
  'operation.intent',
  'operation.reconciled',
  'operation.confirmed',
  'module.progress',
  'discussion.spoken',
  'requirements.proposed',
  'requirements.reviewed',
  'requirements.decision',
  'integration.completed',
  'execution.reviewed',
  'execution.repair',
  'plan.finalized',
  'plan.decided',
  'team.activated',
  'team.replan',
  'team.handed',
  'team.consulted',
  'team.closing',
  'team.reopen',
  'team.notice',
  'team.message',
  'assignment.waiting',
  'assignment.ended',
  'worktree.assigned',
  'worktree.cleanup',
  'judge.replied',
  'judge.resolved',
  'feedback.started',
  'integration.prepared',
  'integration.conflict',
  'plan.approved',
  'plan.revised',
  'plan.amendment',
  'plan.repair',
  'git.cleanup',
  'git.resolved',
  'subgraph.completed',
] as const;

export const RUN_POLL_MS = 3000;
export const RUN_RECONNECT_MS = 1200;

/** SSE path relative to the API prefix; reconnect uses the last seen event sequence. */
export function runStreamPath(runId: string, after: number): string {
  return 'runs/' + encodeURIComponent(runId) + '/events?after=' + encodeURIComponent(String(after));
}

/** Exponential reconnect delay capped at 8 seconds. */
export function reconnectDelay(attempt: number): number {
  const step = Math.max(0, Math.min(3, Math.floor(attempt) - 1));
  return Math.min(8000, RUN_RECONNECT_MS * 2 ** step);
}

/** Query params accepted by the project trace endpoint (used by tests and API helpers). */
export function traceQueryString(params: TraceQuery): string {
  const query = new URLSearchParams();
  if (params.after != null) query.set('after', String(params.after));
  if (params.limit != null) query.set('limit', String(params.limit));
  if (params.node) query.set('node', params.node);
  if (params.invocation) query.set('invocation', params.invocation);
  if (params.evidence) query.set('evidence', params.evidence);
  return query.toString();
}

/* ----------------------------------------------------- trace pagination */

export const TRACE_PAGE_SIZE = 100;
export const TRACE_PAGE_MAX = 500;

export type TracePageFetcher = (after: number, limit: number, signal?: AbortSignal) => Promise<TracePage>;

export type TraceSlice = { entries: Trace[]; more: boolean; next: number };

/** Append trace rows in order, dropping ids that were already loaded. */
export function mergeTraceEntries(previous: readonly Trace[], incoming: readonly Trace[]): Trace[] {
  const seen = new Set(previous.map((row) => row.id));
  const out = [...previous];
  for (const row of incoming) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

function traceNext(page: TracePage, after: number): number {
  const next = Number(page.next);
  return Number.isFinite(next) && next >= after ? next : after + page.entries.length;
}

/**
 * Refresh the already loaded window without losing pagination progress. When every row had been
 * loaded before or the inspector requests all rows, follow the cursor through the last page.
 */
export async function loadTraceRefresh(
  fetchPage: TracePageFetcher,
  loaded: number,
  wasComplete: boolean,
  signal?: AbortSignal,
): Promise<TraceSlice> {
  const entries: Trace[] = [];
  const seen = new Set<string>();
  let next = 0;
  let remaining = loaded || TRACE_PAGE_SIZE;
  let more = false;
  do {
    signal?.throwIfAborted();
    const limit = remaining > 0 ? Math.min(TRACE_PAGE_MAX, remaining) : TRACE_PAGE_SIZE;
    const page = await fetchPage(next, limit, signal);
    signal?.throwIfAborted();
    for (const row of page.entries) {
      if (!seen.has(row.id)) entries.push(row);
      seen.add(row.id);
    }
    const after = next;
    next = traceNext(page, after);
    more = page.more;
    remaining -= page.entries.length;
    if (!page.entries.length || next <= after) break;
    if (more && wasComplete && typeof window !== 'undefined')
      await new Promise(resolve => window.setTimeout(resolve, 0));
  } while (more && (remaining > 0 || wasComplete));
  return { entries, more, next };
}

/** Append the next page using the last server cursor (or the loaded row count as fallback). */
export async function loadTraceMore(
  fetchPage: TracePageFetcher,
  current: { entries: readonly Trace[]; next: number },
  signal?: AbortSignal,
): Promise<TraceSlice> {
  const after = Number.isFinite(current.next) && current.next >= 0 ? current.next : current.entries.length;
  const page = await fetchPage(after, TRACE_PAGE_SIZE, signal);
  return {
    entries: mergeTraceEntries(current.entries, page.entries),
    more: page.more,
    next: traceNext(page, after),
  };
}

/** Footer text for the logs tab and trace dialog. */
export function traceFooterText(
  shown: number,
  more: boolean,
  filtered?: number,
  levelActive = false,
): string {
  const base = shown > 0 ? `已显示 ${shown} 条${more ? '，还有更多记录' : '，已全部加载'}` : '没有调用记录';
  return levelActive && filtered !== undefined ? `${base}（按级别筛选后 ${filtered} 条）` : base;
}
