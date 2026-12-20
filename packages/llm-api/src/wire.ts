import {
  sourceOf,
  type Model,
  type Request,
  type Block,
  type Reply,
  type Progress,
  type Usage,
} from './types';
// Vendor extensions are confined to this adapter.
type Row = Record<string, any>;
export function encode(model: Model, r: Request, stream: boolean): Row {
  const chat = model.protocol === 'chat';
  const input: Row[] = [];
  for (const m of r.messages) {
    if (m.role === 'tool') {
      for (const t of m.content)
        input.push(
          chat
            ? { role: 'tool', tool_call_id: t.callId, content: t.content }
            : { type: 'function_call_output', call_id: t.callId, output: t.content },
        );
    } else if (m.role === 'assistant') {
      const item: Row = { role: 'assistant', content: '' };
      for (const b of m.content) {
        if (b.type === 'provider-data' && b.source === sourceOf(model)) {
          if (chat) item.reasoning_content = b.data;
          else input.push(b.data as Row);
        } else if (b.type === 'text') {
          if (chat) item.content += b.text;
          else input.push({ role: 'assistant', content: b.text });
        } else if (b.type === 'tool-call') {
          const fn = { name: b.name, arguments: b.invalid ?? JSON.stringify(b.arguments) };
          if (chat) (item.tool_calls ??= []).push({ type: 'function', id: b.id, function: fn });
          else input.push({ type: 'function_call', call_id: b.id, ...fn });
        }
      }
      if (chat) input.push(item);
    } else input.push({ role: m.role, content: m.content.map((b) => b.text).join('') });
  }
  const tools = r.tools?.length
    ? r.tools.map((fn) =>
        chat ? { type: 'function', function: fn } : { type: 'function', ...fn, strict: false },
      )
    : undefined;
  const limit = r.maxOutput ?? model.maxOutput;
  const common = { model: model.id, tools, stream, temperature: r.temperature ?? model.temperature };
  const effort = model.reasoningEffort;
  const deepseek = model.provider === 'deepseek' || new URL(model.baseURL).origin === 'https://api.deepseek.com';
  const thinking = effort === undefined ? model.thinking : effort !== 'none';
  if (chat)
    return {
      ...common,
      messages: input,
      ...(r.jsonObject ? { response_format: { type: 'json_object' } } : {}),
      stream_options: stream ? { include_usage: true } : undefined,
      [deepseek ? 'max_tokens' : 'max_completion_tokens']: limit,
      ...(effort && !(deepseek && effort === 'none') ? { reasoning_effort: effort } : {}),
      ...(thinking != null && deepseek
        ? { thinking: { type: thinking ? 'enabled' : 'disabled' } }
        : {}),
    };
  return {
    ...common,
    input,
    ...(effort ? { reasoning: { effort } } : {}),
    max_output_tokens: limit,
    ...(r.jsonObject ? { text: { format: { type: 'json_object' } } } : {}),
    store: false,
    include: ['reasoning.encrypted_content'],
  };
}
export class Collector {
  parts: Block[] = [];
  calls = new Map<number, { id: string; name: string; raw: string }>();
  items = new Map<number, Row>();
  usage?: Usage;
  reason?: string;
  active = false;
  private reasoning = '';
  ticks = 0;
  private text = '';
  constructor(
    private readonly model: Model,
    private event: (event: Progress) => void,
  ) {}
  private delta(type: 'text' | 'reasoning' | 'reasoning-summary' | 'arguments', text: string, index?: number) {
    if (!text) return;
    this.ticks++;
    this.active = true;
    if (type === 'text') this.text += text;
    this.event({ type, text, index });
  }
  private count(u?: Row) {
    if (!u) return;
    this.usage = {
      input: u.input_tokens ?? u.prompt_tokens,
      output: u.output_tokens ?? u.completion_tokens,
      cachedInput:
        u.input_tokens_details?.cached_tokens ??
        u.prompt_tokens_details?.cached_tokens ??
        u.prompt_cache_hit_tokens,
    };
    this.event({ type: 'usage', usage: this.usage });
  }
  accept(packet: Row) {
    if (packet.error || packet.type === 'error' || packet.type === 'response.failed')
      throw packet.error ?? packet.response?.error ?? packet;
    if (this.model.protocol === 'chat') {
      this.count(packet.usage);
      const choice = packet.choices?.[0];
      if (!choice) return;
      const d = choice.delta ?? choice.message ?? {};
      if (d.content) this.delta('text', d.content);
      if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
        this.delta('reasoning', d.reasoning_content);
        this.reasoning += d.reasoning_content;
      }
      if (d.reasoning_summary) {
        this.delta('reasoning-summary', d.reasoning_summary);
        this.parts.push({ type: 'reasoning-summary', text: d.reasoning_summary });
      }
      for (const [i, c] of (d.tool_calls ?? []).entries()) {
        const index = c.index ?? i;
        const acc = this.calls.get(index) ?? { id: '', name: '', raw: '' };
        acc.id += c.id ?? '';
        acc.name += c.function?.name ?? '';
        acc.raw += c.function?.arguments ?? '';
        if (c.id || c.function?.name) {
          this.ticks++;
          this.active = true;
        }
        this.delta('arguments', c.function?.arguments, index);
        this.calls.set(index, acc);
      }
      if (choice.finish_reason) this.reason = choice.finish_reason;
      return;
    }
    const { type, delta, output_index: index, item } = packet;
    if (type === 'response.output_text.delta') this.delta('text', delta, index);
    if (type === 'response.reasoning_summary_text.delta') this.delta('reasoning-summary', delta, index);
    if (type === 'response.function_call_arguments.delta') this.delta('arguments', delta, index);
    if (item) {
      if (
        item.call_id ||
        item.name ||
        item.arguments ||
        item.encrypted_content ||
        item.content?.length ||
        item.summary?.length
      ) {
        this.ticks++;
        this.active = true;
      }
      this.items.set(index, item);
    }
    const result = packet.response ?? packet;
    if (type === 'response.completed' || type === 'response.incomplete' || (!type && result.status)) {
      this.reason = result.status;
      this.count(result.usage);
      const output =
        result.output ?? [...this.items.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
      for (const o of output) {
        if (o.status === 'incomplete') this.reason = 'incomplete';
        if (o.type === 'message')
          for (const b of o.content)
            if (b.type === 'output_text') this.parts.push({ type: 'text', text: b.text });
        if (o.type === 'function_call') this.call(o.call_id, o.name, o.arguments);
        if (o.type === 'reasoning') {
          for (const b of o.summary ?? []) this.parts.push({ type: 'reasoning-summary', text: b.text });
          this.parts.push({ type: 'provider-data', source: sourceOf(this.model), data: o });
        }
      }
      if (this.parts.length) {
        this.ticks++;
        this.active = true;
      }
    }
  }
  private call(id: string, name: string, raw: string) {
    try {
      this.parts.push({ type: 'tool-call', id, name, arguments: JSON.parse(raw) });
    } catch {
      this.parts.push({ type: 'tool-call', id, name, invalid: raw ?? '', arguments: null });
    }
  }
  error(code: string, status: 'incomplete' | 'cancelled' | 'failed' = 'failed'): Reply {
    return { status, code, usage: this.usage, text: this.text, blocks: [], stopReason: this.reason };
  }
  finish(): Reply {
    if (this.model.protocol === 'chat') {
      if (this.reasoning)
        this.parts.unshift({ type: 'provider-data', source: sourceOf(this.model), data: this.reasoning });
      if (this.text) this.parts.push({ type: 'text', text: this.text });
      for (const [, c] of [...this.calls].sort(([a], [b]) => a - b)) this.call(c.id, c.name, c.raw);
    }
    const body = this.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    this.text = body || this.text;
    if (!['stop', 'tool_calls', 'completed'].includes(this.reason ?? ''))
      return this.error(this.reason ? 'TRUNCATED' : 'DISCONNECTED', 'incomplete');
    const calls = this.parts.filter((p) => p.type === 'tool-call');
    if (calls.some((c) => !c.id?.trim()) || new Set(calls.map((c) => c.id)).size !== calls.length)
      return this.error('INVALID_CALL_ID');
    if (!calls.length && !body.trim()) return this.error('EMPTY_RESPONSE');
    return {
      status: 'completed',
      text: body,
      blocks: this.parts,
      usage: this.usage,
      stopReason: this.reason,
    };
  }
}
