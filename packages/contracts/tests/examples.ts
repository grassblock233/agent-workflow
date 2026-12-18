// 由 npm run check 校验公开类型，可独立于运行时模块测试编译。
import type {
  AgentDefinition,
  Answer,
  Catalog,
  Graph,
  MemoryEntry,
  ProjectModule,
  PromptPreview,
  Resource,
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
const catalog: Catalog = { workspaces: [], providers: [], models: [], 'agent-templates': [], workflows: [] };
