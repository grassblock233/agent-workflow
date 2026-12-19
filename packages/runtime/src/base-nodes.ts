import {
  baseType,
  builtinTypes,
  checkPredicate,
  checkValue,
  evaluate,
  type Handler,
  type Node,
  type Outcome,
  type Ports,
  type Predicate,
  type Values,
} from '@weave/workflow';
import {
  choose,
  consume,
  labels,
  validateQuestions,
  type Prompt,
  type Wait,
} from '@weave/tool';
import type { Runtime } from './runtime';

const textTypes = ['String', 'Number', 'Boolean', 'JSON'];
const allowed = (n: Node, keys: string[]) => {
  for (const key of Object.keys(n.config))
    if (!keys.includes(key) && key !== 'constants') throw Error('INVALID_FIELD ' + key);
};
const name = (n: Node) => String(n.config.name ?? n.label ?? n.id).trim() || n.id;
const optional = (n: Node) => n.config.required === false && n.config.defaultValue === undefined;

function portType(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value) throw Error('INVALID_PORT ' + where);
  return value;
}
function portMap(value: unknown, where: string, fallback: Ports): Ports {
  if (value === undefined) return fallback;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_PORTS ' + where);
  const result: Ports = {};
  for (const [k, v] of Object.entries(value)) {
    if (
      !/^[\p{L}\p{N}_:.-]+$/u.test(k) ||
      !builtinTypes.includes(baseType(portType(v, where + '.' + k)))
    )
      throw Error('INVALID_PORT ' + where + '.' + k);
    result[k] = String(v);
  }
  return result;
}
function configuredInputs(n: Node, fallback: Ports): Ports {
  return portMap(n.config.inputs, n.id, fallback);
}
function inputOutput(n: Node, type: string) {
  return { inputs: {}, outputs: { value: type + (optional(n) ? '?' : '') } } as { inputs: Ports; outputs: Ports };
}
function valueFor(n: Node) {
  return n.config.value ?? n.config.defaultValue;
}

const placeholder = /\{\{\s*([\p{L}\p{N}_:.-]+)(\?)?\s*\}\}/gu;
function templatePorts(n: Node) {
  if (n.config.inputs !== undefined) return portMap(n.config.inputs, n.id, {});
  const derived: Ports = {};
  for (const match of String(n.config.template ?? '').matchAll(placeholder)) {
    const key = match[1],
      opt = match[2] === '?';
    if (!Object.hasOwn(derived, key)) derived[key] = opt ? 'String?' : 'String';
    else if (derived[key] === 'String?' && !opt) derived[key] = 'String';
  }
  return derived;
}
function templateText(n: Node, input: Values) {
  return String(n.config.template ?? '').replace(placeholder, (_all, key: string, opt: string) => {
    const value = input[key];
    if (value === undefined) {
      if (opt) return '';
      return '';
    }
    return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  });
}

