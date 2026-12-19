import { randomUUID } from 'node:crypto';
import { commit, type AgentDefinition, type AgentSource, type Invocation } from '@weave/agent-node';
import { choose, implement, schema, ok, fail, type Finished, type Tool, type Wait } from '@weave/tool';
import type { Graph, Execution, Handler, Outcome, Values } from '@weave/workflow';
import type { Decision } from '../multi-agent-debate';
import {
  strings,
  nonempty as text,
  jsonSafe,
  missing,
  ref,
  readonlyRole,
  type ModuleRuntime,
  type Ref,
  specIndex,
  specReaderTools,
  type DesignSpec,
} from '../shared';
import { planningGraph } from './graph';
export type Reuse = { planVersion: number; taskId: string; commit: string; evidenceRefs: string[] };
export type VerificationKind = 'static' | 'behavior' | 'manual';
export type VerificationSpec = {
  criterion: string;
  method: string;
  kind?: VerificationKind;
  command?: string;
};
export type TaskVerification = string | VerificationSpec;
export type Task = {
  id: string;
  title: string;
  description: string;
  deliverables: string[];
  dependencies: string[];
  agent: AgentSource;
  acceptanceCriteria: string[];
  verification: TaskVerification[];
  scope?: { paths: string[] };
  reuse?: Reuse;
};
export function taskVerification(task: Task): {
  criterion: string;
  method: string;
  kind: VerificationKind | 'any';
  command?: string;
}[] {
  if (task.verification.every((entry) => typeof entry === 'string'))
    return task.acceptanceCriteria.map((criterion) => ({
      criterion,
      method: task.verification.join('；'),
      kind: 'any' as const,
    }));
  const entries = task.verification.filter(
    (entry): entry is VerificationSpec => typeof entry === 'object' && entry !== null,
  );
  return entries.map((entry) => ({
    criterion: entry.criterion,
    method: entry.method,
    kind: entry.kind ?? 'any',
    ...(entry.command ? { command: entry.command } : {}),
  }));
}
export function planVerification(plan: TaskPlan, design: DesignSpec) {
  const map = new Map<
    string,
    { methods: string[]; kind: VerificationKind | 'any'; commands: string[] }
  >();
  for (const criterion of design.acceptanceCriteria) {
    const methods: string[] = [],
      commands: string[] = [];
    let kind: VerificationKind | 'any' = 'any';
    for (const task of plan.tasks) {
      if (!task.acceptanceCriteria.includes(criterion.id)) continue;
      for (const entry of taskVerification(task)) {
        if (entry.criterion !== criterion.id) continue;
        methods.push(entry.method);
        if (entry.command) commands.push(entry.command);
        const rank = { any: 0, static: 1, manual: 2, behavior: 3 } as const;
        if (entry.kind && rank[entry.kind] > rank[kind]) kind = entry.kind;
      }
    }
    map.set(criterion.id, { methods, kind, commands });
  }
  return map;
}
type Deferral = { criterion: string; reason: string; owner: string };
export type TaskPlan = Ref & {
  design: Ref;
  tasks: Task[];
  deferred: Deferral[];
  decisions?: Decision[];
};
export type PlanDraft = { serial: number; tasks: Task[] };
export type PlanQuestion = {
  id: string;
  version: number;
  problem: string;
  impact: string;
  options: string[];
  answer?: string[];
  decision?: Decision;
};
export function resolveExecutor(rt: ModuleRuntime, source: AgentSource): AgentDefinition {
  const d = source.type === 'template' ? rt.role(source.templateId) : source.definition;
  rt.checkRole(d);
  return d;
}
const required = { ...strings, minItems: 1 };
const verificationItem = {
  anyOf: [
    text,
    schema(
      {
        criterion: text,
        method: text,
        kind: { enum: ['static', 'behavior', 'manual'] },
        command: text,
      },
      ['criterion', 'method'],
    ),
  ],
};
const role = {
  oneOf: [
    schema({ type: { const: 'template' }, templateId: text }),
    schema({
      type: { const: 'temporary' },
      definition: schema(
        {
          name: text,
          systemPrompt: text,
          model: text,
          tools: strings,
          maxSteps: { type: 'integer', minimum: 1 },
        },
        ['name', 'systemPrompt', 'tools'],
      ),
    }),
  ],
};
const fields = {
  title: text,
  description: text,
  deliverables: required,
  dependencies: strings,
  agent: role,
  acceptanceCriteria: strings,
  verification: { type: 'array', minItems: 1, items: verificationItem },
  scope: schema({ paths: strings }),
  reuse: schema({
    planVersion: { type: 'integer', minimum: 1 },
    taskId: text,
    commit: { type: 'string', pattern: '^[0-9a-f]{40}([0-9a-f]{24})?$' },
    evidenceRefs: required,
  }),
};
const main = Object.keys(fields).filter((k) => !['scope', 'reuse'].includes(k));
export function order(tasks: Task[]): Task[] {
  if (!tasks.length) throw Error('EMPTY_PLAN');
  const ids = new Set(tasks.map((t) => t.id));
  if (ids.size !== tasks.length || tasks.some((t) => !/^T[1-9]\d*$/.test(t.id)))
    throw Error('INVALID_TASK_ID');
  for (const t of tasks)
    for (const dep of t.dependencies)
      if (!ids.has(dep) || dep === t.id) throw Error('INVALID_DEPENDENCY ' + t.id + ' ' + dep);
  const result: Task[] = [],
    left = new Set(tasks);
  while (left.size) {
    const ready = [...left]
      .filter((t) => t.dependencies.every((d) => result.some((r) => r.id === d)))
      .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    if (!ready.length) throw Error('CYCLE ' + [...left].map((t) => t.id).join(' '));
    for (const task of ready) {
      left.delete(task);
      result.push(task);
    }
  }
  return result;
}
export function checkPlan(plan: TaskPlan, design: DesignSpec, validate: (t: Task) => void) {
  if (plan.design.id !== design.id || plan.design.version !== design.version) throw Error('WRONG_DESIGN');
  const all = new Set(design.acceptanceCriteria.map((c) => c.id)),
    remaining = new Set(all);
  const tasks = order(plan.tasks);
  for (const t of tasks) {
    validate(t);
    for (const id of t.acceptanceCriteria) {
      if (!all.has(id)) throw Error('UNKNOWN_CRITERION ' + t.id + ' ' + id);
      remaining.delete(id);
    }
  }
  for (const d of plan.deferred) {
    if (!d.reason?.trim() || !d.owner?.trim() || !remaining.delete(d.criterion))
      throw Error('INVALID_DEFERRAL ' + d.criterion);
  }
  if (remaining.size) throw Error('UNCOVERED_CRITERIA ' + [...remaining].join(' '));
  for (const t of tasks) {
    const structured = t.verification.some((entry) => typeof entry === 'object');
    const mapped = new Set<string>();
    for (const entry of t.verification) {
      if (typeof entry === 'string') continue;
      if (!t.acceptanceCriteria.includes(entry.criterion))
        throw Error('UNKNOWN_VERIFICATION_CRITERION ' + t.id + ' ' + entry.criterion);
      if (mapped.has(entry.criterion))
        throw Error('DUPLICATE_VERIFICATION ' + t.id + ' ' + entry.criterion);
      if (entry.kind === 'behavior' && !entry.command?.trim())
        throw Error('MISSING_VERIFICATION_COMMAND ' + t.id + ' ' + entry.criterion);
      mapped.add(entry.criterion);
    }
    if (structured)
      for (const id of t.acceptanceCriteria)
        if (!mapped.has(id)) throw Error('MISSING_VERIFICATION ' + t.id + ' ' + id);
  }
}
const createTaskDefinition = {
  name: 'create_task',
  description: '创建任务。依赖和验收条件填 ID，角色可用模板或临时定义。',
  parameters: schema(fields, main),
};

