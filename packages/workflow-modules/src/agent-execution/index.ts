import { capabilityEscalation, type AgentDefinition } from '@weave/agent-node';
import { choose, implement, fail, ok, schema, type Tool } from '@weave/tool';
import {
  endpoints,
  executionEdges,
  source,
  target,
  type Execution,
  type FramePolicy,
  type Graph,
  type Handler,
  type Node,
  type Outcome,
  type Values,
} from '@weave/workflow';
import { count, nonempty as text, waiting, type ModuleRuntime } from '../shared';

export type ExecutionDocument = { title: string; markdown: string };

export type ExecutionPreview = {
  summary: string;
  taskDocument?: ExecutionDocument;
  members: {
    id: string;
    role: string;
    template?: string;
    tools: string[];
    model?: string;
    status: string;
  }[];
  agents: {
    node: string;
    role: string;
    tools: string[];
    model?: string;
    skills?: { source: string; id: string; mode: string; required: boolean }[];
    mcp?: { serverId: string; tools: string[]; loading: string; required: boolean }[];
  }[];
  tools: string[];
  dependencies: { node: string; label?: string; requires: string[] }[];
  confirmations: { node: string; kind: string; title?: string }[];
};

type State = {
  phase?: 'plan' | 'preview' | 'execute';
  scope: string;
  taskDocument?: ExecutionDocument;
  summary?: string;
  graph?: Graph;
  preview?: ExecutionPreview;
};

const form = {
  orchestrator: {
    title: '编排 Agent 模板',
    resource: 'agent-templates',
    type: 'string',
    default: 'super-agent',
  },
  participants: {
    title: '可邀请的成员模板',
    resource: 'agent-templates',
    type: 'array',
    items: { type: 'string', pattern: '\\S' },
    uniqueItems: true,
    default: [],
  },
  members: { title: '成员上限', type: 'integer', default: 6 },
  depth: { title: '嵌套管理深度', type: 'integer', default: 0, minimum: 0 },
  models: {
    title: '允许成员使用的模型',
    type: 'array',
    items: { type: 'string', pattern: '\\S' },
    uniqueItems: true,
    default: [],
  },
  confirm: { title: '执行前确认', type: 'boolean', default: true },
  concurrency: { title: '执行并发上限', type: 'integer', default: 4 },
};

function executionPolicy(config: Values): FramePolicy {
  const members = count(config.members, 6);
  const depth = config.depth === undefined ? 0 : config.depth;
  if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0) throw Error('INVALID_LIMIT');
  const templates = config.participants === undefined ? [] : config.participants;
  if (!Array.isArray(templates) || templates.some((item) => typeof item !== 'string'))
    throw Error('INVALID_PARTICIPANTS');
  const models = config.models === undefined ? [] : config.models;
  if (!Array.isArray(models) || models.some((item) => typeof item !== 'string' || !item.trim()))
    throw Error('INVALID_MODELS');
  return {
    members,
    depth,
    templates: [...templates],
    ...(models.length ? { models: [...models] } : {}),
  };
}

function checkGraph(
  rt: ModuleRuntime,
  graph: unknown,
  generated = false,
  manager?: AgentDefinition,
): Graph {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) throw Error('INVALID_GRAPH');
  const candidate = graph as Graph;
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) throw Error('INVALID_GRAPH');
  if (
    candidate.nodes.filter((node) => node?.type === 'start').length !== 1 ||
    !candidate.nodes.some((node) => node?.type === 'end')
  )
    throw Error('INVALID_ENDPOINTS');
  if (candidate.nodes.some((n) => !n?.config || typeof n.config !== 'object' || Array.isArray(n.config)))
    throw Error('INVALID_NODE_CONFIG');
  if (generated) {
    const pending = [candidate];
    while (pending.length) {
      const current = pending.pop();
      if (!Array.isArray(current?.nodes) || !Array.isArray(current.edges)) continue;
      if (current.edges.some((edge) => edge?.kind === 'memory'))
        throw Error('CAPABILITY_ESCALATION memory');
      for (const node of current.nodes) {
        if (node?.type === 'agent' && manager) {
          const role = nodeRole(rt, node);
          if (role) {
            const violation = capabilityEscalation(role, manager);
            if (violation) throw Error('CAPABILITY_ESCALATION ' + violation);
          }
        }
        if (node?.type === 'subgraph') pending.push(node.config.graph as Graph);
      }
    }
  }
  endpoints(candidate);
  rt.validateGraph(candidate);
  return candidate;
}

