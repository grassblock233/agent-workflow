import { terminal, frames, slots, memoryConfig, pauseReasons, type Frame, type Graph, type Slot } from '@weave/workflow';
import { emptyPool } from './memory/pool';
import { usage } from '@weave/log';
import { getWorkspace, type Job } from './runtime';
import type { CapabilityInstanceState, Operation, PublicFrame, PublicSlot, Summary, Snapshot, Trace } from '@weave/contracts';
function portLabels(ports: unknown): Record<string, string> | undefined {
  if (!Array.isArray(ports) || !ports.length) return undefined;
  return Object.fromEntries(ports.map(({ id, label }) => [id, label]));
}

function graphLabels(
  compiled: Graph,
  definition?: Graph,
  workflows?: ReadonlyMap<string, Graph>,
  frame?: Frame,
  children?: Map<string, Graph>,
) {
  const sourceNodes = new Map(definition?.nodes.map((node) => [node.id, node]));
  const labels: NonNullable<PublicFrame['portLabels']> = {};
  for (const node of compiled.nodes) {
    let nested: PublicFrame['portLabels'];
    const source = sourceNodes.get(node.id);
    let inputs: Record<string, string> | undefined;
    let outputs: Record<string, string> | undefined;
    if (source && node.type === source.type) {
      inputs = portLabels(source.config.inputs);
      outputs = node.type === 'wait' ? inputs : portLabels(source.config.outputs);
    } else if (node.type === 'subgraph') {
      const child = source?.type === 'module' && source.config.kind === 'composite'
        ? source.config.graph as Graph
        : source?.type === 'call' ? workflows?.get(String(source.config.workflowId)) : undefined;
      if (child) {
        children?.set(node.id, child);
        if (!frame?.slots[node.id]?.child && node.config.graph) {
          nested = graphLabels(node.config.graph as Graph, child, workflows);
        }
        inputs = portLabels(child.nodes.find((item) => item.type === 'start')?.config.outputs);
        outputs = portLabels(child.nodes.find((item) => item.type === 'end')?.config.inputs);
      }
    }
    if (inputs || outputs || nested)
      labels[node.id] = { ...(inputs && { inputs }), ...(outputs && { outputs }), ...(nested && { child: nested }) };
  }
  return Object.keys(labels).length ? labels : undefined;
}

