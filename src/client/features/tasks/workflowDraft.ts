import {invocationRound, type Diagram, type Positions, type Snapshot, type SpecRef, type Workflow} from './model';

export type Draft = {diagram: Diagram; positions: Positions; specRef: SpecRef; version?: Workflow; dirty: boolean};

export function fromVersion(version: Workflow, specRef: SpecRef): Draft {
    return {diagram: version.diagram, positions: version.positions, specRef, version, dirty: false};
}

export function copyRuntimeGraph({run, graph}: Snapshot, specRef: SpecRef): Draft {
    const later = new Set(graph.instances.filter(instance => (invocationRound(run.runId, instance.id) ?? 0) > 1)
        .map(instance => instance.agentId));
    for (const [round, ids] of Object.entries(graph.rounds ?? {})) {
        if (Number(round) > 1) for (const id of ids) later.add(id);
    }
    for (const id of graph.rounds?.[1] ?? []) later.delete(id);
    const nodes = graph.nodes.filter(node => node.kind !== 'executor' || !later.has(node.id))
        .map(({id, kind, agentId, label, detail}) => ({id, kind, agentId, label, detail}));
    const ids = new Set(nodes.map(node => node.id));
    const agentIds = new Set(nodes.map(node => node.agentId ?? node.id));
    const diagram = {nodes, edges: graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)),
        agents: graph.agents.filter(agent => agentIds.has(agent.id)), maxRoundsPerTopic: graph.maxRoundsPerTopic};
    const positions = Object.fromEntries(Object.entries(graph.positions ?? {}).filter(([id]) => ids.has(id)));
    return {diagram, positions, specRef, dirty: false};
}

export function addExecutor(diagram: Diagram, id: string): Diagram {
    return {...diagram,
        nodes: [...diagram.nodes, {id, kind: 'executor', agentId: id}],
        agents: [...diagram.agents, {id, role: '新执行 Agent', task: '填写任务与预期产出', prompt: '根据正式规格完成分配的任务。'}]};
}

export function validateDraft(diagram: Diagram) {
    const invalid = diagram.agents.find(agent => !agent.role.trim() || !agent.task.trim() || !agent.prompt.trim());
    if (invalid) throw new Error('请填写 ' + (invalid.role.trim() || invalid.id) + ' 的显示名、任务说明和提示词。');
    if (!diagram.nodes.some(node => node.kind === 'executor')) throw new Error('至少保留一个执行节点。');
}