function segments(path: string): (string | number)[] {
  if (typeof path !== 'string' || path.endsWith('.') || path.startsWith('.') || path.includes('..'))
    throw Error('INVALID_PATH');
  if (!path) return [];
  const result: (string | number)[] = [];
  let i = 0;
  while (i < path.length) {
    if (path[i] === '.') {
      i++;
      continue;
    }
    if (path[i] === '[') {
      const end = path.indexOf(']', i);
      const body = end < 0 ? '' : path.slice(i + 1, end);
      if (end < 0 || !/^\d+$/.test(body)) throw Error('INVALID_PATH');
      result.push(Number(body));
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < path.length && path[j] !== '.' && path[j] !== '[') j++;
    if (j === i) throw Error('INVALID_PATH');
    result.push(path.slice(i, j));
    i = j;
  }
  return result;
}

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
    case 'input':
    case 'file':
    case 'directory': {
      const fixed = node.type === 'file' ? 'File' : node.type === 'directory' ? 'Directory' : undefined;
      return {
        version: 1,
        ports() {
          const type = fixed ?? String(node.config.inputType ?? 'String');
          if (!fixed && !textTypes.includes(type)) throw Error('INVALID_INPUT_TYPE');
          return inputOutput(node, type);
        },
        validate(config) {
          allowed(node, ['name', 'description', 'defaultValue', 'required', 'order', 'inputType', 'value']);
          if (config.name !== undefined && typeof config.name !== 'string') throw Error('INVALID_NAME');
          if (config.description !== undefined && typeof config.description !== 'string')
            throw Error('INVALID_DESCRIPTION');
          if (config.required !== undefined && typeof config.required !== 'boolean')
            throw Error('INVALID_REQUIRED');
          if (config.order !== undefined && !Number.isFinite(config.order)) throw Error('INVALID_ORDER');
          if (node.type === 'input' && config.inputType !== undefined)
            if (!textTypes.includes(String(config.inputType))) throw Error('INVALID_INPUT_TYPE');
          const type = fixed ?? String(config.inputType ?? 'String');
          if (config.defaultValue !== undefined) checkValue('defaultValue', type, config.defaultValue);
          if (config.value !== undefined) checkValue('value', type, config.value);
        },
        execute: ({ node: n }) => {
          const value = valueFor(n);
          if (value === undefined) {
            if (optional(n)) return { status: 'completed', output: {} };
            throw Error('MISSING_REQUIRED_INPUT ' + name(n));
          }
          const type = fixed ?? String(n.config.inputType ?? 'String');
          checkValue('value', type, value);
          return { status: 'completed', output: { value } };
        },
      };
    }
    case 'text':
      return {
        version: 1,
        ports: () => ({ inputs: {}, outputs: { text: 'String' } }),
        validate(config) {
          allowed(node, ['value']);
          if (typeof config.value !== 'string') throw Error('INVALID_TEXT');
        },
        execute: ({ node: n }) => ({
          status: 'completed',
          output: { text: String(n.config.value ?? '') },
        }),
      };
    case 'template':
      return {
        version: 1,
        ports: () => ({ inputs: templatePorts(node), outputs: { text: 'String' } }),
        validate(config) {
          allowed(node, ['template', 'inputs']);
          if (typeof config.template !== 'string') throw Error('INVALID_TEMPLATE');
          if (config.inputs !== undefined) portMap(config.inputs, node.id, {});
          const declared = templatePorts(node);
          for (const match of String(config.template).matchAll(placeholder)) {
            if (!Object.hasOwn(declared, match[1]))
              throw Error('UNDECLARED_PORT ' + match[1]);
          }
        },
        execute: ({ input, node: n }) => ({
          status: 'completed',
          output: { text: templateText(n, input) },
        }),
      };
    case 'result': {
      const inputs = (n: Node) =>
        configuredInputs(n, { text: 'String?', data: 'JSON?' });
      return {
        version: 1,
        ports: () => ({ inputs: inputs(node), outputs: {} }),
        validate() {
          allowed(node, ['inputs']);
          configuredInputs(node, { text: 'String?', data: 'JSON?' });
        },
        execute: () => ({ status: 'completed', output: {} }),
      };
    }
    case 'concat':
      return {
        version: 1,
        ports: () => ({
          inputs: configuredInputs(node, { a: 'String', b: 'String' }),
          outputs: { text: 'String' },
        }),
        validate(config) {
          allowed(node, ['inputs', 'separator', 'order']);
          if (Object.keys(configuredInputs(node, { a: 'String', b: 'String' })).length === 0)
            throw Error('EMPTY_INPUTS');
          if (config.separator !== undefined && typeof config.separator !== 'string')
            throw Error('INVALID_SEPARATOR');
        },
        execute: ({ input, node: n }) => {
          const separator = typeof n.config.separator === 'string' ? n.config.separator : '';
          const keys = Object.keys(configuredInputs(n, { a: 'String', b: 'String' }));
          const text = ((n.config.order as string[] | undefined) ?? keys)
            .map((key) => input[key])
            .filter((value) => value !== undefined)
            .map((value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)))
            .join(separator);
          return { status: 'completed', output: { text } };
        },
      };
    case 'extract':
      return {
        version: 1,
        ports: () => ({ inputs: { value: 'JSON' }, outputs: { value: 'JSON', text: 'String' } }),
        validate(config) {
          allowed(node, ['path']);
          if (typeof config.path !== 'string') throw Error('INVALID_PATH');
          segments(config.path);
        },
        execute: ({ input, node: n }) => {
          let value: unknown = input.value;
          for (const key of segments(String(n.config.path ?? ''))) {
            if (value == null || typeof value !== 'object' || !Object.hasOwn(value, key))
              throw Error('JSON_PATH_NOT_FOUND');
            value = (value as Values)[key as string];
          }
          if (value === undefined) throw Error('JSON_PATH_NOT_FOUND');
          return {
            status: 'completed',
            output: {
              value,
              text: typeof value === 'string' ? value : JSON.stringify(value) ?? String(value),
            },
          };
        },
      };
    case 'branch': {
      return {
        version: 1,
        ports: () => {
          const inputs = configuredInputs(node, { value: 'JSON' });
          if (Object.hasOwn(inputs, 'result')) throw Error('RESERVED_PORT result');
          return { inputs, outputs: { ...inputs, result: 'String' } };
        },
        validate(config) {
          allowed(node, ['inputs', 'cases', 'fallback']);
          const inputs = configuredInputs(node, { value: 'JSON' });
          if (!Array.isArray(config.cases) || !config.cases.length) throw Error('INVALID_CASES');
          const names = new Set<string>();
          for (const item of config.cases as Values[]) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('INVALID_CASES');
            const caseName = item.name;
            if (
              typeof caseName !== 'string' ||
              !/^[\p{L}\p{N}_:.-]+$/u.test(caseName) ||
              names.has(caseName)
            )
              throw Error('INVALID_CASES');
            names.add(caseName);
            checkPredicate(item.predicate as Predicate, inputs);
          }
          if (config.fallback !== undefined)
            if (typeof config.fallback !== 'string' || !config.fallback) throw Error('INVALID_FALLBACK');
          if (names.has(String(config.fallback ?? 'none'))) throw Error('INVALID_FALLBACK');
        },
        execute: ({ input, node: n }) => {
          const cases = (n.config.cases as { name: string; predicate: Predicate }[]) ?? [];
          const match = cases.find((item) => evaluate(item.predicate, input));
          return {
            status: 'completed',
            output: { ...input, result: match?.name ?? String(n.config.fallback ?? 'none') },
          };
        },
      };
    }
    case 'merge':
    case 'wait':
    case 'loop': {
      const inputs = (n: Node) => configuredInputs(n, { a: 'String?', b: 'String?' });
      return {
        version: 1,
        ports: () => ({ inputs: inputs(node), outputs: inputs(node) }),
        validate() {
          allowed(node, ['inputs']);
          inputs(node);
        },
        execute: ({ input }) => ({ status: 'completed', output: input }),
      };
    }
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
                        (option) => ({ label: option.label, ...(option.recommended ? { recommended: true } : {}) }),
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
        ports: () => ({ inputs: {}, outputs: { confirmed: 'Boolean', answer: 'String' } }),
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
          const prompt = choose(
            'confirm',
            String(n.config.title ?? '请确认'),
            [confirm, cancel],
            { question: String(n.config.question) },
          );
          prompt.questions[0].question = String(n.config.question);
          const result = interaction(runtime, ctx, 'confirm:' + ctx.slot.id, prompt);
          if ('waiting' in result) return result.waiting;
          const answer = result.answers[0]?.[0] ?? '';
          return {
            status: 'completed',
            output: { confirmed: answer === confirm, answer },
          };
        },
      };
    default:
      return undefined;
  }
}
