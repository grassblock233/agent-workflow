import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { validateAgentDefinition } from '@weave/agent-node';
import type { Extensions, Service } from '@weave/core';
import type { Request } from '@weave/llm-api';
import { modules, records, stages } from '@weave/workflow-modules';
import type { ModuleRuntime } from '@weave/workflow-modules/shared';
import { answer, call } from '../fixtures/model';
import { environment, reply } from '../fixtures/business';
import { commitBoundary, reuseInstances } from '../fixtures/capability-modules';

const counterFixture = fileURLToPath(new URL('../fixtures/mcp-counter.mjs', import.meta.url));
const budgetFixture = fileURLToPath(new URL('../fixtures/mcp-budget.mjs', import.meta.url));

type TestEntry = {
  call: { id: string; name: string; arguments: Record<string, unknown> };
  result?: { status: string; code?: string; data?: unknown; modelContent?: string };
  modelContent?: string;
};

function testExtensions(): Extensions {
  return {
    strictForms: true,
    stages,
    records,
    modules: (rt) => ({
      ...modules(rt),
      'capability-commit-boundary': commitBoundary(rt as ModuleRuntime),
      'capability-reuse': reuseInstances(rt as ModuleRuntime),
    }),
  };
}

function workflow(template: string) {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'agent', type: 'agent', config: { template } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
    ],
  } as any;
}

function sequentialWorkflow(template: string) {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'first', type: 'agent', config: { template } },
      { id: 'second', type: 'agent', config: { template } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['first', 'task'] },
      { kind: 'data', from: ['first', 'text'], to: ['second', 'task'] },
      { kind: 'data', from: ['second', 'text'], to: ['end', 'text'] },
    ],
  } as any;
}

function moduleWorkflow(template: string, moduleName: string) {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'run', type: 'module', config: { name: moduleName, implementation: 1 } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['run', 'task'] },
      { kind: 'data', from: ['run', 'text'], to: ['end', 'text'] },
    ],
  } as any;
}

const toolNames = (request: Request | undefined) => request?.tools?.map((tool) => tool.name) ?? [];
const messageText = (request: Request | undefined) => JSON.stringify(request?.messages ?? []);

function counterLines(path: string) {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error('timeout waiting for ' + label);
}

function updateWorkspace(s: Service, workspaceId: string, patch: Record<string, unknown>) {
  const current = s.library.current('workspaces', workspaceId);
  return s.library.publish('workspaces', { ...current.value, ...patch } as any, current.id, current.version);
}

function entries(s: Service, runId: string): TestEntry[] {
  const job = s.load(runId) as unknown as {
    agents: Record<
      string,
      {
        invocations: { requests: { batch?: { entries: TestEntry[] } }[] }[];
      }
    >;
  };
  return Object.values(job.agents).flatMap((agent) =>
    agent.invocations.flatMap((invocation) =>
      invocation.requests.flatMap((request) => request.batch?.entries ?? []),
    ),
  );
}

function entryById(s: Service, runId: string, callId: string) {
  const found = entries(s, runId).find((item) => item.call.id === callId);
  assert.ok(found, `missing tool entry ${callId}`);
  return found!;
}

type McpSetup = {
  fixture?: string;
  env?: Record<string, string>;
  toolLoading?: 'on-demand' | 'eager';
  grant?: Record<string, Record<string, string>>;
  write?: boolean;
  exception?: boolean;
  credential?: { ref: string; secret?: string };
};

async function setupMcp(t: TestContext, s: Service, workspaceId: string, options: McpSetup = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'weave-capability-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const counter = join(dir, 'calls.log');
  const connectionId = 'conn-mock';
  if (options.credential)
    s.capabilities.setMcpCredential(options.credential.ref, options.credential.secret ?? 'secret-v1');
  const applied = await s.capabilities.applyMcp({
    connectionId,
    name: 'mock',
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [options.fixture ?? counterFixture],
      env: { MCP_COUNTER: counter, ...(options.env ?? {}) },
    },
    toolLoading: options.toolLoading ?? 'on-demand',
    enabled: false,
  });
  updateWorkspace(s, workspaceId, {
    ...(options.write === false ? { write: false } : {}),
    mcpBindings: { mock: { connectionId, targetDigest: applied.fingerprint } },
    mcpGrants: options.grant ?? { mock: { echo: 'allow' } },
    ...(options.exception
      ? { readOnlyMcpExceptions: [{ serverId: 'mock', targetDigest: applied.fingerprint }] }
      : {}),
  });
  await s.capabilities.enableMcp(connectionId, 1);
  return {
    counter,
    connectionId,
    fingerprint: applied.fingerprint,
    configVersion: s.capabilities.mcpConfig(connectionId)!.version,
  };
}

