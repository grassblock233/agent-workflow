import { implement, schema, validateQuestions, ask, type Question } from '@weave/tool';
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
    description: '询问用户，等待整组正式回答。推荐选项不自动选中。',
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
      validate: ({ questions }) => validateQuestions(questions, maxQuestions, maxOptions),
      guidance: askUserGuidance,
    },
  );
}
export const askUserGuidance = {
  id: 'user-interaction',
  order: 320,
  render: () => '需要用户裁决时，说明问题及其影响，把相关问题合并提出。以实际收到的回答为准。',
};
