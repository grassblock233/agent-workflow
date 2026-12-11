import type {AnalysisConversation, AnswerDraft, ChoiceQuestion, ChoiceAnswer} from '../../../shared/conversation';
import {executionLink, executionRoutes} from '../../../shared/execution-routes';
import type {MergeResults, ReviewResults, TaskResults} from '../../../shared/execution-results';
export type TaskRow = {runId: string; kind: Kind; workspaceId: string; workspacePath: string; title: string; phase: string; status: Run['status']; done: boolean};

export type Kind = 'analysis' | 'execution';
export type SpecRef = {specId: string; version: number};
export type Workspace = {workspaceId: string; gitReady: boolean; path: string; unavailable?:boolean};
export type Review = {reviewedCommit: string; verdict: string; items?: unknown[]; issues?: string[]; suggestions?: string[]; evidence?: unknown[]; noTestsReason?: string};
export type Run = {
    runId: string; workspaceId: string; kind: Kind; phase: string; round: number; revision: number; graphVersion: string;
    status: 'running' | 'waiting' | 'completed' | 'cancelled' | 'interrupted' | 'failed';
    conversation?: AnalysisConversation;
    canResume?: boolean;
    resumeRequiresConfirmation?: boolean;
    specRef?: SpecRef; mergedCommit?: string; review?: Review; error?: string;
    handoff?: {status: 'started' | 'failed'; runId?: string; error?: string};
};
export type Question = {
    items?: ChoiceQuestion[]; draft?: AnswerDraft; purpose?: 'analysis-revision';
    id: string; runId: string; kind: 'business' | 'tool_approval'; question: string;
    agentId?: string; taskId?: string; callId?: string; command?: string; cwd?: string;
    reason?: string; url?: string; path?: string; requestedScope?: string;
};
export const isExecutionBaselineQuestion = (q: Question) =>
    q.kind === 'business' && q.id === `${q.runId}/git-baseline/empty-commit`;
export type GraphNode = {id: string; kind: string; agentId?: string; state?: string; label?: string; detail?: string};
export type Link = {from: string; to: string; outcome?: string};
export type Agent = {id: string; role: string; task: string; prompt: string};
export type Diagram = {nodes: GraphNode[]; edges: Link[]; agents: Agent[]; maxRoundsPerTopic: number};
export type Instance = {id: string; agentId: string; role: string; task: string; path?: string};
export type Positions = Record<string, {x: number; y: number}>;
export type Workflow = {graphVersion: string; revision: string; diagram: Diagram; paths: Record<string, string>; positions: Positions; checks?: string[]};
export type RunGraph = Diagram & {revision: number; graphVersion: string; instances: Instance[]; positions?: Positions; rounds?: Record<number, string[]>; taskResults?: TaskResults; mergeResults?: MergeResults; reviewResults?: ReviewResults};
export type Snapshot = {run: Run; graph: RunGraph; questions: Question[]};

export function updateSnapshot(previous: Snapshot | undefined, next: Snapshot) {
    return previous?.run.runId === next.run.runId && previous.run.revision === next.run.revision
        && previous.graph.instances.map(i => i.id).join('|') === next.graph.instances.map(i => i.id).join('|')
        && previous.questions.map(q => q.id).join('|') === next.questions.map(q => q.id).join('|')
        && JSON.stringify(previous.graph.taskResults) === JSON.stringify(next.graph.taskResults)
        && JSON.stringify(previous.graph.mergeResults) === JSON.stringify(next.graph.mergeResults)
        && JSON.stringify(previous.graph.reviewResults) === JSON.stringify(next.graph.reviewResults)
        ? previous : next;
}

export const active = (run: Run) => run.status === 'running' || run.status === 'waiting';
export const delivered = (run: Run) => run.status === 'completed' && run.phase === 'delivered';
export const phases: Record<string, string> = {
    clarifying: '需求澄清', discussing: '议题讨论', reviewing: '规格审查', published: '规格已发布',
    planning: '任务编排', executing: '任务执行', merging: '合并变更', merged_pending_review: '已合入，待验收',
    repairing: '返工编排', delivered: '交付验收',
};
export const statuses: Record<Run['status'], string> = {
    running: '运行中', waiting: '等待处理', completed: '已结束', cancelled: '已取消', interrupted: '已中断', failed: '失败',
};
export const nodeNames: Record<string, string> = {
    spec: '正式规格', planner: '任务编排器', executor: '执行 Agent', merge: '代码汇总', review: '独立审查', deliver: '交付',
    host: '需求主持人', review_host: '规格审查主持人', participant: '讨论成员', review_participant: '审查成员', publish: '规格发布',
};