test('角色保存拒绝非内置工具，内联 optionalTools 不会向模型暴露能力工具', async (t) => {
  const { s, root, workspaceId, requests } = environment(t, [answer('完成')]);
  t.after(() => s.close());
  assert.doesNotThrow(() =>
    validateAgentDefinition({
      name: '自定义工具角色',
      systemPrompt: '使用模块自定义工具。',
      tools: ['custom_tool'],
    }),
  );
  assert.throws(
    () =>
      s.library.publish('agent-templates', {
        name: '越权全局角色',
        systemPrompt: '尝试声明能力工具。',
        tools: ['skill'],
      }),
    /INVALID_AGENT_TEMPLATE/,
  );
  assert.throws(
    () =>
      s.library.publish('agent-templates', {
        name: '越权可选工具角色',
        systemPrompt: '尝试声明能力工具。',
        optionalTools: ['mcp__mock__echo'],
      }),
    /INVALID_AGENT_TEMPLATE/,
  );
  const projectDir = join(root, 'boundary-project');
  mkdirSync(projectDir);
  const project = s.projects.create({ name: '边界工程', path: projectDir });
  assert.throws(
    () =>
      s.projects.createAgent(project.id, {
        id: 'bad-role',
        value: {
          name: '越权工程角色',
          systemPrompt: '尝试声明能力工具。',
          tools: ['read_file'],
          optionalTools: ['read_skill_resource'],
        },
      }),
    /INVALID_AGENT_TEMPLATE/,
  );
  const graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'agent',
        type: 'agent',
        config: {
          definition: {
            name: '内联角色',
            systemPrompt: '只使用内置工具。',
            tools: ['read_file'],
            optionalTools: ['skill', 'read_skill_resource', 'mcp__mock__echo', 'grep'],
          },
        },
      },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
    ],
  } as any;
  const workflowId = s.library.publish('workflows', { name: '内联能力边界', graph }, 'inline-boundary').id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '你好' } }).id;
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  const names = toolNames(requests[0]);
  assert.ok(names.includes('read_file'), JSON.stringify(names));
  assert.ok(names.includes('grep'), JSON.stringify(names));
  assert.ok(!names.includes('skill'), JSON.stringify(names));
  assert.ok(!names.includes('read_skill_resource'), JSON.stringify(names));
  assert.ok(!names.some((name) => name.startsWith('mcp__')), JSON.stringify(names));
});

