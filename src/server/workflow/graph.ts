import {choiceLimits} from '../../shared/conversation.ts';
import {record, type ModelOptions, type ToolDescription} from './model.ts';

export type Json = null | boolean | number | string | Json[] | {[key: string]: Json};
export type Outcome = {outcome: string; [key: string]: Json};
export type ToolName = keyof typeof tools;
export type InputCheck = (input: Json) => boolean;
type MapInput = (result: Outcome) => Json;
export type Target = {to: string; input: MapInput};
export type Route =
    | {kind: 'end'}
    | {kind: 'next'; target: Target}
    | {kind: 'arrive'}
    | {kind: 'fork'; branches: readonly Target[]; join: Join}
    | {kind: 'dispatch'; select: (result: Outcome) => readonly {id: string; input: Json}[]; join: Join};
type Join = {to: string; input: (results: readonly Outcome[]) => Json};
type NodeContract = {accept: InputCheck; routes: Readonly<Record<string, Route>>};
export type AgentContract = NodeContract & {read: (reply: string) => Outcome};
export type AgentNode = AgentContract & {kind: 'agent'; prompt: string; tools: readonly ToolName[]; requireChoices?: boolean; jsonObject?: boolean; modelOptions?: ModelOptions; diagnosticContext?: Record<string, unknown>};
export type Question = {question: string; items?: import('../../shared/conversation.ts').ChoiceQuestion[]};
export type Node = AgentNode | (NodeContract & (
    {kind: 'control'; run: (input: Json) => Outcome}
    | {kind: 'wait'; question: (input: Json) => Question; read: (input: Json, answer: Json) => Outcome}
));
export type Graph = {
    version: string;
    entry: string;
    nodes: Readonly<Record<string, Node>>;
    dynamic?: Readonly<Record<string, AgentContract>>;
};

const schema = (properties: object, required: string[]) => ({type: 'object', properties, required, additionalProperties: false});
const text = {type: 'string'};
const choiceText = {type: 'string', minLength: 1};
export function askUserTool(requireChoices = false) {
    return {type: 'function' as const, function: {
        name: 'ask_user',
        description: requireChoices
            ? 'Ask a batch of independent choice questions in one card and wait for the complete answers.'
            : 'Ask one free-text question, or a batch of choice questions, and wait for the answer.',
        parameters: schema({
            question: {...choiceText, description: requireChoices ? 'Short title for the whole question batch.' : 'The free-text question, or the title when items are provided.'},
            items: {type: 'array', minItems: choiceLimits.minItems, maxItems: choiceLimits.maxItems,
                description: 'Actual questions in display and answer order. The UI provides a custom answer for every question.',
                items: schema({question: choiceText,
                    options: {type: 'array', minItems: choiceLimits.minOptions, maxItems: choiceLimits.maxOptions, uniqueItems: true, items: choiceText}}, ['question', 'options'])}
        }, requireChoices ? ['question', 'items'] : ['question'])
    }} satisfies ToolDescription;
}
const external = (name: string, description: string, keys: string[]) => ({type: 'function' as const,
    function: {name, description, parameters: schema(Object.fromEntries(keys.map(key => [key, text])), keys)}});
export const tools = {
    fetch_dependency: external('fetch_dependency', 'Download an approved HTTPS dependency to a new relative file, after user approval.', ['url', 'path', 'reason']),
    read_file: external('read_file', 'Read a UTF-8 file relative to the assigned worktree.', ['path']),
    list_files: external('list_files', 'List entries in a relative directory (use . for root).', ['path']),
    write_file: external('write_file', 'Write a UTF-8 file in the assigned worktree.', ['path', 'content']),
    shell: external('shell', 'Request one native shell command. A human must approve each call.', ['command', 'reason']),
    ask_user: askUserTool(),
    manage_agent: {
        type: 'function', function: {name: 'manage_agent', description: 'Register an agent or delete one you registered in this run. Registration does not schedule execution.',
            parameters: {oneOf: [
                schema({action: {const: 'create'}, template: text, prompt: text,
                    tools: {type: 'array', items: {enum: ['ask_user', 'manage_agent', 'list_files', 'read_file', 'write_file', 'shell', 'fetch_dependency']}}, scope: {enum: ['execution', 'artifact']}},
                ['action', 'template', 'prompt', 'tools', 'scope']),
                schema({action: {const: 'delete'}, id: text}, ['action', 'id']),
            ]}},
    },
} satisfies Record<string, ToolDescription>;

