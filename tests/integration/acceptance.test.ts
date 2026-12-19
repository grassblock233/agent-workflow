import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import type { Graph } from '@weave/core/public';
import type { Model } from '@weave/llm-api';
import { scripted } from '../fixtures/model';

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
type HarnessOptions = { defaults?: boolean; client?: boolean };
function harness(t: TestContext, options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave acceptance '));
  const transport = scripted();
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const create = () =>
    new Service({
      filename: join(root, 'state.db'),
      stateDir: join(root, 'local'),
      templates: TEMPLATES,
      ...(options.defaults ? { defaults } : {}),
      ...(options.client ? { client: (model: Model) => ({ ...transport.client, model }) } : {}),
    });
  let service = create();
  t.after(async () => {
    try {
      await service.close();
    } catch {
      // A test may already have closed the active service.
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    dir,
    create,
    get service() {
      return service;
    },
    use(next: Service) {
      service = next;
    },
  };
}
function snapshotTemplates() {
  return readdirSync(TEMPLATES, { recursive: true })
    .map((entry) => String(entry))
    .map((entry) => [entry, join(TEMPLATES, entry)] as const)
    .filter(([, path]) => statSync(path).isFile())
    .map(([name, path]) => [name, readFileSync(path, 'utf8')] as const)
    .sort(([a], [b]) => a.localeCompare(b));
}
function textGraph(template = '你好，{{name}}'): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { name: 'String' } } },
      { id: 'greet', type: 'template', config: { template } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'name'], to: ['greet', 'name'] },
      { kind: 'data', from: ['greet', 'text'], to: ['end', 'text'] },
    ],
  };
}
function simpleModuleGraph(): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { value: 'String' } } },
      { id: 'end', type: 'end', config: { inputs: { value: 'String' } } },
    ],
    edges: [{ kind: 'data', from: ['start', 'value'], to: ['end', 'value'] }],
  };
}
async function runText(service: Service, projectId: string, workflowId: string, name: string) {
  const started = await service.startProject(projectId, { workflowId, inputs: { name } });
  await service.idle();
  return service.snapshot(started.runId);
}

test('两个模板工程保存专属资源并重开：角色、工作流、模块与运行历史互相隔离，模板源不变', async (t) => {
  const templatesBefore = snapshotTemplates();
  const h = harness(t, { defaults: true });
  const { service } = h;
  const blank = service.projects.create({
    name: '空白工程',
    path: h.dir('blank-project'),
    templateId: 'blank',
  });
  const required = service.projects.create({
    name: '需求工程',
    path: h.dir('requirement-project'),
    templateId: 'requirement-analysis',
  });
  for (const [project, tag] of [
    [blank, 'a'],
    [required, 'b'],
  ] as const) {
    service.projects.createAgent(project.id, {
      id: 'only-' + tag,
      value: { name: '专属角色' + tag, systemPrompt: '只属于工程 ' + tag, tools: [] },
    });
    service.projects.createWorkflow(project.id, {
      id: 'only-' + tag + '-flow',
      value: { name: '专属流程' + tag, graph: textGraph() },
    });
    service.projects.createModule(project.id, {
      id: 'only-' + tag + '-module',
      value: { name: '专属模块' + tag, graph: simpleModuleGraph() },
    });
  }
  const firstA = service.projects.createWorkflow(blank.id, {
    id: 'flow-a',
    value: { name: 'A 流程', graph: textGraph() },
  });
  const firstB = service.projects.createWorkflow(required.id, {
    id: 'flow-b',
    value: { name: 'B 流程', graph: textGraph() },
  });
  assert.equal(firstA.id, 'flow-a');
  assert.equal(firstB.id, 'flow-b');
  emptyRepository(blank.path);
  emptyRepository(required.path);
  const viewA = await runText(service, blank.id, 'flow-a', '甲');
  const viewB = await runText(service, required.id, 'flow-b', '乙');
  assert.equal(viewA.status, 'completed', viewA.reason);
  assert.equal(viewA.output!.text, '你好，甲');
  assert.equal(viewB.status, 'completed', viewB.reason);
  assert.equal(viewB.output!.text, '你好，乙');
  const runB = viewB.id;

  await service.close();
  const next = h.create();
  h.use(next);
  next.recover();
  await next.idle();
  const infoA = next.projects.info(blank.id);
  const infoB = next.projects.info(required.id);
  assert.deepEqual(infoA.agents.map((entry) => entry.id).sort(), ['only-a']);
  assert.deepEqual(infoA.workflows.map((entry) => entry.id).sort(), ['flow-a', 'main', 'only-a-flow']);
  assert.deepEqual(
    next.projects
      .modules(blank.id)
      .map((entry) => entry.id)
      .sort(),
    ['only-a-module'],
  );
  assert.ok(!infoB.agents.some((entry) => entry.id === 'only-a'));
  assert.ok(infoB.agents.some((entry) => entry.id === 'only-b'));
  assert.ok(
    ['analyst', 'designer', 'facilitator', 'requirements-reviewer'].every((id) =>
      infoB.agents.some((entry) => entry.id === id),
    ),
  );
  assert.ok(infoB.workflows.some((entry) => entry.id === 'requirement-analysis'));
  assert.ok(infoB.workflows.some((entry) => entry.id === 'only-b-flow'));
  assert.ok(!infoB.workflows.some((entry) => entry.id === 'only-a-flow'));
  assert.ok(!infoA.workflows.some((entry) => entry.id === 'requirement-analysis'));
  assert.deepEqual(
    next.projects
      .modules(required.id)
      .map((entry) => entry.id)
      .sort(),
    ['only-b-module'],
  );
  assert.deepEqual(
    next.projects
      .libraryModules(blank.id)
      .modules.filter((entry) => entry.scope === 'project')
      .map((entry) => entry.id),
    ['only-a-module'],
  );
  assert.deepEqual(
    next.projects
      .libraryModules(required.id)
      .modules.filter((entry) => entry.scope === 'project')
      .map((entry) => entry.id),
    ['only-b-module'],
  );
  const runsA = next.projects.runs(blank.id);
  const runsB = next.projects.runs(required.id);
  assert.deepEqual(
    runsA.map((entry) => entry.id),
    [viewA.id],
  );
  assert.deepEqual(
    runsB.map((entry) => entry.id),
    [runB],
  );
  assert.equal(next.snapshot(viewA.id).output!.text, '你好，甲');
  assert.equal(next.snapshot(runB).output!.text, '你好，乙');
  assert.deepEqual(snapshotTemplates(), templatesBefore);
});