test('动态成员能力上限：越权必需技能/MCP 拒绝，可选剔除，相同绑定可继承', async (t) => {
  const { s, dir, workspaceId } = environment(t, [
    answer(
      '',
      call('create_agent', { template: 'child-skill-required' }, 's-req'),
      call('create_agent', { template: 'child-skill-optional' }, 's-opt'),
      call('create_agent', { template: 'child-skill-same' }, 's-same'),
      call('create_agent', { template: 'child-mcp-required' }, 'm-req'),
      call('create_agent', { template: 'child-mcp-optional' }, 'm-opt'),
      call('create_agent', { template: 'child-mcp-same' }, 'm-same'),
    ),
    answer('完成'),
  ]);
  t.after(() => s.close());
  for (const id of ['mgr-skill', 'other-skill']) {
    const skillDir = join(dir, '.agents', 'skills', id);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: ${id}\ndescription: ${id} 描述\n---\n\n${id} 正文\n`,
    );
  }
  const mcp = await setupMcp(t, s, workspaceId, { toolLoading: 'on-demand' });
  s.library.publish(
    'agent-templates',
    {
      name: '管理者',
      systemPrompt: '管理成员。',
      tools: [],
      agentManage: true,
      maxSteps: 20,
      skills: [{ id: 'mgr-skill', source: 'project-agents', mode: 'auto', required: true }],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    'manager-role',
  );
  const definitions: Record<string, any> = {
    'child-skill-required': {
      name: '越权技能必需',
      systemPrompt: '处理任务。',
      tools: [],
      skills: [{ id: 'other-skill', source: 'project-agents', mode: 'auto', required: true }],
    },
    'child-skill-optional': {
      name: '越权技能可选',
      systemPrompt: '处理任务。',
      tools: [],
      skills: [{ id: 'other-skill', source: 'project-agents', mode: 'auto', required: false }],
    },
    'child-skill-same': {
      name: '继承技能',
      systemPrompt: '处理任务。',
      tools: [],
      skills: [{ id: 'mgr-skill', source: 'project-agents', mode: 'auto', required: true }],
    },
    'child-mcp-required': {
      name: '越权 MCP 必需',
      systemPrompt: '处理任务。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['write_note'], loading: 'direct', required: true }],
    },
    'child-mcp-optional': {
      name: '越权 MCP 可选',
      systemPrompt: '处理任务。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['write_note'], loading: 'direct', required: false }],
    },
    'child-mcp-same': {
      name: '继承 MCP',
      systemPrompt: '处理任务。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
  };
  for (const [id, value] of Object.entries(definitions)) s.library.publish('agent-templates', value, id);
  const workflowId = s.library.publish(
    'workflows',
    { name: '成员能力上限流程', graph: workflow('manager-role') },
    'member-capability-boundary',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '创建成员' } }).id;
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  for (const id of ['s-req', 'm-req']) {
    const item = entryById(s, runId, id);
    assert.equal(item.result?.status, 'error', id);
    assert.equal((item.result as { code?: string } | undefined)?.code, 'CAPABILITY_ESCALATION', id);
  }
  const created = Object.fromEntries(
    ['s-opt', 's-same', 'm-opt', 'm-same'].map((id) => [
      id,
      ((entryById(s, runId, id).result as { data?: { id?: string } } | undefined)?.data?.id ?? ''),
    ]),
  );
  assert.deepEqual(created, { 's-opt': 'M1', 's-same': 'M2', 'm-opt': 'M3', 'm-same': 'M4' });
  const job = s.load(runId) as unknown as {
    teams?: Record<string, { members: { id: string; definition: any }[] }>;
  };
  const team = Object.values(job.teams ?? {}).find((scope) =>
    scope.members.some((member) => member.id === 'M1'),
  );
  assert.ok(team, 'missing team');
  const members = Object.fromEntries(team!.members.map((member) => [member.id, member]));
  assert.equal(members.M1.definition.skills, undefined);
  assert.deepEqual(members.M2.definition.skills, definitions['child-skill-same'].skills);
  assert.equal(members.M3.definition.mcp, undefined);
  assert.deepEqual(members.M4.definition.mcp, definitions['child-mcp-same'].mcp);
  assert.deepEqual(counterLines(mcp.counter), []);
});

test('提交 submit_task_result/submit_review/report_blocker 后再调用 MCP 被拒绝且不发送调用', async (t) => {
  const responses = [
    answer('', call('submit_task_result', { summary: '已完成', files: [], checks: [] }, 'commit-result')),
    answer('', call('mcp__mock__echo', { text: 'result' }, 'echo-result')),
    answer('完成'),
    answer('', call('submit_review', { candidate: 'candidate-1', passed: true, summary: '通过', checks: [] }, 'commit-review')),
    answer('', call('mcp__mock__echo', { text: 'review' }, 'echo-review')),
    answer('完成'),
    answer('', call('report_blocker', { reason: '外部阻塞', affected: [], evidence: [], progress: '未开始' }, 'commit-blocker')),
    answer('', call('mcp__mock__echo', { text: 'blocker' }, 'echo-blocker')),
    answer('完成'),
  ];
  const { s, workspaceId } = environment(t, responses, { extensions: testExtensions() });
  t.after(() => s.close());
  const mcp = await setupMcp(t, s, workspaceId, { toolLoading: 'on-demand' });
  s.library.publish(
    'agent-templates',
    {
      name: '提交边界角色',
      systemPrompt: '提交后停止外部调用。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'direct', required: true }],
    },
    'mcp-committer',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '提交边界流程', graph: moduleWorkflow('mcp-committer', 'capability-commit-boundary') },
    'commit-boundary-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '检查提交边界' } }).id;
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  for (const id of ['commit-result', 'commit-review', 'commit-blocker']) {
    assert.equal(entryById(s, runId, id).result?.status, 'success', id);
  }
  for (const id of ['echo-result', 'echo-review', 'echo-blocker']) {
    const item = entryById(s, runId, id);
    assert.equal(item.result?.status, 'error', id);
    assert.equal((item.result as { code?: string } | undefined)?.code, 'FORBIDDEN', id);
  }
  assert.deepEqual(counterLines(mcp.counter), []);
});

test('只读工作区默认拒绝 MCP，匹配目标的例外授权后可调用，撤权或停用后拒绝', async (t) => {
  const responses = [
    answer('完成'),
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'ro-load')),
    answer('', call('mcp__mock__echo', { text: 'allowed' }, 'ro-echo')),
    answer('完成'),
  ];
  const { s, workspaceId, requests } = environment(t, responses);
  t.after(() => s.close());
  const mcp = await setupMcp(t, s, workspaceId, {
    toolLoading: 'on-demand',
    write: false,
    grant: { mock: { echo: 'allow' } },
  });
  s.library.publish(
    'agent-templates',
    {
      name: '只读可选 MCP',
      systemPrompt: '检查只读限制。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: false }],
    },
    'readonly-optional',
  );
  s.library.publish(
    'agent-templates',
    {
      name: '只读必需 MCP',
      systemPrompt: '调用外部工具。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    'readonly-required',
  );
  const optionalFlow = s.library.publish(
    'workflows',
    { name: '只读可选流程', graph: workflow('readonly-optional') },
    'readonly-optional-flow',
  ).id;
  const requiredFlow = s.library.publish(
    'workflows',
    { name: '只读必需流程', graph: workflow('readonly-required') },
    'readonly-required-flow',
  ).id;
  const start = (workflowId: string) => {
    const runId = s.start({ workspaceId, workflowId, inputs: { task: '只读检查' } }).id;
    return { runId };
  };
  // 可选绑定在只读工作区无例外时运行继续，但不暴露任何 MCP 工具。
  const optionalRun = start(optionalFlow).runId;
  await s.idle();
  assert.equal(s.snapshot(optionalRun).status, 'completed', s.snapshot(optionalRun).reason);
  assert.ok(!toolNames(requests[0]).some((name) => name.startsWith('mcp__')));
  assert.deepEqual(counterLines(mcp.counter), []);
  // 必需绑定默认在预检阶段被拒绝。
  const blockedRun = start(requiredFlow).runId;
  await s.idle();
  assert.equal(s.snapshot(blockedRun).status, 'failed');
  assert.match(s.snapshot(blockedRun).reason ?? '', /MCP_FORBIDDEN/);
  // 指纹不匹配的例外不能放行。
  updateWorkspace(s, workspaceId, {
    readOnlyMcpExceptions: [{ serverId: 'mock', targetDigest: 'wrong-digest' }],
  });
  const wrongExceptionRun = start(requiredFlow).runId;
  await s.idle();
  assert.equal(s.snapshot(wrongExceptionRun).status, 'failed');
  assert.match(s.snapshot(wrongExceptionRun).reason ?? '', /MCP_FORBIDDEN/);
  // 匹配指纹并授权后可以调用。
  updateWorkspace(s, workspaceId, {
    readOnlyMcpExceptions: [{ serverId: 'mock', targetDigest: mcp.fingerprint }],
  });
  const allowedRun = start(requiredFlow).runId;
  await s.idle();
  assert.equal(s.snapshot(allowedRun).status, 'completed', s.snapshot(allowedRun).reason);
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
  assert.equal(entryById(s, allowedRun, 'ro-echo').result?.status, 'success');
  // 撤权后拒绝。
  updateWorkspace(s, workspaceId, { mcpGrants: { mock: { echo: 'deny' } } });
  const revokedRun = start(requiredFlow).runId;
  await s.idle();
  assert.equal(s.snapshot(revokedRun).status, 'failed');
  assert.match(s.snapshot(revokedRun).reason ?? '', /MCP_FORBIDDEN/);
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
  // 停用后拒绝。
  updateWorkspace(s, workspaceId, { mcpGrants: { mock: { echo: 'allow' } } });
  const current = s.capabilities.mcpConfig(mcp.connectionId)!;
  await s.capabilities.disableMcp(mcp.connectionId, current.version);
  const disabledRun = start(requiredFlow).runId;
  await s.idle();
  assert.equal(s.snapshot(disabledRun).status, 'failed');
  assert.match(s.snapshot(disabledRun).reason ?? '', /MCP_DISABLED/);
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
});

test('MCP 停用后重新启用，同一实例连续调用会重新建立 lease', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'load-before')),
    answer('', call('mcp__mock__echo', { text: 'before' }, 'echo-before')),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '暂停' }] }, 'pause')),
    answer('', call('mcp__mock__echo', { text: 'after' }, 'echo-after')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const mcp = await setupMcp(t, s, workspaceId, { toolLoading: 'on-demand' });
  s.library.publish(
    'agent-templates',
    {
      name: '重新连接角色',
      systemPrompt: '调用外部工具。',
      tools: ['ask_user'],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    'reconnect-role',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '重新连接流程', graph: workflow('reconnect-role') },
    'reconnect-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '重新连接' } }).id;
  await s.idle();
  const waiting = s.snapshot(runId);
  assert.equal(waiting.status, 'waiting');
  const question = waiting.interactions.find((item) => item.status === 'Pending' && item.kind === 'business');
  assert.ok(question);
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
  const config = s.capabilities.mcpConfig(mcp.connectionId)!;
  const disabled = await s.capabilities.disableMcp(mcp.connectionId, config.version);
  await s.capabilities.enableMcp(mcp.connectionId, disabled.config.version);
  reply(s, question!, '继续');
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.deepEqual(counterLines(mcp.counter), ['echo', 'echo']);
  assert.equal(entryById(s, runId, 'echo-before').result?.status, 'success');
  assert.equal(entryById(s, runId, 'echo-after').result?.status, 'success');
  assert.equal(Object.keys((s.load(runId) as unknown as { agents: object }).agents).length, 1);
});

test('修改 MCP 目标指纹后，进行中的调用被拒绝且新运行报 TARGET_CHANGED', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'target-load')),
    answer('', call('mcp__mock__echo', { text: 'before' }, 'target-before')),
    answer('', call('ask_user', { questions: [{ type: 'text', question: '暂停' }] }, 'target-pause')),
    answer('', call('mcp__mock__echo', { text: 'after' }, 'target-after')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const mcp = await setupMcp(t, s, workspaceId, { toolLoading: 'on-demand' });
  s.library.publish(
    'agent-templates',
    {
      name: '目标变更角色',
      systemPrompt: '调用外部工具。',
      tools: ['ask_user'],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    'target-role',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '目标变更流程', graph: workflow('target-role') },
    'target-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '目标变更' } }).id;
  await s.idle();
  const waiting = s.snapshot(runId);
  assert.equal(waiting.status, 'waiting');
  const question = waiting.interactions.find((item) => item.status === 'Pending' && item.kind === 'business');
  assert.ok(question);
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
  const config = s.capabilities.mcpConfig(mcp.connectionId)!;
  const { version, ...rest } = config;
  const transport = rest.transport as any;
  await s.capabilities.applyMcp(
    {
      ...rest,
      transport: { ...transport, env: { ...(transport.env ?? {}), MCP_EXTRA: 'changed' } },
    },
    version,
  );
  reply(s, question!, '继续');
  await s.idle();
  const after = entryById(s, runId, 'target-after');
  assert.equal(after.result?.status, 'error');
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
  const nextRun = s.start({ workspaceId, workflowId, inputs: { task: '新的运行' } }).id;
  await s.idle();
  const failed = s.snapshot(nextRun);
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason ?? '', /TARGET_CHANGED/);
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
});

test('审批等待期间轮换凭据后，旧审批不发送调用，新请求重新授权后可继续', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'cred-load')),
    answer('', call('mcp__mock__echo', { text: 'old' }, 'echo-old')),
    answer('', call('mcp__mock__echo', { text: 'new' }, 'echo-new')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const mcp = await setupMcp(t, s, workspaceId, {
    toolLoading: 'on-demand',
    grant: { mock: { echo: 'ask' } },
    credential: { ref: 'token', secret: 'secret-v1' },
    env: { MCP_TOKEN: '${credential:token}' },
  });
  s.library.publish(
    'agent-templates',
    {
      name: '凭据轮换角色',
      systemPrompt: '调用外部工具。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    'credential-role',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '凭据轮换流程', graph: workflow('credential-role') },
    'credential-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '轮换凭据' } }).id;
  await s.idle();
  const waiting = s.snapshot(runId);
  assert.equal(waiting.status, 'waiting');
  const first = waiting.interactions.find((item) => item.status === 'Pending' && item.kind === 'approval');
  assert.ok(first);
  assert.deepEqual(counterLines(mcp.counter), []);
  const statusBefore = s.capabilities.mcp.status(mcp.connectionId)!;
  const rotated = s.capabilities.setMcpCredential('token', 'secret-v2', 1);
  assert.equal(rotated.version, 2);
  await waitFor(() => {
    const status = s.capabilities.mcp.status(mcp.connectionId);
    return (
      !!status &&
      status.generation > statusBefore.generation &&
      status.state !== 'connecting' &&
      status.state !== 'reconnecting'
    );
  }, 'MCP credential refresh');
  reply(s, first!, '允许');
  await s.idle();
  const secondView = s.snapshot(runId);
  assert.equal(secondView.status, 'waiting');
  const second = secondView.interactions.find((item) => item.status === 'Pending' && item.kind === 'approval');
  assert.ok(second);
  assert.deepEqual(counterLines(mcp.counter), []);
  assert.equal((entryById(s, runId, 'echo-old').result as { code?: string } | undefined)?.code, 'TARGET_CHANGED');
  reply(s, second!, '允许');
  await s.idle();
  const done = s.snapshot(runId);
  assert.equal(done.status, 'completed', done.reason);
  assert.deepEqual(counterLines(mcp.counter), ['echo']);
  assert.equal(entryById(s, runId, 'echo-new').result?.status, 'success');
  assert.match(entryById(s, runId, 'echo-new').modelContent ?? '', /called echo: new/);
});

test('运行开始后修改技能正文，尚未创建的节点实例应使用运行开始固定的旧内容', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [
    answer('', call('ask_user', { questions: [{ type: 'text', question: '暂停' }] }, 'snap-pause')),
    answer('第一个节点完成'),
    answer('', call('skill', { name: 'snap' }, 'load-second')),
    answer('第二个节点完成'),
  ]);
  t.after(() => s.close());
  const skillDir = join(dir, '.agents', 'skills', 'snap');
  mkdirSync(skillDir, { recursive: true });
  const writeBody = (body: string) =>
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: snap\ndescription: 快照技能\n---\n\n${body}\n`,
    );
  writeBody('旧正文');
  s.library.publish(
    'agent-templates',
    {
      name: '快照查看者',
      systemPrompt: '按需加载技能。',
      tools: ['ask_user'],
      skills: [{ id: 'snap', source: 'project-agents', mode: 'auto', required: true }],
    },
    'snap-viewer',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '快照固定流程', graph: sequentialWorkflow('snap-viewer') },
    'snapshot-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '检查快照' } }).id;
  await s.idle();
  const waiting = s.snapshot(runId);
  assert.equal(waiting.status, 'waiting');
  const question = waiting.interactions.find((item) => item.status === 'Pending' && item.kind === 'business');
  assert.ok(question);
  writeBody('新正文');
  reply(s, question!, '继续');
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  const job = s.load(runId) as unknown as {
    agents: Record<string, { invocations: { input: string }[]; capabilities?: any }>;
  };
  const second = Object.values(job.agents).find((agent) =>
    agent.invocations.some((invocation) => invocation.input === '第一个节点完成'),
  );
  assert.ok(second, 'missing second node instance');
  assert.match(
    second!.capabilities?.skills?.bound?.[0]?.content ?? '',
    /旧正文/,
    '尚未创建的节点实例应使用运行开始固定的技能正文',
  );
  assert.match(messageText(requests.at(-1)), /旧正文/);
  assert.ok(!messageText(requests.at(-1)).includes('新正文'));
});