export class ApiError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}
async function request<T>(path: string, body?: unknown, signal?: AbortSignal, method = 'POST'): Promise<T> {
    const res = await fetch(`/api${path}`, body === undefined ? {signal} : {
        method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body), signal,
    });
    if (!res.ok) {
        const problem = await res.json().catch(() => null);
        throw new ApiError(res.status, problem?.error ?? `请求失败（${res.status}）`);
    }
    return res.status === 204 ? undefined as T : res.json();
}
const seg = encodeURIComponent;
const runPath = (id: string) => `/runs/${seg(id)}`;
export type DirectoryListing = {path: string; parentPath: string | null; directories: {name: string; path: string}[]};
export const api = {
    logs: (id: string, after: number, signal?: AbortSignal) => request<import('./reportData').LogPage>(`${runPath(id)}/logs?after=${after}`, undefined, signal),
    tasks: (signal?: AbortSignal) => request<TaskRow[]>('/tasks', undefined, signal),
    deleteTask: (id: string) => request<void>(`/tasks/${seg(id)}`, {}, undefined, 'DELETE'),
    workspace: (id:string)=>request<Workspace>(`/workspaces/${seg(id)}`),
    resume: (id:string)=>request<void>(`${runPath(id)}/resume`,{}),
    workspaceDirectories: (path: string, signal: AbortSignal) => request<DirectoryListing>(`/workspaces/directories?path=${seg(path)}`, undefined, signal),
    bindWorkspace: (path: string, signal: AbortSignal) => request<Workspace>('/workspaces', {path}, signal),
    importSpec: (ws: string, markdown: string) => request<{specRef: SpecRef}>(`/workspaces/${seg(ws)}/specs`, {markdown}),
    start: (workspaceId: string, kind: Kind, input: {text: string; autoExecute: boolean} | {specRef: SpecRef}, graphVersion?: string, graphRevision?: string) =>
        request<{runId: string}>('/runs', {workspaceId, kind, input, graphVersion: graphVersion || undefined, graphRevision}),
    run: (id: string, signal?: AbortSignal) => request<Run>(runPath(id), undefined, signal),
    graph: (id: string, signal?: AbortSignal) => request<RunGraph>(`${runPath(id)}/graph`, undefined, signal),
    questions: (id: string, signal?: AbortSignal) => request<Question[]>(`${runPath(id)}/questions`, undefined, signal),
    saveAnswerDraft: (q: Question, draft: AnswerDraft) => request<void>(`${runPath(q.runId)}/questions/${seg(q.id)}/draft`, draft),
    answer: (q: Question, answer: string | ChoiceAnswer[] | {allow: boolean}) => request<void>(`${runPath(q.runId)}/questions/${seg(q.id)}/answer`, {answer}),
    cancel: (id: string) => request<void>(`${runPath(id)}/cancel`, {}),
    handoff: (id: string, version?: {graphVersion: string; graphRevision: string}) =>
        request<NonNullable<Run['handoff']>>(`${runPath(id)}/handoff`, version ?? {}),
    generate: (ws: string, specRef: SpecRef) => request<Workflow>(`/workspaces/${seg(ws)}/workflows`, {specRef}),
    workflow: (ws: string, id: string, spec: SpecRef) => request<Omit<Workflow, 'graphVersion'>>(
        `/workspaces/${seg(ws)}/graph-versions/${seg(id)}?specId=${seg(spec.specId)}&specVersion=${spec.version}`),
    save: (source: {sourceRunId: string; sourceRevision: number} | {workspaceId: string; sourceVersion: string; sourceRevision: string}, diagram: Diagram, positions: Positions) =>
        request<Workflow>('/graph-versions', {...diagram, ...source, positions}),
};

export type Reviews = Record<number, Review>;
export function invocationRound(runId: string, instanceId: string) {
    if (!instanceId.startsWith(`${runId}/`)) return undefined;
    const match = /^exec\/(\d+)\//.exec(instanceId.slice(runId.length + 1));
    return match ? Number(match[1]) : undefined;
}

export function executionRoundTasks({run, graph}: Snapshot, round: number) {
    const ids = new Set(graph.rounds?.[round] ?? graph.instances
        .filter(instance => invocationRound(run.runId, instance.id) === round)
        .map(instance => instance.agentId));
    return graph.nodes.filter(node => node.kind === 'executor' && ids.has(node.id));
}

