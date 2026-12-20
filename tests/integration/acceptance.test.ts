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
function textGraph(name = '世界',template = '你好，{{name}}'): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: [{id:'name',label:'姓名',default:name}] } },
      { id: 'greet', type: 'template', config: { template } },
      { id: 'end', type: 'end', config: { inputs: [{id:'text',label:'正文'}] } },
    ],
    edges: [
      { id: 'e88', kind: 'data', from: ['start', 'name'], to: ['greet', 'name'] },
      { id: 'e89', kind: 'data', from: ['greet', 'text'], to: ['end', 'text'] },
    ],
  };
}
function simpleModuleGraph(): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: [{id:'value',label:'值'}] } },
      { id: 'end', type: 'end', config: { inputs: [{id:'value',label:'值'}] } },
    ],
    edges: [{ id: 'e99', kind: 'data', from: ['start', 'value'], to: ['end', 'value'] }],
  };
}
async function runText(service: Service, projectId: string, workflowId: string) {
  const started = await service.startProject(projectId, { workflowId });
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
    value: { name: 'A 流程', graph: textGraph('甲') },
  });
  const firstB = service.projects.createWorkflow(required.id, {
    id: 'flow-b',
    value: { name: 'B 流程', graph: textGraph('乙') },
  });
  assert.equal(firstA.id, 'flow-a');
  assert.equal(firstB.id, 'flow-b');
  emptyRepository(blank.path);
  emptyRepository(required.path);
  const viewA = await runText(service, blank.id, 'flow-a');
  const viewB = await runText(service, required.id, 'flow-b');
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
  await assert.rejects(runText(service, project.id, 'greet'), /GIT_NOT_INITIALIZED/);
  emptyRepository(project.path);
  const first = await runText(service, project.id, 'greet');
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
  await assert.rejects(runText(next, project.id, 'greet'), /GIT_NOT_INITIALIZED/);
  next.projects.updateWorkflow(project.id,'greet',{expectedVersion:1,value:{name:'问候',graph:textGraph('迁移后')}});
  emptyRepository(moved);
  const second = await runText(next, project.id, 'greet');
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

test('软件开发只复制一个根图，内联的需求与执行组合不依赖目录定义', (t) => {
  const before = snapshotTemplates();
  const {service, dir} = harness(t, {defaults:true, client:true});
  const project = service.projects.create({
    name: '软件开发',
    path: dir('software'),
    templateId: 'software-development',
  });
  const info = service.projects.info(project.id);
  assert.deepEqual(info.missing, []);
  assert.deepEqual(info.workflows.map(w => w.id), ['software-development']);
  const {graph} = info.workflows[0].value;
  assert.deepEqual(graph.nodes.map(n => n.id), ['brief','analysis','execution','out']);
  service.validateProject(project.id, graph, 'run', 'software-development');
  const modules = service.projects.libraryModules(project.id).modules;
  for (const instance of graph.nodes.filter(n => n.type === 'module')) {
    assert.equal(instance.config.kind, 'composite');
    const entry = modules.find(m => m.id === instance.config.sourceId);
    assert.equal(entry?.scope, 'builtin');
    assert.deepEqual(entry?.references, []);
    instance.config.graph = {};
  }
  assert.deepEqual(snapshotTemplates(), before);
  service.validateProject(project.id, service.projects.info(project.id).workflows[0].value.graph, 'run', 'software-development');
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
      { id: 'start', type: 'start', config: { outputs: [] } },
      {
        id: 'ask',
        type: 'question',
        config: { question: '继续吗？', type: 'text', title: '请确认' },
      },
      { id: 'end', type: 'end', config: { inputs: [{id:'answer',label:'回答'}] } },
    ],
    edges: [
      { id: 'e339', kind: 'control', from: 'start', to: 'ask' },
      { id: 'e340', kind: 'data', from: ['ask', 'answer'], to: ['end', 'answer'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'ask-flow',
    value: { name: '等待流程', graph },
  });
  emptyRepository(project.path);
  const started = await service.startProject(project.id, { workflowId: 'ask-flow' });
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