test('运行开始后放宽 MCP 授权，尚未创建的节点实例仍受运行开始授权上限约束', async (t) => {
  const { s, workspaceId } = environment(t, [
    answer('', call('ask_user', { questions: [{ type: 'text', question: '暂停' }] }, 'relax-pause')),
    answer('第一个节点完成'),
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'relax-load')),
    answer('', call('mcp__mock__echo', { text: 'after-relax' }, 'relax-echo')),
    answer('第二个节点完成'),
  ]);
  t.after(() => s.close());
  const mcp = await setupMcp(t, s, workspaceId, {
    toolLoading: 'on-demand',
    grant: { mock: { echo: 'ask' } },
  });
  s.library.publish(
    'agent-templates',
    {
      name: '授权上限角色',
      systemPrompt: '按需调用外部工具。',
      tools: ['ask_user'],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
    'relax-role',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '授权上限流程', graph: sequentialWorkflow('relax-role') },
    'relax-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '检查授权上限' } }).id;
  await s.idle();
  const waiting = s.snapshot(runId);
  assert.equal(waiting.status, 'waiting');
  const question = waiting.interactions.find((item) => item.status === 'Pending' && item.kind === 'business');
  assert.ok(question);
  updateWorkspace(s, workspaceId, { mcpGrants: { mock: { echo: 'allow' } } });
  reply(s, question!, '继续');
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(
    view.status,
    'waiting',
    `尚未创建的节点实例应继续受运行开始时的 ask 授权上限约束，实际状态：${view.status}`,
  );
  assert.ok(view.interactions.some((item) => item.status === 'Pending' && item.kind === 'approval'));
  assert.deepEqual(counterLines(mcp.counter), []);
});

