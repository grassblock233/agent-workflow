import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AgentDefinition,
  Answer,
  Catalog,
  DeliveryRepository,
  Graph,
  Interaction,
  MemoryEntry,
  ProjectInfo,
  ProjectModule,
  PromptPreview,
  Resource,
  RerunPreview,
  Snapshot,
  Summary,
  ToolLibrary,
  Workflow,
  Workspace,
} from '@weave/contracts';

const graph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: { task: 'String' } } },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [{ kind: 'data', from: ['in', 'task'], to: ['out', 'text'] }],
};
const workflow: Workflow = { name: '契约样例', graph };
const workspace: Workspace = { name: '样例', path: '/tmp/example', grants: {} };
const module: ProjectModule = { name: '样例模块', graph };
const summary: Summary = {
  id: 'run-1',
  version: 1,
  lastEventSeq: 0,
  status: 'completed',
  title: '样例',
  workspaceId: 'ws-1',
  workflowId: 'wf-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  pending: 0,
};
const agent: AgentDefinition = { name: '样例角色', systemPrompt: '说明' };
const entry: MemoryEntry = {
  id: 'm-1',
  text: '结论',
  writer: { nodeId: 'mem', name: '记忆池' },
  createdAt: '2026-01-01T00:00:00.000Z',
};
const resource: Resource<Workflow> = { id: 'wf-1', version: 1, value: workflow };
const library: ToolLibrary = { basePrompt: '基础', groups: [{ id: 'file', label: '文件' }], tools: [] };
const preview: PromptPreview = {
  sections: [],
  system: '',
  tools: [],
  environment: [],
  warnings: [],
};
const answer: Answer = {};
const interaction = null as Interaction | null;
const catalog: Catalog = { workspaces: [], providers: [], models: [], 'agent-templates': [], workflows: [] };
const project = null as ProjectInfo | null;
const snapshot = null as Snapshot | null;
const rerun = null as RerunPreview | null;
const delivery = null as DeliveryRepository | null;

test('@weave/contracts 仅导出类型，运行时模块为空', async () => {
  const runtime = await import('@weave/contracts');
  assert.deepEqual(Object.keys(runtime), []);
});

test('公开契约类型样例可通过类型检查', () => {
  assert.equal(workflow.graph.nodes.length, 2);
  assert.equal(workspace.grants, workspace.grants);
  assert.equal(module.graph, graph);
  assert.equal(summary.status, 'completed');
  assert.equal(agent.name, '样例角色');
  assert.equal(entry.writer.nodeId, 'mem');
  assert.equal(resource.value, workflow);
  assert.equal(library.groups[0].id, 'file');
  assert.equal(preview.warnings.length, 0);
  assert.deepEqual(Object.keys(answer), []);
  assert.equal(interaction, null);
  assert.equal(catalog.workflows.length, 0);
  assert.equal(project, null);
  assert.equal(snapshot, null);
  assert.equal(rerun, null);
  assert.equal(delivery, null);
});
