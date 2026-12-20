import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createClient,
  deepseek,
  encode,
  message,
  validateModel,
  type Request,
  type Protocol,
  type Progress,
} from '@weave/llm-api';
const req: Request = { messages: [message('保存笔记时去掉标题首尾空格')] };
test('官方 DeepSeek 模型校验供应商上限并保留更低的显式能力限制', () => {
  const model = deepseek('deepseek-flash', 1_048_576, 393_216);
  assert.doesNotThrow(() => validateModel(model));
  assert.throws(() => validateModel({ ...model, maxOutput: 393_217 }), /MODEL_OUTPUT_LIMIT.*393216/);
  assert.throws(() => validateModel({ ...model, outputCapability: 8192 }), /MODEL_OUTPUT_LIMIT.*8192/);
  assert.doesNotThrow(() => validateModel({ ...model, baseURL: 'https://gateway.example', maxOutput: 393_217 }));
});
const chat = deepseek('fixture', 32768, 2048);
const tool = (index: number, id: string, raw: string, name = 'read_file') => ({
  index,
  id,
  function: { name, arguments: raw },
});
const frame = (delta: object, finish_reason: string | null = null) => ({
  choices: [{ delta, finish_reason }],
});
function fixture(protocol: Protocol, stream: boolean) {
  if (protocol === 'chat') {
    const usage = { prompt_tokens: 20, completion_tokens: 7 };
    return stream
      ? [
          frame({
            content: '好',
            reasoning_content: 'private',
            tool_calls: [tool(0, 'a', '{'), tool(1, 'b', '{')],
          }),
          frame({ tool_calls: [tool(1, '', '}', ''), tool(0, '', '}', '')] }, 'tool_calls'),
          { choices: [], usage },
        ]
      : {
          choices: [
            {
              message: {
                content: '好',
                reasoning_content: 'private',
                tool_calls: [tool(0, 'a', '{}'), tool(1, 'b', '{}')],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage,
        };
  }
  const response = {
    status: 'completed',
    output: [
      { type: 'reasoning', encrypted_content: 'private', summary: [{ text: '公开' }] },
      { type: 'message', content: [{ type: 'output_text', text: '好' }] },
      ...['a', 'b'].map((id) => ({
        type: 'function_call',
        id: 'item-' + id,
        call_id: id,
        name: 'read_file',
        arguments: '{}',
      })),
    ],
    usage: { input_tokens: 20, output_tokens: 7 },
  };
  return stream
    ? [
        { type: 'response.output_text.delta', delta: '好' },
        ...response.output.map((item, output_index) => ({
          type: 'response.output_item.added',
          item,
          output_index,
        })),
        { type: 'response.completed', response },
      ]
    : response;
}
for (const protocol of ['chat', 'responses'] as const)
  for (const stream of [false, true]) {
    test(protocol + ' stream=' + stream + ' 官方客户端往返与来源隔离', async () => {
      const model = { ...chat, protocol };
      const data = fixture(protocol, stream);
      const client = createClient(model, {
        apiKey: 'fixture',
        fetch: async (url, init) => {
          assert.match(
            String(url),
            new RegExp(
              'api.deepseek.com/' + (protocol === 'chat' ? 'chat/completions' : 'responses') + '$',
            ),
          );
          assert.equal(JSON.parse(String(init?.body)).stream, stream);
          return stream
            ? new Response(
                (data as object[]).map((d) => 'data: ' + JSON.stringify(d) + '\n\n').join('') +
                  'data: [DONE]\n\n',
                { headers: { 'Content-Type': 'text/event-stream' } },
              )
            : Response.json(data);
        },
      });
      const result = await client[stream ? 'stream' : 'complete'](req);
      assert.equal(result.status, 'completed');
      assert.equal(result.text, '好');
      assert.equal(result.usage?.input, 20);
      assert.deepEqual(
        result.blocks.filter((b) => b.type === 'tool-call').map((c) => [c.id, c.arguments]),
        [
          ['a', {}],
          ['b', {}],
        ],
      );
      const next: Request = {
        messages: [
          { role: 'assistant', content: result.blocks },
          {
            role: 'tool',
            content: ['b', 'a'].map((callId) => ({
              type: 'tool-result',
              callId,
              status: 'success',
              content: callId,
            })),
          },
        ],
      };
      const wire = encode(model, next, false);
      assert.match(JSON.stringify(wire), /private/);
      assert.doesNotMatch(JSON.stringify(encode({ ...model, id: 'different' }, next, false)), /private/);
      assert.deepEqual(
        (wire.messages ?? wire.input)
          .slice(-2)
          .map((x: Record<string, string>) => x.tool_call_id ?? x.call_id),
        ['b', 'a'],
      );
    });
  }
test('整份检查与单项纠错', async () => {
  for (const [id, finish, code] of [
    ['a', 'stop', 'INVALID_CALL_ID'],
    ['b', 'length', 'TRUNCATED'],
    ['b', 'stop', ''],
  ]) {
    const result = await createClient(chat, {
      transport: async () => [frame({ tool_calls: [tool(0, 'a', '{}'), tool(1, id, '{')] }, finish)],
    }).stream(req);
    if (code) {
      assert.equal(result.status !== 'completed' && result.code, code);
      assert.deepEqual(result.blocks, []);
    } else
      assert.equal(
        result.blocks.filter((b) => b.type === 'tool-call' && b.invalid !== undefined).length,
        1,
      );
  }
});
test('首次限流退避，已有调用后断流停止，取消不再发送', async () => {
  let sent = 0;
  const events: Progress[] = [];
  const client = createClient(chat, {
    backoffMs: 1,
    transport: async () => {
      if (!sent++) throw { status: 429 };
      return (async function* () {
        yield frame({ tool_calls: [tool(0, 'a', '{}'), tool(1, 'b', '{')] });
        throw Error('socket');
      })();
    },
  });
  const result = await client.stream({ ...req, onEvent: (e) => events.push(e) });
  assert.equal(events[0].type, 'retry');
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.blocks, []);
  assert.equal(result.usage, undefined);
  assert.equal((await client.stream({ ...req, signal: AbortSignal.abort() })).status, 'cancelled');
  assert.equal(sent, 2);
});

test('判断调用按协议指定 JSON 对象，普通请求不改变输出格式', () => {
  const request = { ...req, jsonObject: true };
  assert.deepEqual(encode(chat,request,false).response_format, {type:'json_object'});
  const responses = {...chat, protocol:'responses' as const};
  assert.deepEqual(encode(responses,request,false).text,{format:{type:'json_object'}});
  assert.equal(encode(chat,req,false).response_format,undefined);
  assert.equal(encode(responses,req,false).text,undefined);
});

test('模型默认思考强度按协议编码，未设置时保留旧开关', () => {
  assert.equal(encode(chat, req, true).thinking, undefined);
  assert.equal(encode(chat, req, false).reasoning_effort, undefined);
  assert.deepEqual(encode({ ...chat, thinking: true }, req, false).thinking, { type: 'enabled' });
  assert.throws(() => validateModel({ ...chat, reasoningEffort: 'bad' as never }), /INVALID_MODEL/);
  for (const effort of ['none', 'low', 'high', 'max'] as const) {
    const model = { ...chat, reasoningEffort: effort };
    const body = encode(model, req, true);
    assert.deepEqual(body.thinking, { type: effort === 'none' ? 'disabled' : 'enabled' });
    assert.equal(body.reasoning_effort, effort === 'none' ? undefined : effort);
    const response = encode({ ...model, protocol: 'responses' }, req, false);
    assert.deepEqual(response.reasoning, { effort });
    assert.equal(response.thinking, undefined);
    assert.equal(response.reasoning_effort, undefined);
    const compatible = encode({ ...model, provider: 'other', baseURL: 'https://example.org' }, req, false);
    assert.equal(compatible.thinking, undefined);
    assert.equal(compatible.reasoning_effort, effort);
  }
});

test('思考增量与摘要、正文分开传递', async () => {
  const events: Progress[] = [];
  const client = createClient(chat, {
    transport: async () => [frame({ reasoning_content: '思考' }), frame({ reasoning_summary: '摘要' }), frame({ content: '正文' }, 'stop')],
  });
  const reply = await client.stream({ ...req, onEvent: (event) => events.push(event) });
  assert.deepEqual(events.map((event) => event.type), ['reasoning', 'reasoning-summary', 'text']);
  assert.equal(reply.text, '正文');
});
