import type { Interaction, Trace, Values } from '@weave/contracts';
import type { Fragment, Live } from '../conversation/discussionRows';
import type { TraceTool } from './runLogic';

export type ProcessSpeaker = {
  /** Stable identity: execution instance when available, otherwise invocation/role. */
  id: string;
  label: string;
  role?: string;
  instance?: string;
};

export type ProcessToolGroupSegment = {
  kind: 'tools';
  id: string;
  speaker?: string;
  /** Role name for display (speaker keeps the stable instance identity for filtering). */
  speakerLabel?: string;
  instanceId?: string;
  at?: string;
  tools: TraceTool[];
  summary: string;
  tone: 'info' | 'warn' | 'error';
  active: boolean;
};

export type ProcessTextSegment = {
  kind: 'text';
  id: string;
  speaker?: string;
  speakerLabel?: string;
  instanceId?: string;
  at?: string;
  text: string;
  streaming?: boolean;
  incomplete?: boolean;
};

export type ProcessInteractionSegment = {
  kind: 'interaction';
  id: string;
  interactionId: string;
  at?: string;
  title: string;
  status: 'pending' | 'answered';
  questions: { id: string; question: string; answer?: string }[];
};

export type ProcessSegment = ProcessToolGroupSegment | ProcessTextSegment | ProcessInteractionSegment;

export type ProcessInput = {
  entries: readonly Trace[];
  discussion?: readonly Trace[];
  interactions?: readonly Interaction[];
  slotId?: string;
  /** Live text fragments keyed by invocation id. */
  fragments?: Live;
};

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;
const record = (value: unknown): Values | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Values) : undefined;

