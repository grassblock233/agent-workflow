import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import type { AgentDefinition, Graph, ProjectModule, Resource, Values } from '@weave/core/public';
import type { Model, Reply, Request } from '@weave/llm-api';
import { answer, call, scripted } from '../fixtures/model';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));
const defaults = {
  provider: { name: 'fixture', baseURL: 'https://api.deepseek.com', protocol: 'chat' as const },
  model: {
    name: 'fixture',
    providerId: 'default',
    id: 'default',
    window: 128000,
    maxOutput: 8000,
  },
};
function setup(
  t: TestContext,
  options: {
    client: (m: Model) => ReturnType<typeof scripted>['client'];
  },
) {
  const root = mkdtempSync(join(tmpdir(), 'weave agent execution '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'project');
  mkdirSync(path, { recursive: true });
  const service = new Service({
    filename: join(root, 'state.db'),
    stateDir: join(root, 'local'),
    templates: TEMPLATES,
    defaults,
    client: options.client,
  });
  t.after(() => service.close());
  const project = service.projects.create({ name: '动态执行工程', path, templateId: 'blank' });
  emptyRepository(project.path);
  return { service, project };
}
function requestText(request: Request): string {
  let text = '';
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const item = block as { type?: string; text?: string; content?: string };
      if (item.type === 'text' && typeof item.text === 'string') text += item.text + '\n';
      else if (item.type === 'tool-result' && typeof item.content === 'string') text += item.content + '\n';
    }
  }
  return text;
}
const minimalGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    { id: 'out', type: 'end', config: { inputs: { task: 'String' } } },
  ],
  edges: [{ kind: 'data', from: ['in', 'task'], to: ['out', 'task'] }],
};
function repeat(count: number, reply: (request: Request) => Reply) {
  return scripted(...Array.from({ length: count }, () => reply));
}
function executionWorkflow(config: Values = {}): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'run',
        type: 'module',
        config: {
          name: 'agent-execution',
          orchestrator: 'manager',
          participants: ['worker'],
          members: 2,
          depth: 0,
          confirm: false,
          concurrency: 2,
          ...config,
        },
      },
      { id: 'end', type: 'end', config: { inputs: { delivery: 'JSON' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['run', 'task'] },
      { kind: 'data', from: ['run', 'delivery'], to: ['end', 'delivery'] },
    ],
  };
}
function toolResults(service: Service, runId: string) {
  const trace = service.trace(runId, 0, 2000);
  return trace.entries.flatMap((entry) => {
    const tools = (entry.detail as Values | undefined)?.tools;
    return Array.isArray(tools) ? (tools as Values[]) : [];
  });
}
function createAgent(service: Service, projectId: string, id: string, value: AgentDefinition) {
  return service.projects.createAgent(projectId, { id, value });
}

