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
  rationale?: string;
  reasoning?: string;
  summary?: string;
  context?: { topic?: string; question?: string; round?: number };
  streaming?: boolean;
  incomplete?: boolean;
};

export type ProcessInteractionSegment = {
  kind: 'interaction';
  id: string;
  interactionId: string;
  at?: string;
  title: string;
  status: 'pending' | 'answered' | 'closed';
  speaker?: string;
  speakerLabel?: string;
  questions: { id: string; question: string; answer?: string }[];
};

export type ProcessCompressionSegment = Pick<ProcessTextSegment,
  'id' | 'speaker' | 'speakerLabel' | 'instanceId' | 'at'> & {
  kind: 'compression';
  steps: number;
  messages?: number;
  before: number;
  after: number;
};

export type ProcessSegment = ProcessCompressionSegment | ProcessToolGroupSegment | ProcessTextSegment | ProcessInteractionSegment;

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

const discussionActions = new Map([
  ['finish_task', '提交任务结果'],
  ['clarify_requirement', '核对需求完整性'],
  ['ask_user', '向你提问'],
  ['run_round', '组织一轮讨论'],
  ['select_speaker', '选择发言人'],
  ['create_topic', '创建议题'],
  ['list_topics', '查看议题'],
  ['update_topic', '更新议题'],
  ['create_participant', '添加讨论成员'],
  ['list_participants', '查看讨论成员'],
  ['finish_topic', '结束议题'],
  ['finish_discussion', '汇总讨论结果'],
]);

type ToolCategory = 'read' | 'write' | 'command' | 'other';

