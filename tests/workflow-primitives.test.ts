import test from 'node:test';
import assert from 'node:assert/strict';
import {CompletionError, createDeepSeekClient, WorkflowHost,
    type AgentNode, type Complete, type Completion, type Graph, type Outcome, type RunSnapshot, type RunStore,
    type ToolCall} from '../src/server/workflow/index.ts';

const reply = (value: Outcome): Completion => ({kind: 'reply', message: {role: 'assistant', content: JSON.stringify(value)}});
const call = (id: string, name: string, args: unknown): ToolCall => ({id, type: 'function', function: {name, arguments: JSON.stringify(args)}});
const useTools = (...tool_calls: ToolCall[]): Completion => ({kind: 'tools', message: {role: 'assistant', content: null, reasoning_content: 'context', tool_calls}});
const end = {kind: 'end'} as const;
const arrive = {kind: 'arrive'} as const;
const agent = (fields: Partial<AgentNode> = {}): AgentNode => ({kind: 'agent', prompt: 'agent', tools: [], accept: () => true,
    read: text => JSON.parse(text), routes: {ok: end}, ...fields});
const graph = (nodes: Graph['nodes'], dynamic?: Graph['dynamic']): Graph => ({version: 'v1', entry: 'entry', nodes, dynamic});

function store() {
    const states = new Map<string, RunSnapshot>();
    let reject: (state: RunSnapshot) => boolean = () => false;
    return {
        failWhen: (fn: typeof reject) => { reject = fn; },
        load: async id => states.get(id),
        save: async state => {
            if (reject(state)) throw new Error('save failed');
            assert.equal(state.revision, (states.get(state.id)?.revision ?? -1) + 1);
            states.set(state.id, JSON.parse(JSON.stringify(state)));
        },
    } satisfies RunStore & {failWhen: (fn: typeof reject) => void};
}

