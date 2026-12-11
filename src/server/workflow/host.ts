import {randomUUID} from 'node:crypto';
import {validQuestions} from '../../shared/conversation.ts';
import {CompletionError, record, type Complete, type Completion, type Message, type ToolCall} from './model.ts';
import {askUserTool, asOutcome, json, lookup, nonblank, snapshotGraph, toolList, tools,
    type AgentNode, type Graph, type Json, type Node, type Outcome, type Question, type ToolName} from './graph.ts';

type Task = {
    id: string; node: string; input: Json; state: 'queued' | 'model' | 'waiting' | 'done';
    branch?: {fork: string; index: number}; messages: Message[]; outcome?: Outcome;
    usage: NonNullable<Completion['usage']>[];
};
type Fork = {id: string; source: string; results: (Outcome | null)[]};
type DynamicAgent = {
    id: string; owner: string; template: string; scope: 'execution' | 'artifact';
    prompt: string; tools: ToolName[]; deleted: boolean;
};
export type PendingQuestion = Question & {id: string; invocationId: string; nodeId: string; toolCallId?: string};
type StoredQuestion = PendingQuestion & {external?: ToolCall; answer?: Json};
type ToolResult = {invocationId: string; call: ToolCall; result: Json} | {invocationId: string; call: ToolCall; questionId: string};
export type RunSnapshot = {
    id: string; graphVersion: string; revision: number;
    status: 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
    error?: string; interruptionReason?: 'model-result-missing'; httpStatus?: number; result?: Outcome; sequence: number;
    tasks: Task[]; agents: DynamicAgent[]; forks: Fork[]; questions: StoredQuestion[]; toolResults: ToolResult[];
};
export type RunStore = {
    load(id: string): Promise<RunSnapshot | undefined>;
    /** Atomically publish the revision, or reject without publishing. Initial revision is 0. */
    save(snapshot: RunSnapshot): Promise<void>;
};
type Flight = {done: Promise<void>; result?: {completion: Completion} | {error: unknown}};
type Run = {graph: Graph; state: RunSnapshot; abort: AbortController; flights: Map<string, Flight>;
    lock: Promise<unknown>; advancing?: Promise<RunSnapshot>; failure?: unknown};

const active = (state: RunSnapshot) => state.status === 'running' || state.status === 'waiting';
export const canRetryModelRequest = (state: RunSnapshot) => state.status === 'failed'
    && (state.httpStatus === 400 || state.httpStatus === 524 ||
        state.httpStatus === undefined && (state.error === 'DeepSeek HTTP 400' || state.error === 'DeepSeek HTTP 524'))
    && state.tasks.length === 1 && state.tasks[0].state === 'model';
export const missingModelResult = '未找到已持久化的模型结果。不自动重发；重新请求可能重复计费。';
export const canRetryInterruptedModelRequest = (state: RunSnapshot) => state.status === 'interrupted'
    && (state.interruptionReason === 'model-result-missing' ||
        state.interruptionReason === undefined && state.error === missingModelResult)
    && state.tasks.length === 1 && state.tasks[0].state === 'model';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const nextId = (state: RunSnapshot) => String(++state.sequence);
const pending = (q: StoredQuestion) => q.answer === undefined;
const toolError = (error: string): Json => ({ok: false, error});

function getNode(graph: Graph, state: RunSnapshot, id: string): Node {
    const fixed = lookup(graph.nodes, id);
    if (fixed) return fixed;
    const agent = state.agents.find(agent => agent.id === id && !agent.deleted && agent.scope === 'execution');
    const contract = agent && lookup(graph.dynamic ?? {}, agent.template);
    if (!agent || !contract) throw new Error(`不可调度的节点：${id}`);
    return {...contract, kind: 'agent', prompt: agent.prompt, tools: agent.tools};
}

function enqueue(graph: Graph, state: RunSnapshot, id: string, input: Json, branch?: Task['branch']) {
    const node = getNode(graph, state, id);
    const validated = json(input);
    if (!node.accept(json(validated))) throw new Error(`节点输入不满足契约：${id}`);
    const task: Task = {id: nextId(state), node: id, input: validated, state: 'queued', messages: [], usage: [], branch};
    if (node.kind === 'agent') task.messages = [{role: 'system', content: node.prompt}, {role: 'user', content: JSON.stringify(validated)}];
    state.tasks.push(task);
}

