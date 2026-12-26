import { randomUUID } from 'node:crypto';
import type { AgentDefinition } from '@weave/agent-node';
import { choose, define, fail, ok, schema, type Tool } from '@weave/tool';
import type { Execution, Outcome } from '@weave/workflow';
import { nonempty, restrictedRole, strings, waiting, type ModuleRuntime } from '../shared';
import {
  BoardError,
  activate,
  addTask,
  announceReady,
  decide,
  finalize,
  propose,
  removeMember,
  replaceMember,
  removeTask,
  putTask,
  type Board,
  type Member,
  type MemberSpec,
  type TaskSpec,
  type Team,
} from './board';
import type { Base, Tree } from '../task-execution/git';

export type Lease = { tree: Tree; id: string; generation: number; writer?: string; reason?: string; team?: string };
export type GitActivity = {
  id: string;
  time: string;
  slot: string;
  team: string;
  action: 'merge' | 'remove';
  branch: string;
  tree: string;
  path: string;
  sources?: string[];
  conflicts?: string[];
  sha?: string;
  status: 'running' | 'conflict' | 'completed' | 'retained' | 'failed';
  reason?: string;
};
export type ExecutionBoard = Board & {
  gitActivities?: GitActivity[];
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
    exit: string;
    decision: string;
  };
};
export type Candidate = {
  branch: string;
  sha: string;
  team?: string;
  version: number;
  generation: number;
  source: string;
  tree: string;
  integration: string;
  parents: string[];
  changes: string[];
};
export type ReviewRecord = {
  checks?: import('@weave/tool').RevisionCheck[];
  issues?: import('@weave/tool').ReviewIssue[];
  reply?: import('@weave/tool').ReviewReply;
  scope?: import('@weave/tool').RevisionScope;
  changes?: string[];
  problem?: string;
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
  evidence: import('@weave/tool').ReviewDetails['evidence'];
};
export interface TeamRuntime extends ModuleRuntime {
  job: { interactions?: Record<string, { status: string }>; boards?: ExecutionBoard[]; repository?: Base & { branch: string | null } };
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
    throw new BoardError('TEMPLATE_FORBIDDEN');
  if (m.model && !((c.models as string[] | undefined) ?? []).includes(m.model))
    throw new BoardError('MODEL_FORBIDDEN');
  const definition = rt.role(m.template, { model: m.model });
  // 成员只能是单层执行者；管理或图编辑角色不能被收编为子 Agent。
  if (definition.agentManage === true || definition.graphEdit === true)
    throw new BoardError('NESTED_SUPERVISOR');
  const role = constrained(definition, worker);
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
  revisionIds: strings,
  files: strings,
  role: nonempty,
  assignee: nonempty,
};
const requiredTaskFields = [
  'id',
  'title',
  'description',
  'member',
  'tree',
  'depends',
  'target',
  'verification',
];
const supplementalTaskFields = {
  id: nonempty,
  title: nonempty,
  description: nonempty,
  member: nonempty,
  tree: nonempty,
  depends: strings,
  target: nonempty,
  verification: nonempty,
  revisionIds: strings,
  files: strings,
  role: nonempty,
  assignee: nonempty,
  basis: nonempty,
};
const requiredSupplementalTaskFields = [
  'id',
  'title',
  'description',
  'tree',
  'depends',
  'target',
  'verification',
  'basis',
];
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
function planning(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard, invocation: string): Tool[] {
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
      '新增任务，依赖已存在的任务 ID，member 用拟派名称（仅推荐，成员自行认领）。tree 只填逻辑 ID，共用树须有依赖。role 可限制角色模板，assignee 可明确限定执行者名称。',
      schema(fields, requiredTaskFields),
      (t) => ({ revision: putTask(b, t) }),
    ),
    checked<TaskSpec & { revision: number }>(
      'update_task',
      '按修订号替换草稿任务。',
      schema({ ...fields, revision: { type: 'integer', minimum: 1 } }, [
        ...requiredTaskFields,
        'revision',
      ]),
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
        if (b.revisionScope) {
          if (reuse !== b.revisionScope.sha) throw Error('REUSE_REQUIRED');
          const covered = new Set(b.draft.tasks.flatMap(t => t.revisionIds ?? []));
          if (b.revisionScope.tasks.some(t => !covered.has(t.id))) throw Error('INCOMPLETE_REVISION_SCOPE');
          const report = b.reviews?.at(-1);
          const omitted = report?.issues?.filter(i =>
            !b.revisionScope!.tasks.some(t => t.issueId === i.id)) ?? [];
          for (const task of b.draft.tasks) {
            const proposed = [task.title,task.description,task.target,task.verification].join('\n');
            const authorized = b.revisionScope.tasks.filter(t => task.revisionIds?.includes(t.id))
              .map(t => [t.text,t.instruction,t.acceptance].join('\n')).join('\n');
            if (omitted.some(issue => [issue.title,issue.suggestion].some(s =>
              s && proposed.includes(s) && !authorized.includes(s))))
              throw Error('REVISION_OUT_OF_SCOPE 请先说明扩大范围的原因并请求用户确认');
          }
        }
        for (const m of b.draft.members) memberRole(rt, ctx, m);
        b.draft.reuse = reuse;
        const p = finalize(b, ctx.slot.id);
        p.invocation = invocation;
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
            '依据完整设计编排执行。先解决问题，再按顺序 create_agent、create_task、finalize_plan，最后回复计划说明。任务中的 member 只是推荐负责人，批准后成员自行认领，宿主不会自动分派；可用 role 限定角色模板或 assignee 明确限定执行者。不要编辑工作流。',
          ...materials,
          ...(b.revisionScope ? ['仅执行下列修订。逐项指示优先于建议，冲突先 ask_user 澄清。每项任务填写 revisionIds 和预计改动的相对路径 files（含测试）、verification，覆盖全部 ID。finalize_plan.reuse 必填完整 sha。扩大范围须说明原因并请求用户确认。' + JSON.stringify(b.revisionScope)] : []),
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
      const { outcome, inv } = await rt.agent(ctx, {
        key: 'plan-' + version,
        definition: d,
        reuse: b.instance,
        frameOwner: b.owner,
        task,
        grantedTools: (supervisorDefinition(rt, ctx.node.config).tools ?? []).filter((t) => read.includes(t)),
        extra: (_, invocation) => planning(rt, ctx, b, invocation.id),
      });
      if (outcome.status !== 'completed') return outcome;
      p = b.plans[version - 1];
      if (!p) return { status: 'failed', reason: 'PLAN_REQUIRED' };
      if (!p.invocation) p.invocation = inv.id;
      ctx.slot.state.planned = true;
      ctx.save('plan.finalized');
    }
    if (!p.decision) {
      if (!b.revisionScope && ctx.node.config.confirm === false) decide(b, p.digest, { kind: 'automatic', opinion: '' });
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
/**
 * 执行期由编排器补充成员。模板与模型必须仍在批准计划的模板范围内，
 * 不能引入管理型模板、新成员类型或超出成员上限。
 */
export function supplementMember(
  rt: TeamRuntime,
  ctx: Execution,
  b: ExecutionBoard,
  t: Team,
  spec: MemberSpec,
  creator: string,
) {
  if (t !== b.teams.at(-1) || t.status !== 'active')
    throw new BoardError(t.status === 'closing' ? 'TEAM_CLOSING' : 'TEAM_INACTIVE');
  if (!spec.name.trim() || t.members.some((m) => m.name === spec.name))
    throw new BoardError('INVALID_MEMBER');
  const plan = b.plans.find((p) => p.version === t.version) ?? b.plans.at(-1);
  if (!plan) throw new BoardError('PLAN_STALE');
  if (!plan.members.some((m) => m.template === spec.template))
    throw new BoardError('REPLAN_REQUIRED', { reason: 'role', role: spec.template });
  const defaultModel = rt.role(spec.template).model;
  const approvedModels = new Set(
    plan.members
      .filter((m) => m.template === spec.template)
      .map((m) => m.model ?? defaultModel),
  );
  // Omitting the model falls back to the template default. Validate that effective model too,
  // otherwise a new member could cross the model range approved in the plan.
  const effectiveModel = spec.model ?? defaultModel;
  if (!approvedModels.has(effectiveModel))
    throw new BoardError('REPLAN_REQUIRED', { reason: 'model', model: effectiveModel });
  if (t.members.filter((m) => m.status !== 'released').length >= b.limits.members)
    throw new BoardError('MEMBER_LIMIT');
  const role = memberRole(rt, ctx, spec);
  const instance = rt.createRole(ctx.slot, constrained(role), [process.platform]);
  const member: Member = {
    ...spec,
    id: randomUUID(),
    instance,
    status: 'idle',
    source: 'supervisor',
    creator,
  };
  t.members.push(member);
  announceReady(b, t);
  return member;
}

export function supplementTask(
  board: ExecutionBoard,
  team: Team,
  actor: { kind: 'member' | 'supervisor'; id: string },
  input: TaskSpec & { basis: string },
  key: string,
) {
  const task = addTask(board, team, actor, input, key);
  announceReady(board, team);
  return task;
}

export function openTeam(rt: TeamRuntime, ctx: Execution, b: ExecutionBoard) {
  const p = b.plans.at(-1)!;
  const roles = p.members.map((m) => memberRole(rt, ctx, m));
  const team = activate(b, (m) => rt.createRole(ctx.slot, constrained(roles[p.members.indexOf(m)]), [process.platform]));
  ctx.save('team.activated');
  return team;
}
