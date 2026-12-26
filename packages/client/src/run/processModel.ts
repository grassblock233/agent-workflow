import type { teamProcessMessages } from './teamLogic';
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

type MessageActivity = NonNullable<ReturnType<typeof teamProcessMessages>>[number];
export type Activity = MessageActivity | { tool: TraceTool } | { thought: string; label: string; request: string };

export type ProcessToolGroupSegment = {
  kind: 'tools';
  round?: number;
  id: string;
  speaker?: string;
  /** Role name for display (speaker keeps the stable instance identity for filtering). */
  speakerLabel?: string;
  instanceId?: string;
  at?: string;
  tools: TraceTool[];
  activities: Activity[];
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
  discussionType?: string;
  round?: number;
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
  'id' | 'speaker' | 'speakerLabel' | 'instanceId' | 'at' | 'round'> & {
  kind: 'compression';
  steps: number;
  messages?: number;
  before: number;
  after: number;
};

type ProcessGitSegment = Pick<ProcessTextSegment,
  'id' | 'speaker' | 'speakerLabel' | 'instanceId' | 'at' | 'round'> & {
  kind: 'git';
  summary: string;
  details: string[];
  active: boolean;
  tone: 'info' | 'warn' | 'error';
};

export type ProcessSegment = ProcessGitSegment | ProcessCompressionSegment | ProcessToolGroupSegment | ProcessTextSegment | ProcessInteractionSegment;

export type ProcessInput = {
  messages?: readonly MessageActivity[];
  entries: readonly Trace[];
  speakerNames?: ReadonlyMap<string, string>;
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

const memoryLabels = { memory_read: '读取记忆池', memory_write: '写入记忆池' };

type ToolCategory = keyof typeof memoryLabels | 'read' | 'write' | 'command' | 'other';

export function toolCategory(name: string): ToolCategory {
  if (name === 'memory_read' || name === 'memory_write') return name;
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
    ...memoryLabels, command: '运行命令', read: '读取文件', write: '写入文件', other: tool.name,
  })[category];
  if (category === 'memory_read' || category === 'memory_write') {
    const description = text(args?.pool) ?? text(record(record(tool.result)?.data)?.pool);
    return { label, description, category, result: undefined };
  }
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
  if (active) {
    const current = tools.find(tool => !tool.status || tool.status === 'running') ?? tools[0];
    const activity = toolActivity(current);
    if (activity.category === 'memory_read' || activity.category === 'memory_write')
      return { summary: '正在' + activity.label + (activity.description ? ' · ' + activity.description : ''), tone };
    const args = record(current.arguments);
    const description = text(args?.description) ?? text(args?.purpose);
    const label = activity.label;
    return { summary: description ? '正在' + label + ' · ' + description : activeToolText(tools), tone };
  }
  const counts = { memory_read: 0, memory_write: 0, read: 0, write: 0, command: 0, other: 0 };
  for (const tool of tools) counts[toolCategory(tool.name)] += 1;
  if (tools.some((tool) => activityLabel(tool.name))) {
    const labels = new Set(tools.map(tool => {
      const { category, label } = toolActivity(tool);
      return category === 'memory_read' || category === 'memory_write' ? label + ' ' + counts[category] + ' 次' : label;
    }));
    return { summary: [...labels].join('，'), tone };
  }
  const parts: string[] = [];
  if (counts.read) parts.push('读取了 ' + counts.read + ' 个文件');
  if (counts.write) parts.push('写入了 ' + counts.write + ' 个文件');
  if (counts.memory_read) parts.push('读取记忆池 ' + counts.memory_read + ' 次');
  if (counts.memory_write) parts.push('写入记忆池 ' + counts.memory_write + ' 次');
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

function gitActivity(detail: Values) {
  const merge = detail.action === 'merge';
  const active = detail.status === 'running';
  const retained = detail.status === 'retained';
  const conflict = detail.status === 'conflict';
  const failed = detail.status === 'failed';
  const files = Array.isArray(detail.conflicts) ? detail.conflicts.filter(x => typeof x === 'string') : [];
  const sources = Array.isArray(detail.sources) ? detail.sources.filter(x => typeof x === 'string') : [];
  const branch = text(detail.branch);
  const tree = text(detail.tree);
  if (!branch || !tree || (!merge && detail.action !== 'remove')) return;
  const action = merge ? '合并代码' : retained ? '保留工作树' : '删除工作树';
  const state = failed ? '未完成' : conflict ? '存在冲突' : files.length && !active ? '冲突已解决' : '';
  const target = merge ? '分支 ' + branch : tree;
  const summary = (active ? '正在' : '') + action + ' · ' + target + (state ? ' · ' + state : '');
  const details = [
    ...sources.map(source => '来源分支 ' + source),
    (merge ? '候选分支 ' : '分支 ') + branch,
    ...files.map(file => '冲突文件 ' + file),
    '工作树 ' + tree + ' ' + (text(detail.path) ?? ''),
    text(detail.sha) && '提交 ' + text(detail.sha),
    text(detail.reason),
  ].filter((line): line is string => !!line);
  const tone: ProcessGitSegment['tone'] = failed ? 'error' : retained || conflict ? 'warn' : 'info';
  return { summary, details, active, tone };
}

function publicSpeech(body: string) {
  const match = /^\s*思考摘要[：:][ \t]*([^\r\n]+)\r?\n\s*(?=\S)/.exec(body);
  return match?.[1].trim() ? { rationale: match[1].trim(), text: body.slice(match[0].length) } : { text: body };
}

// Place legacy messages at a known call boundary. Unanchored messages stay in
// sequence before the next known message, or at the end, without acquiring a date.
function timeline(rows: Trace[], messages: ProcessInput['messages']) {
  if (!messages?.length) return rows;
  const seen = new Set<string>();
  const events: (Trace | MessageActivity)[] = [];
  const pending: MessageActivity[] = [];
  let cursor = 0;
  for (const activity of messages) {
    const { message, outgoing } = activity;
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    pending.push(activity);
    const time = timeValue(message.sentAt);
    let index = -1;
    if (time !== Number.MAX_SAFE_INTEGER) {
      index = cursor;
      while (index < rows.length && timeValue(rows[index].time) <= time) index++;
    } else if (!outgoing && message.delivered) {
      index = rows.findIndex(row => row.id === message.delivered ||
        record(row.detail)?.invocationId === message.delivered);
    } else if (outgoing) {
      const call = rows.findIndex(row => {
        const tools = record(row.detail)?.tools;
        return Array.isArray(tools) && tools.some(tool => tool.name === 'send_message' &&
          tool.status === 'success' && (tool.result?.data?.id === message.id ||
          tool.result?.data === message.id ||
          (tool.arguments?.to === message.to && tool.arguments?.body === message.body)));
      });
      if (call >= 0) index = call + 1;
    }
    if (index < 0) continue;
    while (cursor < index) events.push(rows[cursor++]);
    events.push(...pending);
    pending.length = 0;
  }
  return events.concat(rows.slice(cursor), pending);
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
  const published = new Map<string, Trace>();
  for (const row of rows) {
    const detail = record(row.detail);
    const id = row.type === 'invocation' ? row.id : text(detail?.invocationId);
    const speech = row.type === 'discussion.speech' && text(detail?.text);
    if (id && speech) published.set(id, row);
    // A selection names its recipient, but the invocation belongs to the host.
    const host = ['discussion.selection', 'discussion.summary', 'discussion.conclusion'].includes(row.type);
    const speaker = host
      ? { id: id ?? '主持人', label: '主持人', role: '主持人' }
      : speakerOf(detail, id);
    if (!id || !speaker) continue;
    const previous = invocations.get(id);
    if (!previous || (speaker.role && (!previous.role || detail?.instance))) {
      const name = input.speakerNames?.get(speaker.id);
      invocations.set(id, name ? { ...speaker, label: name } : speaker);
    }
  }

  // A round may publish all speeches together. Attach each one to its own final reply.
  const placed = new Set<string>();
  let group: ProcessToolGroupSegment | undefined;
  const completed = new Set<string>();
  for (const row of timeline(rows, input.messages)) {
    if ('message' in row) {
      if (!group || group.speaker !== row.instance) {
        group = {
          kind: 'tools', id: 'message:' + row.message.id, at: row.message.sentAt,
          speaker: row.instance, instanceId: row.instance, speakerLabel: input.speakerNames?.get(row.instance),
          tools: [], activities: [], summary: '', tone: 'info', active: false,
        };
        segments.push(group);
      }
      group.activities.push(row);
      continue;
    }
    const detail = record(row.detail) ?? {};
    if (row.type === 'invocation') {
      group = undefined;
      continue;
    }
    const invocation = text(detail.invocationId);
    if (placed.has(row.id)) continue;
    const host = ['discussion.selection', 'discussion.summary', 'discussion.conclusion'].includes(row.type);
    const speaker = (invocation && invocations.get(invocation)) ||
      (host ? { id: '主持人', label: '主持人', instance: undefined } : speakerOf(detail));
    const speechRound = invocation ? record(published.get(invocation)?.detail)?.round : undefined;
    const identity = speaker && {
      ...(typeof speechRound === 'number' ? { round: speechRound } : {}),
      speaker: speaker.id, speakerLabel: speaker.label, instanceId: speaker.instance,
    };
    if (row.type === 'team.git') {
      const activity = gitActivity(detail);
      if (activity) {
        group = undefined;
        segments.push({ kind: 'git', id: row.id, ...identity, at: row.time, ...activity });
      }
      continue;
    }
    const activityGroup = (id: string): ProcessToolGroupSegment => {
      if (!group || group.speaker !== speaker?.id || group.round !== identity?.round) {
        group = {
          kind: 'tools', id, ...identity, at: row.time,
          tools: [], activities: [], summary: '', tone: 'info', active: false,
        };
        segments.push(group);
      }
      return group;
    };
    let body: string | undefined;
    let display = row;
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
      if (detail.reply || detail.endedAt) completed.add(row.id);
      const thought = record(detail.localThought);
      for (const activity of thoughtRows(row.id, text(thought?.reasoning), text(thought?.summary)))
        activityGroup('thought:' + row.id).activities.push(activity);
      body = text(record(detail.reply)?.text);
      // The final model reply can also arrive as a published speech with topic metadata.
      if (Array.isArray(detail.tools)) tools.push(...detail.tools);
      const speech = invocation && published.get(invocation);
      if (speech && body && text(record(speech.detail)?.text)?.trim() === body.trim()) {
        if (tools.length || placed.has(speech.id)) body = undefined;
        else {
          display = speech;
          placed.add(speech.id);
        }
      }
    } else if (row.type === 'tool' && Array.isArray(detail.entries)) {
      for (const raw of detail.entries) {
        const call = record(raw?.call);
        const name = text(call?.name);
        if (!name) continue;
        tools.push({
          id: text(call?.id) ?? name, name, arguments: call?.arguments,
          status: text(record(raw.result)?.status), result: raw.result,
          durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
          modelContent: text(raw.modelContent), evidenceRef: text(raw.key),
        });
      }
    } else if (row.type.startsWith('discussion.') || row.type === 'review.result') {
      body = text(detail.text) ?? text(detail.summary) ?? text(detail.question);
    }
    if (body) {
      group = undefined;
      const speech = display.type === 'discussion.speech';
      if (speech) placed.add(display.id);
      const round = record(display.detail)?.round;
      segments.push({
        kind: 'text', id: display.id, ...identity, at: row.time,
        ...(speech || display.type === 'discussion.summary' ? publicSpeech(body) : { text: body }),
        ...(display.type.startsWith('discussion.') ? { discussionType: display.type } : {}),
        ...(typeof round === 'number' ? { round } : {}),
      });
    }
    for (const tool of tools) {
      if (input.messages && tool.name === 'send_message' && tool.status === 'success') continue;
      const current = activityGroup('tools:' + row.id + ':' + tool.id);
      current.tools.push(tool);
      current.activities.push({ tool });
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
    const labels = [];
    if (item.activities.some(a => 'thought' in a)) labels.push('思考');
    if (item.activities.some(a => 'message' in a)) labels.push('消息');
    if (item.tools.length) labels.push(item.summary);
    item.summary = labels.join('，');
  }
  segments.push(...questions);

  return { segments, invocations, slotId: input.slotId, completed, published, speakerNames: input.speakerNames };
}

function thoughtRows(request: string, reasoning?: string, summary?: string): Activity[] {
  const rows: Activity[] = [];
  if (reasoning) rows.push({ request, thought: reasoning, label: '思考' });
  if (summary) rows.push({ request, thought: summary, label: '推理摘要' });
  return rows;
}

export function withLiveFragments(
  history: ReturnType<typeof processHistory>,
  fragments?: Live,
  knownInvocationsOnly = false,
) {
  const { invocations, slotId, completed } = history;
  if (!fragments) return history.segments;
  const segments = history.segments.slice();
  for (const [invocationId, fragment] of Object.entries<Fragment>(fragments)) {
    if (completed.has(fragment.requestId)) continue;
    const speaker = fragment.publicSpeaker;
    const known = invocations.get(invocationId);
    // 编排器的实时事件使用执行槽，历史使用帧内实例。子图只匹配已筛选的调用。
    const node = speaker?.nodeInvocationId ?? fragment.nodeInvocationId;
    if (knownInvocationsOnly ? !known : (node ? node !== slotId : !known)) continue;
    const id = known?.id ?? fragment.instance ?? invocationId;
    const identity = {
      speaker: id,
      speakerLabel: history.speakerNames?.get(id) ?? known?.label ?? speaker?.role ?? fragment.role,
      instanceId: known?.instance ?? fragment.instance,
    };
    const activities = thoughtRows(fragment.requestId, fragment.reasoning, fragment.summary);
    if (activities.length) {
      const last = segments.at(-1);
      const previous = last?.kind === 'tools' && last.speaker === identity.speaker &&
        (last.round == null || speaker?.round == null || last.round === speaker.round) ? last : undefined;
      if (previous) segments.pop();
      const active = !fragment.text;
      const previousSummary = previous?.tools.length ? previous.summary.replace(/^思考，/, '') : '';
      const preview = (fragment.reasoning || fragment.summary || '').trim().split(/\r?\n/).at(-1);
      segments.push({
        kind: 'tools', ...identity, round: speaker?.round ?? previous?.round, id: previous?.id ?? 'thought:' + fragment.requestId,
        tools: previous?.tools ?? [], tone: previous?.tone ?? 'info', active,
        activities: [...(previous?.activities ?? []), ...activities],
        summary: active ? '正在思考 · ' + preview : previousSummary ? '思考，' + previousSummary : '思考',
      });
    }
    if (fragment.text && !history.published.has(invocationId)) segments.push({
      kind: 'text', id: 'live:' + invocationId + ':' + fragment.requestId, ...identity, streaming: true,
      ...(speaker ? { ...publicSpeech(fragment.text), discussionType: 'discussion.speech', round: speaker.round } : { text: fragment.text }),
    });
  }
  return segments;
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


// Compute headers before speaker filtering so hidden turns still separate two appearances.
export function speakerHeaders(segments: readonly ProcessSegment[]) {
  const headers = new Map<string, { round?: number }>();
  let turn: { key: string; header: { round?: number } } | undefined;
  for (const segment of segments) {
    if (segment.kind === 'text' && segment.discussionType === 'discussion.topic') continue;
    const key = segment.speaker || segment.speakerLabel || '助手';
    const round = segment.kind === 'interaction' ? undefined : segment.round;
    if (!turn || turn.key !== key ||
        (round != null && turn.header.round != null && round !== turn.header.round)) {
      turn = { key, header: { round } };
      headers.set(segment.id, turn.header);
    } else if (round != null) {
      turn.header.round = round;
    }
    if (segment.kind === 'interaction') turn = undefined;
  }
  return headers;
}
