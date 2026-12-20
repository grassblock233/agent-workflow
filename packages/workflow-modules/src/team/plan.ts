import type { AgentDefinition } from '@weave/agent-node';
import { choose, define, fail, ok, schema, type Tool } from '@weave/tool';
import type { Execution, Outcome } from '@weave/workflow';
import { nonempty, restrictedRole, strings, waiting, type ModuleRuntime } from '../shared';
import {
  activate,
  decide,
  finalize,
  propose,
  removeMember,
  replaceMember,
  removeTask,
  putTask,
  type Board,
  type MemberSpec,
  type TaskSpec,
} from './board';
import type { Base, Tree } from '../task-execution/git';

export type Lease = { tree: Tree; id: string; generation: number; writer?: string; reason?: string };
export type ExecutionBoard = Board & {
  slot: string;
  scope: string;
  base?: Base;
  leases: Lease[];
  candidate?: Candidate;
  reviews?: ReviewRecord[];
  delivery?: {
    deliveryId: string;
    runId: string;
    frameId: string;
    ownerNodeId: string;
    generation: number;
    round: number;
    branch: string;
    sha: string;
    review: ReviewRecord;
    summary: string;
    decision: string;
  };
};
export type Candidate = {
  branch: string;
  sha: string;
  version: number;
  generation: number;
  slot: string;
  source: string;
  tree: string;
  integration: string;
  parents: string[];
  changes: string[];
};
export type ReviewRecord = {
  slot: string;
  instance: string;
  invocation: string;
  integration: string;
  candidate: string;
  generation: number;
  version: number;
  designDigest: string;
  text: string;
  passed: boolean;
  verdict: 'passed' | 'failed' | 'pending';
  evidence: { ref: string; tool: string; success: boolean; code?: number }[];
};
export interface TeamRuntime extends ModuleRuntime {
  job: { boards?: ExecutionBoard[]; repository?: Base & { branch: string | null } };
  closeTools(id: string): Promise<void>;
  stopCall(id: string, scope: string): Promise<void>;
}
const read = ['ask_user', 'read_file', 'glob', 'grep'];
const worker = [...read, 'write_file', 'apply_patch', 'shell', 'shell_stop'];
export function constrained(d: AgentDefinition, tools: string[] = []) {
  const role = restrictedRole(d, tools);
  delete role.outputs;
  delete role.inputs;
  role.enableFinishTask = false;
  role.agentManage = false;
  role.graphEdit = false;
  return role;
}
export function supervisorDefinition(rt: ModuleRuntime, c: Execution['node']['config']) {
  const d = rt.role(String(c.template), c.followRole ? undefined : { model: c.model as string | undefined });
  if (!d.agentManage) throw Error('MANAGEMENT_REQUIRED');
  if (c.prompt) d.systemPrompt = String(c.prompt);
  return d;
}
export function supervisor(rt: ModuleRuntime, ctx: Execution) {
  return constrained(supervisorDefinition(rt, ctx.node.config));
}
export function memberRole(rt: ModuleRuntime, ctx: Execution, m: MemberSpec) {
  const c = ctx.node.config;
  if (!((c.participants as string[] | undefined) ?? ['executor']).includes(m.template))
    throw Error('TEMPLATE_FORBIDDEN');
  if (m.model && !((c.models as string[] | undefined) ?? []).includes(m.model))
    throw Error('MODEL_FORBIDDEN');
  const role = constrained(rt.role(m.template, { model: m.model }), worker);
  rt.checkRole(role);
  return role;
}
const fields = {
  id: nonempty,
  title: nonempty,
  description: nonempty,
  member: nonempty,
  tree: nonempty,
  depends: strings,
  target: nonempty,
  verification: nonempty,
};
export function checked<T>(
  name: string,
  description: string,
  params: Record<string, unknown>,
  fn: (input: T, key: string) => unknown,
) {
  return define<T>(name, description, params, (input, ctx) => {
    if (ctx.signal.aborted) return fail('CANCELLED');
    try {
      return ok(fn(input, ctx.key));
    } catch (e) {
      return fail((e as Error).message);
    }
  });
}
function planning(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard): Tool[] {
  type Choice = MemberSpec & { followRole?: boolean };
  const memberFields = schema(
    { name: nonempty, template: nonempty, model: nonempty, followRole: { type: 'boolean' } },
    ['name', 'template'],
  );
  const resolve = ({ followRole, ...member }: Choice) => {
    if (followRole) {
      if (member.model) throw Error('INVALID_MODEL');
      member.model = rt.role(member.template).model;
    }
    memberRole(rt, ctx, member);
    return member;
  };
  return [
    checked<Choice>(
      'create_agent',
      '拟派执行者。默认模板 executor。默认使用工程模型，可指定获准的 model 或设置 followRole 跟随角色。批准前只记录计划。',
      memberFields,
      (choice) => {
        const m = resolve(choice);
        propose(b, m);
        return m;
      },
    ),
    checked<Choice>('update_agent', '按名称替换拟派角色和模型，保留任务归属。', memberFields, (choice) => {
      const m = resolve(choice);
      replaceMember(b, m);
      return m;
    }),
    checked<{ name: string }>(
      'remove_agent',
      '撤回没有任务的拟派成员。',
      schema({ name: nonempty }),
      ({ name }) => {
        removeMember(b, name);
        return name;
      },
    ),
    checked<{ id: string; revision: number }>(
      'delete_task',
      '按修订号删除没有后继依赖的草稿任务。',
      schema({ id: nonempty, revision: { type: 'integer', minimum: 1 } }),
      ({ id, revision }) => {
        removeTask(b, id, revision);
        return id;
      },
    ),
    checked<TaskSpec>(
      'create_task',
      '新增任务，依赖已存在的任务 ID，member 用拟派名称。tree 只填逻辑 ID，共用树须有依赖。',
      schema(fields),
      (t) => ({ revision: putTask(b, t) }),
    ),
    checked<TaskSpec & { revision: number }>(
      'update_task',
      '按修订号替换草稿任务。',
      schema({ ...fields, revision: { type: 'integer', minimum: 1 } }),
      ({ revision, ...task }) => ({ revision: putTask(b, task, revision) }),
    ),
    checked('list_tasks', '读取计划草稿、修订号和已核实成果。', schema({}), () => ({
      draft: b.draft,
      previous: b.plans.at(-1),
      candidate: b.candidate,
    })),
    checked<{ reuse?: string }>(
      'finalize_plan',
      '提交计划后结束本次回复。修复可显式引用上轮候选完整提交。',
      schema({ reuse: nonempty }, []),
      ({ reuse }) => {
        if (!b.draft) throw Error('PLAN_STALE');
        if (reuse && reuse !== b.candidate?.sha) throw Error('INVALID_REUSE');
        for (const m of b.draft.members) memberRole(rt, ctx, m);
        b.draft.reuse = reuse;
        const p = finalize(b, ctx.slot.id);
        return { version: p.version, digest: p.digest };
      },
    ),
  ];
}
// Keep the loop input separate so a new review cannot replace the original task.
export function supervisorInputs(ctx: Execution) {
  const back = ctx.frame.graph.edges.find((e) => e.kind === 'feedback' && e.to === ctx.node.id);
  const port = back?.kind === 'feedback' ? Object.keys(back.map)[0] : undefined;
  const materials = ctx.node.config.materials as { id: string; label: string }[];
  const parts: string[] = [];
  for (const { id, label } of materials) {
    if (id === port || !Object.hasOwn(ctx.input, id)) continue;
    const text = String(ctx.input[id]);
    parts.push(
      id === 'design'
        ? '设计原文\n' + text
        : '输入材料 ' + JSON.stringify(label) + '（' + text.length + ' 个 UTF-16 码元）\n' + text,
    );
  }
  const design = port !== 'design' && typeof ctx.input.design === 'string' ? ctx.input.design : undefined;
  return {
    design: design ?? parts.join('\n\n'),
    prompt: parts,
    feedback: port && typeof ctx.input[port] === 'string' ? ctx.input[port] : undefined,
  };
}