const getTaskDefinition = {
  name: 'get_task',
  description: '查看草稿中的任务。',
  parameters: schema({ id: text }),
};

const listTasksDefinition = {
  name: 'list_tasks',
  description: '查看本版草稿。',
  parameters: schema({}),
};

const updateTaskDefinition = {
  name: 'update_task',
  description: '按任务编号修改指定字段，将 reuse 置空可取消复用。',
  parameters: schema({ ...fields, reuse: { anyOf: [fields.reuse, { type: 'null' }] }, id: text }, [
    'id',
  ]),
};

const removeTaskDefinition = {
  name: 'remove_task',
  description: '从本轮草稿删除指定任务，注意修复剩余依赖。',
  parameters: schema({ id: text }),
};

const finalizePlanDefinition = {
  name: 'finalize_plan',
  description: '校验并提交正式版本。未覆盖条件必须写明延期原因与独立审查责任人。',
  parameters: schema(
    {
      deferred: {
        type: 'array',
        items: schema({ criterion: text, reason: text, owner: text }),
      },
    },
    [],
  ),
};

const askPlanQuestionDefinition = {
  name: 'ask_plan_question',
  description:
    '设计验收条件冲突、缺少必要业务决定或无法形成可执行计划时，记录具体问题、影响和可选方案并询问用户。回答前不能发布计划；普通依赖错误直接修改草稿。',
  parameters: schema({
    problem: text,
    impact: text,
    options: { ...strings, minItems: 1, maxItems: 6 },
  }),
};

