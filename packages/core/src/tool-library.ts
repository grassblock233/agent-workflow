import { agentPrompt, finishDefinition, finishGuidance, validateAgentDefinition } from '@weave/agent-node';
import { basePrompt } from '@weave/system-prompt';
import { askUserDefinition, askUserGuidance } from '@weave/tool-ask-user';
import {
  fileGuidance,
  finderDefinition,
  patchDefinition,
  readDefinition,
  writeDefinition,
} from '@weave/tool-file';
import { shellDefinition, shellGuidance, stopDefinition } from '@weave/tool-shell';
import { teamDefinitions, teamGuidance } from '@weave/tool-agent-manage';
import { deliveryDefinitions } from '@weave/workflow-modules/agent-execution';
import { debateDefinitions } from '@weave/workflow-modules/multi-agent-debate';
import { specDefinitions } from '@weave/workflow-modules/shared';
import { planningDefinitions } from '@weave/workflow-modules/task-planning';
import { executionReportDefinitions } from '@weave/workflow-modules/task-execution';
import { graphDefinitions, graphGuidance } from './graph-tools';
import type { ToolDescription } from '@weave/tool';
import { validateMemoryEdge } from '@weave/workflow/graph';
import { memoryEnvironment, memoryGrants } from './memory/authorization';
import { memoryGuidance } from './memory/guidance';
import { memoryDefinition } from './memory/tools';
import type {
  AgentDefinition,
  Graph,
  PromptPreview as PromptPreviewContract,
  PromptPreviewRequest,
  ToolLibrary as ToolLibraryContract,
  Values,
} from '@weave/contracts';
import type { Model } from '@weave/llm-api';
export type { PromptPreview, PromptPreviewRequest, ToolLibrary } from '@weave/contracts';

const groups = [
  { id: 'file', label: '文件' },
  { id: 'shell', label: 'Shell' },
  { id: 'user', label: '用户交互' },
  { id: 'memory', label: '记忆' },
  { id: 'team', label: '成员管理' },
  { id: 'graph', label: '图编辑' },
  { id: 'discussion', label: '业务模块 · 讨论' },
  { id: 'spec', label: '业务模块 · 规格' },
  { id: 'planning', label: '业务模块 · 计划' },
  { id: 'execution', label: '业务模块 · 执行' },
  { id: 'report', label: '业务模块 · 审查与报告' },
  { id: 'delivery', label: '任务结束' },
];
const configurable: (ToolDescription & {
  group: string;
  activation: string;
})[] = [
  ...[
    readDefinition,
    finderDefinition('glob'),
    finderDefinition('grep'),
    writeDefinition,
    patchDefinition,
  ].map((definition) => ({
    definition,
    guidance: fileGuidance,
    group: 'file',
    activation: '在角色中选择，并受工程文件权限约束。',
  })),
  ...[shellDefinition, stopDefinition].map((definition) => ({
    definition,
    guidance: shellGuidance,
    group: 'shell',
    activation: '在角色中选择，并受工程 Shell 权限与审批约束。',
  })),
  {
    definition: askUserDefinition(),
    guidance: askUserGuidance,
    group: 'user',
    activation: '在角色中选择。',
  },
];
const modules = [
  {
    group: 'discussion',
    descriptions: debateDefinitions,
    activation: '讨论阶段按主持、轮次、审查及裁决规则挂载。',
  },
  {
    group: 'spec',
    descriptions: specDefinitions,
    activation: '规格模块的需求或设计阶段挂载。',
  },
  {
    group: 'planning',
    descriptions: planningDefinitions,
    activation: '任务编排阶段挂载。',
  },
  {
    group: 'execution',
    descriptions: deliveryDefinitions,
    activation: 'Agent 执行模块的编排阶段挂载。',
  },
  {
    group: 'report',
    descriptions: executionReportDefinitions,
    activation: '任务执行、合入或独立审查阶段挂载。',
  },
];