function nodeRole(rt: ModuleRuntime, node: Node): AgentDefinition | undefined {
  try {
    if (node.config?.definition) return node.config.definition as AgentDefinition;
    if (node.config?.template) return rt.role(String(node.config.template));
  } catch {
    return undefined;
  }
  return undefined;
}

function preview(rt: ModuleRuntime, state: State): ExecutionPreview {
  const graph = state.graph!;
  const members = rt.team(state.scope).map((member) => ({
    id: member.id,
    role: member.role,
    ...(member.template ? { template: member.template } : {}),
    tools: [...member.tools],
    ...(member.model ? { model: member.model } : {}),
    status: member.status,
  }));
  const agents: ExecutionPreview['agents'] = [];
  const tools = new Set<string>();
  for (const member of members) for (const tool of member.tools) tools.add(tool);
  const confirmations: ExecutionPreview['confirmations'] = [];
  for (const node of graph.nodes) {
    if (node.type === 'agent') {
      const definition = nodeRole(rt, node);
      if (definition) {
        const list = [...(definition.tools ?? [])];
        for (const tool of list) tools.add(tool);
        const skills = (definition.skills ?? []).map((skill) => ({
          source: skill.source,
          id: skill.id,
          mode: skill.mode,
          required: skill.required === true,
        }));
        const mcp = (definition.mcp ?? []).map((binding) => ({
          serverId: binding.serverId,
          tools: [...binding.tools],
          loading: binding.loading ?? '',
          required: binding.required === true,
        }));
        agents.push({
          node: node.id,
          role: definition.name,
          tools: list,
          ...(definition.model ? { model: definition.model } : {}),
          ...(skills.length ? { skills } : {}),
          ...(mcp.length ? { mcp } : {}),
        });
        if (list.includes('shell'))
          confirmations.push({
            node: node.id,
            kind: 'shell',
            title: definition.name,
          });
      }
      continue;
    }
    if (node.type === 'tool') {
      tools.add(String(node.config?.name ?? ''));
      continue;
    }
    if (node.type === 'confirm' || node.type === 'question') {
      const title = node.config?.title ?? node.config?.question;
      confirmations.push({
        node: node.id,
        kind: node.type,
        ...(typeof title === 'string' && title.trim() ? { title } : {}),
      });
      continue;
    }
    if (node.type === 'module' && node.config?.confirm === true)
      confirmations.push({
        node: node.id,
        kind: 'module',
        title: String(node.config?.name ?? node.id),
      });
  }
  const dependencies = graph.nodes.map((node) => ({
    node: node.id,
    ...(node.label ? { label: node.label } : {}),
    requires: [
      ...new Set(
        executionEdges(graph)
          .filter((edge) => edge.kind !== 'feedback' && target(edge) === node.id)
          .map((edge) => source(edge)),
      ),
    ],
  }));
  return {
    summary: state.summary ?? '',
    ...(state.taskDocument ? { taskDocument: state.taskDocument } : {}),
    members,
    agents,
    tools: [...tools].sort(),
    dependencies,
    confirmations,
  };
}

const deliverTaskDocumentDefinition = {
  name: 'deliver_task_document',
  description: '交付本任务的任务文档（标题与 Markdown 正文）；执行前预览和运行结果都会包含它。',
  parameters: schema({ title: text, markdown: text }),
};

const deliverExecutionPlanDefinition = {
  name: 'deliver_execution_plan',
  description:
    '交付执行总结与可执行子图（start 输出提供 task/context 输入，end 聚合并行结果）；可多次调用覆盖，非法图会被拒绝。',
  parameters: schema(
    {
      summary: text,
      graph: { type: 'object', additionalProperties: true },
    },
    ['summary'],
  ),
};