export function graph(f: Frame, definition?: Graph, workflows?: ReadonlyMap<string, Graph>): PublicFrame {
  const children = new Map<string, Graph>();
  const labels = graphLabels(f.graph, definition, workflows, f, children);
  const project = (s: Slot): PublicSlot => ({
    node: s.node,
    id: s.id,
    status: s.status,
    round: s.round,
    feedbackUsed: s.feedbackUsed,
    ...(s.recheck && { recheck:s.recheck }),
    ...(s.reviewResume || s.state.originalDecision ? {
      originalDecision: (s.state.originalDecision ?? s.state.originalOutput ?? s.output) as PublicSlot['output'],
    } : {}),
    reason: s.reason,
    input: s.input,
    output: s.output,
    version: s.version,
    child: s.child ? graph(s.child, children.get(s.node), workflows) : undefined,
    past: s.past?.map((past) => graph(past, children.get(s.node), workflows)),
  });
  return {
    id: f.id,
    status: f.status,
    graph: f.graph,
    ...(labels ? { portLabels: labels } : {}),
    slots: slots(f).map(project),
    history: f.history.map(project),
    ...(f.feedbackCounts ? { feedbackCounts: { ...f.feedbackCounts } } : {}),
    reason: f.reason,
    ...(f.policy ? { policy: structuredClone(f.policy) } : {}),
    ...(f.edits?.length ? { edits: structuredClone(f.edits) } : {}),
  };
}
export function summary(j: Job): Summary {
  return {
    id: j.run.id,
    version: j.version,
    lastEventSeq: j.seq,
    status: j.run.status,
    title: j.title,
    workspaceId: j.workspaceId,
    workflowId: j.workflowId,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
    pending: Object.values(j.interactions).filter((i) => i.status === 'Pending').length,
    ...(j.run.failures?.length ? { failures: j.run.failures, attempts: j.run.attempts } : {}),
    ...(['paused', 'pausing'].includes(j.run.status) ? {
      manualHold: !!j.run.manualHold,
      pauseCodes: [...new Set(pauseReasons(j.run)
        .map((reason) => reason.split(' ')[0]))],
    } : {}),
  };
}
export function canReconcile(j: Job, o: Operation) {
  if (o.status !== 'unknown') return false;
  if (terminal(j.run.status)) return true;
  if (j.run.status === 'paused' && j.run.reason === 'BACKGROUND_EXIT_UNKNOWN' &&
      o.kind === 'shell' && o.intent.background) return true;
  const source = o.source ?? o.intent.source;
  return (
    !!source &&
    [...frames(j.run.root)].some((f) =>
      slots(f).some((s) =>
        s.past?.some((p) => [...frames(p)].some((old) => slots(old).some((child) => child.id === source))),
      ),
    )
  );
}
function deliveries(j:Job) {
  if(j.run.status!=='completed')return [];
  return (j.boards??[]).flatMap(b=>{
    const d=b.delivery;
    if(!d||!b.base||d.runId!==j.run.id||d.frameId!==b.frame||d.ownerNodeId!==b.owner||
       !d.review.passed||d.review.candidate!==d.sha||d.sha!==b.candidate?.sha||
       d.generation!==b.candidate.generation||d.review.integration!==b.candidate.integration)return [];
    return [{base:b.base,value:d}];
  });
}
export function reviewedDelivery(j: Job,deliveryId?:string) {
  const bound=deliveries(j);
  if(deliveryId!==undefined)return bound.find(row=>row.value.deliveryId===deliveryId);
  return bound.length===1?bound[0]:undefined;
}
// 一个编排槽内，其他成员仍在运行时，已挂起的成员也可以单独接受审批。
export function memberShellWaits(j: Job, slot: Slot): string[] {
  if (slot.status !== 'running' && slot.status !== 'pending') return [];
  const ids: string[] = [];
  for (const board of j.boards ?? []) {
    if (board.slot !== slot.id) continue;
    for (const team of board.teams) {
      if (team.status !== 'active') continue;
      for (const assignment of team.assignments) {
        if (assignment.ended !== undefined) continue;
        for (const id of assignment.waits ?? []) {
          const item = j.interactions[id];
          if (item?.source === slot.id && item.kind === 'shell_approval' && item.status === 'Pending')
            ids.push(id);
        }
      }
    }
  }
  return ids;
}