test('只授予成员管理的 Agent 创建两名成员、分派并收集结果，改线被拒绝', async (t) => {
  const transport = scripted(
    answer(
      '创建两名成员',
      call('create_agent', { template: 'worker' }, 'create-1'),
      call('create_agent', { template: 'worker' }, 'create-2'),
    ),
    answer(
      '分派两个任务',
      call('assign_agent', { id: 'M1', task: '任务甲' }, 'assign-1'),
      call('assign_agent', { id: 'M2', task: '任务乙' }, 'assign-2'),
    ),
    (request: Request): Reply =>
      requestText(request).includes('任务甲') ? answer('甲完成') : answer('乙完成'),
    (request: Request): Reply =>
      requestText(request).includes('任务甲') ? answer('甲完成') : answer('乙完成'),
    answer(
      '交付结果',
      call('deliver_task_document', { title: '任务文档', markdown: '# 任务\n完成核对' }, 'doc'),
      call('deliver_execution_plan', { summary: '总结与交付', graph: minimalGraph }, 'plan'),
      call('edit_graph', { addNodes: [], removeNodes: [] }, 'edit'),
    ),
    answer('规划完成'),
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  createAgent(service, project.id, 'manager', {
    name: '管理者',
    systemPrompt: '组建成员并交付结果',
    tools: [],
    agentManage: true,
    maxSteps: 20,
  });
  createAgent(service, project.id, 'worker', {
    name: '成员',
    systemPrompt: '完成分派的任务',
    tools: ['read_file'],
    maxSteps: 10,
  });
  service.projects.createWorkflow(project.id, {
    id: 'run-members',
    value: { name: '成员管理流程', graph: executionWorkflow() },
  });
  const started = await service.startProject(project.id, {
    workflowId: 'run-members',
    inputs: { task: '整理报告' },
  });
  await service.idle();
  const view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  const delivery = view.output?.delivery as Values;
  assert.equal(delivery.summary, '总结与交付');
  assert.deepEqual(delivery.taskDocument, { title: '任务文档', markdown: '# 任务\n完成核对' });
  const members = delivery.members as Values[];
  assert.deepEqual(
    members.map((member) => [member.id, member.role, member.status, (member.latest as Values)?.text]),
    [
      ['M1', '成员', 'idle', '甲完成'],
      ['M2', '成员', 'idle', '乙完成'],
    ],
  );
  assert.deepEqual(delivery.results, { task: '整理报告' });
  assert.deepEqual(delivery.edits, []);
  const tools = toolResults(service, started.runId);
  assert.equal(
    tools.find((tool) => tool.name === 'create_agent' && tool.result === undefined),
    undefined,
  );
  const edit = tools.find((tool) => tool.name === 'edit_graph');
  assert.equal((edit?.result as Values)?.code, 'TOOL_UNAVAILABLE');
  assert.equal(transport.requests.length, 6);
});

test('成员管理限制：模板、成员上限、嵌套管理、模型与临时只读角色', async (t) => {
  const transport = scripted(
    answer('创建模板成员', call('create_agent', { template: 'worker' }, 'c1')),
    answer(
      '被拒绝的创建',
      call('create_agent', { template: 'worker-other' }, 'c2'),
      call('create_agent', { template: 'manager' }, 'c3'),
      call('create_agent', { template: 'missing-template' }, 'c4'),
      call('create_agent', { template: 'writer' }, 'cw'),
      call('create_agent', { role: '临时分析员' }, 'c5'),
    ),
    answer('超过上限', call('create_agent', { template: 'worker' }, 'c6')),
    answer('交付', call('deliver_execution_plan', { summary: '完成', graph: minimalGraph }, 'plan')),
    answer('规划完成'),
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  service.library.publish(
    'models',
    {
      name: '其他模型',
      providerId: 'default',
      id: 'other',
      window: defaults.model.window,
      maxOutput: defaults.model.maxOutput,
    },
    'other',
  );
  createAgent(service, project.id, 'manager', {
    name: '管理者',
    systemPrompt: '组建成员',
    tools: [],
    agentManage: true,
    maxSteps: 20,
  });
  createAgent(service, project.id, 'worker', {
    name: '成员',
    systemPrompt: '完成任务',
    tools: ['read_file'],
    maxSteps: 10,
  });
  createAgent(service, project.id, 'worker-other', {
    name: '其他模型成员',
    systemPrompt: '完成任务',
    tools: ['read_file'],
    model: 'other',
    maxSteps: 10,
  });
  createAgent(service, project.id, 'writer', {
    name: '写文件成员',
    systemPrompt: '写文件',
    tools: ['write_file'],
    maxSteps: 10,
  });
  service.projects.createWorkflow(project.id, {
    id: 'guarded',
    value: {
      name: '限制流程',
      graph: executionWorkflow({
        participants: ['worker', 'worker-other', 'manager', 'writer'],
        members: 2,
      }),
    },
  });
  const started = await service.startProject(project.id, { workflowId: 'guarded', inputs: { task: '限制' } });
  await service.idle();
  const view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  const delivery = view.output?.delivery as Values;
  const members = delivery.members as Values[];
  assert.equal(members.length, 2);
  assert.equal(members[0].role, '成员');
  assert.equal(members[1].role, '临时分析员');
  assert.deepEqual(members[1].tools, ['read_file', 'glob', 'grep']);
  assert.equal(members[1].model, 'default');
  const tools = toolResults(service, started.runId);
  const codes = (id: string) =>
    tools.find((tool) => tool.name === 'create_agent' && (tool.id as string) === id)?.result as
      Values | undefined;
  assert.equal((codes('c1') as Values | undefined)?.status, 'success');
  assert.equal((codes('c2') as Values | undefined)?.code, 'MODEL_FORBIDDEN');
  assert.equal((codes('c3') as Values | undefined)?.code, 'NESTED_MANAGE_DISABLED');
  assert.equal((codes('c4') as Values | undefined)?.code, 'TEMPLATE_FORBIDDEN');
  assert.equal((codes('cw') as Values | undefined)?.code, 'TOOL_FORBIDDEN');
  assert.equal(((codes('cw') as Values | undefined)?.details as Values)?.reason, 'BEYOND_MANAGER');
  assert.equal((codes('c5') as Values | undefined)?.status, 'success');
  assert.equal((codes('c6') as Values | undefined)?.code, 'MEMBER_LIMIT');
});

test('图编辑 Agent 追加测试节点，非法循环整次失败，运行子图另存为模块可独立运行', async (t) => {
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'edit', type: 'agent', label: '图编辑', config: { template: 'editor' } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['edit', 'task'] },
      { kind: 'data', from: ['edit', 'text'], to: ['out', 'text'] },
    ],
  };
  const extraNodes = [
    { id: 'extra', type: 'template', config: { template: 'EXTRA' } },
    { id: 'seen', type: 'result', config: { inputs: { text: 'String?' } } },
  ];
  const extraEdge = { kind: 'data', from: ['extra', 'text'], to: ['seen', 'text'] } as const;
  const cycleNodes = [
    {
      id: 'c1',
      type: 'concat',
      config: {
        inputs: { a: 'String', b: 'String' },
        separator: '',
        constants: { b: 'x' },
      },
    },
    {
      id: 'c2',
      type: 'concat',
      config: {
        inputs: { a: 'String', b: 'String' },
        separator: '',
        constants: { b: 'y' },
      },
    },
  ];
  const cycleEdges = [
    { kind: 'data', from: ['c1', 'text'], to: ['c2', 'a'] },
    { kind: 'data', from: ['c2', 'text'], to: ['c1', 'a'] },
  ] as const;
  const writeAgent = {
    id: 'writer',
    type: 'agent',
    config: {
      definition: { name: '写手', systemPrompt: '写文件', tools: ['write_file'] },
    },
  };
  // 第一段运行：编排交付含 editor 的子图；editor 先追加测试节点，再尝试形成环；随后子图执行新增节点。
  // 第二段运行：运行中另存模块后独立运行，editor 直接完成。
  let releaseEditor = () => {};
  const transport = scripted(
    answer('规划', call('deliver_execution_plan', { summary: '执行', graph }, 'plan')),
    answer('规划完成'),
    answer('追加测试节点', call('edit_graph', { addNodes: extraNodes, addEdges: [extraEdge] }, 'edit-1')),
    answer(
      '尝试被拒绝的编辑',
      call('edit_graph', { addNodes: cycleNodes, addEdges: [...cycleEdges] }, 'edit-cycle'),
      call(
        'edit_graph',
        { addNodes: [{ id: 'mod', type: 'module', config: { name: 'agent-execution' } }] },
        'edit-module',
      ),
      call('edit_graph', { addNodes: [writeAgent] }, 'edit-write'),
    ),
    () =>
      new Promise<Reply>((resolve) => {
        releaseEditor = () => resolve(answer('编辑完成'));
      }),
    answer('再次完成'),
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  createAgent(service, project.id, 'manager', {
    name: '编排',
    systemPrompt: '交付执行子图',
    tools: [],
    maxSteps: 20,
  });
  createAgent(service, project.id, 'editor', {
    name: '图编辑',
    systemPrompt: '读取并修改当前子图',
    tools: ['read_file'],
    graphEdit: true,
    maxSteps: 20,
  });
  service.projects.createWorkflow(project.id, {
    id: 'dynamic',
    value: { name: '动态图流程', graph: executionWorkflow({ participants: ['editor'] }) },
  });
  const started = await service.startProject(project.id, { workflowId: 'dynamic', inputs: { task: '编辑' } });
  while (transport.requests.length < 5) await new Promise((resolve) => setTimeout(resolve, 10));
  // 运行尚未结束时可以保存执行子图为工程模块，原工作流不变。
  const activeView = service.snapshot(started.runId);
  const activeSlot = activeView.graph.slots.find((slot) => slot.node === 'run')!;
  assert.ok(activeSlot.child);
  const saved = service.saveRunModule(project.id, started.runId, {
    name: '动态执行子图',
    description: '含运行时新增的测试节点',
    nodeInvocationId: activeSlot.id,
  }) as Resource<ProjectModule>;
  assert.equal(saved.version, 1);
  assert.equal(saved.value.name, '动态执行子图');
  assert.deepEqual(
    saved.value.graph?.nodes.map((node) => node.id),
    ['in', 'edit', 'out', 'extra', 'seen'],
  );
  assert.deepEqual(
    service.projects.workflow(project.id, 'dynamic').value.graph.nodes.map((node) => node.id),
    ['start', 'run', 'end'],
  );
  assert.ok(
    service.projects
      .libraryModules(project.id)
      .modules.some((entry) => entry.id === saved.id && entry.editable),
  );
  releaseEditor();
  await service.idle();
  const view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  const delivery = view.output?.delivery as Values;
  const edits = delivery.edits as Values[];
  assert.equal(edits.length, 1);
  assert.equal(edits[0].by, '图编辑');
  assert.deepEqual((edits[0].changes as Values).addedNodes, [
    { id: 'extra', type: 'template' },
    { id: 'seen', type: 'result' },
  ]);
  const finalGraph = delivery.graph as Graph;
  assert.deepEqual(
    finalGraph.nodes.map((node) => node.id),
    ['in', 'edit', 'out', 'extra', 'seen'],
  );
  assert.deepEqual(finalGraph.edges.at(-1), extraEdge);
  const runSlot = view.graph.slots.find((slot) => slot.node === 'run')!;
  assert.equal(runSlot.status, 'completed');
  assert.ok(runSlot.child);
  assert.equal(runSlot.child!.edits?.length, 1);
  assert.deepEqual(
    runSlot.child!.graph.nodes.map((node) => node.id),
    ['in', 'edit', 'out', 'extra', 'seen'],
  );
  const slots = new Map(runSlot.child!.slots.map((slot) => [slot.node, slot]));
  assert.equal(slots.get('extra')?.status, 'completed');
  assert.equal(slots.get('seen')?.status, 'completed');
  assert.equal(slots.get('edit')?.status, 'completed');
  const tools = toolResults(service, started.runId);
  const codeOf = (id: string) =>
    (tools.find((tool) => tool.name === 'edit_graph' && tool.id === id)?.result as Values | undefined)
      ?.code;
  assert.equal(codeOf('edit-cycle'), 'CYCLE');
  assert.equal(codeOf('edit-module'), 'NODE_EDIT_FORBIDDEN');
  assert.equal(codeOf('edit-write'), 'CAPABILITY_ESCALATION');
  assert.equal(tools.filter((tool) => tool.name === 'edit_graph').length, 4);
  assert.equal(transport.requests.length, 5);
  // 终态运行不能再保存为模块。
  assert.throws(
    () => service.saveRunModule(project.id, started.runId, { name: '历史模块' }),
    /RUN_TERMINAL/,
  );
  const caller: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'saved', type: 'module', config: { name: saved.id, projectModule: true } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['saved', 'task'] },
      { kind: 'data', from: ['saved', 'text'], to: ['end', 'text'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'reopen',
    value: { name: '重开模块', graph: caller },
  });
  const rerun = await service.startProject(project.id, {
    workflowId: 'reopen',
    inputs: { task: '再次' },
  });
  await service.idle();
  const rerunView = service.snapshot(rerun.runId);
  assert.equal(rerunView.status, 'completed', rerunView.reason);
  assert.deepEqual(rerunView.output, { text: '再次完成' });
  assert.equal(transport.requests.length, 6);
});