export const planningGuidance = {
  id: 'task-planning',
  order: 390,
  render(available: ReadonlySet<string>) {
    return Object.entries({
      finalize_plan: '发布计划前校验任务依赖和验收覆盖。存在未回答的计划问题或覆盖缺口时不能发布。',
      ask_plan_question: '遇到验收条件冲突、缺少业务决定或无法形成可执行计划时先记录问题、影响与可选方案并询问用户。',
    })
      .filter(([name]) => available.has(name))
      .map(([, text]) => text)
      .join('');
  },
};

export const planningDefinitions = [
  createTaskDefinition,
  getTaskDefinition,
  listTasksDefinition,
  updateTaskDefinition,
  removeTaskDefinition,
  finalizePlanDefinition,
  askPlanQuestionDefinition,
].map((definition) => ({ definition, guidance: planningGuidance }));

export function planningTools(
  inv: Invocation,
  d: PlanDraft,
  v: Ref,
  design: DesignSpec,
  validate: (t: Task) => void,
  state?: Planning,
): Tool[] {
  const get = (id: string) => d.tasks.find((t) => t.id === id);
  const tools: Tool[] = [
    implement(createTaskDefinition, (input: Omit<Task, 'id'>) => {
      const t = { ...input, id: 'T' + ++d.serial };
      d.tasks.push(t);
      return ok(t);
    }),
    implement(
      getTaskDefinition,
      ({ id }: { id: string }) => (get(id) ? ok(get(id)) : fail('UNKNOWN_TASK')),
      { concurrency: 'parallel' },
    ),
    implement(listTasksDefinition, () => ok(d.tasks), {
      concurrency: 'parallel',
    }),
    implement(updateTaskDefinition, (input: Partial<Task> & { id: string }) => {
      const t = get(input.id);
      if (!t) return fail('UNKNOWN_TASK');
      Object.assign(t, input);
      if (!t.reuse) delete t.reuse;
      return ok(t);
    }),
    implement(removeTaskDefinition, ({ id }: { id: string }) => {
      if (!get(id)) return fail('UNKNOWN_TASK');
      d.tasks = d.tasks.filter((t) => t.id !== id);
      return ok({ id });
    }),
    implement(
      finalizePlanDefinition,
      ({ deferred = [] }: { deferred?: Deferral[] }, call) => {
        if (state?.questions?.some((question) => !question.decision))
          return fail('UNRESOLVED_PLAN_QUESTION');
        const plan = {
          ...v,
          design: ref(design),
          tasks: d.tasks,
          deferred,
          ...(state?.decisions?.length ? { decisions: structuredClone(state.decisions) } : {}),
        };
        try {
          checkPlan(plan, design, validate);
        } catch (e) {
          return fail('INVALID_PLAN', (e as Error).message);
        }
        const saved = commit(inv, 'plan', call.key, plan);
        return saved.status === 'success' ? ok(v) : saved;
      },
      { guidance: planningGuidance },
    ),
    implement(
      askPlanQuestionDefinition,
      ({ problem, impact, options }: { problem: string; impact: string; options: string[] }) => {
        if (!state) return fail('PLANNING_STATE_REQUIRED');
        if (state.questions?.some((question) => !question.decision))
          return fail('UNRESOLVED_PLAN_QUESTION');
        const questions = (state.questions ??= []);
        const id = v.id + '-v' + v.version + '-q' + (questions.length + 1);
        const question: PlanQuestion = { id, version: v.version, problem, impact, options };
        questions.push(question);
        const prompt = choose('plan_question', problem, options, {
          version: v.version,
          problem,
          impact,
          options,
        });
        prompt.questions.push({ type: 'text', question: '补充说明（可选）', required: false });
        return {
          status: 'waiting',
          wait: { kind: 'interaction', next: 'settle', id, prompt },
        };
      },
      { guidance: planningGuidance },
    ),
  ];
  return tools.map((t) => ({
    ...t,
    execute: (args, c) =>
      inv.commits.plan && t.concurrency !== 'parallel' ? fail('PLAN_SEALED') : t.execute(args, c),
  }));
}
export function renderPlan(plan: TaskPlan) {
  const lines = [
    '# 任务计划 v' + plan.version,
    '设计版本 ' + plan.design.id + ' v' + plan.design.version,
  ];
  for (const t of order(plan.tasks)) {
    lines.push(
      '## ' + t.id + ' ' + t.title,
      t.description,
      '依赖 ' + (t.dependencies.join('、') || '无'),
      '交付物 ' + t.deliverables.join('、'),
      '验收条件 ' + t.acceptanceCriteria.join('、'),
      '验证方式\n' +
        t.verification
          .map((v) =>
            typeof v === 'string'
              ? '- ' + v
              : '- ' + v.criterion + '：' + v.method + (v.kind ? ' [' + v.kind + ']' : '') + (v.command ? ' (' + v.command + ')' : ''),
          )
          .join('\n'),
    );
    if (t.reuse) lines.push('复用 ' + t.reuse.commit);
  }
  for (const d of plan.deferred) lines.push(d.criterion + ' 由 ' + d.owner + ' 审查，原因 ' + d.reason);
  for (const d of plan.decisions ?? []) lines.push('用户决定 ' + d.text);
  return lines.join('\n\n') + '\n';
}
export type Planning = {
  id: string;
  version: number;
  draft: PlanDraft;
  reason?: unknown;
  questions?: PlanQuestion[];
  decisions?: Decision[];
  /** Delivery marker for the formal plan once the verify stage has registered its document. */
  delivered?: { id: string; version: number };
};
export function round(
  previous?: TaskPlan,
  reason?: unknown,
  amend = false,
  decisions: Decision[] = [],
): Planning {
  const tasks = previous && amend ? structuredClone(previous.tasks) : [];
  return {
    id: previous?.id ?? randomUUID(),
    version: (previous?.version ?? 0) + 1,
    draft: {
      tasks,
      serial: Math.max(0, ...tasks.map((t) => Number(t.id.slice(1)))),
    },
    ...(reason ? { reason } : {}),
    questions: [],
    decisions: structuredClone(decisions),
  };
}
export type PlanningMaterial = {
  design: ReturnType<typeof specIndex>;
  acceptance: DesignSpec['acceptanceCriteria'];
  templates: string[];
  decisions: Decision[];
  reason?: unknown;
};
/** Materials prepared once for this planning round from the fixed design and run bindings. */
export function planningMaterial(
  rt: ModuleRuntime,
  design: DesignSpec,
  s: Planning,
): PlanningMaterial {
  return {
    design: jsonSafe(specIndex(design)),
    acceptance: jsonSafe(design.acceptanceCriteria),
    templates: rt.roles(),
    decisions: jsonSafe(structuredClone(s.decisions ?? [])),
    ...(s.reason !== undefined ? { reason: s.reason } : {}),
  };
}
export function taskValidator(rt: ModuleRuntime, validateReuse?: (t: Task) => void) {
  return (t: Task) => {
    resolveExecutor(rt, t.agent);
    if (t.reuse) {
      if (!validateReuse) throw Error('INVALID_REUSE');
      validateReuse(t);
    }
  };
}
/**
 * Run one planning agent invocation against the shared round state. Questions, answers and
 * decisions stay on that state so a restart reuses the same instance and consumes an answer once.
 */