test('已创建实例复用不继承其他实例的已加载技能集合', async (t) => {
  const { s, dir, workspaceId, requests } = environment(
    t,
    [
      answer('A首次完成'),
      answer('', call('skill', { name: 'iso' }, 'load-b')),
      answer('B加载完成'),
      answer('A复用完成'),
    ],
    { extensions: testExtensions() },
  );
  t.after(() => s.close());
  const skillDir = join(dir, '.agents', 'skills', 'iso');
  mkdirSync(join(skillDir, 'references'), { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: iso\ndescription: 实例隔离技能\n---\n\n隔离正文\n',
  );
  writeFileSync(join(skillDir, 'references', 'note.md'), '隔离资源');
  s.library.publish(
    'agent-templates',
    {
      name: '隔离查看者',
      systemPrompt: '按需加载技能。',
      tools: ['read_file'],
      skills: [{ id: 'iso', source: 'project-agents', mode: 'auto', required: true }],
    },
    'viewer',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '实例复用流程', graph: moduleWorkflow('viewer', 'capability-reuse') },
    'reuse-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '检查实例隔离' } }).id;
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(requests.length, 4);
  assert.ok(toolNames(requests[1]).includes('skill'));
  assert.ok(!toolNames(requests[1]).includes('read_skill_resource'));
  assert.ok(toolNames(requests[2]).includes('read_skill_resource'));
  assert.ok(toolNames(requests[3]).includes('skill'));
  assert.ok(
    !toolNames(requests[3]).includes('read_skill_resource'),
    '复用首个实例时不应继承第二个实例的已加载技能集合',
  );
  const job = s.load(runId) as unknown as {
    agents: Record<
      string,
      { invocations: unknown[]; capabilities?: { skills?: { loaded?: string[] } } }
    >;
  };
  const agents = Object.values(job.agents);
  const reused = agents.find((agent) => agent.invocations.length === 2);
  const loader = agents.find((agent) => agent.invocations.length === 1);
  assert.ok(reused, 'missing reused instance');
  assert.ok(loader, 'missing loading instance');
  assert.equal(reused!.capabilities?.skills?.loaded?.length ?? 0, 0);
  assert.equal(loader!.capabilities?.skills?.loaded?.length ?? 0, 1);
});

test('角色发布到全局模板再导入工程往返保留 skills 与 mcp 字段', async (t) => {
  const { s, root } = environment(t, []);
  t.after(() => s.close());
  const sourceDir = join(root, 'agent-source');
  const targetDir = join(root, 'agent-target');
  mkdirSync(sourceDir);
  mkdirSync(targetDir);
  const source = s.projects.create({ name: '角色源工程', path: sourceDir });
  const target = s.projects.create({ name: '角色目标工程', path: targetDir });
  const skills = [
    { id: 'shared-skill', source: 'project-agents', mode: 'auto' as const, required: true },
  ];
  const mcp = [
    { serverId: 'mock', tools: ['echo'], loading: 'on-demand' as const, required: true },
  ];
  s.projects.createAgent(source.id, {
    id: 'cap-role',
    value: {
      name: '跨工程能力角色',
      systemPrompt: '按需使用技能与 MCP。',
      tools: ['read_file'],
      skills,
      mcp,
    },
  });
  const published = s.projects.publishAgent(source.id, {
    agentId: 'cap-role',
    globalId: 'global-cap-role',
  });
  assert.deepEqual(published.value.skills, skills);
  assert.deepEqual(published.value.mcp, mcp);
  const global = s.library.current('agent-templates', 'global-cap-role');
  assert.deepEqual((global.value as any).skills, skills);
  assert.deepEqual((global.value as any).mcp, mcp);
  const imported = s.projects.importAgent(target.id, {
    id: 'global-cap-role',
    scope: 'global',
    targetId: 'copied-role',
  });
  assert.deepEqual(imported.value.skills, skills);
  assert.deepEqual(imported.value.mcp, mcp);
  const republished = s.projects.publishAgent(target.id, {
    agentId: 'copied-role',
    globalId: 'global-cap-role-roundtrip',
  });
  assert.deepEqual(republished.value.skills, skills);
  assert.deepEqual(republished.value.mcp, mcp);
});

test('技能删除在无引用时成功，被角色、工作流或活动运行引用时返回 409 RESOURCE_REFERENCED', async (t) => {
  const { s, root } = environment(t, [
    answer('', call('ask_user', { questions: [{ type: 'text', question: '等待' }] }, 'hold-pause')),
  ]);
  t.after(() => s.close());
  const orphanDir = join(root, 'skill-orphan');
  const projectDir = join(root, 'skill-references');
  mkdirSync(orphanDir);
  mkdirSync(projectDir);
  const orphanProject = s.projects.create({ name: '无引用技能工程', path: orphanDir });
  const orphan = await s.capabilities.createSkill(orphanProject.id, {
    source: 'project',
    id: 'orphan',
    content: '---\nname: orphan\ndescription: 无引用技能\n---\n\n正文\n',
  });
  assert.equal(
    (await s.capabilities.deleteSkill(orphanProject.id, orphan.skillKey, orphan.digest)).removed,
    true,
  );
  const project = s.projects.create({ name: '技能引用工程', path: projectDir });
  const held = await s.capabilities.createSkill(project.id, {
    source: 'project',
    id: 'held',
    content: '---\nname: held\ndescription: 被引用技能\n---\n\n正文\n',
  });
  const { createHttp } = await import('@weave/http');
  const server = createHttp(s).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1/`;
  const session = await fetch(base + 'session');
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { csrf } = await session.json();
  const remove = () =>
    fetch(base + `projects/${project.id}/library/skills/${encodeURIComponent(held.skillKey)}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, 'X-Weave-CSRF': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedDigest: held.digest }),
    });
  s.projects.createAgent(project.id, {
    id: 'holder',
    value: {
      name: '持有角色',
      systemPrompt: '使用技能。',
      tools: [],
      skills: [{ id: 'held', source: 'project', mode: 'auto', required: true }],
    },
  });
  let references = await s.skillReferences(project.id, 'project', 'held');
  assert.equal(references.roleVersions.length, 1);
  let response = await remove();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'RESOURCE_REFERENCED');
  s.projects.deleteAgent(project.id, 'holder');
  const graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'agent',
        type: 'agent',
        config: {
          definition: {
            name: '内联持有者',
            systemPrompt: '使用技能。',
            tools: ['ask_user'],
            skills: [{ id: 'held', source: 'project', mode: 'auto', required: true }],
          },
        },
      },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
    ],
  } as any;
  s.projects.createWorkflow(project.id, {
    id: 'hold-flow',
    value: { name: '持有流程', graph },
  });
  references = await s.skillReferences(project.id, 'project', 'held');
  assert.equal(references.roleVersions.length, 0);
  assert.equal(references.nodes.length, 1);
  response = await remove();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'RESOURCE_REFERENCED');
  const started = s.startProject(project.id, { workflowId: 'hold-flow', inputs: { task: '等待' } });
  await s.idle();
  assert.equal(s.snapshot(started.runId).status, 'waiting');
  references = await s.skillReferences(project.id, 'project', 'held');
  assert.equal(references.activeRuns, 1);
  response = await remove();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'RESOURCE_REFERENCED');
});