function taskRoute(graph: Graph, state: RunSnapshot, task: Task, outcome: Outcome) {
    const route = lookup(getNode(graph, state, task.node).routes, outcome.outcome);
    if (!route) throw new Error(`节点 ${task.node} 没有 ${outcome.outcome} 路由`);
    return route;
}

function finish(graph: Graph, state: RunSnapshot, task: Task, raw: Outcome) {
    const outcome = asOutcome(raw);
    const route = taskRoute(graph, state, task, outcome);
    task.state = 'done';
    task.outcome = outcome;
    switch (route.kind) {
        case 'end':
            if (task.branch) throw new Error('并行分支必须通过 arrive 到达汇合点');
            state.status = 'completed';
            state.result = outcome;
            return;
        case 'next':
            enqueue(graph, state, route.target.to, route.target.input(json(outcome)), task.branch);
            return;
        case 'arrive': {
            if (!task.branch) throw new Error('arrive 只能用于并行分支');
            const fork = state.forks.find(fork => fork.id === task.branch!.fork)!;
            fork.results[task.branch.index] = outcome;
            if (fork.results.every(result => result !== null)) {
                const source = state.tasks.find(task => task.id === fork.source)!;
                const parent = taskRoute(graph, state, source, source.outcome!);
                if (parent.kind !== 'fork' && parent.kind !== 'dispatch') throw new Error('汇合来源无效');
                enqueue(graph, state, parent.join.to, parent.join.input(json(fork.results)), source.branch);
            }
            return;
        }
        case 'fork': case 'dispatch': {
            const branches = route.kind === 'fork'
                ? route.branches.map(target => ({id: target.to, input: target.input(json(outcome))})) : route.select(json(outcome));
            if (route.kind === 'dispatch' && (new Set(branches.map(branch => branch.id)).size !== branches.length
                || branches.some(branch => !state.agents.some(agent => agent.id === branch.id && !agent.deleted && agent.scope === 'execution')))) {
                throw new Error('派发目标必须是本轮未删除的执行 Agent，且不得重复');
            }
            if (!branches.length) {
                enqueue(graph, state, route.join.to, route.join.input([]), task.branch);
                return;
            }
            const fork: Fork = {id: nextId(state), source: task.id, results: branches.map(() => null)};
            state.forks.push(fork);
            branches.forEach((branch, index) => enqueue(graph, state, branch.id, branch.input, {fork: fork.id, index}));
        }
    }
}

function question(state: RunSnapshot, task: Task, text: unknown, toolCallId?: string) {
    if (!nonblank(text)) throw new Error('问题不能为空');
    const item: StoredQuestion = {id: `${state.id}:${nextId(state)}`, invocationId: task.id, nodeId: task.node, question: text,
        ...(toolCallId === undefined ? {} : {toolCallId})};
    state.questions.push(item);
    return item.id;
}

function manage(graph: Graph, state: RunSnapshot, task: Task, node: AgentNode, args: Record<string, unknown>): Json {
    if (args.action === 'create') {
        const {template, prompt, tools: requested, scope} = args;
        if (Object.keys(args).length !== 5 || !nonblank(template) || !lookup(graph.dynamic ?? {}, template)
            || !nonblank(prompt) || !toolList(requested) || (scope !== 'execution' && scope !== 'artifact')) return toolError('无效创建参数');
        if (!requested.every(tool => node.tools.includes(tool))) return toolError('不能授予创建者不具备的工具');
        const id = `@${state.id}:${nextId(state)}`;
        state.agents.push({id, owner: task.node, template, prompt, tools: requested, scope, deleted: false});
        return {ok: true, id};
    }
    if (args.action !== 'delete' || Object.keys(args).length !== 2 || !nonblank(args.id)) return toolError('无效删除参数');
    const agent = state.agents.find(agent => agent.id === args.id && !agent.deleted && agent.owner === task.node);
    if (!agent) return toolError('仅可删除本轮由当前节点创建的 Agent');
    if (state.tasks.some(task => task.node === agent.id && task.state !== 'done') || state.forks.some(fork => {
        const source = state.tasks.find(task => task.id === fork.source)!;
        return source.node === agent.id && fork.results.some(result => result === null);
    })) return toolError('Agent 仍有活动调用或汇合引用');
    agent.deleted = true;
    return {ok: true, id: agent.id};
}

