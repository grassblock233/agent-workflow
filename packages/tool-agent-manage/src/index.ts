import { define, implement, fail, ok, schema, type Finished, type Result, type Tool } from '@weave/tool';
type Scope = {
  owner: string;
  templates: string[];
  temporary?: boolean;
  members: string[];
  released: string[];
  create: (definition: { template?: string; role?: string }) => Promise<string> | string;
  stop: (id: string) => void | Promise<void>;
  release: (id: string) => void | Promise<void>;
};
export function agentManagement(scope: Scope) {
  const id = { type: 'string', minLength: 1 };
  return [
    define<{ template?: string; role?: string }>(
      'create_agent',
      '按授权模板或临时只读角色创建模块内实例',
      schema({ template: id, role: id }, []),
      async (definition) => {
        if (
          !!definition.template === !!definition.role ||
          (definition.template
            ? !scope.templates.includes(definition.template)
            : !scope.temporary || !definition.role?.trim())
        )
          return fail('FORBIDDEN');
        const id = await scope.create(definition);
        if (!id || id === scope.owner || scope.members.includes(id) || scope.released.includes(id))
          return fail('INVALID_INSTANCE');
        scope.members.push(id);
        return ok({ id });
      },
    ),
    ...(['stop', 'release'] as const).map((action) =>
      define<{ id: string }>(
        action + '_agent',
        action === 'stop' ? '停止当前调用' : '回收本模块的实例',
        schema({ id }),
        async ({ id }) => {
          if (id === scope.owner || !scope.members.includes(id)) return fail('FORBIDDEN');
          if (scope.released.includes(id))
            return action === 'release' ? ok({ id, released: true }) : fail('RELEASED');
          await scope[action](id);
          if (action === 'release') scope.released.push(id);
          return ok({ id });
        },
      ),
    ),
  ];
}

export type TeamMemberView = {
  id: string;
  role: string;
  template?: string;
  status: 'idle' | 'running' | 'released';
  tools: string[];
  model?: string;
  latest?: { id: string; task: string; status: string; text?: string; error?: string };
};

/**
 * Host operations behind the member-management tools. Authorization, limits, model and tool
 * restrictions stay in the host; this package only shapes parameters and tool results.
 */
export type TeamScope = {
  owner: string;
  list: () => TeamMemberView[];
  create: (input: { template?: string; role?: string }) => Finished;
  assign: (input: { id: string; task: string }, call: { key: string }) => Result;
  collect: (input: { id: string }) => Finished;
  stop: (input: { id: string }) => Finished | Promise<Finished>;
  remove: (input: { id: string }) => Finished | Promise<Finished>;
};

export const teamGuidance = {
  id: 'agent-team',
  order: 340,
  render(available: ReadonlySet<string>) {
    const instructions: string[] = [];
    if (available.has('assign_agent')) instructions.push('分派时明确成员职责、输入和可核对的交付要求。');
    if (available.has('collect_agent'))
      instructions.push('收集成员结果时检查状态、缺项和相互矛盾的结论，再整合成果。');
    return instructions.join('');
  },
};

/**
 * Tools for a SuperAgent that manages members of its current subgraph. A host binds them only
 * when the AgentDefinition declares `agentManage` and the enclosing frame allows management.
 */
const id = { type: 'string', minLength: 1, maxLength: 128 };
const task = { type: 'string', pattern: '\\S', maxLength: 20000 };

const listAgentsDefinition = {
  name: 'list_agents',
  description: '列出当前管理范围内的成员、状态与最近一次任务结果。',
  parameters: schema({}),
};

const createAgentDefinition = {
  name: 'create_agent',
  description: '按获准模板或临时只读角色创建成员。模板与角色二选一；成员工具不超出当前工程与你的授权。',
  parameters: schema({ template: id, role: id }, []),
};

const assignAgentDefinition = {
  name: 'assign_agent',
  description: '向成员分派任务并等待完成，返回成员正文与命名输出。同一成员同一时间只运行一个任务。',
  parameters: schema({ id, task }, ['id', 'task']),
};

const collectAgentDefinition = {
  name: 'collect_agent',
  description: '读取成员最近一次任务的结果；任务仍运行或待执行时返回当前状态。',
  parameters: schema({ id }),
};

const stopAgentDefinition = {
  name: 'stop_agent',
  description: '停止成员当前运行的任务，保留成员身份和历史。',
  parameters: schema({ id }),
};

const removeAgentDefinition = {
  name: 'remove_agent',
  description:
    '移除成员；忙碌成员先停止再回收，历史保留在本次运行记录中。不能移除自己或其他子图的成员。',
  parameters: schema({ id }),
};

export const teamDefinitions = [
  listAgentsDefinition,
  createAgentDefinition,
  assignAgentDefinition,
  collectAgentDefinition,
  stopAgentDefinition,
  removeAgentDefinition,
];

export function agentTeam(scope: TeamScope): Tool[] {
  return [
    implement(listAgentsDefinition, () =>
      ok({
        ...(scope.owner ? { self: scope.owner } : {}),
        members: scope.list(),
      }),
    ),
    implement<{ template?: string; role?: string }>(createAgentDefinition, (input) => {
      if (!!input.template === !!input.role) return fail('INVALID_ARGUMENTS');
      return scope.create(input);
    }),
    implement<{ id: string; task: string }>(
      assignAgentDefinition,
      (input, call) => scope.assign(input, { key: call.key }),
      { concurrency: 'parallel', guidance: teamGuidance },
    ),
    implement<{ id: string }>(collectAgentDefinition, (input) => scope.collect(input), {
      guidance: teamGuidance,
    }),
    implement<{ id: string }>(stopAgentDefinition, async (input) => await scope.stop(input)),
    implement<{ id: string }>(removeAgentDefinition, async (input) => await scope.remove(input)),
  ];
}
