import { ident, insist, list, obj, str, type Agent, type Diagram, type Kind, type NodeKind } from './types.ts';
import { executionRoutes, legacyPlannerShortcut } from '../../shared/execution-routes.ts';
import { presetPrompts, presetRoles } from './agent-prompts.ts';
const fixed = {
  analysis: ['host', 'review_host', 'publish'],
  execution: ['planner', 'merge', 'review', 'deliver']
} as const;
function hasPreset(id: string): id is keyof typeof presetRoles {
  return Object.hasOwn(presetRoles, id);
}

export function defaults(kind: Kind): Diagram {
  const ids = fixed[kind];
  return {
    nodes: ids.map(id => hasPreset(id) ? {
      id,
      kind: id,
      agentId: id
    } : {
      id,
      kind: id
    }),
    edges: kind === 'execution' ? executionRoutes.map(edge => ({...edge})) : [
      {from: 'host', to: 'review_host', outcome: 'draft_ready'},
      {from: 'review_host', to: 'publish', outcome: 'passed'},
      {from: 'review_host', to: 'host', outcome: 'changes_requested'}
    ],
    agents: ids.flatMap(id => hasPreset(id) ? [{
      id,
      role: presetRoles[id],
      prompt: presetPrompts[id],
      task: presetRoles[id]
    }] : []),
    maxRoundsPerTopic: 3
  };
}

export function agent(v: unknown): Agent {
  const x = obj(v);
  return {
    id: ident(x.id),
    role: str(x.role),
    prompt: str(x.prompt),
    task: str(x.task)
  };
}

export function validate(kind: Kind, raw: unknown): Diagram {
  const x = obj(raw),
    base = defaults(kind),
    agents = list(x.agents).map(agent),
    limit = x.maxRoundsPerTopic ?? 3;
  insist(Number.isSafeInteger(limit) && Number(limit) > 0 && (kind !== 'analysis' || Number(limit) <= 3), '无效议题轮限');
  const nodes = list(x.nodes).map(v => {
    const n = obj(v),
      id = ident(n.id),
      k = str(n.kind) as NodeKind;
    const b = base.nodes.find(a => a.id === id);
    insist(b ? k === b.kind : kind === 'execution' ? k === 'executor' : ['participant', 'review_participant'].includes(k), '未知或被替换的节点');
    if (k === 'deliver' || k === 'publish') {
      insist(!n.agentId, '控制节点不能绑定 Agent');
      return {
        id,
        kind: k,
        label: n.label === undefined ? undefined : str(n.label),
        detail: n.detail === undefined ? undefined : typeof n.detail === 'string' ? n.detail : str(n.detail)
      };
    }
    insist(n.agentId === id && agents.some(a => a.id === id), 'Agent 与节点须一一关联');
    return {
      id,
      kind: k,
      agentId: id
    };
  });
  const routes = kind === 'execution' ? [...base.edges, legacyPlannerShortcut] : base.edges;
  const ids = nodes.map(n => n.id),
    edges = list(x.edges).map(v => {
      const e = obj(v);
      const from = ident(e.from),
        to = ident(e.to),
        fixed = routes.find(edge => edge.from === from && edge.to === to);
      insist(e.outcome === undefined || e.outcome === fixed?.outcome, '不能重定义固定路由结果');
      return fixed ?? {
        from,
        to
      };
    });
  insist(new Set(ids.map(id => id.toLowerCase())).size === ids.length && new Set(agents.map(a => a.id)).size === agents.length && agents.every(a => nodes.some(n => n.agentId === a.id)), '节点或 Agent 重复／悬空');
  insist(new Set(edges.map(e => e.from + '>' + e.to)).size === edges.length, '连线重复');
  const has = (from: string, to: string) => edges.some(e => e.from === from && e.to === to);
  insist(base.nodes.every(n => ids.includes(n.id)) &&
    (kind === 'execution' || base.edges.every(e => has(e.from, e.to))), '不能删除必经关口');
  const byId = new Map(nodes.map(n => [n.id, n.kind]));
  for (const {
    from,
    to
  } of edges) {
    const a = byId.get(from),
      b = byId.get(to);
    insist(routes.some(e => e.from === from && e.to === to) || (a === 'planner' || a === 'executor') && b === 'executor' || a === 'executor' && b === 'merge' || a === 'host' && b === 'participant' || a === 'participant' && b === 'host' || a === 'review_host' && b === 'review_participant' || a === 'review_participant' && b === 'review_host', '不支持的连线或绕过关口');
  }
  const workers = nodes.filter(n => n.kind === 'executor');
  const done = new Set<string>();
  while (done.size < workers.length) {
    const next = workers.find(n => !done.has(n.id) && edges.filter(e => e.to === n.id).every(e => e.from === 'planner' || done.has(e.from)));
    insist(next, '任务依赖不能成环');
    done.add(next.id);
  }
  for (const kind of ['participant', 'review_participant']) {
    const count = nodes.filter(n => n.kind === kind).length;
    insist(count === 0 || count >= 2 && count <= 3, '群聊须有 2–3 位不同顾问');
  }
  for (const n of nodes.filter(n => n.kind.endsWith('participant'))) {
    const host = n.kind === 'participant' ? 'host' : 'review_host';
    insist(has(host, n.id) && has(n.id, host), '讨论者必须返回所属主持人');
  }
  return {
    nodes,
    edges,
    agents,
    maxRoundsPerTopic: Number(limit)
  };
}
