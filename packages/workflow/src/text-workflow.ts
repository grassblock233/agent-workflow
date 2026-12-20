import type { Registry, Execution } from './index';
import type { Values } from './graph';
import { placeholder, textShape, textTool, type TextBindings } from './text-graph';

/** The host is responsible for authorization and effect receipts. */
export function textHandlers(
  bindings: TextBindings = {},
  invoke?: (name: string, args: Values, ctx: Execution) => Promise<string>,
): Registry {
  return (node) => ({
    version: 1,
    ports: () => textShape(node, bindings),
    async execute(ctx) {
      const { config } = node;
      const input = ctx.input as Record<string, string>;
      let text: string;
      switch (node.type) {
        case 'wait':
          return { status: 'completed', output: input };
        case 'merge': {
          const values = Object.values(input);
          if (values.length !== 1) throw Error('AMBIGUOUS_MERGE');
          text = values[0];
          break;
        }
        case 'constant':
        case 'input':
          return { status: 'completed', output: { value: config.value } };
        case 'template':
          text = (config.template as string).replace(placeholder, (_, key: string) => input[key] ?? '');
          break;
        case 'concat':
          text = (config.order as string[])
            .filter((key) => Object.hasOwn(input, key))
            .map((key) => input[key])
            .join((config.separator as string) ?? '');
          break;
        case 'tool': {
          if (!invoke) throw Error('MISSING_TOOL_HOST');
          const tool = textTool(node, bindings, node.id);
          text = await invoke(tool.name, tool.args(input), ctx);
          break;
        }
        default:
          throw Error('UNSUPPORTED_TEXT_NODE');
      }
      return { status: 'completed', output: { text } };
    },
  });
}
