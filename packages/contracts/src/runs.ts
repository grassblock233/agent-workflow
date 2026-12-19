import type {
  Frame,
  FramePolicy,
  Graph,
  GraphEditRecord,
  MemoryConfig,
  NodeStatus,
  Run,
  Values,
} from '@weave/workflow';
import type { Interaction, Policy } from '@weave/tool';
import type { Resource, Workflow, Workspace } from './resources';

export type MemoryEntry = {
  id: string;
  text: string;
  writer: { nodeId: string; name: string };
  createdAt: string;
};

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

export type Summary = {
  id: string;
  version: number;
  lastEventSeq: number;
  status: Run['status'];
  title: string;
  workspaceId: string;
  workflowId: string;
  createdAt: string;
  updatedAt: string;
  pending: number;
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

export type Handoff = { workflowId: string; output: string; input: string };

export type CapabilityInstanceState = {
  instanceId: string;
  slotId: string;
  role: string;
  skills: { source: string; id: string; mode: string; loaded: boolean; digest: string }[];
  mcp: {
    serverId: string;
    connectionId: string;
    tools: { rawName: string; publicName: string; loading: string; loaded: boolean }[];
  }[];
};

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
  workspace: Workspace;
  graph: PublicFrame;
  interactions: Interaction[];
  operations: Operation[];
  actions: string[];
  output?: Values;
  reason?: string;
  artifacts: Resource<Values>[];
  memoryPools?: MemoryPoolView[];
  capabilityState?: CapabilityInstanceState[];
  archive?: { state: 'pending' | 'done'; error?: string };
};

export type Trace = { id: string; nodeInvocationId: string; time: string; type: string; detail: unknown };

export type PublicSpeaker = {
  role: string;
  nodeInvocationId: string;
  discussion: string;
  topic: string;
};