function timeValue(value: unknown): number {
  if (typeof value !== 'string') return Number.MAX_SAFE_INTEGER;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

function speakerOf(detail: Values | undefined, fallbackInstance?: string): ProcessSpeaker | undefined {
  if (!detail) return undefined;
  const role = text(detail.role) ?? text(detail.agent);
  const instance = text(detail.instance) ?? fallbackInstance ?? text(detail.invocationId);
  const id = instance ?? text(detail.invocationId) ?? role;
  if (!id && !role) return undefined;
  return {
    id: id ?? role!,
    label: role ?? id!,
    ...(role ? { role } : {}),
    ...(instance ? { instance } : {}),
  };
}

type ToolCategory = 'read' | 'write' | 'command' | 'other';

export function toolCategory(name: string): ToolCategory {
  const lower = name.toLowerCase();
  if (
    /^(read|glob|grep|list|search|find|open|cat|view|load)/.test(lower) ||
    /read|search|glob|grep/.test(lower)
  )
    return 'read';
  if (/write|patch|edit|apply|create|delete|remove|move|rename/.test(lower)) return 'write';
  if (/shell|bash|command|exec|run|terminal|pty/.test(lower)) return 'command';
  return 'other';
}

function toolNoun(category: ToolCategory): string {
  switch (category) {
    case 'read':
      return '读取';
    case 'write':
      return '写入';
    case 'command':
      return '执行';
    default:
      return '调用';
  }
}

function toolObject(category: ToolCategory): string {
  switch (category) {
    case 'read':
      return '文件';
    case 'write':
      return '文件';
    case 'command':
      return '命令';
    default:
      return '工具';
  }
}

function activeToolText(tools: readonly TraceTool[]): string {
  const first = tools[0];
  if (!first) return '正在调用工具';
  const category = toolCategory(first.name);
  const args = record(first.arguments);
  const target = text(args?.path) ?? text(args?.file) ?? text(args?.file_path) ?? text(args?.command);
  const label = target ? target.split(/[\\/]/).filter(Boolean).at(-1) ?? target : undefined;
  if (category === 'command') return label ? '正在执行命令 ' + label : '正在执行命令';
  if (category === 'read' && label) return '正在读取 ' + label;
  if (category === 'write' && label) return '正在写入 ' + label;
  return '正在' + toolNoun(category) + toolObject(category);
}

/** Human-readable summary of a consecutive tool group (active or finished). */
export function toolGroupSummary(
  tools: readonly TraceTool[],
  active: boolean,
): { summary: string; tone: 'info' | 'warn' | 'error' } {
  if (!tools.length) return { summary: '没有工具活动', tone: 'info' };
  const statuses = tools.map((tool) => String(tool.status ?? ''));
  const failed = statuses.some((status) => /fail|error|exception|denied/.test(status));
  const waiting = statuses.some((status) => /waiting|paused|pending|unknown/.test(status));
  const tone = failed ? 'error' : waiting ? 'warn' : 'info';
  if (active) return { summary: activeToolText(tools), tone: waiting ? 'warn' : 'info' };
  const counts = { read: 0, write: 0, command: 0, other: 0 };
  for (const tool of tools) counts[toolCategory(tool.name)] += 1;
  const parts: string[] = [];
  if (counts.read) parts.push('读取了 ' + counts.read + ' 个文件');
  if (counts.write) parts.push('写入了 ' + counts.write + ' 个文件');
  if (counts.command) parts.push('执行了 ' + counts.command + ' 条命令');
  if (counts.other) parts.push('调用了 ' + counts.other + ' 个工具');
  return { summary: parts.join('，'), tone };
}

function answerText(item: Interaction, questionId: string): string | undefined {
  const question = item.questions.find((row) => row.id === questionId);
  const answer = item.answer?.[questionId];
  if (!question || !answer) return undefined;
  const labels = question.options
    .filter((option) => answer.selected?.includes(option.id))
    .map((option) => option.label);
  if (answer.skip) return '已跳过';
  return [...labels, answer.text?.trim()].filter(Boolean).join('、') || undefined;
}

function interactionSegments(
  interactions: readonly Interaction[],
  slotId: string | undefined,
): ProcessInteractionSegment[] {
  if (!slotId) return [];
  return interactions
    .filter((item) => item.source === slotId && item.kind === 'business' && item.questions.length > 0)
    .map((item) => ({
      kind: 'interaction' as const,
      id: 'interaction:' + item.id + ':' + item.revision,
      interactionId: item.id,
      title: item.title,
      status: item.status === 'Pending' ? ('pending' as const) : ('answered' as const),
      questions: item.questions.map((question) => ({
        id: question.id,
        question: question.question,
        ...(item.status === 'Pending'
          ? {}
          : { answer: answerText(item, question.id) ?? '未回答' }),
      })),
    }));
}

/**
 * Chronological, speaker-aware process model shared by single-agent and multi-agent nodes.
 *
 * - Public replies are always visible; consecutive tool activity of one instance is folded into
 *   one group whose summary reflects the activity.
 * - A new reply, speaker change, round change or question/answer ends the current tool group.
 * - Discussion speeches are interleaved as text with their speaker identity; the same role in two
 *   instances keeps distinct speakers (instance id), so filtering never merges them.
 */
export function processSegments(input: ProcessInput): ProcessSegment[] {
  type Timed = { at: string; order: number; segment: ProcessSegment };
  const timed: Timed[] = [];
  let order = 0;
  let group: ProcessToolGroupSegment | undefined;
  let groupTime = '';
  let groupIndex = -1;
  const closeGroup = () => {
    group = undefined;
    groupIndex = -1;
  };
  const push = (segment: ProcessSegment, at?: string) => {
    timed.push({ at: at ?? '', order: order++, segment });
  };
  const pushTool = (tool: TraceTool, speaker: ProcessSpeaker | undefined, at?: string) => {
    const speakerId = speaker?.id;
    const same =
      group &&
      group.speaker === speakerId &&
      group.at === at &&
      groupIndex === timed.length - 1;
    if (same && group) {
      group.tools.push(tool);
      group.summary = toolGroupSummary(group.tools, group.active).summary;
      return;
    }
    closeGroup();
    group = {
      kind: 'tools',
      id: 'tools:' + order,
      ...(speakerId ? { speaker: speakerId } : {}),
      ...(speaker?.label ? { speakerLabel: speaker.label } : {}),
      ...(speaker?.instance ? { instanceId: speaker.instance } : {}),
      ...(at ? { at } : {}),
      tools: [tool],
      summary: '',
      tone: 'info',
      active: /waiting|pending|unknown|running|paused|^$/.test(String(tool.status ?? '')),
    };
    groupIndex = timed.length;
    groupTime = at ?? '';
    push(group, at);
  };
  const flushGroup = () => {
    if (group) {
      const result = toolGroupSummary(group.tools, group.active);
      group.summary = result.summary;
      group.tone = result.tone;
      group.active = group.active && group.tools.every((tool) => !tool.status);
    }
    closeGroup();
  };

  const rows = [...input.entries].sort((left, right) => {
    const delta = timeValue(left.time) - timeValue(right.time);
    return delta !== 0 ? delta : 0;
  });
  let lastRound: string | undefined;
  for (const row of rows) {
    const detail = record(row.detail) ?? {};
    if (row.type === 'invocation') {
      // Invocation boundaries start a new speaker; nothing to render by themselves.
      flushGroup();
      lastRound = text(detail.invocationId) ?? text(detail.instance) ?? lastRound;
      continue;
    }
    if (row.type === 'business' || row.type === 'summary') {
      const speaker = speakerOf(detail, text(detail.invocationId));
      const reply = record(detail.reply) ?? {};
      const body = text(reply.text);
      flushGroup();
      if (body) push({ kind: 'text', id: row.id + ':' + order, ...(speaker ? { speaker: speaker.id, speakerLabel: speaker.label } : {}), ...(speaker?.instance ? { instanceId: speaker.instance } : {}), ...(row.time ? { at: row.time } : {}), text: body }, row.time);
      const tools = Array.isArray(detail.tools) ? (detail.tools as TraceTool[]) : [];
      for (const tool of tools) pushTool(tool, speaker, row.time);
      flushGroup();
      continue;
    }
    if (row.type === 'tool') {
      const speaker = speakerOf(detail, text(detail.invocationId));
      const entries = Array.isArray(detail.entries) ? (detail.entries as Values[]) : [];
      for (const raw of entries) {
        const call = record(raw?.call);
        const name = text(call?.name);
        if (!name) continue;
        const result = record(raw?.result);
        pushTool(
          {
            id: text(call?.id) ?? name,
            name,
            ...(call?.arguments !== undefined ? { arguments: call.arguments } : {}),
            ...(text(result?.status) ? { status: text(result?.status) } : {}),
            ...(raw?.result !== undefined ? { result: raw.result } : {}),
            ...(typeof raw?.modelContent === 'string' ? { modelContent: raw.modelContent } : {}),
            ...(text(raw?.key) ? { evidenceRef: text(raw.key) } : {}),
          },
          speaker,
          row.time,
        );
      }
      continue;
    }
    if (row.type.startsWith('discussion.') || row.type === 'review.result') {
      const speech = speakerOf(detail, text(detail.invocationId));
      const body = text(detail.text) ?? text(detail.summary) ?? text(detail.question);
      flushGroup();
      if (body)
        push(
          {
            kind: 'text',
            id: row.id + ':' + order,
            ...(speech ? { speaker: speech.id, speakerLabel: speech.label } : {}),
            ...(speech?.instance ? { instanceId: speech.instance } : {}),
            ...(row.time ? { at: row.time } : {}),
            text: body,
          },
          row.time,
        );
      continue;
    }
  }
  flushGroup();
  void groupTime;

  // Standalone discussion speeches (when provided separately from node trace entries).
  for (const row of input.discussion ?? []) {
    if (!row.type.startsWith('discussion.') && row.type !== 'review.result') continue;
    if (input.entries.some((entry) => entry.id === row.id)) continue;
    const detail = record(row.detail) ?? {};
    const speech = speakerOf(detail, text(detail.invocationId));
    const body = text(detail.text) ?? text(detail.summary) ?? text(detail.question);
    if (!body) continue;
    push(
      {
        kind: 'text',
        id: row.id + ':' + order,
        ...(speech ? { speaker: speech.id, speakerLabel: speech.label } : {}),
        ...(speech?.instance ? { instanceId: speech.instance } : {}),
        ...(row.time ? { at: row.time } : {}),
        text: body,
      },
      row.time,
    );
  }

  // Inline ask_user interactions: pending ones at the end, answered ones after their slot trace.
  for (const segment of interactionSegments(input.interactions ?? [], input.slotId)) {
    push(segment);
  }

  // Live streaming fragments belonging to this node. A late fragment for another node is dropped.
  const invocationIds = new Set<string>();
  for (const row of rows) {
    const detail = record(row.detail) ?? {};
    const invocation = text(detail.invocationId);
    if (invocation) invocationIds.add(invocation);
  }
  for (const [invocationId, fragment] of Object.entries<Fragment>(input.fragments ?? {})) {
    const speaker = fragment.publicSpeaker;
    const belongs = speaker?.nodeInvocationId
      ? speaker.nodeInvocationId === input.slotId
      : invocationIds.has(invocationId);
    if (!belongs || !fragment.text) continue;
    push({
      kind: 'text',
      id: 'live:' + invocationId,
      ...(speaker ? { speaker: speaker.role || invocationId } : {}),
      text: fragment.text,
      streaming: true,
    });
  }

  return timed
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const delta = timeValue(left.item.at) - timeValue(right.item.at);
      return delta !== 0 ? delta : left.index - right.index;
    })
    .map(({ item }) => item.segment)
    .map((segment, index) => ({ ...segment, id: segment.id || 'segment:' + index }));
}

