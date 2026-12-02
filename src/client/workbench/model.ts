import type {AnalysisConversation, AnswerDraft, ChoiceQuestion, ChoiceAnswer} from '../../shared/conversation';
export type HistoryGroup = {workspaceId:string;path:string;runs:{id:string;text:string}[]};

export type Kind = 'analysis' | 'execution';
export type SpecRef = {specId: string; version: number};
export type Workspace = {workspaceId: string; gitReady: boolean; path: string; unavailable?:boolean};
export type Review = {reviewedCommit: string; verdict: string; items?: unknown[]; issues?: string[]; evidence?: unknown[]; noTestsReason?: string};
export type Run = {
    runId: string; workspaceId: string; kind: Kind; phase: string; round: number; revision: number; graphVersion: string;
    status: 'running' | 'waiting' | 'completed' | 'cancelled' | 'interrupted' | 'failed';
    conversation?: AnalysisConversation;
    specRef?: SpecRef; mergedCommit?: string; review?: Review; error?: string;
    handoff?: {status: 'started' | 'failed'; runId?: string; error?: string};
};
export type Question = {
    items?: ChoiceQuestion[]; draft?: AnswerDraft;
    id: string; runId: string; kind: 'business' | 'tool_approval'; question: string;
    agentId?: string; taskId?: string; callId?: string; command?: string; cwd?: string;
    reason?: string; url?: string; path?: string; requestedScope?: string;
};
export type GraphNode = {id: string; kind: string; agentId?: string; state?: string};
export type Link = {from: string; to: string; outcome?: string};
export type Agent = {id: string; role: string; task: string; prompt: string};
export type Diagram = {nodes: GraphNode[]; edges: Link[]; agents: Agent[]; maxRoundsPerTopic: number};
export type Instance = {id: string; agentId: string; role: string; task: string};
export type RunGraph = Diagram & {revision: number; graphVersion: string; instances: Instance[]};
export type Snapshot = {run: Run; graph: RunGraph; questions: Question[]};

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
async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`/api${path}`, body === undefined ? {signal} : {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body), signal,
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
    history: (signal?:AbortSignal)=>request<HistoryGroup[]>('/analysis-sessions',undefined,signal),
    workspace: (id:string)=>request<Workspace>(`/workspaces/${seg(id)}`),
    resume: (id:string)=>request<void>(`${runPath(id)}/resume`,{}),
    draft: (q:Question,draft:AnswerDraft)=>request<void>(`${runPath(q.runId)}/questions/${seg(q.id)}/draft`,draft),
    workspaceDirectories: (path: string, signal: AbortSignal) => request<DirectoryListing>(`/workspaces/directories?path=${seg(path)}`, undefined, signal),
    bindWorkspace: (path: string, signal: AbortSignal) => request<Workspace>('/workspaces', {path}, signal),
    importSpec: (ws: string, markdown: string) => request<{specRef: SpecRef}>(`/workspaces/${seg(ws)}/specs`, {markdown}),
    start: (workspaceId: string, kind: Kind, input: {text: string; autoExecute: boolean} | {specRef: SpecRef}, graphVersion?: string) =>
        request<{runId: string}>('/runs', {workspaceId, kind, input, graphVersion: graphVersion || undefined}),
    run: (id: string, signal?: AbortSignal) => request<Run>(runPath(id), undefined, signal),
    graph: (id: string, signal?: AbortSignal) => request<RunGraph>(`${runPath(id)}/graph`, undefined, signal),
    questions: (id: string, signal?: AbortSignal) => request<Question[]>(`${runPath(id)}/questions`, undefined, signal),
    answer: (q: Question, answer: string | ChoiceAnswer[] | {allow: boolean}) => request<void>(`${runPath(q.runId)}/questions/${seg(q.id)}/answer`, {answer}),
    cancel: (id: string) => request<void>(`${runPath(id)}/cancel`, {}),
    handoff: (id: string) => request<NonNullable<Run['handoff']>>(`${runPath(id)}/handoff`, {}),
    save: (id: string, revision: number, diagram: Diagram) => request<{graphVersion: string}>('/graph-versions', {
        ...diagram, sourceRunId: id, sourceRevision: revision,
    }),
};

export type Reviews = Record<number, Review>;
export const roundKey = (round: number, id: string) => `${round}:${id}`;
export function invocationRound(runId: string, instanceId: string) {
    if (!instanceId.startsWith(`${runId}/`)) return undefined;
    const match = /^exec\/(\d+)\//.exec(instanceId.slice(runId.length + 1));
    return match ? Number(match[1]) : undefined;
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
export function repairRounds(run: Run, graph: RunGraph, reviews: Reviews) {
    const rounds = new Set(graph.instances.filter(i => i.agentId === 'planner').map(i => invocationRound(run.runId, i.id)));
    return Object.entries(reviews).flatMap(([key, review]) => {
        const from = Number(key);
        return review.verdict === 'failed' && rounds.has(from + 1) ? [{from, to: from + 1, review}] : [];
    });
}
export function validateConnection(graph: Diagram, from: string, to: string) {
    const a = graph.nodes.find(n => n.id === from)?.kind, b = graph.nodes.find(n => n.id === to)?.kind;
    if (!(((a === 'planner' || a === 'executor') && b === 'executor') || (a === 'executor' && b === 'merge'))) return '只能连接编排器、执行任务及汇总节点，不能绕过审查。';
    if (graph.edges.some(e => e.from === from && e.to === to)) return '该连线已存在。';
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
export const specPath = (ref: SpecRef) => `.weave/specs/${ref.specId}/${ref.version}.md`;
