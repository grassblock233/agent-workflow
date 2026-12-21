import { fail, implement, schema, validateQuestions, ask, type Question } from '@weave/tool';
export function askUserDefinition(maxQuestions = 5, maxOptions = 6) {
  const option = schema({ label: { type: 'string' }, recommended: { type: 'boolean' } }, ['label']);
  const question = schema(
    {
      type: { enum: ['text', 'single_select', 'multi_select'] },
      question: { type: 'string' },
      required: { type: 'boolean' },
      allow_custom: { type: 'boolean' },
      options: { type: 'array', maxItems: maxOptions, items: option },
    },
    ['type', 'question'],
  );
  return {
    name: 'ask_user',
    description: `每次提交 1 至 ${maxQuestions} 题。text 不带选项，选择题用 options 提供 1 至 ${maxOptions} 个含 label 的对象。单选最多推荐一项，推荐不自动选中。`,
    parameters: schema({
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: maxQuestions,
        items: question,
      },
    }),
  };
}
export function askUser(maxQuestions = 5, maxOptions = 6) {
  return implement<{ questions: Question[] }>(
    askUserDefinition(maxQuestions, maxOptions),
    ({ questions }) => ask({ kind: 'business', title: '需要你的回答', questions }),
    {
      invalidArguments(input) {
        const questions = (input as { questions?: unknown } | null)?.questions;
        if (!Array.isArray(questions)) return;
        if (questions.length > maxQuestions)
          return fail('INVALID_ARGUMENTS', [
            `本次提交了 ${questions.length} 题。每次最多 ${maxQuestions} 题，请先提交关键问题，收到回答后再分批询问剩余问题。`,
          ]);
        const index = questions.findIndex((q) => Array.isArray(q?.options) && q.options.length > maxOptions);
        if (index >= 0)
          return fail('INVALID_ARGUMENTS', [`第 ${index + 1} 题的 options 最多允许 ${maxOptions} 项，请精简选项。`]);
      },
      validate: ({ questions }) => validateQuestions(questions, maxQuestions, maxOptions),
      guidance: questionGuidance(maxQuestions),
    },
  );
}
function questionGuidance(maxQuestions: number) {
  return {
    id: 'user-interaction',
    order: 320,
    render: () => `需要用户裁决时，说明问题及其影响。ask_user 每次最多 ${maxQuestions} 题，优先询问关键问题，收到回答后再分批询问剩余问题。以实际收到的回答为准。`,
  };
}
export const askUserGuidance = questionGuidance(5);