export function toolCategory(name: string): ToolCategory {
  if (discussionActions.has(name)) return 'other';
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

const toolLabels = new Map([
  ...discussionActions,
  ['grep', '搜索内容'], ['glob', '查找文件'], ['apply_patch', '修改文件'],
  ['web_search', '网页搜索'], ['web_fetch', '网页获取'],
  ['skill', '加载技能'], ['load_mcp_tools', '加载 MCP 工具'],
]);

function activityLabel(name: string) {
  return name.endsWith('__load_tools') ? '加载 MCP 工具' : toolLabels.get(name);
}

export function toolActivity(tool: TraceTool) {
  const args = record(tool.arguments);
  const category = toolCategory(tool.name);
  const label = activityLabel(tool.name) ?? ({
    command: '运行命令', read: '读取文件', write: '写入文件', other: tool.name,
  })[category];
  const description = text(args?.description) ?? text(args?.purpose) ?? text(args?.summary)
    ?? text(args?.question) ?? text(args?.title) ?? text(args?.query) ?? text(args?.url)
    ?? text(args?.pattern) ?? text(args?.command) ?? text(args?.cmd) ?? text(args?.path)
    ?? text(args?.file_path) ?? text(args?.file) ?? text(args?.member) ?? text(args?.topic)
    ?? text(args?.name) ?? text(args?.id)
    ?? (Array.isArray(args?.tools) ? args.tools.filter((item) => typeof item === 'string').join('、') : undefined);
  const output = text(tool.modelContent) ?? text(record(tool.result)?.modelContent) ?? text(tool.result);
  const result = output && output !== description && !/^\s*[\[{]/.test(output) ? output : undefined;
  return { label, description, category, result };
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
  const first = tools.find((tool) => !tool.status || tool.status === 'running') ?? tools[0];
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
  const actions = [...new Set(tools.map((tool) => discussionActions.get(tool.name)))];
  if (actions.every((action) => action !== undefined)) {
    const summary = actions.slice(0, 2).join('、') + (actions.length > 2 ? '等' : '');
    const count = tools.length > 1 ? ' · ' + tools.length + ' 次调用' : '';
    return { summary: (active ? '正在' : '') + summary + count, tone };
  }
  if (active) return { summary: activeToolText(tools), tone };
  if (tools.some((tool) => activityLabel(tool.name))) {
    const labels = [...new Set(tools.map((tool) => toolActivity(tool).label))];
    return { summary: labels.join('，'), tone };
  }
  const counts = { read: 0, write: 0, command: 0, other: 0 };
  for (const tool of tools) counts[toolCategory(tool.name)] += 1;
  const parts: string[] = [];
  if (counts.read) parts.push('读取了 ' + counts.read + ' 个文件');
  if (counts.write) parts.push('写入了 ' + counts.write + ' 个文件');
  if (counts.command) parts.push('执行了 ' + counts.command + ' 条命令');
  if (counts.other) parts.push('调用工具 ' + counts.other + ' 次');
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
    .map((item): ProcessInteractionSegment => ({
      kind: 'interaction' as const,
      id: 'interaction:' + item.id + ':' + item.revision,
      interactionId: item.id,
      title: item.title,
      status: item.status === 'Pending' ? 'pending' : item.answer ? 'answered' : 'closed',
      questions: item.questions.map((question) => ({
        id: question.id,
        question: question.question,
        ...(!item.answer
          ? {}
          : { answer: answerText(item, question.id) }),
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
  return withLiveFragments(processHistory(input), input.fragments);
}

function publicSpeech(body: string) {
  const match = /^\s*思考摘要[：:][ \t]*([^\r\n]+)\r?\n\s*(?=\S)/.exec(body);
  return match?.[1].trim() ? { rationale: match[1].trim(), text: body.slice(match[0].length) } : { text: body };
}

export function processHistory(input: Omit<ProcessInput, 'fragments'>) {
  const segments: ProcessSegment[] = [];
  const questions = interactionSegments(input.interactions ?? [], input.slotId);
  const seen = new Set(input.entries.map((row) => row.id));
  const rows = [...input.entries];
  for (const row of input.discussion ?? []) {
    if (seen.has(row.id) || (input.slotId && row.nodeInvocationId !== input.slotId)) continue;
    if (!row.type.startsWith('discussion.') && row.type !== 'review.result') continue;
    seen.add(row.id);
    rows.push(row);
  }
  rows.sort((a, b) => timeValue(a.time) - timeValue(b.time));

  // Invocation rows use their own id. Public speeches can carry only that id.
  const invocations = new Map<string, ProcessSpeaker>();
  const published = new Map<string, string>();
  for (const row of rows) {
    const detail = record(row.detail);
    const id = row.type === 'invocation' ? row.id : text(detail?.invocationId);
    const speech = row.type === 'discussion.speech' && text(detail?.text);
    if (id && speech) published.set(id, speech.trim());
    // A selection names its recipient, but the invocation belongs to the host.
    const speaker = row.type === 'discussion.selection' && id
      ? { id, label: '主持人', role: '主持人' }
      : speakerOf(detail, id);
    if (!id || !speaker) continue;
    const previous = invocations.get(id);
    if (!previous || (speaker.role && (!previous.role || detail?.instance))) {
      invocations.set(id, speaker);
    }
  }

  let group: ProcessToolGroupSegment | undefined;
  const topics = new Map<string, string>();
  const prompts = new Map<string, { question: string; round?: number }>();
  for (const row of rows) {
    const detail = record(row.detail) ?? {};
    if (row.type === 'invocation') {
      group = undefined;
      continue;
    }
    const invocation = text(detail.invocationId);
    const speaker = (invocation && invocations.get(invocation)) || speakerOf(detail);
    const identity = speaker && {
      speaker: speaker.id, speakerLabel: speaker.label, instanceId: speaker.instance,
    };
    let body: string | undefined;
    const tools: TraceTool[] = [];
    // Summary requests may be retried or discarded. Only a committed replacement is public.
    if (row.type === 'summary') continue;
    if (row.type === 'business') {
      const compression = record(detail.compression);
      if (compression && !compression.warning) {
        const { covered, before, after, messageCount } = compression;
        if (
          Array.isArray(covered) && covered.length &&
          typeof before === 'number' && Number.isFinite(before) &&
          typeof after === 'number' && before > after && after >= 0
        ) {
          group = undefined;
          segments.push({
            kind: 'compression', id: 'compression:' + row.id, ...identity, at: row.time,
            steps: covered.length, before, after,
            messages: typeof messageCount === 'number' && Number.isSafeInteger(messageCount) && messageCount > 0 ? messageCount : undefined,
          });
        }
      }
      body = text(record(detail.reply)?.text);
      // The final model reply can also arrive as a published speech with topic metadata.
      if (body && invocation && published.get(invocation) === body.trim()) body = undefined;
      if (Array.isArray(detail.tools)) tools.push(...detail.tools);
    } else if (row.type === 'tool' && Array.isArray(detail.entries)) {
      for (const raw of detail.entries) {
        const call = record(raw?.call);
        const name = text(call?.name);
        if (!name) continue;
        tools.push({
          id: text(call?.id) ?? name, name, arguments: call?.arguments,
          status: text(record(raw.result)?.status), result: raw.result,
          modelContent: text(raw.modelContent), evidenceRef: text(raw.key),
        });
      }
    } else if (row.type.startsWith('discussion.') || row.type === 'review.result') {
      body = text(detail.text) ?? text(detail.summary) ?? text(detail.question);
    }
    if (body) {
      group = undefined;
      const speech = row.type === 'discussion.speech';
      const key = JSON.stringify([row.nodeInvocationId, detail.discussion, detail.topic]);
      if (row.type === 'discussion.topic') topics.set(key, body);
      const round = typeof detail.round === 'number' ? detail.round : undefined;
      if (row.type === 'discussion.selection')
        prompts.set(key, { question: body, round: detail.rule === 'round' ? round : undefined });
      const topic = topics.get(key);
      const prompt = prompts.get(key);
      const question = prompt?.round === undefined || prompt.round === round ? prompt?.question : undefined;
      if (speech && prompt?.round === undefined) prompts.delete(key);
      segments.push({
        kind: 'text', id: row.id, ...identity, at: row.time,
        ...(speech || row.type === 'discussion.summary' ? publicSpeech(body) : { text: body }),
        ...(speech && (topic || question || round) ? { context: { topic, question, round } } : {}),
      });
    }
    for (const tool of tools) {
      if (!group || group.speaker !== speaker?.id) {
        group = {
          kind: 'tools', id: 'tools:' + row.id + ':' + tool.id, ...identity, at: row.time,
          tools: [], summary: '', tone: 'info', active: false,
        };
        segments.push(group);
      }
      group.tools.push(tool);
      if (tool.name !== 'ask_user') continue;
      // Interactions lack timestamps. Match the ordered prompts within this slot only.
      const prompts = record(tool.arguments)?.questions;
      const index = questions.findIndex((item) => Array.isArray(prompts) &&
        prompts.length === item.questions.length &&
        item.questions.every((q, i) => q.question === prompts[i]?.question));
      if (index >= 0) segments.push({ ...questions.splice(index, 1)[0], ...identity });
      group = undefined;
    }
  }
  for (const item of segments) {
    if (item.kind !== 'tools') continue;
    item.active = item.tools.some((tool) => !tool.status || tool.status === 'running');
    Object.assign(item, toolGroupSummary(item.tools, item.active));
  }
  segments.push(...questions);

  return { segments, invocations, slotId: input.slotId };
}

export function withLiveFragments(history: ReturnType<typeof processHistory>, fragments?: Live) {
  const { invocations, slotId } = history;
  const live: ProcessSegment[] = [];
  for (const [invocationId, fragment] of Object.entries<Fragment>(fragments ?? {})) {
    const speaker = fragment.publicSpeaker;
    const known = invocations.get(invocationId);
    const node = speaker?.nodeInvocationId ?? fragment.nodeInvocationId;
    if (node ? node !== slotId : !known) continue;
    if (!fragment.text && !fragment.reasoning && !fragment.summary) continue;
    live.push({
      kind: 'text', id: 'live:' + invocationId + ':' + fragment.requestId, speaker: known?.id ?? invocationId,
      speakerLabel: known?.label ?? speaker?.role ?? fragment.role, streaming: true,
      reasoning: fragment.reasoning, summary: fragment.summary,
      ...(speaker ? publicSpeech(fragment.text) : { text: fragment.text }),
    });
  }
  return live.length ? history.segments.concat(live) : history.segments;
}

/** Distinct speakers in first-appearance order, based on the full segment list before filtering. */
export function processSpeakers(segments: readonly ProcessSegment[]): ProcessSpeaker[] {
  const speakers = new Map<string, ProcessSpeaker>();
  for (const segment of segments) {
    if (segment.kind === 'interaction' || !segment.speaker) continue;
    if (speakers.has(segment.speaker)) continue;
    const role = segment.speakerLabel?.split(/[：:]/, 1)[0].trim();
    const label = role || segment.speakerLabel || segment.speaker;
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
    const identifier = speaker.instance ?? speaker.id;
    const number = labels.size + 1;
    const suffix = identifier.length > 16 ? number : identifier;
    const name = speaker.label === identifier && identifier.length > 16 ? '成员 ' + number : speaker.label;
    labels.set(speaker.id, duplicate ? name + ' · ' + suffix : name);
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