test('执行前预览列出成员、工具、依赖与所需确认，确认后执行', async (t) => {
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'work', type: 'agent', config: { template: 'worker' } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['work', 'task'] },
      { kind: 'data', from: ['work', 'text'], to: ['out', 'text'] },
    ],
  };
  const transport = scripted(
    answer('规划', call('deliver_execution_plan', { summary: '预览执行', graph }, 'plan')),
    answer('规划完成'),
    answer('成员完成'),
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  createAgent(service, project.id, 'manager', {
    name: '管理者',
    systemPrompt: '交付子图',
    tools: [],
    agentManage: true,
    maxSteps: 20,
  });
  createAgent(service, project.id, 'worker', {
    name: '成员',
    systemPrompt: '执行任务并使用命令时请求确认',
    tools: ['shell'],
    maxSteps: 10,
  });
  service.projects.createWorkflow(project.id, {
    id: 'preview',
    value: {
      name: '预览流程',
      graph: executionWorkflow({ participants: ['worker'], confirm: true }),
    },
  });
  const started = await service.startProject(project.id, { workflowId: 'preview', inputs: { task: '预览' } });
  await service.idle();
  let view = service.snapshot(started.runId);
  assert.equal(view.status, 'waiting', view.reason);
  const pending = view.interactions.find((item) => item.status === 'Pending')!;
  assert.equal(pending.kind, 'execution_preview');
  const details = pending.details as Values;
  assert.equal(details.summary, '预览执行');
  assert.deepEqual(
    (details.agents as Values[]).map((row) => [row.node, row.role, row.tools]),
    [['work', '成员', ['shell']]],
  );
  assert.deepEqual(details.tools, ['shell']);
  assert.deepEqual(
    (details.dependencies as Values[]).map((row) => [row.node, row.requires]),
    [
      ['in', []],
      ['work', ['in']],
      ['out', ['work']],
    ],
  );
  assert.deepEqual(
    (details.confirmations as Values[]).map((row) => [row.node, row.kind]),
    [['work', 'shell']],
  );
  const question = pending.questions[0];
  const approve = question.options.find((option) => option.label === '批准')!;
  service.answer(pending.id, pending.revision, { [question.id]: { selected: [approve.id] } });
  await service.idle();
  view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  const delivery = view.output?.delivery as Values;
  assert.equal(delivery.summary, '预览执行');
  assert.deepEqual((delivery.results as Values).text, '成员完成');
  assert.equal(delivery.preview !== undefined, true);
});

