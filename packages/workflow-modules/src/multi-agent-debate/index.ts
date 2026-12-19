import { randomUUID } from 'node:crypto';
import { commit, waits, type AgentDefinition, type Invocation } from '@weave/agent-node';
import { implement, fail, ok, schema, type Finished, type Tool, type Wait } from '@weave/tool';
import type { Handler, Execution, Outcome, Values } from '@weave/workflow';
import { count, nonempty as text, strings, readonlyRole, missing, type ModuleRuntime } from '../shared';
export type Decision = {
  id: string;
  answerRef: string;
  text: string;
  version?: number;
  question?: string;
};
export type Topic = {
  id: string;
  title: string;
  version: number;
  round: number;
  conclusion?: string;
  decision?: Decision;
  arbitration?: string;
};
type Member = {
  id: string;
  role: string;
  template?: string;
  agent: string;
  definition: AgentDefinition;
  cursor: number;
};
export type Speech = {
  topic: string;
  member: string;
  role: string;
  round: number;
  text: string;
  time: string;
};
export type SpeechRule = 'host' | 'round';
export type Issue = { item: string; reason: string; blocking: boolean };
export type Discussion = {
  topics: Topic[];
  decisions: Decision[];
  summary: string;
  issues: Issue[];
  speeches: Speech[];
};
type RoundSpeech = { speech: Speech; invocationId: string };
type RoundRun = {
  call: string;
  topic: string;
  question: string;
  members: string[];
  index: number;
  speeches: RoundSpeech[];
};
type Debate = {
  id: string;
  host?: string;
  members: Member[];
  topics: Topic[];
  speeches: Speech[];
  decisions: Decision[];
  selection?: { id: string; member: string; topic: string; task: string };
  preset?: boolean;
  roundRun?: RoundRun;
  results: Record<string, Finished>;
};
type Session = {
  finalText?:boolean;
  key: string;
  material: unknown;
  template: string;
  reuse?: string;
  preserve?: boolean;
  review?: boolean;
  agenda?: string[];
  speechRule?: SpeechRule;
  arbitration?: boolean;
  hostPrompt?: string;
  /** Require an agenda, distinct roles and this many speaking roles per topic. */
  minSpeakers?: number;
  /** Return an error code while creating the first topic is not yet allowed. */
  agendaGate?: () => string | undefined;
  /** Extra read-only tools made available to discussion members. */
  memberExtra?: () => Tool[];
  extra?: (inv: Invocation, decisions: Decision[]) => Tool[];
};
const limits = (c: Values) => ({
  rounds: count(c.rounds, 12),
  members: count(c.members, 8),
  topics: count(c.maxTopics ?? c.topics, 20),
});
const COMPACT_TEXT_LIMIT = 240;
const COMPACT_PREVIEW = 80;
function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function compactSections(sections: unknown) {
  return Array.isArray(sections)
    ? sections.map((section) => {
        if (!record(section)) return compactMaterial(section);
        return {
          id: section.id,
          title: section.title,
          ...(typeof section.length === 'number'
            ? { length: section.length }
            : typeof section.markdown === 'string'
              ? { length: section.markdown.length }
              : {}),
        };
      })
    : compactMaterial(sections);
}
function compactSpec(value: Record<string, any>) {
  return {
    kind: value.kind,
    id: value.id,
    version: value.version,
    title: value.title,
    sections: compactSections(value.sections),
    ...(Array.isArray(value.requirements)
      ? { requirements: value.requirements.map((entry: any) => record(entry) ? entry.id : entry) }
      : {}),
    ...(Array.isArray(value.acceptanceCriteria)
      ? {
          acceptanceCriteria: value.acceptanceCriteria.map((entry: any) =>
            record(entry) ? entry.id : entry,
          ),
        }
      : {}),
    ...(Array.isArray(value.decisions) ? { decisions: compactMaterial(value.decisions) } : {}),
    ...(record(value.requirementSpec) ? { requirementSpec: compactMaterial(value.requirementSpec) } : {}),
    note: '材料只含索引；完整需求条目、验收条件与章节正文请按固定版本用 read_spec 读取。',
  };
}
function compactDraft(value: Record<string, any>) {
  const criteria = Array.isArray(value.criteria)
    ? value.criteria
    : Array.isArray(value.acceptanceCriteria)
      ? value.acceptanceCriteria
      : undefined;
  return {
    sections: compactSections(value.sections),
    ...(Array.isArray(value.requirements)
      ? {
          requirements: value.requirements.map((entry: any) =>
            record(entry)
              ? {
                  id: entry.id,
                  sectionId: entry.sectionId,
                  length: typeof entry.text === 'string' ? entry.text.length : undefined,
                }
              : entry,
          ),
        }
      : {}),
    ...(criteria ? { acceptanceCriteria: criteria.map((entry: any) => record(entry) ? entry.id : entry) } : {}),
    note: '草稿只含索引；旧稿正文与条目可通过 read_spec 读取。',
  };
}
/**
 * Build the compact view delivered to discussion members. The host still receives the full
 * material; members get short values plus indexes for long text and specs so repeated roll calls
 * do not re-inject the complete original text. Full specs stay reachable through memberExtra.
 */