/** Distinct speakers in first-appearance order, based on the full segment list before filtering. */
export function processSpeakers(segments: readonly ProcessSegment[]): ProcessSpeaker[] {
  const speakers = new Map<string, ProcessSpeaker>();
  for (const segment of segments) {
    if (segment.kind === 'interaction' || !segment.speaker) continue;
    if (speakers.has(segment.speaker)) continue;
    const label = segment.speakerLabel ?? segment.speaker;
    speakers.set(segment.speaker, {
      id: segment.speaker,
      label,
      ...(segment.speakerLabel ? { role: segment.speakerLabel } : {}),
      ...(segment.instanceId ? { instance: segment.instanceId } : {}),
    });
  }
  return [...speakers.values()];
}

/** The same role name can occur in several instances; append a short identity to disambiguate. */
export function speakerLabels(
  segments: readonly ProcessSegment[],
): Map<string, string> {
  const speakers = processSpeakers(segments);
  const roleCount = new Map<string, number>();
  for (const speaker of speakers)
    roleCount.set(speaker.label, (roleCount.get(speaker.label) ?? 0) + 1);
  const labels = new Map<string, string>();
  for (const speaker of speakers) {
    const duplicate = (roleCount.get(speaker.label) ?? 0) > 1;
    // Same-named roles are told apart by their execution instance (never merged into one voice).
    const suffix = speaker.instance ?? speaker.id;
    labels.set(speaker.id, duplicate ? speaker.label + ' · ' + suffix : speaker.label);
  }
  return labels;
}

/**
 * Filter by speaker after complete grouping: removing a middle speaker leaves the surrounding
 * groups separate instead of concatenating previously separate tool groups.
 */
export function filterProcessSegments(
  segments: readonly ProcessSegment[],
  speakerId?: string,
): ProcessSegment[] {
  if (!speakerId) return [...segments];
  return segments.filter((segment) => segment.kind === 'interaction' || segment.speaker === speakerId);
}

/** True when the node has any conversation-like content (replies, tools, speeches, questions). */
export function hasProcessContent(segments: readonly ProcessSegment[]): boolean {
  return segments.length > 0;
}
