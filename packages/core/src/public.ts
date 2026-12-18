import type {
  Graph,
  Values,
  Frame,
  Kind,
  Ports,
  NodeStatus,
  Run,
  GraphEditRecord,
  GraphEditOperation,
  FramePolicy,
} from '@weave/workflow';
import type {
  AgentContextField,
  AgentDefinition,
  AgentInputField,
  AgentOutputField,
} from '@weave/agent-node';
import type { Interaction, Answer, Policy } from '@weave/tool';
import type { Model } from '@weave/llm-api';
import type { ContextInjection, ContextRunPool, ProjectModule } from './project-types';
import type { MemoryEntry } from './memory/pool';
import type { MemoryConfig } from '@weave/workflow';
export type {
  Graph,
  Values,
  Kind,
  Ports,
  GraphEditRecord,
  GraphEditOperation,
  FramePolicy,
  Answer,
  Interaction,
  AgentDefinition,
  AgentInputField,
  AgentOutputField,
  AgentContextField,
  Model,
  Policy,
};
export type { Node, Edge, Shape } from '@weave/workflow';
export type { PromptPreview, ToolLibrary } from './tool-library';
export type PromptPreviewRequest = { definition: AgentDefinition; graph?: Graph; nodeId?: string };
export type MemoryPoolView = MemoryConfig & {
  frameId: string;
  nodeId: string;
  count: number;
  chars: number;
  entries: MemoryEntry[];
};
export type ShellPolicy = 'ask' | 'allow' | 'workspace';
export type ShellDecision = 'approve' | 'reject' | 'approve_run';
export type ShellApprovalDetails = {
  command: string;
  cwd: string;
  interpreter: string;
  background: boolean;
  timeout: number | null;
  role?: string;
  node?: string;
};
export type Workspace = {
  name: string;
  path: string;
  grants: Record<string, Policy>;
  roots?: { path: string; write: boolean }[];
  write?: boolean;
};
export type Provider = {
  name: string;
  baseURL: string;
  protocol: Model['protocol'];
  available?: boolean;
  vendor?: string;
};
export type ModelResource = Omit<Model, 'baseURL' | 'protocol' | 'credential' | 'provider'> & {
  providerId: string;
  name: string;
};
export type Workflow = {
  name: string;
  graph: Graph;
  layout?: Record<string, { x: number; y: number }>;
  builtIn?: boolean;
};
export type Resources = {
  workspaces: Workspace;
  providers: Provider;
  models: ModelResource;
  'agent-templates': AgentDefinition;
  workflows: Workflow;
};
export type Resource<T> = { id: string; version: number; value: T };
export type Catalog = { [K in keyof Resources]: Resource<Resources[K]>[] } & {
  /** Current workflows and module history injected by Projects.catalog; never DB collections. */
  projectWorkflows?: Resource<Workflow>[];
  projectModules?: Resource<ProjectModule>[];
};
export type NodeType = {
  type: Kind;
  name: string;
  title: string;
  version: number;
  inputs: Ports;
  outputs: Ports;
  form?: Values;
  defaults?: Values;
  portInfo?: {
    inputs?: Record<string, { description?: string; maxConnections?: number }>;
    outputs?: Record<string, { description?: string; maxConnections?: number }>;
  };
};
export type RerunOrigin = {
  runId: string;
  slotId: string;
  node: string;
  label?: string;
  only?: boolean;
};
export type Summary = {
  id: string;
  version: number;
  lastEventSeq: number;
  status: Run['status'];
  title: string;
  workspaceId: string;
  workflowId: string;
  workflowVersion?: number;
  createdAt: string;
  updatedAt: string;
  pending: number;
  rerunOf?: RerunOrigin;
};
export type Operation = {
  id: string;
  kind: string;
  intent: Values;
  exit?: Values;
  source?: string;
  canReconcile?: boolean;
  remarks?: string[];
  cwd?: string;
  status: 'unknown' | 'confirmed' | 'partial' | 'absent';
  evidence?: unknown;
  version: number;
};
export type RerunOptions = {
  slotId: string;
  only?: boolean;
  inputs?: Values;
};
export type RerunRequest = RerunOptions & { expectedVersion: number };
export type RerunPreviewNode = {
  node: string;
  label?: string;
  status: NodeStatus;
};
export type RerunPreviewInput = {
  port: string;
  type: string;
  required: boolean;
  supplied: boolean;
  source?: 'original' | 'upstream' | 'constant' | 'override';
};
export type RerunPreviewIssue = {
  code: string;
  message: string;
  node?: string;
  port?: string;
  path?: string;
  ports?: string[];
  operation?: string;
  kind?: string;
  status?: string;
  sourceNode?: string;
};
export type RerunPreviewOperation = {
  id: string;
  kind: string;
  node?: string;
  sourceNode?: string;
  status: Operation['status'];
};
export type RerunPreview = {
  projectId: string;
  runId: string;
  slotId: string;
  node: string;
  label?: string;
  only: boolean;
  reusable: RerunPreviewNode[];
  reset: RerunPreviewNode[];
  skipped: RerunPreviewNode[];
  upstream: RerunPreviewNode[];
  inputs: RerunPreviewInput[];
  input?: Values;
  issues: RerunPreviewIssue[];
  changes: {
    workflowVersion?: { original: number; current?: number; changed: boolean };
    workspace?: string[];
    grants?: string[];
  };
  operations: {
    unresolved: RerunPreviewOperation[];
    repeated: RerunPreviewOperation[];
  };
  executable: boolean;
};
export type PublicSlot = {
  id: string;
  node: string;
  status: NodeStatus;
  round: number;
  reason?: string;
  input?: Values;
  output?: Values;
  child?: PublicFrame;
  version?: number;
  past?: PublicFrame[];
};
export type PublicFrame = {
  id: string;
  graph: Graph;
  status: Frame['status'];
  slots: PublicSlot[];
  history: PublicSlot[];
  reason?: string;
  policy?: FramePolicy;
  edits?: GraphEditRecord[];
};
export type Handoff = { workflowId: string; version: number; output: string; input: string };
export type Snapshot = Summary & {
  live?: boolean;
  shell?: { override: ShellPolicy; effective: Policy };
  usage: {
    input: number;
    output: number;
    cachedInput: number;
    incomplete: boolean;
    cacheUnknown: boolean;
    context?: { value: number; window: number; input: number; occupancy: number };
  };
  handoff?: Handoff & { runId?: string; error?: string };
  discussion: Trace[];
  delivery?: Values;
  specifications: Values[];
  cleanup?: string[];
  workflow: Workflow;
  workflowVersion: number;
  workspace: Workspace;
  graph: PublicFrame;
  interactions: Interaction[];
  operations: Operation[];
  actions: string[];
  output?: Values;
  reason?: string;
  artifacts: Resource<Values>[];
  memoryPools?: MemoryPoolView[];
  contexts?: ContextRunPool[];
  contextInjections?: ContextInjection[];
};
export type Trace = { id: string; nodeInvocationId: string; time: string; type: string; detail: unknown };

export type WorkspaceGit = {
  root: string;
  version: number;
  status: 'missing' | 'unborn' | 'ready';
  branch: string | null;
  head: string | null;
  changes: string[];
  staged: string[];
  action?: { kind: 'init' | 'initial-commit'; command: string[]; confirmation: string };
};

export type DeliveryFile = {
  path: string;
  kind: 'file' | 'symlink' | 'submodule';
  oid: string;
  size: number | null;
  executable: boolean;
};

export type DeliveryRepository = {
  version: number;
  root: string;
  base: string;
  sha: string;
  deliveryBranch: string;
  deliveryHead: string | null;
  currentBranch: string | null;
  currentHead: string | null;
  merged: boolean;
  applyError?: string;
  changes: { status: string; path: string }[];
};

export type PublicSpeaker = {
  role: string;
  nodeInvocationId: string;
  discussion: string;
  topic: string;
};

export * from './project-types';