test('停止并恢复运行后，已完成成员不重复创建，成员继续等待交互直到回答', async (t) => {
  const transport = repeat(20, (request: Request): Reply => {
    const text = requestText(request);
    if (text.includes('组建成员')) {
      bossCalls++;
      if (bossCalls === 1)
        return answer(
          '创建两名成员',
          call('create_agent', { template: 'worker' }, 'c1'),
          call('create_agent', { template: 'helper' }, 'c2'),
        );
      if (bossCalls === 2)
        return answer('分派甲', call('assign_agent', { id: 'M1', task: '任务甲' }, 'a1'));
      if (bossCalls === 3)
        return answer('分派乙', call('assign_agent', { id: 'M2', task: '任务乙' }, 'a2'));
      if (bossCalls === 4)
        return answer(
          '交付',
          call('deliver_execution_plan', { summary: '恢复完成', graph: minimalGraph }, 'plan'),
        );
      return answer('规划完成');
    }
    if (text.includes('完成分派的任务')) return answer('甲完成');
    helperCalls++;
    if (helperCalls === 1)
      return answer(
        '',
        call('ask_user', { questions: [{ type: 'text', question: '需要补充信息' }] }, 'ask'),
      );
    return answer('乙完成');
  });
  let bossCalls = 0;
  let helperCalls = 0;
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  createAgent(service, project.id, 'manager', {
    name: '管理者',
    systemPrompt: '组建成员',
    tools: [],
    agentManage: true,
    maxSteps: 20,
  });
  createAgent(service, project.id, 'worker', {
    name: '成员',
    systemPrompt: '完成分派的任务',
    tools: [],
    maxSteps: 10,
  });
  createAgent(service, project.id, 'helper', {
    name: '协作成员',
    systemPrompt: '需要时向用户提问',
    tools: ['ask_user'],
    maxSteps: 10,
  });
  service.projects.createWorkflow(project.id, {
    id: 'resume',
    value: {
      name: '恢复流程',
      graph: executionWorkflow({ participants: ['worker', 'helper'], members: 2 }),
    },
  });
  const started = await service.startProject(project.id, { workflowId: 'resume', inputs: { task: '恢复' } });
  await service.idle();
  let view = service.snapshot(started.runId);
  assert.equal(view.status, 'waiting', view.reason);
  const pending = view.interactions.find((item) => item.status === 'Pending')!;
  assert.equal(pending.kind, 'business');
  service.control(started.runId, view.version, 'pause');
  await service.idle();
  view = service.snapshot(started.runId);
  assert.equal(view.status, 'paused', view.reason);
  service.control(started.runId, view.version, 'resume');
  await service.idle();
  view = service.snapshot(started.runId);
  assert.equal(view.status, 'waiting', view.reason);
  const stillPending = view.interactions.find((item) => item.id === pending.id)!;
  assert.equal(stillPending.status, 'Pending');
  service.answer(stillPending.id, stillPending.revision, {
    [stillPending.questions[0].id]: { text: '补充材料' },
  });
  await service.idle();
  view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  const delivery = view.output?.delivery as Values;
  const members = delivery.members as Values[];
  assert.deepEqual(
    members.map((member) => [member.id, member.role, member.status, (member.latest as Values)?.text]),
    [
      ['M1', '成员', 'idle', '甲完成'],
      ['M2', '协作成员', 'idle', '乙完成'],
    ],
  );
  const workerCalls = transport.requests.filter(
    (request) => requestText(request).includes('完成分派的任务') && requestText(request).includes('任务甲'),
  ).length;
  assert.equal(workerCalls, 1);
  assert.equal(helperCalls, 2);
  assert.equal(bossCalls, 5);
  const tools = toolResults(service, started.runId);
  assert.equal(tools.filter((tool) => tool.name === 'create_agent').length, 2);
});