function resumeTools(state: RunSnapshot, task: Task) {
    const last = task.messages.at(-1);
    if (last?.role !== 'assistant' || !last.tool_calls) throw new Error('缺少原始工具调用消息');
    const results: Message[] = [];
    for (const call of last.tool_calls) {
        const item = state.toolResults.find(item => item.invocationId === task.id && item.call.id === call.id)!;
        const pending = 'questionId' in item ? state.questions.find(q => q.id === item.questionId) : undefined;
        const result = 'result' in item ? item.result : pending?.answer;
        if (result === undefined) { task.state = 'waiting'; return; }
        const payload = pending && !pending.external ? {ok: true, answer: result} : result;
        results.push({role: 'tool', tool_call_id: call.id, content: JSON.stringify(payload)});
    }
    task.messages.push(...results);
    task.state = 'queued';
}

function acceptTools(graph: Graph, state: RunSnapshot, task: Task, node: AgentNode, completion: Extract<Completion, {kind: 'tools'}>) {
    const calls = completion.message.tool_calls;
    if (!calls.length || new Set(calls.map(call => call.id)).size !== calls.length) throw new Error('无效或重复的工具调用 ID');
    for (const call of calls) {
        if (!nonblank(call.id) || call.type !== 'function') throw new Error('无效工具调用');
        const previous = state.toolResults.find(item => item.invocationId === task.id && item.call.id === call.id);
        if (previous) {
            if (previous.call.function.name !== call.function.name || previous.call.function.arguments !== call.function.arguments) {
                throw new Error('工具调用 ID 被用于不同请求');
            }
            continue;
        }
        const {name, arguments: raw} = call.function;
        let result: Json = toolError('工具未获授权');
        if (node.tools.some(tool => tool === name)) {
            let args: unknown;
            try { args = JSON.parse(raw); } catch { /* the model receives a tool error */ }
            if (!record(args)) result = toolError('无效工具参数');
            else if (name === 'manage_agent') result = manage(graph, state, task, node, args);
            else if (name !== 'ask_user') {
                const questionId = question(state, task, name, call.id);
                state.questions.at(-1)!.external = call;
                state.toolResults.push({invocationId: task.id, call, questionId});
                continue;
            } else if (nonblank(args.question) && (!node.requireChoices && Object.keys(args).length === 1 || Object.keys(args).length === 2 && validQuestions(args.items))) {
                state.toolResults.push({invocationId: task.id, call, questionId: question(state, task, args.question, call.id)});
                if (validQuestions(args.items)) state.questions.at(-1)!.items = args.items;
                continue;
            } else result = toolError('请提供 question 标题和 items 问题组，每题包含 question 及至少两个不同的 options。');
        }
        state.toolResults.push({invocationId: task.id, call, result});
    }
    resumeTools(state, task);
}

function updateStatus(state: RunSnapshot) {
    if (!active(state)) return;
    if (state.tasks.some(t => t.state === 'queued' || t.state === 'model')) state.status = 'running';
    else if (state.tasks.some(t => t.state === 'waiting')) state.status = 'waiting';
    else throw new Error('运行没有可推进的节点且未到达 end');
}

export class WorkflowHost {
    private readonly runs = new Map<string, Run>();
    private readonly restoring = new Set<string>();
    constructor(private readonly store: RunStore, private readonly complete: Complete) {}

    async start(graph: Graph, input: Json, id: string = randomUUID()): Promise<RunSnapshot> {
        const definition = snapshotGraph(graph);
        const state: RunSnapshot = {id, graphVersion: definition.version, revision: 0,
            status: 'running', sequence: 0, tasks: [], agents: [], forks: [], questions: [], toolResults: []};
        enqueue(definition, state, definition.entry, input);
        await this.store.save(structuredClone(state));
        this.register(definition, state);
        return structuredClone(state);
    }