export function compactMaterial(value: unknown, depth = 0): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string')
    return value.length <= COMPACT_TEXT_LIMIT
      ? value
      : { omitted: true, length: value.length, preview: value.slice(0, COMPACT_PREVIEW) + '…' };
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => compactMaterial(entry, depth + 1));
  if (depth > 12) return '…';
  if (record(value) && (value.kind === 'requirement' || value.kind === 'design') && Array.isArray(value.sections))
    return compactSpec(value);
  if (
    record(value) &&
    Array.isArray(value.sections) &&
    (Array.isArray(value.requirements) ||
      Array.isArray(value.criteria) ||
      Array.isArray(value.acceptanceCriteria))
  )
    return compactDraft(value);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, compactMaterial(entry, depth + 1)]),
  );
}
export const discussionForm = {
  rounds: { title: '每题发言上限', type: 'integer', default: 12 },
  members: { title: '参与人数上限', type: 'integer', default: 8 },
  topics: { title: '议题上限', type: 'integer', default: 20 },
  participants: {
    title: '可邀请的角色模板',
    resource: 'agent-templates',
    ...strings,
    default: [],
  },
};
export function validateDebate(c: Values, rt?: ModuleRuntime) {
  limits(c);
  if (c.participants !== undefined) {
    if (!Array.isArray(c.participants) || c.participants.some((p) => typeof p !== 'string'))
      throw Error('INVALID_PARTICIPANTS');
    for (const id of c.participants) rt?.role(id);
  }
}
function speakerTask(o: Session, d: Debate, t: Topic, p: Member, question: string, extra: Speech[] = []) {
  return JSON.stringify({
    material: compactMaterial(o.material),
    topic: t,
    question,
    decisions: d.decisions,
    conclusions: d.topics.filter((x) => x.conclusion),
    messages: [...d.speeches.slice(p.cursor).filter((m) => m.topic === t.id), ...extra],
  });
}
const runRoundDefinition = {
  name: 'run_round',
  description: '让当前全部成员按顺序各发言一次，完整一轮后计一轮。',
  parameters: schema({ topic: text, question: text }),
};

const selectSpeakerDefinition = {
  name: 'select_speaker',
  description: '按顺序讨论尚未结束的第一题。点名一位成员并等待发言。',
  parameters: schema({ topic: text, member: text, question: text }),
};

const createTopicDefinition = {
  name: 'create_topic',
  description: '按顺序添加讨论议题，返回议题 ID。',
  parameters: schema({ title: text }),
};

const listTopicsDefinition = {
  name: 'list_topics',
  description: '按顺序列出本场议题、已用轮次和公开发言。',
  parameters: schema({}),
};

const updateTopicDefinition = {
  name: 'update_topic',
  description: '修改未结束的议题，保留已用轮次。',
  parameters: schema({ topic: text, title: text }),
};

const createParticipantDefinition = {
  name: 'create_participant',
  description: '传 role 创建临时角色，或传 template 邀请获准的角色。二选一。',
  parameters: schema({ role: text, template: text }, []),
};

const listParticipantsDefinition = {
  name: 'list_participants',
  description: '查看本组成员编号和角色。',
  parameters: schema({}),
};