export async function plan(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  materials: string[],
): Promise<Outcome | undefined> {
  const d = supervisor(rt, ctx);
  for (;;) {
    const version = Number((ctx.slot.state.planningVersion ??= b.plans.length + 1));
    let p = b.plans[version - 1];
    if (!ctx.slot.state.planned) {
      const task = String(
        (ctx.slot.state.planPrompt ??= [
          ctx.node.config.task ??
            '依据完整设计编排执行。先解决问题，再按顺序 create_agent、create_task、finalize_plan，最后回复计划说明。宿主批准后按依赖自动分派。不要编辑工作流。',
          ...materials,
          '修订原因\n' + b.draft?.reason,
          '可用角色及模型 ' +
            JSON.stringify({
              templates: ctx.node.config.participants ?? ['executor'],
              models: ctx.node.config.models ?? [],
              limits: b.limits,
            }),
          '当前草稿与可复用候选 ' + JSON.stringify({ draft: b.draft, candidate: b.candidate }),
        ].join('\n\n')),
      );
      const { outcome } = await rt.agent(ctx, {
        key: 'plan-' + version,
        definition: d,
        reuse: b.instance,
        frameOwner: b.owner,
        task,
        grantedTools: (supervisorDefinition(rt, ctx.node.config).tools ?? []).filter((t) => read.includes(t)),
        extra: () => planning(rt, ctx, b),
      });
      if (outcome.status !== 'completed') return outcome;
      p = b.plans[version - 1];
      if (!p) return { status: 'failed', reason: 'PLAN_REQUIRED' };
      ctx.slot.state.planned = true;
      ctx.save('plan.finalized');
    }
    if (!p.decision) {
      if (ctx.node.config.confirm === false) decide(b, p.digest, { kind: 'automatic', opinion: '' });
      else {
        const id = 'plan-' + p.digest;
        const prompt = choose(
          'team_plan',
          '确认执行计划 v' + p.version + '？',
          ['批准', '提出修改', '取消'],
          p,
        );
        prompt.questions.push({ type: 'text', question: '修改意见', required: false });
        const answer = rt.result(ctx.slot, id, prompt);
        if (!answer) return waiting(id, 'team_plan');
        decide(b, p.digest, {
          kind: answer[0][0] === '批准' ? 'approved' : answer[0][0] === '提出修改' ? 'revise' : 'cancel',
          opinion: answer[1]?.[0] ?? '',
        });
      }
      ctx.save('plan.decided');
    }
    if (p.decision?.kind === 'cancel') return { status: 'cancelled' };
    if (p.decision?.kind === 'revise') {
      resetPlan(ctx);
      continue;
    }
    return;
  }
}
export function resetPlan(ctx: Execution) {
  for (const key of ['planned', 'planningVersion', 'planPrompt']) delete ctx.slot.state[key];
}
export function openTeam(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard) {
  const p = b.plans.at(-1)!;
  const roles = p.members.map((m) => memberRole(rt, ctx, m));
  const team = activate(b, (m) => rt.createRole(ctx.slot, constrained(roles[p.members.indexOf(m)])));
  ctx.save('team.activated');
  return team;
}