    async restore(graph: Graph, id: string): Promise<RunSnapshot> {
        if (this.runs.has(id) || this.restoring.has(id)) throw new Error('该运行已载入或正在恢复');
        this.restoring.add(id);
        try {
            const definition = snapshotGraph(graph);
            const stored = await this.store.load(id);
            if (!stored || stored.id !== id || stored.graphVersion !== definition.version) throw new Error('找不到运行或图版本不匹配');
            const state = structuredClone(stored);
            if (active(state) && state.tasks.some(task => task.state === 'model')) {
                state.status = 'interrupted';
                state.error = missingModelResult;
                state.interruptionReason = 'model-result-missing';
                state.revision++;
                await this.store.save(structuredClone(state));
            }
            this.register(definition, state);
            return structuredClone(state);
        } finally {
            this.restoring.delete(id);
        }
    }

    get(id: string): RunSnapshot { return structuredClone(this.require(id).state); }

    questions(id: string): PendingQuestion[] {
        const state = this.require(id).state;
        return active(state) ? structuredClone(state.questions.filter(q => pending(q) && !q.external)) : [];
    }

    externalRequests(id: string) {
        const state = this.require(id).state;
        return active(state) ? state.questions.flatMap(q => pending(q) && q.external ? [{id: q.id, call: structuredClone(q.external)}] : []) : [];
    }

    advance(id: string): Promise<RunSnapshot> {
        const run = this.require(id);
        return run.advancing ??= this.drive(run).finally(() => { run.advancing = undefined; });
    }

    takeFailure(id: string) {
        const run = this.require(id);
        const failure = run.failure;
        delete run.failure;
        return failure;
    }

    async answer(id: string, questionId: string, answer: Json): Promise<void> {
        const run = this.require(id);
        const value = json(answer);
        await this.lock(run, async () => {
            const current = run.state.questions.find(q => q.id === questionId);
            if (!current) throw new Error('当前运行没有该问题');
            if (run.state.status === 'completed' && !pending(current)) return;
            if (!active(run.state)) throw new Error('运行不再接收答案');
            if (!pending(current)) return;
            const state = structuredClone(run.state);
            const item = state.questions.find(q => q.id === questionId)!;
            const task = state.tasks.find(task => task.id === item.invocationId)!;
            item.answer = value;
            const node = getNode(run.graph, state, task.node);
            if (node.kind === 'wait') task.state = 'queued';
            else resumeTools(state, task);
            updateStatus(state);
            await this.commit(run, state);
        });
    }

    async cancel(id: string): Promise<void> {
        const run = this.require(id);
        await this.lock(run, async () => {
            if (active(run.state)) await this.commit(run, {...run.state, status: 'cancelled'});
        });
    }

    async resumeCancelled(id: string) {
        const run = this.require(id);
        await this.lock(run, async () => {
            if (run.state.status !== 'cancelled') return;
            const state = structuredClone(run.state);
            if (state.tasks.some(t => t.state === 'model')) {
                state.status = 'interrupted'; state.error = '模型调用结果未知，不自动重放。';
            } else { state.status = 'running'; updateStatus(state); run.abort = new AbortController(); }
            await this.commit(run, state);
        });
    }

    async retryModelRequest(id: string, revision: number) {
        const run = this.require(id);
        return this.lock(run, async () => {
            if (run.state.revision !== revision ||
                !(canRetryModelRequest(run.state) || canRetryInterruptedModelRequest(run.state))) return false;
            const state = structuredClone(run.state);
            const task = state.tasks[0];
            const node = getNode(run.graph, state, task.node);
            if (node.kind !== 'agent') throw new Error('请求检查点不是模型节点');
            task.messages[0] = {role: 'system', content: node.prompt};
            task.state = 'queued';
            state.status = 'running';
            delete state.httpStatus;
            delete state.interruptionReason;
            delete state.error;
            await this.commit(run, state);
            run.abort = new AbortController();
            return true;
        });
    }