export function toolLibrary(): ToolLibraryContract {
  const example = '示例池';
  const rows = [
    ...configurable,
    ...teamDefinitions.map((definition) => ({
      definition,
      guidance: teamGuidance,
      group: 'team',
      activation: '角色启用成员管理且受当前运行帧策略授权。',
    })),
    ...graphDefinitions.map((definition) => ({
      definition,
      guidance: graphGuidance,
      group: 'graph',
      activation: '角色启用图编辑且在可编辑的当前帧内运行。',
    })),
    ...modules.flatMap(({ descriptions, group, activation }) =>
      descriptions.map((description) => ({
        ...description,
        group,
        activation,
      })),
    ),
    ...(['read', 'write'] as const).map((action) => ({
      definition: memoryDefinition(action, [example]),
      guidance: memoryGuidance,
      group: 'memory',
      activation: action === 'read' ? '画布连线授予只读或读写权限。' : '画布连线授予只写或读写权限。',
    })),
    {
      definition: finishDefinition(),
      group: 'delivery',
      activation: '模型支持工具且角色启用结束工具。',
      guidance: undefined,
    },
  ];
  const tools = rows.map(({ definition, guidance, group, activation }) => ({
    ...definition,
    id: group + '/' + definition.name,
    group,
    activation,
    guidance:
      guidance?.render(new Set([definition.name])) ||
      (definition.name === 'finish_task'
        ? finishGuidance()
        : '使用说明见工具描述。'),
    ...(group === 'memory'
      ? {
          example: '单个可操作池的参数示例。两个或以上可操作池时必须指定池名。',
        }
      : {}),
    ...(['finish_topic', 'finish_discussion'].includes(definition.name)
      ? { example: '参数与描述随讨论规则变化。' }
      : {}),
  }));
  return { basePrompt, groups, tools };
}
function validateScope(graph: Graph, nodeId: string) {
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw Error('INVALID_GRAPH');
  const ids = new Set<string>();
  for (const node of graph.nodes) {
    if (!node || typeof node.id !== 'string' || ids.has(node.id)) throw Error('INVALID_NODE');
    ids.add(node.id);
  }
  if (graph.nodes.find(({ id }) => id === nodeId)?.type !== 'agent') throw Error('INVALID_AGENT_NODE');
  const peers: Graph['edges'] = [];
  for (const edge of graph.edges) {
    if (!edge || typeof edge !== 'object') throw Error('INVALID_EDGE');
    if (edge.kind !== 'memory') continue;
    validateMemoryEdge(graph, edge, peers);
    peers.push(edge);
  }
}

export function promptPreview(
  input: PromptPreviewRequest,
  resolve: (
    definition: AgentDefinition,
    config?: Values,
  ) => { definition: AgentDefinition; model: Model },
): PromptPreviewContract {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_PROMPT_PREVIEW');
  validateAgentDefinition(input.definition);
  if (input.graph != null) {
    if (typeof input.nodeId !== 'string' || !input.nodeId) throw Error('INVALID_AGENT_NODE');
    validateScope(input.graph, input.nodeId);
  } else if (input.nodeId !== undefined) throw Error('INVALID_AGENT_NODE');
  const config = input.graph?.nodes.find(({ id }) => id === input.nodeId)?.config;
  const { definition, model } = resolve(input.definition, config);
  validateAgentDefinition(definition);
  const warnings: string[] = [];
  if (model.tools === false && (definition.tools?.length || definition.outputs?.length))
    warnings.push('所选模型不支持角色声明的必选工具或命名输出。');
  if (
    definition.enableFinishTask === false &&
    definition.outputs?.some(({ required }) => required !== false)
  )
    warnings.push('必填命名输出需要启用 finish_task。');
  if (definition.agentManage) warnings.push('成员管理依赖运行帧授权。');
  if (definition.graphEdit) warnings.push('图编辑依赖运行帧授权。');
  const visible: ToolDescription[] = [];
  const grants = input.graph ? memoryGrants(input.graph, input.nodeId!) : [];
  if (input.graph) warnings.push('模块可能随实际调用注入其他工具。');
  if (model.tools !== false) {
    for (const name of new Set([...(definition.tools ?? []), ...(definition.optionalTools ?? [])])) {
      const row = configurable.find(({ definition }) => definition.name === name);
      if (row) visible.push(row);
      else warnings.push('目录中未找到工具 ' + name);
    }
    for (const action of ['read', 'write'] as const) {
      const names = grants
        .filter(({ access }) => access === action || access === 'readwrite')
        .map(({ name }) => name);
      if (names.length)
        visible.push({
          definition: memoryDefinition(action, names),
          guidance: memoryGuidance,
        });
    }
    if (definition.enableFinishTask !== false)
      visible.push({ definition: finishDefinition(definition.outputs) });
  }
  const tools = visible.map(({ definition }) => definition);
  const prompt = agentPrompt(definition, {
    definitions: () => tools,
    guidance: () => visible.flatMap(({ guidance }) => guidance ?? []),
  });
  return {
    ...prompt,
    tools,
    environment: model.tools === false ? [] : memoryEnvironment(grants),
    warnings,
  };
}