export function snapshot(j: Job): Snapshot {
  const status = j.run.status;
  const definition = j.catalog.workflows.find((resource) => resource.id === j.workflowId)?.value.graph;
  const workflows = new Map((j.catalog.projectWorkflows ?? j.catalog.workflows)
    .map((resource) => [resource.id, resource.value.graph]));
  const enabled = new Set(
    [...frames(j.run.root)]
      .filter((f) => f.status === 'running')
      .flatMap((f) =>
        slots(f)
          .filter((s) => !f.draining || f.draining.includes(s.node))
          .flatMap((s) => s.status === 'waiting' ? s.waits ?? [] : memberShellWaits(j, s)),
      ),
  );
  const invocations = j.frozenUsage
    ? []
    : Object.values(j.agents).flatMap((agent) => agent.invocations);
  const requests = invocations.flatMap((invocation) => invocation.requests);
  const context = invocations
    .flatMap((invocation) => invocation.requests.filter((step) => step.estimate))
    .reduce<(typeof requests)[number] | undefined>(
      (latest, step) => !latest || step.startedAt >= latest.startedAt ? step : latest,
      undefined,
    )?.estimate;
  const computedCapabilityState = j.frozenCapabilityState
    ? undefined
    : Object.values(j.agents)
    .map((agent) => {
      const state = agent.capabilities as
        | {
            skills?: {
              bound?: {
                source: string;
                id: string;
                mode: string;
                skillKey: string;
                digest: string;
              }[];
              loaded?: string[];
            };
            mcp?: {
              serverId: string;
              connectionId: string;
              tools?: { rawName: string; publicName: string; loading: string; loaded: boolean }[];
            }[];
          }
        | undefined;
      if (!state?.skills?.bound?.length && !state?.mcp?.length) return undefined;
      const instance: CapabilityInstanceState = {
        instanceId: agent.id,
        slotId: agent.scope,
        role: agent.definition.name,
        skills: (state.skills?.bound ?? []).map((skill) => ({
          source: skill.source,
          id: skill.id,
          mode: skill.mode,
          loaded: state.skills?.loaded?.includes(skill.skillKey) ?? false,
          digest: skill.digest,
        })),
        mcp: (state.mcp ?? []).map((entry) => ({
          serverId: entry.serverId,
          connectionId: entry.connectionId,
          tools: (entry.tools ?? []).map((tool) => ({
            rawName: tool.rawName,
            publicName: tool.publicName,
            loading: tool.loading,
            loaded: tool.loaded,
          })),
        })),
      };
      return instance;
    })
    .filter((entry): entry is CapabilityInstanceState => entry !== undefined);
  const capabilityState = j.frozenCapabilityState ?? computedCapabilityState ?? [];
  return {
    ...summary(j),
    ...(j.boards?.length ? {
      boards: j.boards.map(({frame,owner,instance,plans,teams,leases,reviews})=>({
        frame,owner,instance,plans,reviews,
        teams: teams.map(({id,generation,version,status,wakes,coordinated,invocations,members,tasks,messages,assignments,notices,claims})=>({
          id,generation,version,status,wakes,tasks,
          ...(coordinated !== undefined ? { coordinated } : {}),
          ...(invocations?.length ? { invocations: [...invocations] } : {}),
          ...(notices?.length ? { notices: notices.map((notice) => ({ ...notice, candidates: notice.candidates ? [...notice.candidates] : undefined })) } : {}),
          ...(claims?.length ? { claims: claims.map(({ task, member, invocation, at }) => ({ task, member, ...(invocation ? { invocation } : {}), at })) } : {}),
          members,
          messages:messages.map(({key,...message})=>message),
          assignments:assignments.map(({id,member,task,invocation,started,ended,text,blocked,released,sha,unchanged})=>({
            id,member,task,invocation,started,ended,text,blocked,released,sha,unchanged,
          })),
        })),
        trees:leases.map(({id,generation,writer,reason,tree,team})=>({
          id,generation,writer,reason,version:tree.version,branch:tree.branch,path:tree.path,
          head:tree.head,removed:tree.removed,...(team ? { team } : {}),
        })),
      })),
    } : {}),
    usage: j.frozenUsage ?? { ...usage(requests.map((step) => ({ usage: step.reply?.usage }))), context },
    ...(capabilityState.length ? { capabilityState } : {}),
    deliveries:deliveries(j).map(row=>row.value),
    cleanup: j.cleanup,
    discussion: j.trace.filter((t) => t.type.startsWith('discussion.') || t.type === 'review.result'),
    workflow: j.workflow,
    workspace: getWorkspace(j),
    graph: graph(j.run.root, definition, workflows),
    interactions: Object.values(j.interactions).filter((i) => i.status !== 'Pending' || enabled.has(i.id)),
    operations: Object.values(j.operations).map((o) => ({ ...o, canReconcile: canReconcile(j, o) })),
    actions: terminal(status) || status === 'cancelling' ? [] : [
      ...(!j.run.manualHold ? ['pause'] : []),
      ...(status === 'paused' && !j.run.failures?.some(x => x.status === 'pending') && !(j.run.reason === 'BACKGROUND_EXIT_UNKNOWN' &&
        Object.values(j.operations).some((o) => o.kind === 'shell' && o.intent.background && o.status === 'unknown'))
        ? ['resume'] : []),
      'cancel',
    ],
    output: j.run.root.output,
    reason: j.run.reason,
    memoryPools: memorySnapshots(j),
    ...(j.archiveError
      ? { archive: { state: 'pending' as const, error: j.archiveError } }
      : j.privateReleased
        ? { archive: { state: 'done' as const } }
        : {}),
  };
}
function memorySnapshots(j: Job): NonNullable<Snapshot['memoryPools']> {
  const visited = new Set<string>();
  const result: NonNullable<Snapshot['memoryPools']> = [];
  function visit(frame: Frame) {
    if (visited.has(frame.id)) return;
    visited.add(frame.id);
    for (const node of frame.graph.nodes) {
      if (node.type !== 'memory') continue;
      const state = j.memoryPools?.[frame.id]?.[node.id] ?? emptyPool();
      result.push({
        frameId: frame.id,
        nodeId: node.id,
        ...memoryConfig(node.config),
        count: state.entries.length,
        chars: state.chars,
        entries: structuredClone(state.entries),
      });
    }
    for (const slot of [...slots(frame), ...frame.history]) {
      if (slot.child) visit(slot.child);
      for (const prior of slot.past ?? []) visit(prior);
    }
  }
  visit(j.run.root);
  return result;
}
function* historicalSlots(f: Frame): Generator<Slot> {
  for (const slot of [...slots(f), ...f.history]) {
    yield slot;
    if (slot.child) yield* historicalSlots(slot.child);
    for (const prior of slot.past ?? []) yield* historicalSlots(prior);
  }
}
// 编排器在同一帧跨轮复用。按槽内实际调用关联，不能把整个实例的历史归到最新一轮。
export function nodeTrace(job: Job, node?: string): Trace[] {
  const rows = trace(job);
  if (!node) return rows;
  const board = job.boards?.find(b => b.slot === node || b.plans.some(p => p.slot === node));
  if (!board) return rows.filter(row => row.nodeInvocationId === node);
  const slot = [...historicalSlots(job.run.root)].find(s => s.id === node);
  const calls = slot?.state.calls as Record<string, { id: string; invocation: string }> | undefined;
  const ids = new Set(Object.values(calls ?? {}).filter(c => c.id === board.instance).map(c => c.invocation));
  return rows.flatMap(row => {
    if (row.nodeInvocationId === node) return [row];
    if (row.nodeInvocationId !== board.scope) return [];
    if (row.type === 'team.git')
      return (row.detail as { slot: string }).slot === node ? [{ ...row, nodeInvocationId: node }] : [];
    const id = row.type === 'invocation' ? row.id : (row.detail as { invocationId?: string })?.invocationId;
    return id && ids.has(id) ? [{ ...row, nodeInvocationId: node }] : [];
  });
}