test('无模型环境纯文本流程运行、迁移目录后重开再次运行，历史保留且新目录单独检查 Git', async (t) => {
  const h = harness(t);
  const { service } = h;
  const source = h.dir('text-project');
  const moved = h.dir('moved-project');
  const project = service.projects.create({ name: '纯文本工程', path: source, templateId: 'blank' });
  service.projects.createWorkflow(project.id, {
    id: 'greet',
    value: { name: '问候', graph: textGraph() },
  });
  writeFileSync(join(project.path, 'keep.txt'), '保留');
  assert.equal(existsSync(join(project.path, '.git')), false);
  await assert.rejects(runText(service, project.id, 'greet', '世界'), /GIT_NOT_INITIALIZED/);
  emptyRepository(project.path);
  const first = await runText(service, project.id, 'greet', '世界');
  assert.equal(first.status, 'completed', first.reason);
  assert.equal(first.output!.text, '你好，世界');
  assert.deepEqual(
    service.projects.runs(project.id).map((entry) => entry.id),
    [first.id],
  );
  const sourceRun = join(project.path, '.weave', 'runs', first.id + '.json');
  assert.equal(existsSync(sourceRun), true);

  const preview = service.projects.movePreview(project.id, moved);
  assert.equal(preview.activeRuns, 0);
  assert.equal(preview.target, undefined);
  assert.equal(preview.from, project.path);
  assert.equal(preview.to, realpathSync(moved));
  assert.ok(preview.contents.includes('project.json'));
  assert.ok(preview.contents.includes('runs'));
  assert.equal(existsSync(join(project.path, '.weave', 'project.json')), true);
  assert.equal(readFileSync(join(project.path, 'keep.txt'), 'utf8'), '保留');
  assert.equal(existsSync(sourceRun), true);
  assert.equal(existsSync(join(moved, '.weave')), false);

  const workspace = service.projects.ensureWorkspace(project.id);
  const movedInfo = service.projects.move(project.id, moved, workspace.version);
  assert.equal(movedInfo.path, realpathSync(moved));
  assert.equal(existsSync(join(project.path, '.weave')), false);
  assert.equal(existsSync(join(project.path, '.weave.bak', 'project.json')), true);
  assert.equal(readFileSync(join(project.path, 'keep.txt'), 'utf8'), '保留');
  assert.equal(existsSync(join(moved, '.weave', 'project.json')), true);
  assert.equal(existsSync(join(moved, '.weave', 'runs', first.id + '.json')), true);
  assert.equal(existsSync(join(moved, '.git')), false);
  assert.deepEqual(
    service.projects.runs(project.id).map((entry) => entry.id),
    [first.id],
  );

  await service.close();
  const next = h.create();
  h.use(next);
  next.recover();
  await next.idle();
  assert.equal(next.projects.info(project.id).path, realpathSync(moved));
  assert.equal(next.library.current('workspaces', project.id).value.path, realpathSync(moved));
  assert.equal(next.snapshot(first.id).output!.text, '你好，世界');
  await assert.rejects(runText(next, project.id, 'greet', '迁移后'), /GIT_NOT_INITIALIZED/);
  emptyRepository(moved);
  const second = await runText(next, project.id, 'greet', '迁移后');
  assert.equal(second.status, 'completed', second.reason);
  assert.equal(second.output!.text, '你好，迁移后');
  assert.deepEqual(
    next.projects.runs(project.id).map((entry) => entry.id),
    [second.id, first.id],
  );
  assert.equal(existsSync(join(moved, '.git')), true);
  assert.equal(readFileSync(join(project.path, 'keep.txt'), 'utf8'), '保留');
  assert.equal(existsSync(join(moved, 'keep.txt')), false);
});

