import test from 'node:test';
import assert from 'node:assert/strict';
import {completeJson, readJsonReply} from '../src/server/runs/json-reply.ts';
import {createDeepSeekClient} from '../src/server/infrastructure/deepseek.ts';
import type {Complete, Completion} from '../src/server/workflow/model.ts';
import {tools} from '../src/server/workflow/graph.ts';

const reply = (content: string): Completion => ({kind: 'reply', message: {role: 'assistant', content}});
const tool: Completion = {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: [{id: 'call', type: 'function', function: {name: 'ask_user', arguments: '{"question":"缺少范围？"}'}}]}};
const request = (): Parameters<Complete>[0] => ({
    signal: new AbortController().signal,
    tools: [tools.ask_user],
    messages: [{role: 'system', content: '返回 JSON'}, {role: 'user', content: '当前议题'}],
});

test('length is a truncation error even for a parseable prefix: no format retry or tool replay', async () => {
    for (const content of ['{"text":', '{"text":"partial"}', ' ']) {
        let calls = 0;
        const client = createDeepSeekClient({endpoint:'https://example.invalid', apiKey:'fake', model:'fake', fetch:async () => {
            calls++;
            const chunk = {choices:[{index:0, delta:{content}, finish_reason:'length'}]};
            return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        }});
        await assert.rejects(completeJson(client)(request()), /截断.*MODEL_MAX_TOKENS/);
        assert.equal(calls, 1);
    }
});

test('accepts one JSON object, optionally fenced, but never guesses at malformed content', () => {
    assert.deepEqual(readJsonReply('```JSON\r\n{"text":"讨论范围"}\r\n```'), {text: '讨论范围'});
    for (const invalid of ['{text:"private"}', '[]', 'null', ' ', '前缀 {"text":"private"}', '{"x":1,}']) {
        assert.throws(() => readJsonReply(invalid), e => e instanceof Error && e.message.includes('有效的 JSON 对象') && !e.message.includes('private'));
    }
});

test('normal tool requests pass through, and a format retry retains existing tool results without allowing another tool call', async () => {
    const calls: Parameters<Complete>[0][] = [];
    const completion = reply('{"text":"继续讨论"}');
    const complete = completeJson(async req => { calls.push(req); return [tool, reply('{text:"bad"}'), completion][calls.length - 1]; });
    const initial = request();
    assert.equal(await complete(initial), tool);
    assert.equal(calls.length, 1);
    const afterTool = {...initial, messages: [...initial.messages, tool.message, {role: 'tool' as const, tool_call_id: 'call', content: '{"answer":"桌面程序"}'}]};
    assert.equal(await complete(afterTool), completion);
    assert.equal(calls.length, 3);
    assert.equal(calls[1].jsonObject, true);
    assert.equal(calls[2].jsonObject, true);
    assert.equal(calls[2].finalReplyOnly, true);
    assert.deepEqual(calls[2].messages.slice(1), afterTool.messages.slice(1));
});

test('format recovery is bounded and never forwards a retry tool call, network failure or cancelled attempt', async () => {
    for (const second of [reply('仍然不是 JSON'), tool]) {
        let calls = 0;
        await assert.rejects(completeJson(async () => ++calls === 1 ? reply(' ') : second)(request()), /有效的 JSON 对象/);
        assert.equal(calls, 2);
    }
    let calls = 0;
    await assert.rejects(completeJson(async () => {++calls; throw new Error('网络错误');})(request()), /网络错误/);
    assert.equal(calls, 1);
    const controller = new AbortController();
    await assert.rejects(completeJson(async () => {++calls; controller.abort(); return reply(' ');})({...request(), signal: controller.signal}), {name: 'AbortError'});
    assert.equal(calls, 2);
});

test('DeepSeek JSON mode retries an empty stop response with tool_choice none', async () => {
    const payloads: Record<string, unknown>[] = [];
    const client = createDeepSeekClient({endpoint: 'https://example.invalid', apiKey: 'fake', model: 'fake', fetch: async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)));
        const content = payloads.length === 1 ? '   ' : '{"text":"完成"}';
        return new Response(`data: ${JSON.stringify({choices: [{index: 0, delta: {content}, finish_reason: 'stop'}]})}\n\ndata: [DONE]\n\n`);
    }});
    assert.deepEqual(await completeJson(client)(request()), {...reply('{"text":"完成"}'), usage: undefined});
    assert.deepEqual(payloads.map(body => body.response_format), [{type: 'json_object'}, {type: 'json_object'}]);
    assert.deepEqual(payloads.map(body => body.tool_choice), [undefined, 'none']);
});

