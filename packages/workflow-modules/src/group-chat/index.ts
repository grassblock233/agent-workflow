import type { Handler, Outcome, Values } from '@weave/workflow';
import { discuss, validateDebate, type Decision, type Speech, type SpeechRule } from '../multi-agent-debate';
import { clarifyTool, type Clarification } from './clarify';
import { count, missing, nonempty, strings, type ModuleRuntime } from '../shared';
export type GroupChatTopic = { id: string; title: string; round: number; conclusion: string };
export type GroupChatRecord = {
  topics: GroupChatTopic[];
  speeches: Speech[];
  decisions: Decision[];
};
export type GroupChatConclusion = {
  summary: string;
  topics: { id: string; title: string; conclusion: string }[];
  decisions: Decision[];
};
export const groupChatForm = {
  host: { type: 'string', resource: 'agent-templates', title: '主持人模板', default: 'facilitator' },
  participants: { title: '可邀请的角色模板', resource: 'agent-templates', ...strings, default: [] },
  members: { title: '参与人数上限', type: 'integer', default: 8 },
  maxTopics: { title: '议题上限', type: 'integer', default: 20 },
  agenda: { title: '预置议题', type: 'array', items: nonempty, default: [] },
  speechRule: { title: '发言规则', type: 'string', enum: ['host', 'round'], default: 'host' },
  rounds: { title: '每题轮次上限', type: 'integer', default: 12 },
  arbitration: { title: '末轮未收敛时请求用户裁决', type: 'boolean', default: true },
};
const host = (c: Values) => String(c.host ?? 'facilitator');
const rule = (c: Values): SpeechRule => (c.speechRule === 'round' ? 'round' : 'host');
const agenda = (c: Values): string[] =>
  Array.isArray(c.agenda) ? (c.agenda as string[]).map((title) => title.trim()) : [];