export function trace(j: Job) {
  if (j.frozenTrace) return structuredClone(j.frozenTrace);
  const rows: Trace[] = [...j.trace];
  for (const board of j.boards ?? []) {
    for (const { id, time, ...activity } of board.gitActivities ?? []) {
      rows.push({
        id, time, type: 'team.git', nodeInvocationId: board.scope,
        detail: { ...activity, instance: board.instance, agent: '编排器' },
      });
    }
  }
  for (const a of Object.values(j.agents)) {
    for (const i of a.invocations) {
      const requests = i.requests.map((s) => ({ usage: s.reply?.usage }));
      rows.push({
        id: i.id,
        nodeInvocationId: a.scope,
        type: 'invocation',
        time: i.requests[0]?.startedAt ?? j.createdAt,
        detail: {
          agent: a.definition.name,
          instance: a.id,
          systemPrompt: a.definition.systemPrompt,
          task: i.input,
          status: i.status,
          output: i.output,
          reason: i.reason,
          steps: i.steps,
          usage: usage(requests),
          completion: i.completion,
          injections: a.injections,
        },
      });
      for (const s of i.requests) {
        const { batch, ...request } = s;
        // Provider summaries are available through the local node trace only.
        if (request.reply?.blocks) {
          request.reply = {
            ...request.reply,
            blocks: request.reply.blocks.filter(block => block.type !== 'reasoning-summary'),
          };
        }
        rows.push({
          id: s.requestId,
          nodeInvocationId: a.scope,
          type: s.kind,
          time: s.startedAt,
          detail: {
            ...request,
            agent: a.definition.name,
            invocationId: i.id,
            instance: a.id,
            model: a.model.id,
            tools: batch?.entries.map((e) => ({
              id: e.call.id,
              evidenceRef: e.key,
              name: e.call.name,
              arguments: e.call.arguments,
              status: e.result?.status,
              result: e.result,
              modelContent: e.modelContent,
            })),
          },
        });
      }
    }
  }
  for (const s of historicalSlots(j.run.root))
    if (s.state.batch)
      rows.push({
        id: s.id,
        nodeInvocationId: s.id,
        type: 'tool',
        time: j.updatedAt,
        detail: s.state.batch,
      });
  return rows.sort((a, b) => a.time.localeCompare(b.time));
}