function finishTopicDefinition(arbitration: boolean) {
  return {
    name: 'finish_topic',
    description: !arbitration
      ? '提交本题总结。末轮仍有分歧时将 converged 设为 false 并在 conclusion 中列出结论，模块直接采用该结论。'
      : '提交本题总结。仅末轮仍有分歧时将 converged 设为 false 并在 conclusion 中列出影响，等待裁决。',
    parameters: schema(
      {
        topic: text,
        converged: { type: 'boolean' },
        conclusion: text,
        options: { ...strings, minItems: 2, maxItems: 6 },
      },
      ['topic', 'converged', 'conclusion'],
    ),
  };
}

function finishDiscussionDefinition(review: boolean) {
  return {
    name: 'finish_discussion',
    description:
      '所有议题结束后提交汇总。审查需传 issues，逐项给出对应条目、原因、是否阻塞，通过传空数组。',
    parameters: schema(
      {
        summary: text,
        issues: {
          type: 'array',
          items: schema({
            item: text,
            reason: text,
            blocking: { type: 'boolean' },
          }),
        },
      },
      review ? ['summary', 'issues'] : ['summary'],
    ),
  };
}

export const debateGuidance = {
  id: 'debate',
  order: 410,
  render(available: ReadonlySet<string>) {
    return Object.entries({
      run_round: '以整轮发言结果推进当前议题。',
      select_speaker: '按当前未结束的议题选择发言者，取得结果后再推进。',
      finish_topic: '区分已达成的决定和仍需裁决的分歧。',
      finish_discussion: '各议题完成后提交汇总；审查按对应条目记录阻塞程度。',
    })
      .filter(([name]) => available.has(name))
      .map(([, text]) => text)
      .join('');
  },
};

export const debateDefinitions = [
  runRoundDefinition,
  selectSpeakerDefinition,
  createTopicDefinition,
  listTopicsDefinition,
  updateTopicDefinition,
  createParticipantDefinition,
  listParticipantsDefinition,
  finishTopicDefinition(true),
  finishDiscussionDefinition(false),
].map((definition) => ({ definition, guidance: debateGuidance }));

