import { source as edgeSource, target as edgeTarget } from '@weave/workflow/graph';
import type {
  Edge,
  Interaction,
  PublicFrame,
  PublicSlot,
  RerunPreview,
  RerunPreviewInput,
  RerunPreviewIssue,
  RerunPreviewNode,
  Snapshot,
  Trace,
  Values,
} from '@weave/core/public';
import type { NodeCatalog } from '../api/index';
import { portBaseType } from '../library/agentLogic';
import { nodeLabel, traceLabel, traceLevel, traceSummary, type BottomLevel } from '../projects/bottomLogic';
import { all as allFrames } from '../shared/frames';
import { runFrameTitle } from './frameLogic';
import type { RunFocus, RunTab, TracePage, TraceQuery } from './types';

/** Re-exported so the run view and the bottom panel classify trace rows identically. */
export { traceLabel, traceLevel, traceSummary };
export type TraceLevel = BottomLevel;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;
const number = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const record = (value: unknown): Values | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Values) : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const timeValue = (value: unknown): number | undefined => {
  if (typeof value !== 'string' || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
};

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
  tab?: RunTab;
  frameId?: string;
  node?: string;
  slotId?: string;
  interactionId?: string;
  missing?: 'node' | 'slot' | 'interaction';
};

/** Resolve a shell focus request into a tab, frame/node and interaction selection. */
export function resolveRunFocus(
  root: PublicFrame,
  focus: RunFocus | null | undefined,
  interactions: Interaction[] = [],
): RunFocusTarget {
  if (!focus) return {};
  const target: RunFocusTarget = focus.tab ? { tab: focus.tab } : {};
  const wantsCanvas = !!(focus.interactionId || focus.node || focus.slotId);
  let found: SlotLocation | undefined;
  let missing: RunFocusTarget['missing'];

  if (focus.interactionId) {
    target.interactionId = focus.interactionId;
    const item = interactions.find((row) => row.id === focus.interactionId);
    if (item) found = findSlot(root, item.source);
    if (!found) missing = 'interaction';
  } else if (focus.slotId) {
    found = findSlot(root, focus.slotId);
    if (!found && focus.node) found = findSlotByNode(root, focus.node);
    if (!found) missing = 'slot';
  } else if (focus.node) {
    found = findSlotByNode(root, focus.node);
    if (!found) {
      const frame = runFrames(root).find((item) => item.graph.nodes.some((node) => node.id === focus.node));
      if (frame) {
        target.frameId = frame.id;
        target.node = focus.node;
      } else missing = 'node';
    }
  }

  if (found) {
    target.frameId = found.frame.id;
    target.slotId = found.slot.id;
    target.node = focus.interactionId ? found.slot.node : (focus.node ?? found.slot.node);
  }
  if (wantsCanvas) {
    if (missing) target.missing = missing;
    target.tab = 'canvas';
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
  /** True for context_search/read/add/update/delete calls. */
  context: boolean;
};

export type TraceInjection = {
  id: string;
  source: string;
  text: string;
  poolId?: string;
};

export type NodeTraceRequest = {
  id: string;
  type: string;
  kind: 'business' | 'summary';
  invocationId?: string;
  step?: number;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  status?: string;
  code?: string;
  retryOf?: string;
  text?: string;
  estimate?: { value?: number; window?: number; occupancy?: number; input?: number };
  usage?: { input?: number; output?: number; cachedInput?: number };
  injections: TraceInjection[];
  tools: TraceTool[];
  compression?: Values;
  error?: string;
};

export type NodeTraceInvocation = {
  id: string;
  agent?: string;
  status?: string;
  steps?: number;
  durationMs?: number;
  usage?: NodeTraceUsage;
  reason?: string;
  outputText?: string;
  completion?: string;
};

export type NodeTraceUsage = {
  input: number;
  output: number;
  cachedInput: number;
  incomplete: boolean;
  cacheUnknown: boolean;
};

export type NodeTraceSummary = {
  invocations: NodeTraceInvocation[];
  requests: NodeTraceRequest[];
  tools: TraceTool[];
  contextTools: TraceTool[];
  injections: TraceInjection[];
  durationMs?: number;
  usage: NodeTraceUsage;
  status?: string;
  steps?: number;
  errors: string[];
};

function injectionList(value: unknown): TraceInjection[] {
  const out: TraceInjection[] = [];
  for (const raw of list(value)) {
    const item = record(raw);
    if (!item) continue;
    const body = typeof item.text === 'string' ? item.text : '';
    if (!body) continue;
    const source = text(item.source) ?? 'context';
    out.push({
      id: text(item.id) ?? source + ':' + out.length,
      source,
      text: body,
      ...(text(item.poolId) ? { poolId: text(item.poolId) } : {}),
    });
  }
  return out;
}

function businessTool(raw: unknown): TraceTool | undefined {
  const item = record(raw);
  if (!item) return undefined;
  const name = text(item.name);
  if (!name) return undefined;
  return {
    id: text(item.id) ?? name,
    name,
    ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
    ...(text(item.status) ? { status: text(item.status) } : {}),
    ...(item.result !== undefined ? { result: item.result } : {}),
    ...(typeof item.modelContent === 'string' ? { modelContent: item.modelContent } : {}),
    ...(text(item.evidenceRef) ? { evidenceRef: text(item.evidenceRef) } : {}),
    context: name.startsWith('context_'),
  };
}

function batchTool(raw: unknown): TraceTool | undefined {
  const item = record(raw);
  const call = record(item?.call);
  const name = text(call?.name);
  if (!item || !name) return undefined;
  const result = record(item.result);
  return {
    id: text(call?.id) ?? name,
    name,
    ...(call?.arguments !== undefined ? { arguments: call.arguments } : {}),
    ...(text(result?.status) ? { status: text(result?.status) } : {}),
    ...(item.result !== undefined ? { result: item.result } : {}),
    ...(typeof item.modelContent === 'string' ? { modelContent: item.modelContent } : {}),
    ...(text(item.key) ? { evidenceRef: text(item.key) } : {}),
    context: name.startsWith('context_'),
  };
}

function usageValue(raw: Values | undefined): NodeTraceUsage {
  return {
    input: number(raw?.input) ?? 0,
    output: number(raw?.output) ?? 0,
    cachedInput: number(raw?.cachedInput) ?? 0,
    incomplete: raw?.incomplete === true,
    cacheUnknown: raw?.cacheUnknown === true,
  };
}

function invocationOf(row: Trace, detail: Values): NodeTraceInvocation {
  const output = record(detail.output);
  const usage = record(detail.usage);
  return {
    id: row.id,
    ...(text(detail.agent) ? { agent: text(detail.agent) } : {}),
    ...(text(detail.status) ? { status: text(detail.status) } : {}),
    ...(number(detail.steps) !== undefined ? { steps: number(detail.steps) } : {}),
    ...(usage ? { usage: usageValue(usage) } : {}),
    ...(text(detail.reason) ? { reason: text(detail.reason) } : {}),
    ...(typeof output?.text === 'string' ? { outputText: output.text } : {}),
    ...(text(detail.completion) ? { completion: text(detail.completion) } : {}),
  };
}

function requestOf(row: Trace, detail: Values, now?: number): NodeTraceRequest {
  const reply = record(detail.reply);
  const usage = record(reply?.usage);
  const estimate = record(detail.estimate);
  const startedAt = text(detail.startedAt);
  const endedAt = text(detail.endedAt);
  const started = timeValue(startedAt);
  const ended = timeValue(endedAt);
  const status = text(reply?.status);
  const code = text(reply?.code);
  let durationMs: number | undefined;
  if (started !== undefined) {
    if (ended !== undefined) durationMs = Math.max(0, ended - started);
    else if (now !== undefined) durationMs = Math.max(0, now - started);
  }
  const tools = list(detail.tools)
    .map(businessTool)
    .filter((tool): tool is TraceTool => !!tool);
  return {
    id: row.id,
    type: row.type,
    kind: row.type === 'summary' ? 'summary' : 'business',
    ...(text(detail.invocationId) ? { invocationId: text(detail.invocationId) } : {}),
    ...(number(detail.step) !== undefined ? { step: number(detail.step) } : {}),
    ...(text(detail.model) ? { model: text(detail.model) } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(status ? { status } : {}),
    ...(code ? { code } : {}),
    ...(text(detail.retryOf) ? { retryOf: text(detail.retryOf) } : {}),
    ...(typeof reply?.text === 'string' ? { text: reply.text } : {}),
    ...(estimate
      ? {
          estimate: {
            value: number(estimate.value),
            window: number(estimate.window),
            occupancy: number(estimate.occupancy),
            input: number(estimate.input),
          },
        }
      : {}),
    ...(usage
      ? {
          usage: {
            input: number(usage.input),
            output: number(usage.output),
            cachedInput: number(usage.cachedInput),
          },
        }
      : {}),
    ...(record(detail.compression) ? { compression: record(detail.compression) } : {}),
    ...(status && status !== 'completed' ? { error: code ?? status } : {}),
    injections: injectionList(detail.injections),
    tools,
  };
}

/**
 * Aggregate one node's trace rows: invocation state, requests and tool calls, node duration
 * (earliest request start to latest request end) and context sources.
 */
export function nodeTraceSummary(rows: Trace[], now?: number): NodeTraceSummary {
  const invocations: NodeTraceInvocation[] = [];
  const requests: NodeTraceRequest[] = [];
  const tools: TraceTool[] = [];
  const injections: TraceInjection[] = [];
  const errors: string[] = [];
  const seenTools = new Set<string>();
  const seenInjections = new Set<string>();
  const addTool = (tool: TraceTool) => {
    const key = tool.id + ':' + tool.name;
    if (seenTools.has(key)) return;
    seenTools.add(key);
    tools.push(tool);
  };
  const addInjection = (injection: TraceInjection) => {
    const key = injection.id || injection.source + ':' + injection.text.slice(0, 64);
    if (seenInjections.has(key)) return;
    seenInjections.add(key);
    injections.push(injection);
  };
  for (const row of rows) {
    const detail = record(row.detail) ?? {};
    if (row.type === 'invocation') {
      const invocation = invocationOf(row, detail);
      invocations.push(invocation);
      for (const injection of injectionList(detail.injections)) addInjection(injection);
      if (invocation.reason) errors.push(invocation.reason);
      continue;
    }
    if (row.type === 'business' || row.type === 'summary') {
      const request = requestOf(row, detail, now);
      requests.push(request);
      for (const tool of request.tools) addTool(tool);
      for (const injection of request.injections) addInjection(injection);
      if (request.error) errors.push(traceLabel(row) + '：' + request.error);
      continue;
    }
    if (row.type === 'tool') {
      for (const raw of list(detail.entries)) {
        const tool = batchTool(raw);
        if (tool) addTool(tool);
      }
    }
  }

  const ranges = new Map<string, { start?: number; end?: number }>();
  let earliest: number | undefined;
  let latest: number | undefined;
  for (const request of requests) {
    const start = timeValue(request.startedAt);
    const end =
      timeValue(request.endedAt) ??
      (start !== undefined && request.durationMs !== undefined ? start + request.durationMs : undefined);
    if (start !== undefined && (earliest === undefined || start < earliest)) earliest = start;
    if (end !== undefined && (latest === undefined || end > latest)) latest = end;
    if (!request.invocationId) continue;
    const range = ranges.get(request.invocationId) ?? {};
    if (start !== undefined && (range.start === undefined || start < range.start)) range.start = start;
    if (end !== undefined && (range.end === undefined || end > range.end)) range.end = end;
    ranges.set(request.invocationId, range);
  }
  const durationMs =
    earliest !== undefined && latest !== undefined && latest >= earliest ? latest - earliest : undefined;
  const withDuration = invocations.map((invocation) => {
    const range = ranges.get(invocation.id);
    const invocationDuration =
      range?.start !== undefined && range.end !== undefined && range.end >= range.start
        ? range.end - range.start
        : undefined;
    return {
      ...invocation,
      ...(invocationDuration !== undefined ? { durationMs: invocationDuration } : {}),
    };
  });

  let usage: NodeTraceUsage;
  const invocationUsage = withDuration.filter((invocation) => invocation.usage);
  if (invocationUsage.length) {
    usage = invocationUsage.reduce<NodeTraceUsage>(
      (total, invocation) => ({
        input: total.input + (invocation.usage?.input ?? 0),
        output: total.output + (invocation.usage?.output ?? 0),
        cachedInput: total.cachedInput + (invocation.usage?.cachedInput ?? 0),
        incomplete: total.incomplete || invocation.usage?.incomplete === true,
        cacheUnknown: total.cacheUnknown || invocation.usage?.cacheUnknown === true,
      }),
      { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
    );
    if (requests.some((request) => !request.usage || request.status !== 'completed'))
      usage.incomplete = true;
  } else {
    usage = requests.reduce<NodeTraceUsage>(
      (total, request) => ({
        input: total.input + (request.usage?.input ?? 0),
        output: total.output + (request.usage?.output ?? 0),
        cachedInput: total.cachedInput + (request.usage?.cachedInput ?? 0),
        incomplete: total.incomplete || !request.usage || request.status !== 'completed',
        cacheUnknown: total.cacheUnknown || (!!request.usage && request.usage.cachedInput === undefined),
      }),
      { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
    );
  }
  const last = withDuration.at(-1);
  return {
    invocations: withDuration,
    requests,
    tools,
    contextTools: tools.filter((tool) => tool.context),
    injections,
    ...(durationMs !== undefined ? { durationMs } : {}),
    usage,
    ...(last?.status ? { status: last.status } : {}),
    ...(last?.steps !== undefined ? { steps: last.steps } : {}),
    errors,
  };
}

/** Short text for one tool call, used by the context-source summary. */
export function toolBrief(tool: TraceTool): string {
  const raw = tool.modelContent ?? (tool.result !== undefined ? valueText(tool.result) : '');
  const first = raw
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  return [tool.name, tool.status ?? '待执行', first ? first.slice(0, 120) : ''].filter(Boolean).join(' · ');
}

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
    note = '授予目标 Agent 对本帧记忆池的访问权，不影响执行顺序。';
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

/* ------------------------------------------------------------------- rerun */

const rerunIssueTexts: Record<string, string> = {
  MISSING_INPUT: '缺少必填输入',
  INVALID_INPUTS: '输入值不符合端口类型',
  MISSING_FILE: '引用的文件或目录不存在',
  UNRESOLVED_OPERATION: '存在尚未核对的外部操作',
  FEEDBACK_PARTIAL_RERUN: '反馈环需要整体重跑',
  RUN_ACTIVE: '原运行仍有进行中的节点，请先结束或暂停',
  WORKSPACE_REVOKED: '工作区授权已失效',
  INVALID_DIRECTORY: '工作区目录不可用',
  INCOMPATIBLE_CHECKPOINT: '原运行检查点不兼容',
  SLOT_NOT_FOUND: '找不到目标节点槽',
  SLOT_NOT_IN_ROOT: '只能从根帧节点局部重跑',
  UNSUPPORTED_FRAME: '该子帧不支持局部重跑',
};

const rerunIssueHintTexts: Record<string, string> = {
  MISSING_INPUT: '可在下方填写缺失输入，或展开“高级：编辑 inputs JSON”编辑后重新预览。',
  INVALID_INPUTS: '请按端口类型修正输入值后重新预览。',
  MISSING_FILE: '可在“改选目标节点”中改选上游节点重跑，或在下方覆盖文件/目录输入后重新预览。',
  UNRESOLVED_OPERATION: '请先在“交付”页核对这些外部操作，或在“改选目标节点”中改选上游节点重跑。',
  FEEDBACK_PARTIAL_RERUN: '反馈环需要连同环上的上游节点一起重跑。',
  RUN_ACTIVE: '原运行仍有进行中的节点，请等待结束或暂停后再试。',
  WORKSPACE_REVOKED: '请先在工程设置中重新授权工作区。',
  INVALID_DIRECTORY: '请先在工程设置中修复工作区目录。',
};

/** Friendly message for one rerun preview issue. */
export function rerunIssueText(issue: RerunPreviewIssue): string {
  const friendly = rerunIssueTexts[issue.code] ?? issue.code ?? '无法局部重跑';
  const where = [
    issue.node ? '节点 ' + issue.node : '',
    issue.port ? '端口 ' + issue.port : '',
    ...(issue.ports ?? []).map((port) => '端口 ' + port),
    issue.path ?? '',
    issue.operation ? '操作 ' + issue.operation : '',
    issue.kind ? '类型 ' + issue.kind : '',
    issue.status ? '状态 ' + issue.status : '',
    issue.sourceNode ? '来源节点 ' + issue.sourceNode : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const head = friendly + (where ? '（' + where + '）' : '');
  if (!issue.message || issue.message === issue.code || issue.message === friendly) return head;
  return head.includes(issue.message) ? head : head + '：' + issue.message;
}

/** Actionable guidance for the blocking issue codes present in a preview. */
export function rerunIssueHints(issues: RerunPreviewIssue[]): string[] {
  const hints: string[] = [];
  for (const issue of issues) {
    const hint = rerunIssueHintTexts[issue.code];
    if (hint && !hints.includes(hint)) hints.push(hint);
  }
  return hints;
}

export type RerunUpstreamChoice = {
  node: string;
  label?: string;
  status?: string;
  slotId?: string;
  disabled: boolean;
  reason?: string;
};

/**
 * Resolve each upstream preview entry to its root-frame slot. Entries without a current root
 * slot cannot become a rerun target and are returned disabled with a reason.
 */
export function rerunUpstreamChoices(
  upstream: readonly RerunPreviewNode[],
  rootSlots: readonly PublicSlot[],
): RerunUpstreamChoice[] {
  const slots = new Map(rootSlots.map((slot) => [slot.node, slot]));
  return upstream.map((item) => {
    const slot = slots.get(item.node);
    if (!slot) {
      return {
        node: item.node,
        ...(item.label ? { label: item.label } : {}),
        ...(item.status ? { status: item.status } : {}),
        disabled: true,
        reason: '根帧缺少该节点的活动槽位，无法从此节点重跑。',
      };
    }
    return {
      node: item.node,
      ...(item.label ? { label: item.label } : {}),
      ...(item.status ? { status: item.status } : {}),
      slotId: slot.id,
      disabled: false,
    };
  });
}

export type RerunSwitchDraft = {
  target: { slotId: string; node: string; label?: string; only: boolean };
  /** Request body for recomputing the preview of the new target. */
  request: { slotId: string; only: boolean; inputs: Values };
  values: Record<string, string>;
  dirty: Record<string, boolean>;
  jsonText: string;
  overrides: Values;
};

/**
 * Plan a target switch: keep the current `only` choice, clear inputs that belonged to the old
 * target, and drop overrides so the next preview recomputes from scratch.
 */
export function rerunSwitchDraft(
  choice: RerunUpstreamChoice,
  only: boolean,
): RerunSwitchDraft | { error: string } {
  if (choice.disabled || !choice.slotId) {
    return { error: choice.reason ?? '根帧缺少该节点的活动槽位，无法从此节点重跑。' };
  }
  return {
    target: {
      slotId: choice.slotId,
      node: choice.node,
      ...(choice.label ? { label: choice.label } : {}),
      only,
    },
    request: { slotId: choice.slotId, only, inputs: {} },
    values: {},
    dirty: {},
    jsonText: '',
    overrides: {},
  };
}

/** A preview is runnable only when it reports no blocking issue. */
export function rerunExecutable(preview: RerunPreview | undefined): boolean {
  return !!preview && preview.executable && preview.issues.length === 0;
}

/** String representation used by the rerun dialog input fields. */
export function rerunInputText(type: string, value: unknown): string {
  if (value === undefined || value === null) return '';
  const base = portBaseType(type);
  if (base === 'Boolean') return value === true || value === 'true' ? 'true' : 'false';
  if (base === 'Number') return typeof value === 'number' ? String(value) : String(value ?? '');
  if (base === 'String' || base === 'File' || base === 'Directory')
    return typeof value === 'string' ? value : valueText(value);
  return typeof value === 'string' ? value : valueText(value);
}

/** Parse rerun input overrides for the supplied ports. Empty values are treated as unset. */
export function parseRerunInputs(
  inputs: RerunPreviewInput[],
  raw: Record<string, string>,
): { values: Values; errors: string[] } {
  const values: Values = {};
  const errors: string[] = [];
  for (const input of inputs) {
    const value = raw[input.port];
    if (value === undefined || value === '') continue;
    const base = portBaseType(input.type);
    if (base === 'Boolean') {
      if (value === 'true') values[input.port] = true;
      else if (value === 'false') values[input.port] = false;
      else errors.push('端口 ' + input.port + ' 的输入需要是 true 或 false。');
      continue;
    }
    if (base === 'Number') {
      const parsed = Number(value);
      if (value.trim() === '' || !Number.isFinite(parsed))
        errors.push('端口 ' + input.port + ' 的输入需要是数字。');
      else values[input.port] = parsed;
      continue;
    }
    if (base === 'String') {
      values[input.port] = value;
      continue;
    }
    if (base === 'File' || base === 'Directory') {
      values[input.port] = value.trim();
      continue;
    }
    try {
      values[input.port] = JSON.parse(value);
    } catch {
      errors.push('端口 ' + input.port + ' 的输入需要是合法 JSON。');
    }
  }
  return { values, errors };
}

/** Merge rerun overrides over the candidate input returned by the preview. */
export function mergeRerunInput(preview: Pick<RerunPreview, 'input'>, overrides: Values): Values {
  return { ...(preview.input ?? {}), ...overrides };
}

export type RerunJsonDraft = {
  values: Record<string, string>;
  dirty: Record<string, boolean>;
  overrides: Values;
  errors: string[];
};

/**
 * Apply an edited inputs JSON object to the rerun form. Ports present in the JSON become typed
 * overrides; omitted ports fall back to the preview's current input without overriding it.
 */
export function applyRerunJson(
  preview: Pick<RerunPreview, 'inputs' | 'input'>,
  text: string,
): RerunJsonDraft {
  const empty: RerunJsonDraft = { values: {}, dirty: {}, overrides: {}, errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ...empty, errors: ['inputs 需要是合法 JSON 对象。'] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...empty, errors: ['inputs 需要是 JSON 对象（端口名 → 值）。'] };
  }
  const object = parsed as Values;
  const known = new Set(preview.inputs.map((input) => input.port));
  const unknown = Object.keys(object).filter((port) => !known.has(port));
  if (unknown.length) {
    return {
      ...empty,
      errors: unknown.map((port) => '未知输入端口：' + port),
    };
  }
  const values: Record<string, string> = {};
  const dirty: Record<string, boolean> = {};
  for (const input of preview.inputs) {
    if (Object.hasOwn(object, input.port)) {
      values[input.port] = rerunInputText(input.type, object[input.port]);
      dirty[input.port] = true;
    } else {
      values[input.port] = rerunInputText(input.type, preview.input?.[input.port]);
    }
  }
  const raw: Record<string, string> = {};
  for (const [port, changed] of Object.entries(dirty)) if (changed) raw[port] = values[port] ?? '';
  const parsedOverrides = parseRerunInputs(preview.inputs, raw);
  return { values, dirty, overrides: parsedOverrides.values, errors: parsedOverrides.errors };
}

/* -------------------------------------------------------------------- tabs */

export type RunOutput = { label: string; text: string };

/** Result-node outputs for workflows without an end node (or with an empty root output). */
export function runResultOutputs(root: PublicFrame): RunOutput[] {
  const slots = new Map(root.slots.map((slot) => [slot.node, slot]));
  const outputs: RunOutput[] = [];
  for (const node of root.graph.nodes) {
    if (node.type !== 'result') continue;
    const slot = slots.get(node.id);
    if (!slot || slot.status === 'pending' || slot.status === 'skipped') continue;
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

/** True when the run has any result, delivery, specification, artifact, unresolved operation or cleanup to inspect. */
export function deliveryAvailable(view: Snapshot): boolean {
  return (
    (view.output !== undefined && Object.keys(view.output).length > 0) ||
    view.delivery != null ||
    view.specifications.length > 0 ||
    view.artifacts.length > 0 ||
    view.operations.some((operation) => operation.status === 'unknown' || operation.status === 'partial') ||
    (view.cleanup?.length ?? 0) > 0 ||
    runResultOutputs(view.graph).length > 0
  );
}

function hasDiscussionEntries(view: Snapshot, nodes?: NodeCatalog): boolean {
  if (view.discussion.length > 0) return true;
  if (!nodes) return false;
  return [view.workflow.graph, view.graph.graph].some((graph) =>
    graph.nodes.some((node) =>
      nodes.nodes.some(
        (type) => type.name === node.config.name && (type.outputs.requirement || type.outputs.discussion),
      ),
    ),
  );
}

/** Tabs available for a run snapshot, in display order. */
export function runTabs(view: Snapshot, nodes?: NodeCatalog): RunTab[] {
  const tabs: RunTab[] = ['canvas', 'logs'];
  if (hasDiscussionEntries(view, nodes)) tabs.push('discussion');
  if ((view.contexts?.length ?? 0) > 0 || (view.contextInjections?.length ?? 0) > 0) tabs.push('contexts');
  if (deliveryAvailable(view)) tabs.push('delivery');
  tabs.push('frames');
  return tabs;
}

/** Default tab: completed runs open their delivery/output view; everything else starts on canvas. */
export function defaultRunTab(view: Pick<Snapshot, 'status'>, tabs: readonly RunTab[]): RunTab {
  return view.status === 'completed' && tabs.includes('delivery') ? 'delivery' : 'canvas';
}

/* --------------------------------------------------------------------- SSE */

/** EventSource event names consumed by the run view live stream. */
export const RUN_STREAM_EVENTS = [
  'snapshot.required',
  'stream.gap',
  'stream.delta',
  'artifact.changed',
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
  'rerun.created',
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
  'artifact.exported',
  'artifact.failed',
  'module.progress',
  'discussion.spoken',
  'requirements.proposed',
  'requirements.reviewed',
  'requirements.decision',
  'document.published',
  'integration.completed',
  'execution.reviewed',
  'execution.repair',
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
 * loaded before (`wasComplete`), newly appended rows are fetched until the server says more=false.
 */
export async function loadTraceRefresh(
  fetchPage: TracePageFetcher,
  loaded: number,
  wasComplete: boolean,
  signal?: AbortSignal,
): Promise<TraceSlice> {
  if (loaded <= 0) {
    const page = await fetchPage(0, TRACE_PAGE_SIZE, signal);
    return {
      entries: mergeTraceEntries([], page.entries),
      more: page.more,
      next: traceNext(page, 0),
    };
  }
  let entries: Trace[] = [];
  let after = 0;
  let next = 0;
  let remaining = loaded;
  let more = false;
  while (remaining > 0) {
    const limit = Math.min(TRACE_PAGE_MAX, remaining);
    const page = await fetchPage(after, limit, signal);
    entries = mergeTraceEntries(entries, page.entries);
    next = traceNext(page, after);
    after = next;
    more = page.more;
    remaining -= page.entries.length;
    if (!page.more || !page.entries.length) break;
  }
  if (wasComplete && more) {
    while (more) {
      const page = await fetchPage(after, TRACE_PAGE_SIZE, signal);
      entries = mergeTraceEntries(entries, page.entries);
      next = traceNext(page, after);
      after = next;
      more = page.more;
      if (!page.entries.length) break;
    }
  }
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