export function executionRows(tasks: GraphNode[], links: Link[]) {
    const ranks = new Map<string, number>();
    const remaining = new Set(tasks.map(task => task.id));
    while (remaining.size) {
        const ready = [...remaining].filter(id => !links.some(link => link.to === id && remaining.has(link.from)));
        if (!ready.length) {
            for (const id of remaining) ranks.set(id, 0);
            break;
        }
        for (const id of ready) {
            ranks.set(id, Math.max(0, ...links.filter(link => link.to === id && ranks.has(link.from)).map(link => ranks.get(link.from)! + 1)));
            remaining.delete(id);
        }
    }
    const rows: GraphNode[][] = [];
    for (const task of tasks) {
        const row = ranks.get(task.id) ?? 0;
        (rows[row] ??= []).push(task);
    }
    return rows;
}

export function collectReview(run: Run, graph: RunGraph, previous: Reviews): Reviews {
    const review = run.review;
    if (!review || run.kind !== 'execution') return previous;
    let round = run.round;
    if (run.phase !== 'merged_pending_review' && run.phase !== 'delivered') {
        // While a repair round runs, the service retains the preceding failure until the next merge.
        if (round <= 1 || review.verdict !== 'failed') return previous;
        --round;
    } else {
        const inspection = `${run.runId}/exec/${round}/inspection`;
        if (!graph.instances.some(i => i.agentId === 'review' && i.id === inspection)) return previous;
    }
    return previous[round] && JSON.stringify(previous[round]) === JSON.stringify(review) ? previous : {...previous, [round]: review};
}
export function validateConnection(graph: Diagram, from: string, to: string) {
    const a = graph.nodes.find(n => n.id === from)?.kind, b = graph.nodes.find(n => n.id === to)?.kind;
    const route = a && b && executionRoutes.some(link => link.from === from && link.to === to);
    if (!route && !(((a === 'planner' || a === 'executor') && b === 'executor') || (a === 'executor' && b === 'merge'))) return '只能添加执行依赖或既定流程连线，不能绕过审查。';
    if (graph.edges.some(e => e.from === from && e.to === to)) return '该连线已存在。';
    if (route) return '';
    const seen = new Set<string>(), queue = [to];
    while (queue.length) {
        const id = queue.pop()!;
        if (id === from) return '任务依赖不能成环。';
        if (seen.has(id)) continue;
        seen.add(id);
        queue.push(...graph.edges.filter(e => !e.outcome && e.from === id).map(e => e.to));
    }
    return '';
}

export function removeExecutor(graph: Diagram, id: string): Diagram {
    const executor = graph.nodes.find(node => node.id === id && node.kind === 'executor');
    if (!executor || !graph.nodes.some(node => node.kind === 'executor' && node.id !== id)) return graph;
    const remaining = {
        ...graph,
        nodes: graph.nodes.filter(node => node.id !== id),
        agents: graph.agents.filter(agent => agent.id !== executor.agentId),
        edges: graph.edges.filter(edge => edge.from !== id && edge.to !== id),
    };
    const incoming = graph.edges.filter(edge => edge.to === id && !edge.outcome);
    const outgoing = graph.edges.filter(edge => edge.from === id && !edge.outcome);
    for (const {from} of incoming) {
        for (const {to} of outgoing) {
            const link = executionLink(from, to);
            if (!('outcome' in link) && !validateConnection(remaining, from, to)) remaining.edges.push(link);
        }
    }
    return remaining;
}

export function visibleLinks(diagram: Diagram, tasks: GraphNode[]): Link[] {
    if (!tasks.length) return [];
    const taskIds = new Set(tasks.map(node => node.id));
    const dependencies = diagram.edges.filter(edge => taskIds.has(edge.from) && taskIds.has(edge.to));
    const withPredecessor = new Set(dependencies.map(edge => edge.to));
    const withSuccessor = new Set(dependencies.map(edge => edge.from));
    return [
        ...tasks.filter(task => !withPredecessor.has(task.id)).map(task => ({from: 'planner', to: task.id})),
        ...dependencies,
        ...tasks.filter(task => !withSuccessor.has(task.id)).map(task => ({from: task.id, to: 'merge'})),
        ...executionRoutes,
    ];
}

export function decodeMarkdown(bytes: ArrayBuffer) {
    const [a, b] = new Uint8Array(bytes);
    const encoding = a === 255 && b === 254 ? 'utf-16le' : a === 254 && b === 255 ? 'utf-16be' : 'utf-8';
    const text = new TextDecoder(encoding, {fatal: true}).decode(bytes);
    if (!text.trim() || text.includes('\0')) throw new Error('Markdown 为空或不是受支持的文本编码。');
    return text;
}
export const specPath = (ref: SpecRef) => `.weave/specs/${ref.specId}/${ref.version}.md`;