test('群聊与 Agent 动态执行模板工程复制角色、工作流和模块引用，默认工作流与表单就绪', async (t) => {
  const templatesBefore = snapshotTemplates();
  const h = harness(t, { defaults: true, client: true });
  const { service } = h;
  const group = service.projects.create({
    name: '群聊工程',
    path: h.dir('group-project'),
    templateId: 'group-chat',
  });
  const execution = service.projects.create({
    name: '动态执行工程',
    path: h.dir('execution-project'),
    templateId: 'agent-execution',
  });
  const summaries = service.projects.templatesSummary();
  const groupTemplate = summaries.find((entry) => entry.id === 'group-chat');
  const executionTemplate = summaries.find((entry) => entry.id === 'agent-execution');
  assert.ok(groupTemplate);
  assert.ok(executionTemplate);
  assert.equal(groupTemplate.defaultWorkflow, 'group-chat');
  assert.equal(executionTemplate.defaultWorkflow, 'agent-execution');
  assert.deepEqual(groupTemplate.agents.map((entry) => entry.id).sort(), [
    'analyst',
    'designer',
    'facilitator',
  ]);
  assert.deepEqual(executionTemplate.agents.map((entry) => entry.id).sort(), [
    'graph-editor',
    'readonly-reviewer',
    'super-agent',
  ]);

  const groupInfo = service.projects.info(group.id);
  const executionInfo = service.projects.info(execution.id);
  assert.equal(groupInfo.template?.id, 'group-chat');
  assert.equal(executionInfo.template?.id, 'agent-execution');
  assert.deepEqual(groupInfo.agents.map((entry) => entry.id).sort(), [
    'analyst',
    'designer',
    'facilitator',
  ]);
  assert.deepEqual(executionInfo.agents.map((entry) => entry.id).sort(), [
    'graph-editor',
    'readonly-reviewer',
    'super-agent',
  ]);
  assert.deepEqual(groupInfo.missing, []);
  assert.deepEqual(executionInfo.missing, []);
  const groupWorkflow = groupInfo.workflows.find((entry) => entry.id === 'group-chat');
  const executionWorkflow = executionInfo.workflows.find((entry) => entry.id === 'agent-execution');
  assert.ok(groupWorkflow);
  assert.ok(executionWorkflow);
  assert.equal(groupWorkflow.value.name, '群聊');
  assert.equal(executionWorkflow.value.name, 'Agent 动态执行');
  service.validateProject(group.id, groupWorkflow.value.graph, 'run', 'group-chat');
  service.validateProject(execution.id, executionWorkflow.value.graph, 'run', 'agent-execution');
  const groupNode = groupWorkflow.value.graph.nodes.find((entry) => entry.type === 'module');
  assert.equal(groupNode?.config.name, 'group-chat');
  assert.equal(groupNode?.config.host, 'facilitator');
  assert.equal(groupNode?.config.speechRule, 'host');
  assert.equal(groupNode?.config.arbitration, true);
  assert.deepEqual(groupNode?.config.participants, ['analyst', 'designer']);
  const executionNode = executionWorkflow.value.graph.nodes.find((entry) => entry.type === 'module');
  assert.equal(executionNode?.config.name, 'agent-execution');
  assert.equal(executionNode?.config.orchestrator, 'super-agent');
  assert.equal(executionNode?.config.confirm, true);
  assert.deepEqual(executionNode?.config.participants, [
    'super-agent',
    'graph-editor',
    'readonly-reviewer',
  ]);
  const groupInputs = service.projects.workflowForm(group.id, 'group-chat');
  assert.deepEqual(
    groupInputs.map((entry) => [entry.key, entry.type, entry.required]),
    [
      ['goal', 'String', true],
      ['material', 'JSON?', false],
    ],
  );
  const executionInputs = service.projects.workflowForm(execution.id, 'agent-execution');
  assert.deepEqual(
    executionInputs.map((entry) => [entry.key, entry.type, entry.required]),
    [['task', 'String', true]],
  );
  const groupModules = service.projects.libraryModules(group.id).modules;
  const groupModule = groupModules.find((entry) => entry.id === 'group-chat');
  assert.ok(groupModule);
  assert.equal(groupModule.scope, 'builtin');
  assert.ok(groupModule.references.some((entry) => entry.workflowId === 'group-chat'));
  const executionModules = service.projects.libraryModules(execution.id).modules;
  const executionModule = executionModules.find((entry) => entry.id === 'agent-execution');
  assert.ok(executionModule);
  assert.equal(executionModule.scope, 'builtin');
  assert.ok(executionModule.references.some((entry) => entry.workflowId === 'agent-execution'));
  assert.ok(groupModules.some((entry) => entry.id === 'agent-execution'));
  assert.ok(executionModules.some((entry) => entry.id === 'group-chat'));
  assert.deepEqual(snapshotTemplates(), templatesBefore);
});

