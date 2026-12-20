import { config } from 'dotenv';
import { createClient, deepseek, DEFAULT_MODEL_WINDOW, message, type Request } from '@weave/llm-api';
import assert from 'node:assert/strict';

if (process.env.WEAVE_LIVE !== '1') throw Error('如需调用真实模型，请显式设置 WEAVE_LIVE=1');
config({ quiet: true });
const env = process.env;
const protocol = env.WEAVE_PROTOCOL === 'responses' ? 'responses' : 'chat';
const model = deepseek(
  env.DEEPSEEK_MODEL || 'deepseek-flash',
  Number(env.WEAVE_MODEL_WINDOW || DEFAULT_MODEL_WINDOW),
  Math.min(1024, Number(env.WEAVE_OUTPUT_LIMIT || 1024)),
  protocol,
);
model.baseURL = env.WEAVE_PROVIDER_URL || model.baseURL;
const client = createClient(model, { apiKey: env.DEEPSEEK_API_KEY?.trim(), retries: 0, totalMs: 90000 });
const request: Request = {
  messages: [
    message(
      '请调用 trim_title 处理笔记标题 "  Weave  "。只调用一次，保留参数中的空格。收到工具结果后只输出去掉空格后的标题。',
    ),
  ],
  tools: [
    {
      name: 'trim_title',
      description: '去掉标题首尾空格',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
    },
  ],
};
console.log(new Date().toISOString(), model.id, protocol);
const first = await client.stream(request);
console.log('stream', first.status, 'code' in first ? first.code : '', first.usage);
if (first.status !== 'completed') throw Error('STREAM_FAILED');
const calls = first.blocks.filter((b) => b.type === 'tool-call');
assert.equal(calls.length, 1);
const call = calls[0];
assert.equal(call.name, 'trim_title');
const title = (call.arguments as { title: string }).title;
assert.ok(title.trim() === 'Weave');
request.messages.push(
  { role: 'assistant', content: first.blocks },
  {
    role: 'tool',
    content: [{ type: 'tool-result', callId: call.id, status: 'success', content: title.trim() }],
  },
);
const second = await client.complete(request);
console.log('complete', second.status, 'code' in second ? second.code : '', second.usage);
assert.ok(
  second.status === 'completed' &&
    second.text.trim() === 'Weave' &&
    !second.blocks.some((b) => b.type === 'tool-call'),
);
