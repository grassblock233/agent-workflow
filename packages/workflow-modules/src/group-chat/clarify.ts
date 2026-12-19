import type { Invocation } from '@weave/agent-node';
import { fail, implement, ok, schema, type Tool } from '@weave/tool';
import type { Execution } from '@weave/workflow';
import { nonempty as text, strings, type ModuleRuntime } from '../shared';
export type Clarification = {
  round: number;
  sufficient: boolean;
  summary: string;
  gaps: string[];
  asks: number;
};
const clarifyRequirementDefinition = {
  name: 'clarify_requirement',
  description:
    '每轮讨论前调用，明确记录信息是否充分。充分时传 sufficient=true 并可直接制定议程；有缺口时传 sufficient=false、在 gaps 列出缺口，再用 ask_user 向用户提问，获得回答后重新调用本工具确认。',
  parameters: schema(
    {
      sufficient: { type: 'boolean' },
      summary: text,
      gaps: { ...strings, minItems: 1 },
    },
    ['sufficient', 'summary'],
  ),
};
function askCount(inv: Invocation) {
  return inv.requests
    .flatMap((request) => request.batch?.entries ?? [])
    .filter((entry) => entry.call.name === 'ask_user' && entry.result?.status === 'success').length;
}
export function clarifyTool(
  rt: ModuleRuntime,
  ctx: Execution,
  s: { round: number; clarification?: Clarification },
  inv: Invocation,
): Tool {
  return implement(
    clarifyRequirementDefinition,
    ({ sufficient, summary, gaps = [] }: { sufficient: boolean; summary: string; gaps?: string[] }) => {
      const asks = askCount(inv);
      const prior = s.clarification?.round === s.round ? s.clarification : undefined;
      if (prior?.sufficient) return fail('CLARIFICATION_CLOSED');
      if (!sufficient && !gaps.length) return fail('MISSING_CLARIFICATION_GAPS');
      if (sufficient && prior && asks <= prior.asks) return fail('USER_ANSWER_REQUIRED');
      s.clarification = {
        round: s.round,
        sufficient,
        summary,
        gaps: [...gaps],
        asks,
      };
      rt.log(ctx.slot, 'requirements.clarification', {
        round: s.round,
        sufficient,
        summary,
        gaps: s.clarification.gaps,
      });
      return ok({ round: s.round, sufficient, gaps: s.clarification.gaps });
    },
  );
}