function stream(...events: (object | string)[]) {
    const data = new TextEncoder().encode(events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\r\n\r\n`).join(''));
    return new Response(new ReadableStream({start(controller) {
        for (let i = 0; i < data.length; i += 7) controller.enqueue(data.slice(i, i + 7));
        controller.close();
    }}));
}
const event = (delta: object, finish_reason: string | null = null) => ({choices: [{index: 0, delta, finish_reason}]});
const request = {messages: [], tools: [], signal: new AbortController().signal};
const client = (fetch: typeof globalThis.fetch) => createDeepSeekClient({endpoint: 'https://example.invalid', apiKey: 'fake', model: 'fake', fetch});

test('DeepSeek 按调用设置思考与输出上限，保留全局上限和旧调用默认值', async () => {
    const bodies: Record<string, unknown>[] = [];
    const complete = createDeepSeekClient({endpoint: 'https://example.invalid', apiKey: 'fake', model: 'fake',
        thinking: true, maxTokens: 1024, fetch: async (_url, options) => {
            bodies.push(JSON.parse(String(options?.body)));
            return stream(event({content: 'ok'}), event({}, 'stop'), '[DONE]');
        }});
    await complete({...request, modelOptions: {thinking: false, maxTokens: 768}});
    await complete({...request, modelOptions: {thinking: false, maxTokens: 2048}});
    await complete(request);
    assert.deepEqual(bodies.map(body => [body.thinking, body.max_tokens]),
        [[{type: 'disabled'}, 768], [{type: 'disabled'}, 1024], [{type: 'enabled'}, 1024]]);
});

test('DeepSeek 累积文本预览并按索引组装工具分片，保留思考上下文及用量', async () => {
    const preview: string[] = [];
    const complete = client(async () => stream(
        event({content: '你好', reasoning_content: 'step', tool_calls: [{index: 1, id: 'b', function: {name: 'ask_user', arguments: '{'}}]}),
        event({content: '！', tool_calls: [{index: 0, id: 'a', function: {name: 'ask_', arguments: '{"question":'}}]}),
        event({tool_calls: [{index: 0, function: {name: 'user', arguments: '"题"}'}}, {index: 1, function: {arguments: '}'}}]}),
        event({}, 'tool_calls'), {choices: [], usage: {total_tokens: 19}}, '[DONE]',
    ));
    assert.deepEqual(await complete({...request, onText: text => preview.push(text)}), {
        kind: 'tools', message: {role: 'assistant', content: '你好！', reasoning_content: 'step',
            tool_calls: [call('a', 'ask_user', {question: '题'}), call('b', 'ask_user', {})]}, usage: {total_tokens: 19},
    });
    assert.deepEqual(preview, ['你好', '你好！']);
});

test('DeepSeek 区分最终回复、取消、传输错误和流不完整', async () => {
    const complete = client(async () => stream(event({content: 'ok'}), event({}, 'stop'), '[DONE]'));
    assert.equal((await complete(request)).message.content, 'ok');
    await assert.rejects(complete({...request, signal: AbortSignal.abort()}), {kind: 'cancelled'});
    await assert.rejects(client(async () => new Response(null, {status: 503}))(request), {kind: 'transport'});
    await assert.rejects(client(async () => stream(event({content: 'partial'}, 'stop')))(request),
        (error: unknown) => error instanceof CompletionError && error.kind === 'invalid-response');
    await assert.rejects(client(async () => stream(event({}, 'length'), '[DONE]'))(request), {kind: 'truncated'});
});

test('DeepSeek HTTP 400 保留结构化诊断，隐藏密钥，且不自动重试', async () => {
    let attempts = 0;
    const complete = client(async () => {
        attempts++;
        return Response.json({error: {message: 'Invalid field: tools\nkey=fake'}}, {status: 400});
    });
    await assert.rejects(complete(request), {
        httpStatus: 400, message: 'DeepSeek HTTP 400：Invalid field: tools key=[已隐藏]',
    });
    assert.equal(attempts, 1);
    for (const body of ['not JSON', JSON.stringify({error: {message: 'x'.repeat(9000)}})]) {
        await assert.rejects(client(async () => new Response(body, {status: 400}))(request), {
            httpStatus: 400, message: 'DeepSeek HTTP 400',
        });
    }
});

test('DeepSeek 在流断连后只重试一次，丢弃未完成的工具分片', async () => {
    const disconnect = () => new TypeError('terminated', {cause: {code: 'UND_ERR_SOCKET'}});
    let attempts = 0;
    const complete = client(async () => {
        if (++attempts !== 1) return stream(event({content: 'ok'}, 'stop'), '[DONE]');
        let sent = false;
        return new Response(new ReadableStream({
            pull(controller) {
                if (sent) return controller.error(disconnect());
                sent = true;
                const part = event({tool_calls: [{index: 0, id: 'partial', function: {name: 'ask_user'}}]});
                controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(part) + '\n\n'));
            }
        }));
    });
    assert.equal((await complete(request)).message.content, 'ok');
    assert.equal(attempts, 2);

    attempts = 0;
    const unavailable = client(async () => { attempts++; throw disconnect(); });
    await assert.rejects(unavailable(request), {kind: 'transport'});
    assert.equal(attempts, 2);
});

test('DeepSeek 取消后停止断连重试，并区分请求超时', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const complete = client(async () => {
        attempts++;
        setImmediate(() => controller.abort());
        throw new TypeError('fetch failed', {cause: {code: 'ECONNRESET'}});
    });
    await assert.rejects(complete({...request, signal: controller.signal}), {kind: 'cancelled'});
    assert.equal(attempts, 1);
    await assert.rejects(complete({...request, signal: AbortSignal.abort(new DOMException('timeout', 'TimeoutError'))}),
        {kind: 'transport', message: '模型请求超时'});
    assert.equal(attempts, 1);
});

test('运行固定启动定义，边只传映射字段，stop 不启动后继', async () => {
    const seen: unknown[] = [];
    const entry = agent({routes: {ready: {kind: 'next', target: {to: 'summary', input: ({brief}) => ({brief})}}, stop: end}});
    const flow = graph({entry, summary: agent({prompt: 'summary'})});
    let stop = false;
    const host = new WorkflowHost(store(), async ({messages}) => {
        const content = messages[0].content;
        seen.push(messages);
        return reply(content === 'summary' ? {outcome: 'ok'} : stop ? {outcome: 'stop'} : {outcome: 'ready', brief: 'b', secret: 42});
    });
    const first = await host.start(flow, {start: true});
    entry.prompt = 'updated';
    assert.equal((await host.advance(first.id)).status, 'completed');
    assert.deepEqual(seen, [
        [{role: 'system', content: 'agent'}, {role: 'user', content: '{"start":true}'}],
        [{role: 'system', content: 'summary'}, {role: 'user', content: '{"brief":"b"}'}],
    ]);
    stop = true;
    const second = await host.start(flow, null);
    assert.equal((await host.advance(second.id)).result?.outcome, 'stop');
    assert.deepEqual(seen[2], [{role: 'system', content: 'updated'}, {role: 'user', content: 'null'}]);
    assert.equal(seen.length, 3);
    await assert.rejects(host.start(graph({entry: agent({routes: {ok: {kind: 'next', target: {to: 'missing', input: () => null}}}})}), null), /无效连线/);
});

test('并行分支不被问题阻塞，重载后乱序答案全部提交才续接一次', async () => {
    const flow = graph({
        entry: {kind: 'control', accept: () => true, run: () => ({outcome: 'go'}), routes: {go: {kind: 'fork',
            branches: [{to: 'ask', input: () => null}, {to: 'other', input: () => null}],
            join: {to: 'join', input: results => results.map(result => result.label)},
        }}},
        ask: agent({prompt: 'ask', tools: ['ask_user'], routes: {ok: arrive}}),
        other: agent({prompt: 'other', routes: {ok: arrive}}),
        join: {kind: 'control', accept: Array.isArray, run: input => ({outcome: 'ok', input}), routes: {ok: end}},
    });
    const db = store();
    let asks = 0, other = 0;
    const complete: Complete = async ({messages}) => {
        if (messages[0].content === 'other') { other++; return reply({outcome: 'ok', label: 'other'}); }
        asks++;
        if (messages.length === 2) return useTools(call('one', 'ask_user', {question: 'first'}), call('two', 'ask_user', {question: 'second'}));
        assert.deepEqual(messages.slice(-3), [
            useTools(call('one', 'ask_user', {question: 'first'}), call('two', 'ask_user', {question: 'second'})).message,
            {role: 'tool', tool_call_id: 'one', content: '{"ok":true,"answer":null}'},
            {role: 'tool', tool_call_id: 'two', content: '{"ok":true,"answer":"two"}'},
        ]);
        return reply({outcome: 'ok', label: 'ask'});
    };
    const host = new WorkflowHost(db, complete);
    const {id} = await host.start(flow, null);
    assert.equal((await host.advance(id)).status, 'waiting');
    assert.equal(other, 1);
    const items = host.questions(id);
    assert.equal(items.length, 2);
    const restored = new WorkflowHost(db, complete);
    await restored.restore(flow, id);
    assert.deepEqual(restored.questions(id), items);
    await restored.answer(id, items[1].id, 'two');
    assert.equal((await restored.advance(id)).status, 'waiting');
    assert.equal(asks, 1);
    await Promise.all([restored.answer(id, items[0].id, null), restored.answer(id, items[0].id, 'ignored')]);
    const [a, b] = await Promise.all([restored.advance(id), restored.advance(id)]);
    assert.deepEqual(a.result, {outcome: 'ok', input: ['ask', 'other']});
    assert.deepEqual(a, b);
    await restored.answer(id, items[0].id, null);
    assert.equal(asks, 2);
});

test('创建只登记、权限不扩张、重放返回原 ID，只有被选择的执行 Agent 运行', async () => {
    const create = (id: string, scope: string, tools: string[]) => call(id, 'manage_agent', {action: 'create', template: 'worker', prompt: id, tools, scope});
    const allowed = create('allowed', 'execution', []);
    const flow = graph({entry: agent({tools: ['manage_agent'], routes: {dispatch: {kind: 'dispatch',
        select: ({id}) => [{id: String(id), input: 'selected'}], join: {to: 'join', input: results => results[0]},
    }}}), join: {kind: 'control', accept: () => true, run: input => ({outcome: 'ok', input}), routes: {ok: end}}}, {
        worker: {accept: input => input === 'selected', read: text => JSON.parse(text), routes: {ok: arrive}},
    });
    let round = 0;
    let instance: string;
    const host = new WorkflowHost(store(), async ({messages}) => {
        if (messages[0].content === 'allowed') return reply({outcome: 'ok', worker: 'allowed'});
        assert.equal(messages[0].content, 'agent');
        if (++round === 1) return useTools(allowed, create('artifact', 'artifact', []), create('idle', 'execution', []),
            create('denied', 'execution', ['ask_user']), call('cross', 'manage_agent', {action: 'delete', id: '@another:1'}));
        const results = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
        if (round === 2) {
            assert.deepEqual(results.map(result => result.ok), [true, true, true, false, false]);
            instance = results[0].id;
            return useTools(allowed);
        }
        assert.equal(results.at(-1).id, instance);
        return reply({outcome: 'dispatch', id: instance});
    });
    const {id} = await host.start(flow, null);
    const done = await host.advance(id);
    assert.equal(done.status, 'completed');
    assert.equal(done.agents.length, 3);
    assert.deepEqual(done.tasks.map(task => task.node), ['entry', instance!, 'join']);
    assert.equal(done.toolResults.length, 5);
});

test('写入模型结果失败时不触发后继，同进程重试不重复请求，重载不自动补发', async () => {
    const db = store();
    db.failWhen(s => s.tasks.some(task => task.state === 'done'));
    let calls = 0, successors = 0;
    const complete: Complete = async () => { calls++; return reply({outcome: 'ok'}); };
    const flow = graph({entry: agent({routes: {ok: {kind: 'next', target: {to: 'next', input: () => null}}}}),
        next: {kind: 'control', accept: () => true, run: () => { successors++; return {outcome: 'ok'}; }, routes: {ok: end}}});
    const host = new WorkflowHost(db, complete);
    const {id} = await host.start(flow, null);
    await assert.rejects(host.advance(id), /save failed/);
    assert.equal(successors, 0);
    db.failWhen(() => false);
    assert.equal((await host.advance(id)).status, 'completed');
    assert.equal(calls, 1);
    const lost = await host.start(flow, null);
    db.failWhen(s => s.tasks.some(task => task.state === 'done'));
    await assert.rejects(host.advance(lost.id), /save failed/);
    const restarted = new WorkflowHost(db, complete);
    const interrupted = await restarted.restore(flow, lost.id);
    assert.equal(interrupted.status, 'interrupted');
    assert.match((await restarted.advance(lost.id)).error!, /重复计费/);
    assert.equal(await restarted.retryModelRequest(lost.id, interrupted.revision - 1), false);
    assert.equal(calls, 2);
    db.failWhen(() => false);
    assert.equal(await restarted.retryModelRequest(lost.id, interrupted.revision), true);
    // Another restart before dispatch can still advance a durably requeued request.
    const reloaded = new WorkflowHost(db, complete);
    assert.equal((await reloaded.restore(flow, lost.id)).status, 'running');
    assert.equal(await reloaded.retryModelRequest(lost.id, interrupted.revision), false);
    assert.equal((await reloaded.advance(lost.id)).status, 'completed');
    assert.equal(calls, 3);
});

test('等待控制节点及取消：已落盘的取消拒绝迟到结果与答案', async () => {
    let release!: (completion: Completion) => void;
    let launched!: () => void;
    const began = new Promise<void>(resolve => { launched = resolve; });
    const late = new Promise<Completion>(resolve => { release = resolve; });
    const flow = graph({entry: {kind: 'wait', accept: () => true, question: () => ({question: 'confirm?'}),
        read: (_input, answer) => ({outcome: 'go', answer}), routes: {go: {kind: 'next', target: {to: 'after', input: ({answer}) => answer}}}},
        after: agent()});
    const host = new WorkflowHost(store(), async () => { launched(); return late; });
    const {id} = await host.start(flow, null);
    assert.equal((await host.advance(id)).status, 'waiting');
    const [question] = host.questions(id);
    await host.answer(id, question.id, true);
    const advancing = host.advance(id);
    await began;
    await host.cancel(id);
    assert.equal((await advancing).status, 'cancelled');
    release(reply({outcome: 'ok'}));
    await assert.rejects(host.answer(id, question.id, false), /不再接收/);
    assert.equal((await host.advance(id)).status, 'cancelled');
    assert.equal(host.get(id).result, undefined);
});

test('只公开已提交的问题及答案，写入失败可重试且问题 ID 不跨运行', async () => {
    const db = store();
    let calls = 0;
    const host = new WorkflowHost(db, async ({messages, tools}) => {
        calls++;
        const {parameters} = tools[0].function;
        assert.ok('required' in parameters);
        assert.deepEqual(parameters.required, ['question']);
        return messages.length === 2 ? useTools(call('q', 'ask_user', {question: 'confirm?'})) : reply({outcome: 'ok'});
    });
    const flow = graph({entry: agent({tools: ['ask_user']})});
    const {id} = await host.start(flow, null);
    db.failWhen(s => s.status === 'waiting');
    await assert.rejects(host.advance(id), /save failed/);
    assert.deepEqual(host.questions(id), []);
    db.failWhen(() => false);
    await host.advance(id);
    assert.equal(calls, 1);
    const [item] = host.questions(id);
    const second = await host.start(flow, null);
    await host.advance(second.id);
    await assert.rejects(host.answer(second.id, item.id, true), /没有该问题/);
    db.failWhen(s => s.id === id && s.questions.some(q => q.answer !== undefined));
    await assert.rejects(host.answer(id, item.id, true), /save failed/);
    assert.deepEqual(host.questions(id), [item]);
    assert.equal((await host.advance(id)).status, 'waiting');
    db.failWhen(() => false);
    await host.answer(id, item.id, true);
    assert.equal((await host.advance(id)).status, 'completed');
    assert.equal(calls, 3);
});