test('禁用必需技能暂停活动运行，恢复后新运行失败而旧运行沿用快照', async (t) => {
  const { s, root, requests } = environment(t, [
    answer('', call('skill', { name: 'live' }, 'live-load')),
    answer(
      '',
      call('read_skill_resource', { name: 'live', path: 'references/note.md' }, 'live-read-1'),
      call('ask_user', { questions: [{ type: 'text', question: '暂停一' }] }, 'live-pause-1'),
    ),
    answer(
      '',
      call('read_skill_resource', { name: 'live', path: 'references/note.md' }, 'live-read-2'),
      call('ask_user', { questions: [{ type: 'text', question: '暂停二' }] }, 'live-pause-2'),
    ),
    answer(
      '',
      call('skill', { name: 'live' }, 'load-disabled'),
      call('read_skill_resource', { name: 'live', path: 'references/note.md' }, 'read-disabled'),
    ),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const projectDir = join(root, 'skill-disable');
  mkdirSync(projectDir);
  const project = s.projects.create({ name: '技能禁用工程', path: projectDir });
  const skillDir = join(projectDir, '.agents', 'skills', 'live');
  mkdirSync(join(skillDir, 'references'), { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: live\ndescription: 可禁用技能\n---\n\n旧正文\n',
  );
  writeFileSync(join(skillDir, 'references', 'note.md'), '旧资源');
  s.projects.createAgent(project.id, {
    id: 'live-viewer',
    value: {
      name: '禁用查看者',
      systemPrompt: '按需加载技能。',
      tools: ['ask_user'],
      skills: [{ id: 'live', source: 'project-agents', mode: 'auto', required: true }],
    },
  });
  s.projects.createWorkflow(project.id, {
    id: 'live-flow',
    value: { name: '禁用流程', graph: workflow('live-viewer') },
  });
  const started = s.startProject(project.id, { workflowId: 'live-flow', inputs: { task: '查看' } });
  await s.idle();
  let view = s.snapshot(started.runId);
  assert.equal(view.status, 'waiting');
  let question = view.interactions.find((item) => item.status === 'Pending' && item.kind === 'business');
  assert.ok(question);
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: live\ndescription: 可禁用技能\n---\n\n新正文\n',
  );
  writeFileSync(join(skillDir, 'references', 'note.md'), '新资源');
  reply(s, question!, '继续');
  await s.idle();
  view = s.snapshot(started.runId);
  assert.equal(view.status, 'waiting');
  question = view.interactions.find((item) => item.status === 'Pending' && item.kind === 'business');
  assert.ok(question);
  updateWorkspace(s, project.id, {
    disabledSkills: [{ source: 'project-agents', id: 'live' }],
  });
  await s.idle();
  view = s.snapshot(started.runId);
  assert.equal(view.status, 'paused');
  const pausedRequests = requests.length;
  const pausedQuestion = view.interactions.find(
    (item) => item.status === 'Pending' && item.kind === 'business',
  );
  assert.ok(pausedQuestion, '暂停期间保留待办');
  assert.throws(
    () => s.control(started.runId, view.version, 'resume'),
    /SKILL_DISABLED/,
  );
  const preflight = await s.preflightRunCapabilities(project.id, 'live-flow');
  assert.equal(preflight.valid, false);
  assert.ok(preflight.issues.some((issue) => issue.code === 'SKILL_DISABLED'));
  const failedId = s.startProject(project.id, {
    workflowId: 'live-flow',
    inputs: { task: '禁用后新运行' },
  }).runId;
  await s.idle();
  const failed = s.snapshot(failedId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason ?? '', /SKILL_DISABLED/);
  assert.equal(requests.length, pausedRequests);
  // 恢复技能后继续运行；旧实例仍使用运行开始时固定的正文与资源。
  updateWorkspace(s, project.id, { disabledSkills: [] });
  await s.idle();
  reply(s, pausedQuestion!, '继续');
  await s.idle();
  let current = s.snapshot(started.runId);
  if (current.status === 'paused') {
    s.control(started.runId, current.version, 'resume');
    await s.idle();
    current = s.snapshot(started.runId);
  }
  assert.equal(current.status, 'completed', current.reason);
  assert.equal(requests.length, pausedRequests + 2);
  assert.match(entryById(s, started.runId, 'live-read-1').modelContent ?? '', /旧资源/);
  const secondRead = entryById(s, started.runId, 'live-read-2');
  assert.equal(secondRead.result?.status, 'success');
  assert.match(secondRead.modelContent ?? '', /旧资源/);
  assert.ok(!(secondRead.modelContent ?? '').includes('新资源'));
  assert.equal(entryById(s, started.runId, 'read-disabled').result?.status, 'success');
  assert.match(entryById(s, started.runId, 'read-disabled').modelContent ?? '', /旧资源/);
  const job = s.load(started.runId) as unknown as {
    agents: Record<string, { capabilities?: any }>;
  };
  const snapshot = Object.values(job.agents)[0]?.capabilities?.skills;
  assert.match(snapshot?.bound?.[0]?.content ?? '', /旧正文/);
  assert.equal(snapshot?.bound?.[0]?.texts?.['references/note.md'], '旧资源');
});

test('加载超大 MCP Schema 超出模型预算返回 TOOL_BUDGET_EXCEEDED 且已加载集合保持原样', async (t) => {
  const { s, workspaceId, requests } = environment(t, [
    answer(
      '',
      call(
        'mcp__mock__load_tools',
        { tools: ['mcp__mock__small', 'mcp__mock__huge'] },
        'load-both',
      ),
    ),
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__small'] }, 'load-small')),
    answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__huge'] }, 'load-huge')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const modelRow = s.library.current('models', 'default');
  s.library.publish(
    'models',
    { ...modelRow.value, window: 12000, maxOutput: 1000 },
    modelRow.id,
    modelRow.version,
  );
  const mcp = await setupMcp(t, s, workspaceId, {
    fixture: budgetFixture,
    toolLoading: 'on-demand',
    grant: { mock: { small: 'allow', huge: 'allow' } },
  });
  s.library.publish(
    'agent-templates',
    {
      name: '预算检查角色',
      systemPrompt: '按需加载外部工具。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['small', 'huge'], loading: 'on-demand', required: true }],
    },
    'budget-role',
  );
  const workflowId = s.library.publish(
    'workflows',
    { name: '预算检查流程', graph: workflow('budget-role') },
    'budget-flow',
  ).id;
  const runId = s.start({ workspaceId, workflowId, inputs: { task: '加载超大工具' } }).id;
  await s.idle();
  const view = s.snapshot(runId);
  assert.equal(view.status, 'completed', view.reason);
  for (const id of ['load-both', 'load-huge']) {
    const item = entryById(s, runId, id);
    assert.equal(item.result?.status, 'error', id);
    assert.equal((item.result as { code?: string } | undefined)?.code, 'TOOL_BUDGET_EXCEEDED', id);
  }
  assert.equal(entryById(s, runId, 'load-small').result?.status, 'success');
  const job = s.load(runId) as unknown as {
    agents: Record<
      string,
      {
        capabilities?: {
          mcp?: { tools?: { publicName: string; loaded: boolean }[] }[];
        };
      }
    >;
  };
  const agent = Object.values(job.agents)[0];
  const tools = agent?.capabilities?.mcp?.[0]?.tools ?? [];
  assert.deepEqual(
    tools.filter((tool) => tool.loaded).map((tool) => tool.publicName),
    ['mcp__mock__small'],
  );
  const requested = requests.flatMap((request) => toolNames(request));
  assert.ok(requested.includes('mcp__mock__small'));
  assert.ok(!requested.includes('mcp__mock__huge'));
  assert.deepEqual(counterLines(mcp.counter), []);
});

test('重跑预览报告 MCP 工具目标或定义变化', async (t) => {
  const { s } = environment(t, [
    answer('', call('mcp__mock__echo', { text: 'before' }, 'call')),
    answer('完成'),
  ]);
  t.after(() => s.close());
  const dir = mkdtempSync(join(tmpdir(), 'weave-capability-rerun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = s.projects.create({ name: 'MCP 重跑工程', path: dir });
  const mcp = await setupMcp(t, s, project.id, {
    toolLoading: 'on-demand',
    grant: { mock: { echo: 'allow' } },
  });
  s.projects.createAgent(project.id, {
    id: 'mcp-rerun-role',
    value: {
      name: 'MCP 重跑角色',
      systemPrompt: '调用外部工具。',
      tools: [],
      mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand', required: true }],
    },
  });
  const flow = s.projects.createWorkflow(project.id, {
    id: 'mcp-rerun-flow',
    value: { name: 'MCP 重跑流程', graph: workflow('mcp-rerun-role') },
  });
  const run = s.startProject(project.id, {
    workflowId: flow.id,
    inputs: { task: '调用外部工具' },
  });
  await s.idle();
  const view = s.snapshot(run.runId);
  assert.equal(view.status, 'completed', view.reason);
  const slot = view.graph.slots.find((entry) => entry.node === 'agent');
  assert.ok(slot);
  const config = s.capabilities.mcpConfig(mcp.connectionId)!;
  const { version: _version, ...value } = config;
  await s.capabilities.applyMcp(
    {
      ...value,
      transport: {
        type: 'stdio',
        command: process.execPath,
        args: [counterFixture],
        env: { MCP_COUNTER: mcp.counter, MCP_CHANGED: '1' },
      },
    },
    config.version,
  );
  const preview = s.rerunPreview(project.id, run.runId, { slotId: slot.id });
  assert.ok(preview.changes.mcpTools?.includes('mock/echo'), JSON.stringify(preview.changes));
});

test('必需技能禁用时暂停尚未创建实例的等待运行', async (t) => {
  const { s } = environment(t, [answer('完成')]);
  t.after(() => s.close());
  const dir = mkdtempSync(join(tmpdir(), 'weave-capability-wait-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = s.projects.create({ name: '等待后能力工程', path: dir });
  const skillDir = join(dir, '.agents', 'skills', 'later-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: later-skill\ndescription: 后续技能\n---\n\n后续正文\n',
  );
  s.projects.createAgent(project.id, {
    id: 'later-role',
    value: {
      name: '后续角色',
      systemPrompt: '完成任务。',
      tools: [],
      skills: [{ id: 'later-skill', source: 'project-agents', mode: 'auto', required: true }],
    },
  });
  s.projects.createWorkflow(project.id, {
    id: 'later-flow',
    value: {
      name: '等待后执行',
      graph: {
        nodes: [
          {
            id: 'ask',
            type: 'question',
            config: { question: '继续吗？', type: 'text', required: true, title: '确认' },
          },
          { id: 'agent', type: 'agent', config: { template: 'later-role' } },
          { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
        ],
        edges: [
          { kind: 'data', from: ['ask', 'answer'], to: ['agent', 'task'] },
          { kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
        ],
      },
    },
  });
  const run = s.startProject(project.id, { workflowId: 'later-flow', inputs: {} });
  await s.idle();
  let view = s.snapshot(run.runId);
  assert.equal(view.status, 'waiting');
  assert.equal(Object.keys(s.load(run.runId).agents).length, 0);
  const question = view.interactions.find((item) => item.status === 'Pending');
  assert.ok(question);
  updateWorkspace(s, project.id, {
    disabledSkills: [{ source: 'project-agents', id: 'later-skill' }],
  });
  await s.idle();
  view = s.snapshot(run.runId);
  assert.equal(view.status, 'paused');
  assert.throws(() => s.control(run.runId, view.version, 'resume'), /SKILL_DISABLED/);
  updateWorkspace(s, project.id, { disabledSkills: [] });
  await s.idle();
  reply(s, question!, '继续');
  await s.idle();
  if (s.snapshot(run.runId).status === 'paused') {
    const paused = s.snapshot(run.runId);
    s.control(run.runId, paused.version, 'resume');
    await s.idle();
  }
  view = s.snapshot(run.runId);
  assert.equal(view.status, 'completed', view.reason);
});