test('项目级 question 等待后重启 Service，待办仍在，回答只消费一次并完成', async (t) => {
  const h = harness(t);
  const { service } = h;
  const project = service.projects.create({
    name: '恢复工程',
    path: h.dir('resume-project'),
    templateId: 'blank',
  });
  const graph: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: {} } },
      {
        id: 'ask',
        type: 'question',
        config: { question: '继续吗？', type: 'text', title: '请确认' },
      },
      { id: 'end', type: 'end', config: { inputs: { answer: 'String' } } },
    ],
    edges: [
      { kind: 'control', from: 'start', to: 'ask' },
      { kind: 'data', from: ['ask', 'answer'], to: ['end', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'ask-flow',
    value: { name: '等待流程', graph },
  });
  emptyRepository(project.path);
  const started = await service.startProject(project.id, { workflowId: 'ask-flow', inputs: {} });
  await service.idle();
  const waiting = service.snapshot(started.runId);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  const pending = waiting.interactions.find((entry) => entry.status === 'Pending');
  assert.ok(pending);
  assert.equal(pending.kind, 'question');
  assert.equal(pending.questions[0].question, '继续吗？');
  assert.equal(waiting.graph.slots.find((entry) => entry.node === 'ask')?.status, 'waiting');

  await service.close();
  const next = h.create();
  h.use(next);
  next.recover();
  await next.idle();
  const recovered = next.snapshot(started.runId);
  assert.equal(recovered.status, 'waiting', recovered.reason);
  const reopened = recovered.interactions.find((entry) => entry.id === pending.id);
  assert.ok(reopened);
  assert.equal(reopened.status, 'Pending');
  assert.equal(reopened.kind, 'question');
  assert.equal(recovered.interactions.filter((entry) => entry.status === 'Pending').length, 1);

  next.answer(pending.id, pending.revision, {
    [pending.questions[0].id]: { text: '继续' },
  });
  await next.idle();
  const final = next.snapshot(started.runId);
  assert.equal(final.status, 'completed', final.reason);
  assert.equal(final.output!.answer, '继续');
  assert.equal(final.interactions.length, 1);
  assert.equal(final.interactions[0].status, 'Consumed');
  assert.equal(final.interactions.filter((entry) => entry.status === 'Pending').length, 0);
  assert.throws(
    () =>
      next.answer(pending.id, pending.revision, {
        [pending.questions[0].id]: { text: '重复' },
      }),
    /INTERACTION_CONFLICT/,
  );
  assert.equal(next.snapshot(started.runId).output!.answer, '继续');
  assert.deepEqual(
    next.projects.runs(project.id).map((entry) => entry.id),
    [started.runId],
  );
});