test('移除忙碌成员先停止再回收并保留历史，主管恢复后继续交付', async (t) => {
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'boss', type: 'agent', label: '主管', config: { template: 'manager' } },
      {
        id: 'gate',
        type: 'question',
        label: '核对入口',
        config: { question: '开始核对成员', type: 'text', required: true, title: '核对' },
      },
      { id: 'watch', type: 'agent', label: '检查者', config: { template: 'manager' } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['boss', 'task'] },
      { kind: 'data', from: ['gate', 'answer'], to: ['watch', 'task'] },
      { kind: 'data', from: ['watch', 'text'], to: ['out', 'text'] },
    ],
  };
  let planCalls = 0;
  let bossCalls = 0;
  let watchCalls = 0;
  let memberCalls = 0;
  const transport = repeat(20, (request: Request): Reply => {
    const text = requestText(request);
    if (text.includes('"instructions"')) {
      planCalls++;
      return planCalls === 1
        ? answer('规划', call('deliver_execution_plan', { summary: '执行', graph }, 'plan'))
        : answer('规划完成');
    }
    if (text.includes('需要时询问用户')) {
      memberCalls++;
      return answer(
        '',
        call('ask_user', { questions: [{ type: 'text', question: '需要补充信息' }] }, 'ask'),
      );
    }
    if (request.messages.some((message) =>
      message.role === 'user' && message.content.some((block) => block.type === 'text' && block.text === '检查'),
    )) {
      watchCalls++;
      if (watchCalls === 1) return answer('查看成员', call('list_agents', {}, 'list'));
      if (watchCalls === 2) return answer('移除忙碌成员', call('remove_agent', { id: 'M1' }, 'remove'));
      return answer('已移除');
    }
    bossCalls++;
    if (bossCalls === 1)
      return answer(
        '创建并分派',
        call('create_agent', { template: 'worker' }, 'c1'),
        call('assign_agent', { id: 'M1', task: '任务甲' }, 'a1'),
      );
    return answer('核对完成');
  });
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  createAgent(service, project.id, 'manager', {
    name: '管理者',
    systemPrompt: '组建成员',
    tools: [],
    agentManage: true,
    maxSteps: 20,
  });
  createAgent(service, project.id, 'worker', {
    name: '成员',
    systemPrompt: '需要时询问用户',
    tools: ['ask_user'],
    maxSteps: 10,
  });
  service.projects.createWorkflow(project.id, {
    id: 'busy',
    value: {
      name: '忙碌成员流程',
      graph: executionWorkflow({
        orchestrator: 'manager',
        participants: ['worker', 'manager'],
        members: 2,
        confirm: false,
        concurrency: 4,
      }),
    },
  });
  const started = await service.startProject(project.id, { workflowId: 'busy', inputs: { task: '核对' } });
  await service.idle();
  let view = service.snapshot(started.runId);
  assert.equal(view.status, 'waiting', view.reason);
  const pending = view.interactions.filter((item) => item.status === 'Pending');
  const gate = pending.find((item) => item.kind === 'question')!;
  const memberAsk = pending.find((item) => item.kind === 'business')!;
  const job = service.load(started.runId) as unknown as {
    teams?: Record<
      string,
      { members: { id: string; status: string; assignments: { status: string; error?: string }[] }[] }
    >;
  };
  const team = Object.values(job.teams ?? {}).find((scope) =>
    scope.members.some((member) => member.id === 'M1'),
  )!;
  const busy = team.members.find((member) => member.id === 'M1')!;
  assert.equal(busy.status, 'running');
  assert.equal(busy.assignments.at(-1)?.status, 'running');
  service.answer(gate.id, gate.revision, { [gate.questions[0].id]: { text: '检查' } });
  await service.idle();
  view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  assert.equal(memberCalls, 1);
  const delivery = view.output?.delivery as Values;
  assert.deepEqual(delivery.results, { text: '已移除' });
  const teams = delivery.teams as Record<string, Values[]>;
  const members = Object.values(teams).find((list) => list.some((entry) => entry.id === 'M1'))!;
  const member = members.find((entry) => entry.id === 'M1')!;
  assert.equal(member.status, 'released');
  const latest = member.latest as Values;
  assert.equal(latest.status, 'stopped');
  assert.equal(latest.error, 'MEMBER_REMOVED');
  assert.equal(view.interactions.find((item) => item.id === memberAsk.id)?.status, 'Cancelled');
  const trace = service.trace(started.runId, 0, 2000);
  const removed = trace.entries.find((entry) => entry.type === 'team.removed');
  assert.equal((removed?.detail as Values)?.member, 'M1');
  assert.deepEqual((removed?.detail as Values)?.assignments, [latest.id]);
  const watchList = toolResults(service, started.runId).find((tool) => tool.name === 'list_agents');
  assert.equal((((watchList?.result as Values)?.data as Values)?.members as Values[])?.[0]?.id, 'M1');
});