export async function planDraft(
  rt: ModuleRuntime,
  ctx: Execution,
  s: Planning,
  design: DesignSpec,
  options: {
    material?: PlanningMaterial;
    planner?: string;
    validateReuse?: (t: Task) => void;
  } = {},
): Promise<Outcome> {
  const validate = taskValidator(rt, options.validateReuse);
  const settle = (wait: Wait): Finished | undefined => {
    if (wait.kind !== 'interaction') return;
    const question = s.questions?.find((item) => item.id === wait.id);
    if (!question) return;
    const answers = rt.result(ctx.slot, wait.id, wait.prompt);
    if (!answers) return;
    if (!question.decision) {
      const decision: Decision = {
        id: 'D-' + wait.id,
        answerRef: wait.id,
        version: s.version,
        question: question.problem,
        text: answers
          .map((answer, i) => (wait.prompt.questions[i]?.question ?? '') + ' ' + (answer.join('、') || '已跳过'))
          .join('\n'),
      };
      question.answer = answers.flat();
      question.decision = decision;
      (s.decisions ??= []).push(decision);
      rt.log(ctx.slot, 'plan.decision', {
        planVersion: s.version,
        ...decision,
        impact: question.impact,
        options: question.options,
      });
      ctx.save('plan.question');
    }
    return ok({ decision: question.decision, action: '记录用户决定后继续完善计划' });
  };
  const material = options.material;
  const { agent, inv, outcome } = await rt.agent(ctx, {
    key: 'plan-' + s.version,
    task: JSON.stringify({
      goal: '拆分任务并覆盖全部验收条件，提交可执行计划',
      design: material?.design ?? specIndex(design),
      version: s.version,
      reason: s.reason,
      draft: s.draft.tasks,
      templates: material?.templates ?? rt.roles(),
      decisions: s.decisions?.length ? s.decisions : (material?.decisions ?? []),
      questions: s.questions ?? [],
      ...(material ? { acceptance: material.acceptance } : {}),
    }),
    definition: readonlyRole(
      rt.role(String(options.planner ?? ctx.node.config.planner ?? 'planner')),
    ),
    extra: (_, i) => [
      ...specReaderTools({ design }),
      ...planningTools(i, s.draft, ref(s), design, validate, s),
    ],
    settle,
  });
  if (outcome.status !== 'completed') return outcome;
  await rt.releaseRole(agent.id, ctx.slot.id);
  // Chat text alone never counts: only finalize_plan commits a formal plan.
  const plan = inv.commits.plan?.value as TaskPlan | undefined;
  if (!plan) return missing;
  return { status: 'completed', output: { plan } };
}
export async function planTasks(
  rt: ModuleRuntime,
  ctx: Execution,
  s: Planning,
  design: DesignSpec,
  validateReuse?: (t: Task) => void,
): Promise<Outcome> {
  const outcome = await planDraft(rt, ctx, s, design, {
    planner: String(ctx.node.config.planner ?? 'planner'),
    ...(validateReuse ? { validateReuse } : {}),
  });
  if (outcome.status !== 'completed') return outcome;
  const plan = (outcome.output as Values).plan as TaskPlan;
  checkPlan(plan, design, taskValidator(rt, validateReuse));
  rt.document(ctx, {
    source: ref(plan),
    group: design.requirementSpec?.id ?? design.id,
    title: design.title,
    kind: 'task',
    markdown: renderPlan(plan),
    value: plan,
  });
  return outcome;
}
export const plannerForm = {
  planner: {
    title: '编排器模板',
    resource: 'agent-templates',
    type: 'string',
    default: 'planner',
  },
};
export function planning(rt?: ModuleRuntime): Handler {
  return {
    version: 1,
    title: '任务编排',
    ports: () => ({
      inputs: { design: 'DesignSpec', reason: 'JSON?' },
      outputs: { plan: 'TaskPlan' },
    }),
    form: plannerForm,
    validate(c) {
      rt?.role(String(c.planner ?? 'planner'));
    },
    async execute(ctx) {
      if (ctx.signal.aborted) return { status: 'cancelled' };
      if (ctx.paused()) return { status: 'paused' };
      const design = ctx.input.design as DesignSpec;
      const state = (ctx.slot.state.planning ??= round(undefined, ctx.input.reason)) as Planning;
      const child = ctx.slot.child;
      if (!child) {
        if (ctx.paused()) return { status: 'paused' };
        return {
          status: 'expand',
          graph: planningGraph(state.id, state.version),
          input: {
            design,
            ...(ctx.input.reason !== undefined ? { reason: ctx.input.reason } : {}),
          },
          version: 1,
          limit: 1,
        };
      }
      if (child.status === 'cancelled') return { status: 'cancelled' };
      if (child.status === 'blocked') return { status: 'blocked', reason: child.reason ?? 'BLOCKED' };
      if (child.status !== 'completed') return { status: 'failed', reason: child.reason ?? 'CHILD_FAILED' };
      // The exit only publishes a plan that passed the independent verification stage.
      const plan = child.output?.plan as TaskPlan | undefined;
      if (!plan) return { status: 'failed', reason: 'MISSING_REQUIRED_OUTPUT' };
      checkPlan(plan, design, taskValidator(rt!));
      return { status: 'completed', output: { plan } };
    },
  };
}
export { planningGraph } from './graph';
export function toGraph(plan: TaskPlan): Graph {
  const tasks = order(plan.tasks);
  const g: Graph = {
    nodes: [
      {
        id: 'baseline',
        type: 'start',
        config: { outputs: { base: 'String' } },
      },
    ],
    edges: [],
  };
  const connect = (from: string, output: string, to: string, input: string) =>
    g.edges.push({ kind: 'data', from: [from, output], to: [to, input] });
  for (const t of tasks) {
    const id = t.id;
    const config = {
      taskId: id,
      planId: plan.id,
      version: plan.version,
    };
    g.nodes.push(
      {
        id: 'prepare-' + id,
        type: 'module',
        label: '准备 ' + t.title,
        config: {
          ...config,
          name: 'task-prepare',
          dependencies: t.dependencies,
        },
      },
      {
        id,
        type: 'agent',
        label: t.title,
        config: { ...config, execution: true },
      },
      {
        id: 'collect-' + id,
        type: 'module',
        label: '收集 ' + t.title,
        config: { ...config, name: 'task-collect' },
      },
    );
    connect('baseline', 'base', 'prepare-' + id, 'base');
    for (const dep of t.dependencies) connect('collect-' + dep, 'result', 'prepare-' + id, dep);
    connect('prepare-' + id, 'work', id, 'work');
    connect(id, 'submission', 'collect-' + id, 'submission');
    connect('collect-' + id, 'result', 'results', id);
  }
  g.nodes.push({
    id: 'results',
    type: 'end',
    config: { inputs: Object.fromEntries(tasks.map((t) => [t.id, 'JSON'])) },
  });
  return g;
}