export const executionDeliveryGuidance = {
  id: 'agent-execution',
  order: 380,
  render(available: ReadonlySet<string>) {
    return Object.entries({
      deliver_task_document: '交付任务文档时写明当前任务、依赖和可核对的交付。',
      deliver_execution_plan: '提交可执行子图前核对入口、出口、实际依赖与执行顺序。',
    })
      .filter(([name]) => available.has(name))
      .map(([, text]) => text)
      .join('');
  },
};

export const deliveryDefinitions = [deliverTaskDocumentDefinition, deliverExecutionPlanDefinition].map(
  (definition) => ({ definition, guidance: executionDeliveryGuidance }),
);

function deliveryTools(rt: ModuleRuntime, ctx: Execution, state: State, provided?: Graph): Tool[] {
  return [
    implement<{ title: string; markdown: string }>(
      deliverTaskDocumentDefinition,
      ({ title, markdown }) => {
        if (ctx.signal.aborted) return fail('CANCELLED');
        state.taskDocument = { title, markdown };
        ctx.save('agent-execution.document');
        rt.log(ctx.slot, 'agent-execution.document', {
          title,
          characters: markdown.length,
        });
        return ok({ title, characters: markdown.length });
      },
      { guidance: executionDeliveryGuidance },
    ),
    implement<{ summary: string; graph?: unknown }>(
      deliverExecutionPlanDefinition,
      ({ summary, graph }) => {
        if (ctx.signal.aborted) return fail('CANCELLED');
        let next: Graph | undefined;
        if (graph !== undefined) {
          try {
            const manager = rt.role(String(ctx.node.config.orchestrator ?? 'super-agent'));
            next = checkGraph(rt, graph, true, manager);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return fail('INVALID_EXECUTION_GRAPH', { message }, 'INVALID_EXECUTION_GRAPH ' + message);
          }
        } else next = state.graph ?? provided;
        if (!next) return fail('MISSING_EXECUTION_GRAPH');
        state.summary = summary;
        state.graph = next;
        ctx.save('agent-execution.plan');
        rt.log(ctx.slot, 'agent-execution.plan', {
          summary,
          nodes: next.nodes.length,
          edges: next.edges.length,
        });
        return ok({
          summary,
          nodes: next.nodes.length,
          edges: next.edges.length,
        });
      },
      { guidance: executionDeliveryGuidance },
    ),
  ];
}

function executionInput(graph: Graph, input: Values): Values {
  const start = graph.nodes.find((node) => node.type === 'start');
  const ports = (start?.config?.outputs ?? {}) as Record<string, unknown>;
  const values: Values = {};
  for (const key of Object.keys(ports)) {
    if (Object.hasOwn(input, key) && input[key] !== undefined) values[key] = input[key];
  }
  return values;
}