test('run service checkpoints the speaker result after one malformed reply instead of failing discussion', async () => {
    const {Context, Service} = await import('../src/server/application/run-service.ts');
    const {Records} = await import('../src/server/infrastructure/storage.ts');
    const database = new Records(':memory:');
    try {
        let attempts = 0;
        const service = new Service(database, async () => ++attempts === 1 ? reply('{text:"bad"}') : reply('{"text":"只做桌面阅读器"}'), () => { throw new Error('Fixture is not a Git worktree'); });
        const {workspaceId} = service.bind(process.cwd());
        const speaker = {id: 'scope', role: '范围评审', task: '明确范围', prompt: '按议题发言'};
        const graph = {nodes: [], edges: [], agents: [speaker], maxRoundsPerTopic: 3};
        database.put('run', 'analysis-test', {id: 'analysis-test', workspaceId, kind: 'analysis', status: 'running', phase: 'discussing', round: 1, revision: 0, graph, graphVersion: 'test', states: {}, input: {}});
        database.put('template', 'analysis-test', graph);
        const ctx = new Context(service, 'analysis-test');
        const step = '1/host/3/1/scope';
        const parse = (raw: Record<string, unknown>) => ({text: raw.text});
        assert.deepEqual(await ctx.model(step, speaker.id, '返回 {"text":"公开发言"}', {topic: '范围'}, undefined, undefined, parse), {text: '只做桌面阅读器'});
        assert.equal(service.run(ctx.id).status, 'running');
        assert.equal(service.run(ctx.id).states.scope, 'done');
        assert.deepEqual(await ctx.model(step, speaker.id, '返回 {"text":"公开发言"}', {}, undefined, undefined, parse), {text: '只做桌面阅读器'});
        assert.equal(attempts, 2);
    } finally { database.db.close(); }
});

test('plain discussion text bypasses JSON mode and keeps quotes, paragraphs and code intact', async () => {
    const content = '建议使用“番茄钟”。\n理由：点击 "开始" 后倒计时。\n```js\nconst label = "25:00";\n```';
    const payloads: Record<string, unknown>[] = [];
    const client = createDeepSeekClient({endpoint: 'https://example.invalid', apiKey: 'fake', model: 'fake', fetch: async (_url, init) => {
        payloads.push(JSON.parse(String(init?.body)));
        return new Response(`data: ${JSON.stringify({choices: [{index: 0, delta: {content}, finish_reason: 'stop'}]})}\n\ndata: [DONE]\n\n`);
    }});
    const result = await completeJson(client)({...request(), jsonObject: false});
    assert.equal(result.message.content, content);
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].response_format, undefined);
});

test('plain text still rejects empty or truncated responses without JSON repair', async () => {
    for (const [content, finish_reason] of [[' ', 'stop'], ['未完成说明', 'length']]) {
        let calls = 0;
        const client = createDeepSeekClient({endpoint: 'https://example.invalid', apiKey: 'fake', model: 'fake', fetch: async () => {
            calls++;
            return new Response(`data: ${JSON.stringify({choices: [{index: 0, delta: {content}, finish_reason}]})}\n\ndata: [DONE]\n\n`);
        }});
        await assert.rejects(completeJson(client)({...request(), jsonObject: false}));
        assert.equal(calls, 1);
    }
});

test('text steps wrap prose into compatible checkpoints and reuse them after service recovery', async () => {
    const {Context, Service} = await import('../src/server/application/run-service.ts');
    const {Records} = await import('../src/server/infrastructure/storage.ts');
    const database = new Records(':memory:');
    try {
        let calls = 0;
        const content = '番茄钟：点击 "开始"。\n解释：25 分钟后提醒。';
        const model: Complete = async request => {
            calls++;
            assert.equal(request.jsonObject, false);
            assert.match(String(request.messages[0].content), /直接返回非空文本正文/);
            return reply(content);
        };
        let service = new Service(database, model, () => {throw new Error('Fixture is not a Git worktree');});
        const {workspaceId} = service.bind(process.cwd());
        const speaker = {id: 'scope', role: '顾问', task: '解释方案', prompt: '按议题发言'};
        const graph = {nodes: [], edges: [], agents: [speaker], maxRoundsPerTopic: 3};
        database.put('run', 'text-test', {id: 'text-test', workspaceId, kind: 'analysis', status: 'running', phase: 'discussing', round: 1, revision: 0, graph, graphVersion: 'test', states: {}, input: {}});
        database.put('template', 'text-test', graph);
        for (const key of ['text', 'summary'] as const) {
            const parse = (raw: Record<string, unknown>) => ({[key]: raw[key]});
            const ctx = new Context(service, 'text-test');
            const result = await ctx.model(key, speaker.id, '直接返回正文', {}, undefined, undefined, parse, key);
            assert.deepEqual(result, {[key]: content});
            assert.deepEqual(database.get('value', `text-test/reply/${key}`), result);
            service = new Service(database, model);
            assert.deepEqual(await new Context(service, 'text-test').model(key, speaker.id, '直接返回正文', {}, undefined, undefined, parse, key), result);
        }
        assert.equal(calls, 2);
    } finally {database.db.close();}
});