test('嵌套管理：成员不能移除自己或父范围成员，子范围超深度不能再授权管理', async (t) => {
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'edit', type: 'agent', label: '管理者成员', config: { template: 'manager' } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['edit', 'task'] },
      { kind: 'data', from: ['edit', 'text'], to: ['out', 'text'] },
    ],
  };
  let planCalls = 0;
  let memberCalls = 0;
  let selfId = '';
  const transport = repeat(20, (request: Request): Reply => {
    const text = requestText(request);
    if (text.includes('"instructions"')) {
      planCalls++;
      if (planCalls === 1)
        return answer('创建管理者成员', call('create_agent', { template: 'manager' }, 'c1'));
      if (planCalls === 2)
        return answer('分派', call('assign_agent', { id: 'M1', task: '嵌套任务' }, 'a1'));
      if (planCalls === 3)
        return answer('交付', call('deliver_execution_plan', { summary: '嵌套完成', graph }, 'plan'));
      return answer('规划完成');
    }
    memberCalls++;
    if (memberCalls === 1) return answer('查看自身', call('list_agents', {}, 'list'));
    if (memberCalls === 2) {
      selfId = /"self":"([^"]+)"/.exec(text)?.[1] ?? '';
      return answer('移除自己', call('remove_agent', { id: selfId }, 'self'));
    }
    if (memberCalls === 3) return answer('移除父范围成员', call('remove_agent', { id: 'M1' }, 'cross'));
    if (memberCalls === 4)
      return answer('再授权管理', call('create_agent', { template: 'manager' }, 'nested'));
    if (memberCalls === 5) return answer('创建子成员', call('create_agent', { role: '子成员' }, 'child'));
    return answer('嵌套完成');
  });
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  createAgent(service, project.id, 'manager', {
    name: '管理者',
    systemPrompt: '组建成员',
    tools: [],
    agentManage: true,
    maxSteps: 20,
  });
  service.projects.createWorkflow(project.id, {
    id: 'nested',
    value: {
      name: '嵌套管理流程',
      graph: executionWorkflow({
        orchestrator: 'manager',
        participants: ['manager'],
        members: 2,
        depth: 1,
        confirm: false,
      }),
    },
  });
  const started = await service.startProject(project.id, { workflowId: 'nested', inputs: { task: '嵌套' } });
  await service.idle();
  const view = service.snapshot(started.runId);
  assert.equal(view.status, 'completed', view.reason);
  const delivery = view.output?.delivery as Values;
  assert.equal(delivery.summary, '嵌套完成');
  const members = delivery.members as Values[];
  assert.equal(members.length, 1);
  assert.deepEqual(
    [members[0].id, members[0].role, members[0].status, (members[0].latest as Values)?.text],
    ['M1', '管理者', 'idle', '嵌套完成'],
  );
  const teams = delivery.teams as Record<string, Values[]>;
  const childScope = Object.entries(teams).find(
    ([scope, entries]) => scope.endsWith('#M1') && entries.some((entry) => entry.role === '子成员'),
  );
  assert.ok(childScope, '子范围应包含新建的子成员');
  assert.equal(childScope![1].length, 1);
  assert.notEqual(selfId, '');
  assert.notEqual(selfId, 'M1');
  const tools = toolResults(service, started.runId);
  const byId = (id: string) => tools.find((tool) => tool.id === id);
  assert.equal((byId('list')?.result as Values)?.data !== undefined, true);
  assert.equal(((byId('list')?.result as Values)?.data as Values)?.self, selfId);
  const reason = (id: string) => (((byId(id)?.result as Values)?.details as Values) ?? {}).reason;
  assert.equal((byId('self')?.result as Values)?.code, 'MEMBER_FORBIDDEN');
  assert.equal(reason('self'), 'SELF');
  assert.equal((byId('cross')?.result as Values)?.code, 'MEMBER_FORBIDDEN');
  assert.equal(reason('cross'), 'CROSS_SCOPE');
  assert.equal((byId('nested')?.result as Values)?.code, 'NESTED_MANAGE_DISABLED');
  assert.equal((byId('child')?.result as Values)?.status, 'success');
});