    private register(graph: Graph, state: RunSnapshot): Run {
        if (this.runs.has(state.id)) throw new Error('该运行已载入');
        const run = {graph, state, abort: new AbortController(), flights: new Map(), lock: Promise.resolve()};
        this.runs.set(state.id, run);
        return run;
    }

    private require(id: string) {
        const run = this.runs.get(id);
        if (!run) throw new Error('未知运行');
        return run;
    }

    private lock<T>(run: Run, fn: () => Promise<T>) {
        const work = run.lock.then(fn);
        run.lock = work.catch(() => {});
        return work;
    }

    private async commit(run: Run, state: RunSnapshot) {
        state.revision = run.state.revision + 1;
        await this.store.save(structuredClone(state));
        run.state = state;
        if (!active(state)) {
            run.abort.abort();
            run.flights.clear();
        }
    }

    private async drive(run: Run) {
        for (;;) {
            const step = await this.lock(run, () => this.step(run));
            if (step.kind === 'stop') return step.state;
            if (step.kind === 'await') await step.done;
        }
    }

    private async step(run: Run) {
        if (run.state.status !== 'running') return {kind: 'stop' as const, state: structuredClone(run.state)};
        const settled = Array.from(run.flights).find(([, flight]) => flight.result !== undefined);
        const taskId = settled?.[0] ?? run.state.tasks.find(task => task.state === 'queued')?.id;
        if (!taskId) {
            if (!run.flights.size) throw new Error('运行缺少活动模型请求');
            return {kind: 'await' as const, done: Promise.race(Array.from(run.flights.values(), flight => flight.done))};
        }
        let state = structuredClone(run.state);
        const task = state.tasks.find(task => task.id === taskId)!;
        let launch: AgentNode | undefined;
        try {
            const node = getNode(run.graph, state, task.node);
            if (settled && node.kind === 'agent') {
                const result = settled[1].result!;
                if ('error' in result) throw result.error;
                const completion = structuredClone(result.completion);
                if (completion.usage) task.usage.push(completion.usage);
                task.messages.push(completion.message);
                if (completion.kind === 'reply') finish(run.graph, state, task, node.read(completion.message.content));
                else acceptTools(run.graph, state, task, node, completion);
            } else if (node.kind === 'agent') {
                task.state = 'model';
                launch = node;
            } else if (node.kind === 'control') finish(run.graph, state, task, node.run(json(task.input)));
            else {
                const item = state.questions.find(q => q.invocationId === task.id);
                if (item?.answer !== undefined) finish(run.graph, state, task, node.read(json(task.input), json(item.answer)));
                else {
                    question(state, task, node.question(json(task.input)).question);
                    task.state = 'waiting';
                }
            }
            updateStatus(state);
        } catch (error) {
            run.failure = error;
            state = {...run.state, status: 'failed', error: message(error)};
            if (error instanceof CompletionError) state.httpStatus = error.httpStatus;
            launch = undefined;
        }
        await this.commit(run, state);
        if (settled) run.flights.delete(taskId);
        if (launch) this.launch(run, task, launch);
        return {kind: 'continue' as const};
    }

    private launch(run: Run, task: Task, node: AgentNode) {
        const signal = run.abort.signal;
        let resolve!: () => void;
        const flight: Flight = {done: new Promise<void>(done => { resolve = done; })};
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, {once: true});
        run.flights.set(task.id, flight);
        void Promise.resolve().then(() => {
            signal.throwIfAborted();
            return this.complete({messages: structuredClone(task.messages),
                tools: structuredClone(node.tools.map(name => name === 'ask_user' && node.requireChoices ? askUserTool(true) : tools[name])), signal,
                ...(node.jsonObject === undefined ? {} : {jsonObject: node.jsonObject}),
                ...(node.modelOptions ? {modelOptions: node.modelOptions} : {}),
                ...(node.diagnosticContext ? {diagnosticContext: node.diagnosticContext} : {})});
        }).then(completion => { if (!signal.aborted) flight.result = {completion}; },
            error => { if (!signal.aborted) flight.result = {error}; }).finally(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        });
    }
}
