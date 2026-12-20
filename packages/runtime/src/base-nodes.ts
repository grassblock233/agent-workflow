import { textHandlers, type Handler, type Node, type Outcome } from '@weave/workflow';
import { choose, consume, labels, validateQuestions, type Prompt, type Wait } from '@weave/tool';
import type { Runtime } from './runtime';

const allowed = (n: Node, keys: string[]) => {
  for (const key of Object.keys(n.config))
    if (!keys.includes(key) && key !== 'constants') throw Error('INVALID_FIELD ' + key);
};
type InteractionResult = { waiting: Outcome } | { answers: string[][] };
function interaction(
  runtime: Runtime | undefined,
  ctx: Parameters<Handler['execute']>[0],
  id: string,
  prompt: Prompt,
): InteractionResult {
  if (!runtime) throw Error('RUNTIME_REQUIRED');
  const item = runtime.prompt(ctx.slot, id, prompt);
  if (item.status === 'Pending') {
    const wait: Wait = { kind: 'interaction', next: 'settle', id, prompt };
    return { waiting: runtime.waiting(ctx, [wait]) } as const;
  }
  return { answers: item.status === 'Consumed' ? labels(item) : consume(item) } as const;
}

export function baseHandler(node: Node, runtime?: Runtime): Handler | undefined {
  switch (node.type) {
    case 'constant':
    case 'input':
    case 'template':
    case 'concat':
    case 'wait':
    case 'merge':
      return textHandlers()(node);
    case 'question': {
      return {
        version: 1,
        ports: () => ({ inputs: {}, outputs: { answer: 'String' } }),
        validate(config) {
          allowed(node, ['question', 'type', 'options', 'required', 'allowCustom', 'title', 'details']);
          if (typeof config.question !== 'string' || !config.question.trim()) throw Error('INVALID_QUESTION');
          const type = String(config.type ?? 'text');
          if (!['text', 'single_select', 'multi_select'].includes(type)) throw Error('INVALID_QUESTION');
          const options = (config.options as { label: string; recommended?: boolean }[]) ?? [];
          if (!Array.isArray(options)) throw Error('INVALID_OPTIONS');
          validateQuestions(
            [
              {
                type: type as 'text' | 'single_select' | 'multi_select',
                question: config.question,
                required: config.required !== false,
                allow_custom: config.allowCustom === true,
                ...(type === 'text' ? {} : { options }),
              },
            ],
            1,
            6,
          );
        },
        execute: (ctx) => {
          const n = ctx.node;
          const type = String(n.config.type ?? 'text') as 'text' | 'single_select' | 'multi_select';
          const prompt: Prompt = {
            kind: 'question',
            title: String(n.config.title ?? '需要你的回答'),
            details: n.config.details,
            questions: [
              {
                type,
                question: String(n.config.question),
                required: n.config.required !== false,
                allow_custom: n.config.allowCustom === true,
                ...(type === 'text'
                  ? {}
                  : {
                      options: ((n.config.options as { label: string; recommended?: boolean }[]) ?? []).map(
                        (option) => ({
                          label: option.label,
                          ...(option.recommended ? { recommended: true } : {}),
                        }),
                      ),
                    }),
              },
            ],
          };
          const result = interaction(runtime, ctx, 'question:' + ctx.slot.id, prompt);
          if ('waiting' in result) return result.waiting;
          return {
            status: 'completed',
            output: { answer: result.answers[0]?.join('、') ?? '' },
          };
        },
      };
    }
    case 'note':
      return {
        version: 1,
        ports: () => ({ inputs: {}, outputs: {} }),
        validate(config) {
          allowed(node, ['text']);
          if (config.text !== undefined && typeof config.text !== 'string') throw Error('INVALID_NOTE');
        },
        execute: () => ({ status: 'completed', output: {} }),
      };
    case 'confirm':
      return {
        version: 1,
        ports: () => ({ inputs: {}, outputs: { answer: 'String' } }),
        validate(config) {
          allowed(node, ['question', 'confirmLabel', 'cancelLabel', 'title']);
          if (typeof config.question !== 'string' || !config.question.trim()) throw Error('INVALID_QUESTION');
          const confirm = String(config.confirmLabel ?? '确认'),
            cancel = String(config.cancelLabel ?? '取消');
          if (!confirm.trim() || !cancel.trim() || confirm === cancel) throw Error('INVALID_CHOICES');
          if (config.title !== undefined && typeof config.title !== 'string') throw Error('INVALID_TITLE');
        },
        execute: (ctx) => {
          const n = ctx.node;
          const confirm = String(n.config.confirmLabel ?? '确认'),
            cancel = String(n.config.cancelLabel ?? '取消');
          const prompt = choose('confirm', String(n.config.title ?? '请确认'), [confirm, cancel], {
            question: String(n.config.question),
          });
          prompt.questions[0].question = String(n.config.question);
          const result = interaction(runtime, ctx, 'confirm:' + ctx.slot.id, prompt);
          if ('waiting' in result) return result.waiting;
          const answer = result.answers[0]?.[0] ?? '';
          return {
            status: 'completed',
            output: { answer },
          };
        },
      };
    default:
      return undefined;
  }
}