test('图编辑不能为子图 Agent 新增管理者未绑定的技能', async (t) => {
  const graph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'edit', type: 'agent', label: '图编辑', config: { template: 'editor' } },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['edit', 'task'] },
      { kind: 'data', from: ['edit', 'text'], to: ['out', 'text'] },
    ],
  };
  const badAgent = {
    id: 'bad',
    type: 'agent',
    config: {
      definition: {
        name: '越权角色',
        systemPrompt: '尝试使用未绑定技能。',
        tools: [],
        skills: [{ id: 'forbidden', source: 'project-agents', mode: 'auto', required: true }],
      },
    },
  };
  const transport = scripted(
    answer('规划', call('deliver_execution_plan', { summary: '执行', graph }, 'plan')),
    answer('规划完成'),
    answer('尝试越权编辑', call('edit_graph', { addNodes: [badAgent] }, 'edit-bad')),
    answer('编辑完成'),
    answer('完成'),
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const skillDir = join(project.path, '.agents', 'skills', 'allowed');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: allowed\ndescription: 允许能力\n---\n\n允许的技能正文。\n',
  );
  createAgent(service, project.id, 'manager', {
    name: '编排',
    systemPrompt: '交付执行子图',
    tools: [],
    skills: [{ id: 'allowed', source: 'project-agents', mode: 'auto', required: true }],
    maxSteps: 20,
  });
  createAgent(service, project.id, 'editor', {
    name: '图编辑',
    systemPrompt: '读取并修改当前子图',
    tools: ['read_file'],
    graphEdit: true,
    skills: [{ id: 'allowed', source: 'project-agents', mode: 'auto', required: true }],
    maxSteps: 20,
  });
  service.projects.createWorkflow(project.id, {
    id: 'bounded',
    value: { name: '能力边界图', graph: executionWorkflow({ participants: ['editor'] }) },
  });
  const started = await service.startProject(project.id, { workflowId: 'bounded', inputs: { task: '编辑' } });
  await service.idle();
  const tools = toolResults(service, started.runId);
  const edit = tools.find((tool) => tool.name === 'edit_graph' && tool.id === 'edit-bad');
  assert.equal((edit?.result as Values | undefined)?.code, 'CAPABILITY_ESCALATION');
  assert.match(JSON.stringify(edit?.result ?? {}), /skill project-agents\/forbidden/);
});

