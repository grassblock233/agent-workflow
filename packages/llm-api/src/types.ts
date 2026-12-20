export const DEFAULT_MODEL_WINDOW = 1_048_576;
export const DEFAULT_MAX_OUTPUT = 393_216;

export type Protocol = 'chat' | 'responses';
export type Model = {
  id: string;
  protocol: Protocol;
  baseURL: string;
  window: number;
  maxOutput: number;
  outputCapability?: number;
  maxInput?: number;
  tools?: boolean;
  jsonObject?: boolean;
  temperature?: number;
  thinking?: boolean;
  reasoningEffort?: 'none' | 'low' | 'high' | 'max';
  provider?: string;
  credential?: string;
};
export function deepseek(
  id: string,
  window: number,
  maxOutput: number,
  protocol: Protocol = 'chat',
): Model {
  return {
    id,
    window,
    maxOutput,
    protocol,
    baseURL: 'https://api.deepseek.com',
    provider: 'deepseek',
    tools: true,
  };
}
export type Call = { type: 'tool-call'; id: string; name: string; arguments: unknown; invalid?: string };
export type Text = { type: 'text'; text: string };
export type Block =
  | Text
  | Call
  | { type: 'reasoning-summary'; text: string }
  | { type: 'provider-data'; source: string; data: unknown };
export type Message =
  | { role: 'user' | 'system'; content: Text[] }
  | { role: 'assistant'; content: Block[] }
  | {
      role: 'tool';
      content: { type: 'tool-result'; callId: string; status: 'success' | 'error'; content: string }[];
    };
export const message = (text: string, role: 'user' | 'system' = 'user'): Message => ({
  role,
  content: [{ type: 'text', text }],
});
export type Definition = { name: string; description: string; parameters: Record<string, unknown> };
export type Usage = { input?: number; output?: number; cachedInput?: number };
export type Progress =
  | { type: 'text' | 'reasoning' | 'reasoning-summary' | 'arguments'; text: string; index?: number }
  | { type: 'retry'; attempt: number; delay: number }
  | { type: 'usage'; usage: Usage };
export type Request = {
  jsonObject?: boolean;
  messages: Message[];
  tools?: Definition[];
  maxOutput?: number;
  temperature?: number;
  signal?: AbortSignal;
  onEvent?: (event: Progress) => void;
};
export type Reply = { usage?: Usage; stopReason?: string; text: string; blocks: Block[] } & (
  { status: 'completed' } | { status: 'incomplete' | 'failed' | 'cancelled'; code: string }
);
export interface Client {
  model: Model;
  complete(request: Request): Promise<Reply>;
  stream(request: Request): Promise<Reply>;
}
export const sourceOf = (m: Model) => JSON.stringify([m.provider, m.baseURL, m.protocol, m.id]);

const deepseekOfficialModels = new Set([
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
  'deepseek-v4-pro',
]);

export function validateModel(m: Model) {
  const endpoint = new URL(m.baseURL);
  if (
    !m.id?.trim() ||
    (m.thinking !== undefined && typeof m.thinking !== 'boolean') ||
    (m.reasoningEffort !== undefined && !['none', 'low', 'high', 'max'].includes(m.reasoningEffort)) ||
    (m.jsonObject !== undefined && typeof m.jsonObject !== 'boolean') ||
    !['chat', 'responses'].includes(m.protocol) ||
    !/^https?:$/.test(endpoint.protocol) ||
    [m.maxOutput, m.window, m.maxInput ?? 1, m.outputCapability ?? 1].some((n) => !Number.isSafeInteger(n) || n <= 0) ||
    m.maxOutput >= m.window
  )
    throw Error('INVALID_MODEL');
  const officialLimit = endpoint.origin === 'https://api.deepseek.com' && deepseekOfficialModels.has(m.id)
    ? 393_216
    : Infinity;
  const limit = Math.min(officialLimit, m.outputCapability ?? Infinity);
  if (m.maxOutput > limit) throw Error('MODEL_OUTPUT_LIMIT ' + m.id + ' ' + limit);
}