async function run(rt: ModuleRuntime, ctx: Execution): Promise<Outcome> {
  if (ctx.signal.aborted) return { status: 'cancelled' };
  if (ctx.paused()) return { status: 'paused' };
  const config = ctx.node.config;
  const state = ((ctx.slot.state as Values).execution ??= {
    scope: 'module:' + ctx.slot.id,
  }) as State;
  const policy = executionPolicy(config);
  const provided = ctx.input.graph as Graph | undefined;
  if (!state.phase || state.phase === 'plan') {
    const task = String(ctx.input.task ?? '');
    if (!task.trim()) return { status: 'failed', reason: 'MISSING_REQUIRED_INPUT task' };
    const orchestrator = rt.role(String(config.orchestrator ?? 'super-agent'));
    const partner = await rt.agent(ctx, {
      key: 'orchestrator',
      task: JSON.stringify({
        task,
        context: ctx.input.context ?? null,
        graph: provided ?? state.graph ?? null,
        graphExample: {
          nodes: [
            {
              id: 'in',
              type: 'start',
              config: { outputs: { task: 'String' } },
            },
            { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
          ],
          edges: [{ kind: 'data', from: ['in', 'task'], to: ['out', 'task'] }],
        } satisfies Graph,
        templates: policy.templates ?? [],
        limits: {
          members: policy.members,
          depth: policy.depth,
          models: policy.models ?? [],
        },
        members: rt.team(state.scope),
        instructions:
          '用成员管理工具创建成员并分派/取回结果，用 deliver_task_document 交付任务文档，用 deliver_execution_plan 交付总结与可执行子图；graphExample 只演示原样传递任务的最小格式，按任务需要补充执行节点。每个节点必须有 config，数据边端点为 [节点 ID, 端口名]。两个交付工具均成功后再结束。图编辑只能作用于当前子图。',
      }),
      definition: orchestrator,
      scope: state.scope,
      policy,
      graph: false,
      extra: () => deliveryTools(rt, ctx, state, provided),
    });
    if (partner.outcome.status !== 'completed') return partner.outcome;
    if (ctx.signal.aborted) return { status: 'cancelled' };
    const summary = state.summary ?? partner.inv.output?.text?.trim();
    if (!summary) return { status: 'failed', reason: 'MISSING_SUMMARY' };
    const graph = state.graph ?? provided;
    if (!graph) return { status: 'failed', reason: 'MISSING_EXECUTION_GRAPH' };
    try {
      checkGraph(rt, graph);
    } catch (error) {
      return {
        status: 'failed',
        reason: 'INVALID_EXECUTION_GRAPH ' + (error instanceof Error ? error.message : String(error)),
      };
    }
    state.summary = summary;
    state.graph = graph;
    state.phase = 'preview';
    ctx.save('agent-execution.planned');
  }
  if (state.phase === 'preview') {
    if (!state.preview) {
      state.preview = preview(rt, state);
      rt.log(ctx.slot, 'agent-execution.preview', state.preview);
      ctx.save('agent-execution.preview');
    }
    if (config.confirm !== false) {
      const id = ctx.slot.id + '-preview';
      const prompt = choose('execution_preview', '确认执行子图？', ['批准', '取消'], state.preview);
      const answer = rt.result(ctx.slot, id, prompt);
      if (!answer) return waiting(id, 'execution_preview');
      if (answer[0][0] === '取消') return { status: 'cancelled' };
    }
    state.phase = 'execute';
    ctx.save('agent-execution.approved');
  }
  if (state.phase !== 'execute' || !state.graph)
    return { status: 'failed', reason: 'INVALID_EXECUTION_STATE' };
  const child = ctx.slot.child;
  if (!child) {
    if (ctx.paused()) return { status: 'paused' };
    return {
      status: 'expand',
      graph: state.graph,
      input: executionInput(state.graph, ctx.input),
      version: 1,
      limit: Math.min(8, count(config.concurrency, 4)),
      policy,
    };
  }
  if (child.status === 'cancelled') return { status: 'cancelled' };
  if (child.status === 'blocked') return { status: 'blocked', reason: child.reason ?? 'BLOCKED' };
  if (child.status !== 'completed') return { status: 'failed', reason: child.reason ?? 'CHILD_FAILED' };
  const delivery = {
    summary: state.summary ?? '',
    ...(state.taskDocument ? { taskDocument: state.taskDocument } : {}),
    graph: child.graph,
    results: child.output ?? {},
    members: rt.team(state.scope),
    teams: rt.teams(),
    edits: child.edits ?? [],
    preview: state.preview,
  };
  rt.log(ctx.slot, 'agent-execution.delivered', {
    summary: state.summary ?? '',
    members: rt.team(state.scope).length,
    edits: (child.edits ?? []).length,
    results: Object.keys(child.output ?? {}),
  });
  return { status: 'completed', output: { delivery } };
}

export function agentExecution(rt?: ModuleRuntime): Handler {
  return {
    version: 1,
    title: 'Agent 执行',
    ports: () => ({
      inputs: { task: 'String', context: 'JSON?', graph: 'Subgraph?' },
      outputs: { delivery: 'JSON' },
    }),
    form,
    validate(config) {
      executionPolicy(config);
      if (config.confirm !== undefined && typeof config.confirm !== 'boolean') throw Error('INVALID_LIMIT');
      count(config.concurrency, 4);
      rt?.role(String(config.orchestrator ?? 'super-agent'));
    },
    execute: (ctx) => run(rt!, ctx),
  };
}