test('生成执行子图不能声明编排者未绑定的技能', async (t) => {
  const badGraph: Graph = {
    nodes: [
      { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
      {
        id: 'bad',
        type: 'agent',
        config: {
          definition: {
            name: '越权角色',
            systemPrompt: '尝试使用未绑定技能。',
            tools: [],
            skills: [{ id: 'forbidden', source: 'project-agents', mode: 'auto', required: true }],
          },
        },
      },
      { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['in', 'task'], to: ['bad', 'task'] },
      { kind: 'data', from: ['bad', 'text'], to: ['out', 'text'] },
    ],
  };
  const transport = scripted(
    answer('规划', call('deliver_execution_plan', { summary: '执行', graph: badGraph }, 'plan')),
    answer('无法继续'),
  );
  const { service, project } = setup(t, {
    client: (m) => ({ ...transport.client, model: m }),
  });
  const skillDir = join(project.path, '.agents', 'skills', 'allowed');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: allowed\ndescription: 允许能力\n---\n\n允许的技能正文。\n',
  );
  createAgent(service, project.id, 'manager', {
    name: '编排',
    systemPrompt: '交付执行子图',
    tools: [],
    skills: [{ id: 'allowed', source: 'project-agents', mode: 'auto', required: true }],
    maxSteps: 20,
  });
  service.projects.createWorkflow(project.id, {
    id: 'generated-bound',
    value: { name: '生成图边界', graph: executionWorkflow({ participants: [] }) },
  });
  const started = await service.startProject(project.id, {
    workflowId: 'generated-bound',
    inputs: { task: '规划' },
  });
  await service.idle();
  const tools = toolResults(service, started.runId);
  const plan = tools.find((tool) => tool.name === 'deliver_execution_plan' && tool.id === 'plan');
  assert.equal((plan?.result as Values | undefined)?.code, 'INVALID_EXECUTION_GRAPH');
  assert.match(JSON.stringify(plan?.result ?? {}), /CAPABILITY_ESCALATION skill project-agents\/forbidden/);
});