function team(rt: ModuleRuntime, ctx: Execution, d: Debate, o: Session, inv: Invocation): Tool[] {
  const c = ctx.node.config,
    max = limits(c),
    current = () => d.topics.find((t) => !t.conclusion),
    normalized = (name: string) => name.trim().toLowerCase(),
    spoken = (topic: Topic) =>
      new Set(
        d.speeches
          .filter((speech) => speech.topic === topic.id && speech.text.trim())
          .map((speech) => speech.member),
      ),
    enough = (min: number) =>
      d.members.length >= min && new Set(d.members.map((m) => normalized(m.role))).size >= min;
  const log = (type: string, detail: Values) =>
    rt.log(ctx.slot, 'discussion.' + type, {
      discussion: d.id,
      invocationId: inv.id,
      ...detail,
    });
  const speak: Tool =
    o.speechRule === 'round'
      ? implement(
          runRoundDefinition,
          ({ topic, question }, call) => {
            const t = current();
            if (!t || t.id !== topic || t.arbitration || d.roundRun) return fail('INVALID_SELECTION');
            if (t.round >= max.rounds) return fail('ROUND_LIMIT');
            if (!d.members.length) return fail('NO_PARTICIPANTS');
            if (o.minSpeakers !== undefined && t.round === 0 && !enough(o.minSpeakers))
              return fail('INSUFFICIENT_PARTICIPANTS');
            d.roundRun = {
              call: call.key,
              topic,
              question,
              members: d.members.map((p) => p.id),
              index: 0,
              speeches: [],
            };
            log('selection', {
              topic,
              agent: d.members.map((p) => p.role).join('、'),
              text: question,
              rule: 'round',
              round: t.round + 1,
            });
            return {
              status: 'waiting',
              wait: { kind: 'childInvocation', next: 'settle', id: call.key },
            };
          },
          { guidance: debateGuidance },
        )
      : implement(
          selectSpeakerDefinition,
          ({ topic, member, question }, call) => {
            const t = current(),
              p = d.members.find((p) => p.id === member);
            if (!p || !t || t.id !== topic || t.arbitration) return fail('INVALID_SELECTION');
            if (t.round >= max.rounds) return fail('ROUND_LIMIT');
            if (o.minSpeakers !== undefined) {
              if (t.round === 0 && !enough(o.minSpeakers)) return fail('INSUFFICIENT_PARTICIPANTS');
              const spokenHere = spoken(t),
                needed = Math.max(0, o.minSpeakers - spokenHere.size),
                remaining = max.rounds - t.round;
              if (remaining < needed) return fail('INSUFFICIENT_ROUNDS');
              if (remaining === needed && needed > 0 && spokenHere.has(p.id))
                return fail('NEW_SPEAKER_REQUIRED');
            }
            const task = speakerTask(o, d, t, p, question);
            d.selection = { id: call.key, member, topic, task };
            log('selection', { topic, agent: p.role, text: question });
            return {
              status: 'waiting',
              wait: { kind: 'childInvocation', next: 'settle', id: call.key },
            };
          },
          { guidance: debateGuidance },
        );
  const tools: Tool[] = [
    implement(createTopicDefinition, ({ title }) => {
      const blocked = o.agendaGate?.();
      if (blocked) return fail(blocked);
      if (d.topics.length >= max.topics) return fail('TOPIC_LIMIT');
      const topic = {
        id: 'T' + (d.topics.length + 1),
        title,
        version: 1,
        round: 0,
      };
      d.topics.push(topic);
      log('topic', { text: title, topic: topic.id });
      return ok(topic);
    }),
    implement(listTopicsDefinition, () => ok({ topics: d.topics, speeches: d.speeches, limits: max })),
    implement(updateTopicDefinition, ({ topic, title }) => {
      const t = d.topics.find((t) => t.id === topic);
      if (!t || t.conclusion || t.arbitration) return fail('TOPIC_LOCKED');
      t.title = title;
      t.version++;
      log('topic', { text: title, topic });
      return ok(t);
    }),
    implement(createParticipantDefinition, ({ role, template }) => {
      if (d.members.length >= max.members) return fail('PARTICIPANT_LIMIT');
      if (
        !!role === !!template ||
        (template && !(c.participants as string[] | undefined)?.includes(template))
      )
        return fail('FORBIDDEN');
      const def = template
        ? readonlyRole(rt.role(template,o.finalText?{model:(c.participantModels as Values)?.[template] as string|undefined}:undefined), false)
        : {
            name: String(role).trim(),
            systemPrompt: '你是讨论参与者。只用公开正文回答定向问题并说明依据。角色职责为 ' + String(role).trim(),
            model: o.finalText?'default':rt.role(o.template).model ?? 'default',
            tools: [],
          };
      if(o.finalText) {
        def.model=template?(c.participantModels as Values)?.[template] as string|undefined:undefined;
        def.agentManage=false;def.graphEdit=false;
        delete def.inputs;delete def.outputs;
      }
      if (o.minSpeakers !== undefined) {
        if (!d.topics.length) return fail('AGENDA_REQUIRED');
        const t = current();
        if (t && (t.round > 0 || d.speeches.some((s) => s.topic === t.id && s.text.trim())))
          return fail('ROSTER_LOCKED');
        if (
          d.members.some(
            (m) =>
              normalized(m.role) === normalized(def.name) || (!!template && m.template === template),
          )
        )
          return fail('DUPLICATE_PARTICIPANT');
      }
      const id = 'P' + (d.members.length + 1);
      d.members.push({
        id,
        role: def.name,
        ...(template ? { template: String(template) } : {}),
        definition: def,
        agent: rt.createRole(ctx.slot, def),
        cursor: 0,
      });
      return ok({ id, role: def.name });
    }),
    implement(listParticipantsDefinition, () => ok(d.members.map(({ id, role }) => ({ id, role })))),
    speak,
    implement(
      finishTopicDefinition(o.arbitration !== false),
      ({ topic, converged, conclusion, options }) => {
        const t = current();
        if (!t || t.id !== topic || !t.round || (t.arbitration && !t.decision))
          return fail('TOPIC_NOT_READY');
        if (o.minSpeakers !== undefined) {
          const spokenHere = spoken(t).size;
          if (spokenHere < o.minSpeakers)
            return fail(
              'PARTICIPATION_REQUIRED',
              '每题至少需要 ' + o.minSpeakers + ' 个不同角色有效发言，当前 ' + spokenHere + ' 个',
            );
        }
        if (!converged && !t.decision) {
          if (t.round < max.rounds) return fail('CONTINUE_DISCUSSION');
          if (o.arbitration === false) {
            t.conclusion = conclusion;
            log('conclusion', { topic, text: t.conclusion });
            return ok(t);
          }
          if(o.finalText && (!Array.isArray(options)||options.length<2))return fail('ARBITRATION_OPTIONS_REQUIRED');
          const id = [d.id, t.id, t.version, t.round].join('-');
          t.arbitration = id;
          return {
            status: 'waiting',
            wait: {
              kind: 'interaction',
              next: 'settle',
              id,
              prompt: {
                kind: 'arbitration',
                title: t.title,
                details: {
                  discussion: d.id,
                  topic,
                  version: t.version,
                  round: t.round,
                },
                questions: [
                  options
                    ? {
                        type: 'single_select',
                        question: conclusion,
                        options: options.map((label: string) => ({ label })),
                        allow_custom: true,
                      }
                    : { type: 'text', question: conclusion },
                ],
              },
            },
          };
        }
        t.conclusion = t.decision ? '用户裁决 ' + t.decision.text + '\n' + conclusion : conclusion;
        log('conclusion', { topic, text: t.conclusion });
        return ok(t);
      },
      { guidance: debateGuidance },
    ),
    implement(
      o.finalText?{name:'finish_discussion',description:'所有议题结束后记录简短结论，然后在下一条回复中输出完整正文。',parameters:schema({summary:text})}:finishDiscussionDefinition(o.review === true),
      ({ summary, issues = [] }, call) => {
        if (!d.topics.length || current()) return fail('UNFINISHED_TOPICS');
        const result: Discussion = {
          topics: d.topics,
          summary,
          issues,
          decisions: d.decisions,
          speeches: d.speeches,
        };
        const saved = commit(inv, 'discussion', call.key, result);
        if (saved.status === 'success') log('summary', { text: summary, issues });
        return saved;
      },
      { guidance: debateGuidance },
    ),
  ];
  return tools.map((tool) => ({
    ...tool,
    execute: (args, call) =>
      inv.commits.discussion ? fail('DISCUSSION_CLOSED') : tool.execute(args, call),
  }));
}
export async function discuss(
  rt: ModuleRuntime,
  ctx: Execution,
  o: Session,
): Promise<{
  outcome: Outcome;
  host?: string;
  inv?: Invocation;
  discussion?: Discussion;
}> {
  const state = ctx.slot.state;
  const sessions = (state.discussions ??= {}) as Record<string, Debate>;
  const d = (sessions[o.key] ??= {
    id: randomUUID(),
    members: [],
    topics: [],
    speeches: [],
    decisions: [],
    results: {},
  });
  function settle(w: Wait) {
    if (w.kind === 'childInvocation') return d.results[w.id];
    if (w.kind !== 'interaction' || !['business', 'arbitration'].includes(w.prompt.kind)) return;
    const answer = rt.result(ctx.slot, w.id, w.prompt);
    if (!answer) return;
    const topic = d.topics.find((t) => t.arbitration === w.id);
    const decision = {
      id: 'D-' + w.id,
      answerRef: w.id,
      text: answer.map((a, i) => w.prompt.questions[i].question + ' ' + a.join('、')).join('\n'),
      ...(topic ? { version: topic.version, question: w.prompt.questions[0]?.question } : {}),
    };
    if (!d.decisions.some((x) => x.answerRef === w.id)) {
      d.decisions.push(decision);
      rt.log(ctx.slot, 'discussion.decision', {
        discussion: d.id,
        ...decision,
      });
    }
    if (w.prompt.kind === 'arbitration') {
      const t = d.topics.find((t) => t.arbitration === w.id);
      if (!t) return fail('STALE_DECISION');
      t.decision = decision;
      return ok({ decision, action: '按裁决再次调用 finish_topic 总结本题' });
    }
    return ok(decision);
  }
  async function round(): Promise<Outcome | undefined> {
    const r = d.roundRun!;
    const t = d.topics.find((x) => x.id === r.topic)!;
    while (r.index < r.members.length) {
      if (ctx.signal.aborted || ctx.paused()) return { status: 'paused' };
      const p = d.members.find((x) => x.id === r.members[r.index])!;
      const child = await rt.agent(ctx, {
        key: 'speaker-' + r.call + '-' + p.id,
        reuse: p.agent,
        publicSpeaker:
          p.definition.tools?.length || p.definition.optionalTools?.length
            ? undefined
            : { discussion: d.id, topic: t.id },
        definition: p.definition,
        task: speakerTask(
          o,
          d,
          t,
          p,
          r.question,
          r.speeches.map((x) => x.speech),
        ),
        extra: () => o.memberExtra?.() ?? [],
      });
      if (child.outcome.status !== 'completed') return child.outcome;
      if (ctx.signal.aborted) return { status: 'paused' };
      const body = o.finalText ? child.inv.requests.at(-1)?.reply?.blocks.map(b=>b.type==='text'?b.text:'').join('')??'' : child.inv.output!.text;
      if (!body.trim()) {
        d.results[r.call] = fail('MISSING_REQUIRED_OUTPUT', {
          topic: t.id,
          member: p.id,
        });
        delete d.roundRun;
        ctx.save('discussion.round');
        return;
      }
      r.speeches.push({
        speech: {
          topic: t.id,
          member: p.id,
          role: p.role,
          round: t.round + 1,
          text: body,
          time: new Date().toISOString(),
        },
        invocationId: child.inv.id,
      });
      r.index++;
      ctx.save('discussion.round.progress');
    }
    t.round++;
    for (const { speech, invocationId } of r.speeches) {
      d.speeches.push(speech);
      const p = d.members.find((x) => x.id === speech.member);
      if (p) p.cursor = d.speeches.length;
      rt.log(ctx.slot, 'discussion.speech', {
        discussion: d.id,
        invocationId,
        ...speech,
      });
    }
    d.results[r.call] = ok({
      topic: t.id,
      round: t.round,
      speeches: r.speeches.map((x) => x.speech),
    });
    delete d.roundRun;
    ctx.save('discussion.round');
  }
  for (;;) {
    if (ctx.signal.aborted || ctx.paused()) return { outcome: { status: 'paused' } };
    if (d.roundRun) {
      const outcome = await round();
      if (outcome) return { outcome };
      continue;
    }
    if (d.selection) {
      const { id, member, topic, task } = d.selection;
      const p = d.members.find((p) => p.id === member)!,
        t = d.topics.find((t) => t.id === topic)!;
      const child = await rt.agent(ctx, {
        key: 'speaker-' + id,
        reuse: p.agent,
        // Tool-enabled roles may produce private intermediate steps. Publish only their final speech.
        publicSpeaker:
          p.definition.tools?.length || p.definition.optionalTools?.length
            ? undefined
            : { discussion: d.id, topic },
        definition: p.definition,
        task,
        extra: () => o.memberExtra?.() ?? [],
      });
      if (child.outcome.status !== 'completed') return { outcome: child.outcome };
      if (ctx.signal.aborted) return { outcome: { status: 'paused' } };
      const body = o.finalText ? child.inv.requests.at(-1)?.reply?.blocks.map(b=>b.type==='text'?b.text:'').join('')??'' : child.inv.output!.text;
      if (body.trim()) {
        const speech = {
          topic,
          member,
          role: p.role,
          round: ++t.round,
          text: body,
          time: new Date().toISOString(),
        };
        d.speeches.push(speech);
        p.cursor = d.speeches.length;
        d.results[id] = ok(speech);
        rt.log(ctx.slot, 'discussion.speech', {
          discussion: d.id,
          invocationId: child.inv.id,
          ...speech,
        });
      } else d.results[id] = fail('MISSING_REQUIRED_OUTPUT');
      delete d.selection;
      ctx.save('discussion.spoken');
    }
    if (o.agenda?.length && !d.preset) {
      const max = limits(ctx.node.config);
      if (d.topics.length) throw Error('AGENDA_CONFLICT');
      if (o.agenda.length > max.topics) throw Error('TOPIC_LIMIT');
      for (const title of o.agenda) {
        const value = title.trim();
        if (!value) throw Error('INVALID_AGENDA');
        const topic = {
          id: 'T' + (d.topics.length + 1),
          title: value,
          version: 1,
          round: 0,
        };
        d.topics.push(topic);
        rt.log(ctx.slot, 'discussion.topic', {
          discussion: d.id,
          text: value,
          topic: topic.id,
        });
      }
      d.preset = true;
      ctx.save('discussion.agenda');
    }
    const definition = readonlyRole(rt.role(o.template,o.finalText?{model:ctx.node.config.model as string|undefined}:undefined));
    if(o.finalText) {
      definition.model=ctx.node.config.model as string|undefined;
      definition.agentManage=false;definition.graphEdit=false;
      delete definition.inputs;delete definition.outputs;
    }
    if (o.hostPrompt?.trim()) definition.systemPrompt += '\n\n' + o.hostPrompt.trim();
    const { agent, inv, outcome } = await rt.agent(ctx, {
      key: o.key,
      requireFinalText:o.finalText,
      definition,
      reuse: o.reuse,
      task: o.finalText?[
        '讨论限制 '+JSON.stringify(limits(ctx.node.config)),
        '可邀请角色 '+JSON.stringify(ctx.node.config.participants??[]),
        ...Object.entries(ctx.input).map(([k,v])=>k+'\n'+String(v)),
      ].join('\n\n'):JSON.stringify({
        material: o.material,
        limits: limits(ctx.node.config),
        templates: ctx.node.config.participants ?? [],
        ...(o.agenda?.length ? { agenda: o.agenda } : {}),
        ...(o.speechRule && o.speechRule !== 'host' ? { speechRule: o.speechRule } : {}),
        ...(o.arbitration === false ? { arbitration: false } : {}),
      }),
      extra: (_, i) => [...team(rt, ctx, d, o, i), ...(o.extra?.(i, d.decisions) ?? [])],
      settle,
    });
    if (outcome.status==='paused') return {outcome};
    d.host = agent.id;
    if (outcome.status === 'waiting' && waits(inv).some((w) => w.kind === 'childInvocation')) {
      if (!d.selection && !d.roundRun) throw Error('MISSING_SPEAKER');
      continue;
    }
    if (outcome.status !== 'completed') return { outcome };
    for (const p of d.members) await rt.releaseRole(p.agent, ctx.slot.id);
    if (!o.preserve) await rt.releaseRole(agent.id, ctx.slot.id);
    const discussion = inv.commits.discussion?.value as Discussion | undefined;
    return {
      host: agent.id,
      discussion,
      inv,
      outcome: discussion ? { status: 'completed', output: { discussion } } : missing,
    };
  }
}
export function debate(rt?: ModuleRuntime): Handler {
  return {
    title: '主持式讨论',
    version: 1,
    ports: () => ({
      inputs: { goal: 'String', material: 'JSON?' },
      outputs: { discussion: 'JSON' },
    }),
    form: {
      host: {
        type: 'string',
        resource: 'agent-templates',
        title: '主持人模板',
        default: 'facilitator',
      },
      ...discussionForm,
      minSpeakers: { type: 'integer', title: '每题最少有效发言角色' },
    },
    validate(c) {
      validateDebate(c, rt);
      const min = c.minSpeakers === undefined ? undefined : count(c.minSpeakers, 2);
      if (min !== undefined && (min > count(c.members, 8) || min > count(c.rounds, 12)))
        throw Error('INVALID_PARTICIPATION_LIMIT');
      rt?.role(String(c.host ?? 'facilitator'));
    },
    async execute(ctx) {
      return (
        await discuss(rt!, ctx, {
          key: 'discussion',
          material: ctx.input,
          template: String(ctx.node.config.host ?? 'facilitator'),
          minSpeakers:
            ctx.node.config.minSpeakers === undefined
              ? undefined
              : count(ctx.node.config.minSpeakers, 2),
        })
      ).outcome;
    },
  };
}