export function nonblank(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim();
}

export function lookup<T>(index: Readonly<Record<string, T>>, key: string): T | undefined {
    return Object.hasOwn(index, key) ? index[key] : undefined;
}

export function toolList(list: unknown): list is ToolName[] {
    return Array.isArray(list) && list.every(name => typeof name === 'string' && Object.hasOwn(tools, name))
        && new Set(list).size === list.length;
}

export function json<T extends Json>(value: T): T {
    // Reject lossy serialization (including undefined, Date, NaN and cyclic values).
    function check(v: unknown, ancestors: Set<object>) {
        if (v === null || typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) return;
        if (typeof v !== 'object' || v === null || ancestors.has(v)) throw new Error('预期 JSON 值');
        ancestors.add(v);
        if (Array.isArray(v)) {
            for (const item of v) check(item, ancestors);
        } else {
            const proto = Object.getPrototypeOf(v);
            if (proto !== Object.prototype && proto !== null) throw new Error('预期 JSON 对象');
            for (const item of Object.values(v)) check(item, ancestors);
        }
        ancestors.delete(v);
    }
    check(value, new Set());
    return structuredClone(value);
}

export function asOutcome(value: Outcome): Outcome {
    if (!record(value) || !nonblank(value.outcome)) throw new Error('节点结果缺少 outcome');
    return json(value);
}

export function snapshotGraph(graph: Graph): Graph {
    if (!nonblank(graph.version) || !lookup(graph.nodes, graph.entry)) throw new Error('缺少图版本或入口节点');
    const contract = (node: NodeContract) => {
        if (typeof node.accept !== 'function' || !Object.keys(node.routes).length) throw new Error('节点缺少输入契约或路由');
        const target = <T extends {to: string; input: ((result: Outcome) => Json) | Join['input']}>(t: T): T => {
            if (!lookup(graph.nodes, t.to) || typeof t.input !== 'function') throw new Error(`无效连线目标：${t.to}`);
            return {...t};
        };
        const routes = Object.fromEntries(Object.entries(node.routes).map(([outcome, route]) => {
            if (!nonblank(outcome)) throw new Error('outcome 不可为空');
            switch (route.kind) {
                case 'end': case 'arrive': return [outcome, {...route}];
                case 'next': return [outcome, {...route, target: target(route.target)}];
                case 'fork':
                    if (!route.branches.length) throw new Error('并行路由至少需要一个分支');
                    return [outcome, {...route, branches: route.branches.map(target), join: target(route.join)}];
                case 'dispatch':
                    if (typeof route.select !== 'function') throw new Error('派发路由缺少选择器');
                    return [outcome, {...route, join: target(route.join)}];
                default: throw new Error('未知路由');
            }
        }));
        return {...node, routes};
    };
    const nodes = Object.fromEntries(Object.entries(graph.nodes).map(([id, node]) => {
        if (!nonblank(id) || id.startsWith('@')) throw new Error(`无效静态节点 ID：${id}`);
        if (node.kind !== 'agent' && node.kind !== 'control' && node.kind !== 'wait') throw new Error(`未知节点类型：${id}`);
        if (node.kind === 'agent' && (!nonblank(node.prompt) || !toolList(node.tools) || typeof node.read !== 'function')) {
            throw new Error(`无效 Agent：${id}`);
        }
        if (node.kind === 'control' && typeof node.run !== 'function'
            || node.kind === 'wait' && (typeof node.question !== 'function' || typeof node.read !== 'function')) {
            throw new Error(`无效控制节点：${id}`);
        }
        return [id, node.kind === 'agent' ? {...contract(node), tools: [...node.tools]} : contract(node)];
    })) as Record<string, Node>;
    const dynamic = Object.fromEntries(Object.entries(graph.dynamic ?? {}).map(([id, template]) => {
        if (!nonblank(id) || typeof template.read !== 'function') throw new Error(`无效动态模板：${id}`);
        return [id, contract(template)];
    })) as Record<string, AgentContract>;
    return {version: graph.version, entry: graph.entry, nodes, dynamic};
}
