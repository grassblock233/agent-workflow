export type ToolCall = {
  id: string;
  type: 'function';
  function: {name: string; arguments: string};
};

export type AssistantMessage = {
  role: 'assistant';
  content: string | null;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
};

export type Message = AssistantMessage
  | {role: 'system' | 'user'; content: string}
  | {role: 'tool'; tool_call_id: string; content: string};

export type ToolDescription = {
  type: 'function';
  function: {name: string; description: string; parameters: object};
};

export type ModelOptions = {thinking?: boolean; maxTokens?: number; maxInputCharacters?: number};

export type Completion = (
  | {kind: 'reply'; message: AssistantMessage & {content: string}}
  | {kind: 'tools'; message: AssistantMessage & {tool_calls: ToolCall[]}}
) & {usage?: Record<string, unknown>};

export type Complete = (request: {
  messages: Message[];
  tools: ToolDescription[];
  signal: AbortSignal;
  onText?: (text: string) => void;
  jsonObject?: boolean;
  finalReplyOnly?: boolean;
  noTransportRetry?: boolean;
  modelOptions?: ModelOptions;
  diagnosticContext?: Record<string, unknown>;
}) => Promise<Completion>;

export class CompletionError extends Error {
  constructor(
    readonly kind: 'cancelled' | 'transport' | 'invalid-response' | 'truncated',
    message: string,
    options?: ErrorOptions,
    readonly httpStatus?: number,
  ) {
    super(message, options);
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
