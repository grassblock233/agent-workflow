import type { Handler, Outcome } from '@weave/workflow';
import { discussionPorts } from '@weave/workflow';
import { discuss, validateDebate } from '../multi-agent-debate';
import { clarifyTool, type Clarification } from './clarify';
import type { ModuleRuntime } from '../shared';

export function groupChat(rt?: ModuleRuntime): Handler {
  return {
    title: '群聊',
    version: 1,
    ports: discussionPorts,
    validate(c) {
      validateDebate(c, rt);
      rt?.role(String(c.host));
    },
    async execute(ctx): Promise<Outcome> {
      const c = ctx.node.config;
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
        template: String(c.host),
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
          '逐题结束后用 finish_discussion 记录简短结论。其 summary 首行用“思考摘要：”开头，简述可公开的证据和取舍，空一行后写结论。不要写内部推理或私密内容。最后一条回复不带摘要，直接输出完整' +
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
    },
  };
}
