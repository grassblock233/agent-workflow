import type { AgentDefinition } from '@weave/agent-node';
import type { Graph, Ports, Values } from '@weave/workflow';
import type { Workflow, Summary, Resource, ModelResource } from './public';

export const PROJECT_FORMAT = 'weave.project/1';
export const RESOURCE_FORMAT = 'weave.resource/1';
export const RUN_FORMAT = 'weave.run/1';
export const LOCAL_FORMAT = 'weave.local/1';

export type ProjectTemplateSummary = {
  id: string;
  name: string;
  description: string;
  workflows: { id: string; name: string; nodes: number }[];
  agents: { id: string; name: string }[];
  prerequisites: string[];
  defaultWorkflow: string;
};

export type RecentProject = {
  projectId: string;
  path: string;
  name: string;
  lastOpenedAt: string;
  exists: boolean;
  templateId?: string;
};

export type ProjectTemplateRef = { id: string; name: string; version: number };
export type ProjectHandoff = { from: string; output: string; to: string; input: string };

export type ProjectModule = {
  name: string;
  description?: string;
  graph?: Graph;
  layout?: Record<string, { x: number; y: number }>;
  builtIn?: boolean;
  form?: Values;
};

export type ContextScope = 'project' | 'workflow' | 'run' | 'subgraph';
export type ContextReadRule = 'first' | 'each' | 'manual';
export type ContextWriteTrigger =
  | 'user_input'
  | 'final_reply'
  | 'intermediate_reply'
  | 'tool_call'
  | 'tool_result';
export type ContextEntrySource =
  | 'initial'
  | 'manual'
  | 'user_input'
  | 'final_reply'
  | 'intermediate_reply'
  | 'tool_call'
  | 'tool_result'
  | 'summary';
export type ContextEntry = {
  id: string;
  version: number;
  text: string;
  writer: string;
  source: ContextEntrySource;
  createdAt: string;
  updatedAt?: string;
  pinned?: boolean;
  key?: string;
};
export type ContextRules = { read: ContextReadRule; write: ContextWriteTrigger[] };
export type ContextCompression = { model?: string; prompt?: string };
export type ProjectContext = {
  name: string;
  description?: string;
  scope: ContextScope;
  workflowId?: string;
  capacity: number;
  initial?: string;
  rules: ContextRules;
  compression?: ContextCompression;
  entries: ContextEntry[];
  warning?: string;
  updatedAt?: string;
};
export type ContextRunPool = {
  id: string;
  name: string;
  scope: ContextScope;
  capacity: number;
  entries: ContextEntry[];
  warning?: string;
  updatedAt?: string;
};
export type ContextInjection = {
  invocationId: string;
  agent: string;
  requestId: string;
  step: number;
  at: string;
  estimate?: number;
  entries: { poolId: string; text: string }[];
};
export type ContextPreview = {
  entries: ContextEntry[];
  chars: number;
  capacity: number;
  estimatedTokens: number;
  pinned: number;
  over: boolean;
  warning?: string;
  compressible: number;
};
export type ContextCompressResult = {
  context: Resource<ProjectContext>;
  compressed: boolean;
  removed: string[];
  summary?: ContextEntry;
  warning?: string;
  message?: string;
};

export type MissingDependency = {
  kind: 'model' | 'credential' | 'agent' | 'module' | 'tool' | 'git' | 'file';
  id: string;
  reason: string;
};

export type ProjectRun = Summary & { live: boolean };

export type ProjectInfo = {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  defaultModelId?: string;
  template?: ProjectTemplateRef;
  handoffs: ProjectHandoff[];
  workflows: Resource<Workflow>[];
  agents: Resource<AgentDefinition>[];
  modules: Resource<ProjectModule>[];
  moduleHistory?: Resource<ProjectModule>[];
  contexts: Resource<ProjectContext>[];
  runs: ProjectRun[];
  missing: MissingDependency[];
  workspaceVersion: number;
};

export type MovePreview = {
  projectId: string;
  from: string;
  to: string;
  contents: string[];
  kept: string[];
  requiresReauth: string[];
  activeRuns: number;
  target?: { projectId: string; name: string; path: string };
};

export type ProjectCreate = {
  name: string;
  path: string;
  templateId?: string;
  defaultModelId?: string;
};

export type ProjectOpen = { path: string; saveAs?: boolean };

export type ProjectUpdate = {
  name?: string;
  defaultModelId?: string | null;
};

export type ProjectRunStart = {
  workflowId: string;
  version?: number;
  inputs: Values;
  title?: string;
};

export type LibraryReference = {
  workflowId: string;
  workflowName: string;
  nodeId: string;
  label?: string;
  version?: number;
};

export type LibraryAgent = {
  id: string;
  name: string;
  scope: 'builtin' | 'global' | 'project';
  version: number;
  versions: number[];
  builtIn?: boolean;
  modelId?: string;
  references: LibraryReference[];
  value: AgentDefinition;
};

export type LibraryModule = {
  id: string;
  name: string;
  scope: 'builtin' | 'project';
  version: number;
  versions: number[];
  inputs?: Ports;
  outputs?: Ports;
  editable: boolean;
  references: LibraryReference[];
};

export type LibraryAgentImport = {
  id: string;
  scope: 'builtin' | 'global';
  version?: number;
  targetId?: string;
  name?: string;
};

export type LibraryAgentPublish = {
  agentId: string;
  version?: number;
  globalId?: string;
  name?: string;
  expectedVersion?: number;
};

export type LibraryAgentRemove = {
  expectedVersion?: number;
  replacementId?: string;
};

export type LibraryAgentRemoveResult = {
  id: string;
  deleted: true;
  workflows: { id: string; version: number }[];
};

export type ProviderTest = {
  modelId?: string;
  model?: ModelResource;
};

export type ProviderTestResult = {
  ok: boolean;
  code?: string;
  message: string;
  requestSent: boolean;
  durationMs?: number;
};

export type AgentTestRequest = {
  definition?: AgentDefinition;
  agentId?: string;
  version?: number;
  inputs?: Record<string, unknown>;
};

export type AgentTestTool = {
  name: string;
  arguments: unknown;
  status: string;
  code?: string;
  data?: unknown;
  text?: string;
};

export type AgentTestReply = {
  step: number;
  kind: 'business' | 'summary';
  text: string;
  status: string;
  code?: string;
  usage?: unknown;
};

export type AgentTestResult = {
  ok: boolean;
  status: string;
  reason?: string;
  completion?: string;
  text: string;
  outputs: Record<string, unknown>;
  missing: string[];
  errors: string[];
  input: { task: string; values: Record<string, unknown> };
  tools: AgentTestTool[];
  replies: AgentTestReply[];
  steps: number;
  model: string;
  agent: string;
};