function instructions(o: {
  agenda: string[];
  participants: string[];
  speechRule: SpeechRule;
  arbitration: boolean;
  maxTopics: number;
  rounds: number;
}): string {
  const lines = [
    '本场为群聊，以下规则与上文冲突时以本段为准：',
    o.participants.length
      ? `可按需用 create_participant 建立参与者，允许邀请的模板为 ${o.participants.join('、')}；也可传 role 创建临时角色。`
      : '可按需用 create_participant 传 role 创建临时角色。',
    o.agenda.length
      ? `已预置 ${o.agenda.length} 个议题：${o.agenda.map((title) => '「' + title + '」').join('、')}。按顺序从第一项未结束的议题推进，不要重复创建；如需补充，议题总数不超过 ${o.maxTopics} 个。`
      : `先用 create_topic 建立议题，总数不超过 ${o.maxTopics} 个。`,
    o.speechRule === 'round'
      ? '发言规则为 round：调用 run_round 一次让当前全部成员按顺序各发言一次，完整一轮后计一轮；不要使用 select_speaker。'
      : '发言规则为 host：调用 select_speaker 每次点名一位成员发言，每次正式发言计一轮。',
    `每题最多 ${o.rounds} 轮。`,
    o.arbitration
      ? '先判断是否已收敛；达到轮次上限仍未收敛时，调用 finish_topic 传 converged=false 并在 conclusion 中列出影响，等待用户裁决，收到裁决后再调用 finish_topic 总结本题。'
      : '先判断是否已收敛；达到轮次上限仍未收敛时，调用 finish_topic 传 converged=false 并在 conclusion 中列出结论，模块会直接采用该结论，不要等待用户裁决。',
    '所有议题结束后调用 finish_discussion 提交 summary。',
  ];
  return lines.map((line) => '- ' + line).join('\n');
}
export function groupChat(rt?: ModuleRuntime): Handler {
  return {
    title: '群聊',
    version: 1,
    ports: () => ({
      inputs: { goal: 'String', material: 'JSON?' },
      outputs: { record: 'JSON', conclusion: 'JSON' },
    }),
    form: groupChatForm,
    validate(c) {
      validateDebate(c, rt);
      rt?.role(host(c));
      const maxTopics = count(c.maxTopics, 20);
      const preset = c.agenda;
      if (preset !== undefined) {
        if (!Array.isArray(preset) || preset.some((title) => typeof title !== 'string' || !title.trim()))
          throw Error('INVALID_AGENDA');
        if (preset.length > maxTopics) throw Error('AGENDA_LIMIT');
      }
      if (c.speechRule !== undefined && c.speechRule !== 'host' && c.speechRule !== 'round')
        throw Error('INVALID_SPEECH_RULE');
      if (c.arbitration !== undefined && typeof c.arbitration !== 'boolean')
        throw Error('INVALID_ARBITRATION');
    },
    async execute(ctx): Promise<Outcome> {
      const c = ctx.node.config;
      if (c.kind === 'atomic') {
        const requirement = c.preset === 'requirement',
          review = c.name === 'review-panel';
        const key = requirement ? 'brief' : review ? 'material' : 'topic';
        if (!String(ctx.input[key] ?? '').trim()) throw Error('MISSING_REQUIRED_INPUT ' + key);
        const state = (ctx.slot.state.clarificationState ??= { round: ctx.slot.round }) as {
          round: number;
          clarification?: Clarification;
        };
        const result = await discuss(rt!, ctx, {
          key: 'discussion',
          template: host(c),
          material: ctx.input,
          finalText: true,
          minSpeakers: Number(c.minSpeakers),
          speechRule: 'host',
          arbitration: true,
          hostPrompt: [
            requirement
              ? '先用 clarify_requirement 记录信息充分性。只向用户追问影响交付的关键缺口，回答后重新确认。根据已有决定和反馈修订。'
              : review
                ? '独立核对提供的材料和审查要求，陈述证据、遗漏和不确定项。'
                : '围绕主题组织讨论。',
            '先建立非空议程，再建立不同职责的参与者。逐题点名，每题至少 ' +
              c.minSpeakers +
              ' 人有效发言。最后一轮仍有分歧时提交选项和影响，请用户裁决。',
            '逐题结束后用 finish_discussion 记录简短结论。最后一条回复直接输出完整' +
              (requirement ? '需求规格' : review ? '审查意见' : '讨论结论') +
              '正文。',
          ].join('\n'),
          ...(requirement
            ? {
                agendaGate: () => (state.clarification?.sufficient ? undefined : 'CLARIFICATION_REQUIRED'),
                extra: (inv) => [clarifyTool(rt!, ctx, state, inv)],
              }
            : {}),
        });
        if (result.outcome.status !== 'completed') return result.outcome;
        return { status: 'completed', output: { text: result.inv!.output!.text } };
      }
      const preset = agenda(c);
      const speechRule = rule(c);
      const arbitration = c.arbitration !== false;
      const participants = Array.isArray(c.participants) ? (c.participants as string[]) : [];
      const result = await discuss(rt!, ctx, {
        key: 'group-chat',
        material: ctx.input,
        template: host(c),
        agenda: preset.length ? preset : undefined,
        speechRule,
        arbitration,
        hostPrompt: instructions({
          agenda: preset,
          participants,
          speechRule,
          arbitration,
          maxTopics: count(c.maxTopics, 20),
          rounds: count(c.rounds, 12),
        }),
      });
      if (result.outcome.status !== 'completed') return result.outcome;
      const d = result.discussion;
      if (!d) return missing;
      const record: GroupChatRecord = {
        topics: d.topics.map((topic) => ({
          id: topic.id,
          title: topic.title,
          round: topic.round,
          conclusion: topic.conclusion ?? '',
        })),
        speeches: d.speeches,
        decisions: d.decisions,
      };
      const conclusion: GroupChatConclusion = {
        summary: d.summary,
        topics: d.topics.map((topic) => ({
          id: topic.id,
          title: topic.title,
          conclusion: topic.conclusion ?? '',
        })),
        decisions: d.decisions,
      };
      return { status: 'completed', output: { record, conclusion } };
    },
  };
}
