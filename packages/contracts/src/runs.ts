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
  manualHold?: boolean;
  failures?: Run['failures'];
  attempts?: Run['attempts'];
  pauseCodes?: string[];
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
  invocationId?: string;
  retryOf?: string;
  attempt?: number;
  failure?: string;
  decisions?: {
    version: number;
    action: 'recheck' | 'skip' | 'retry' | 'abort';
    note?: string;
    observation: string;
    outcome: 'verified' | 'unknown' | 'restricted';
  }[];
  cwd?: string;
  status: 'unknown' | 'confirmed' | 'partial' | 'absent';
  evidence?: unknown;
  version: number;
};

export type PublicSlot = {
  recheck?: number;
  originalDecision?: Values;
  id: string;
  node: string;
  status: NodeStatus;
  round: number;
  feedbackUsed?: number;
  reason?: string;
  input?: Values;
  output?: Values;
  child?: PublicFrame;
  version?: number;
  past?: PublicFrame[];
};

export type PublicFrame = {
  feedbackCounts?: Record<string, number>;
  id: string;
  graph: Graph;
  /** Configured display labels, indexed by node ID, direction and port ID. */
  portLabels?: Record<string, {
    inputs?: Record<string, string>;
    outputs?: Record<string, string>;
    /** Labels for the embedded graph until its own frame exists. */
    child?: PublicFrame['portLabels'];
  }>;
  status: Frame['status'];
  slots: PublicSlot[];
  history: PublicSlot[];
  reason?: string;
  policy?: FramePolicy;
  edits?: GraphEditRecord[];
};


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

export type TeamTaskView = {
  revisionIds?: string[];
  files?: string[];
  id: string;
  title: string;
  description: string;
  depends: string[];
  /** 计划推荐的负责人名称；实际负责人见 owner。 */
  member: string;
  tree: string;
  target: string;
  verification: string;
  revision: number;
  progress?: string;
  assignment?: string;
  sha?: string;
  /** 运行时任务的来源，补充任务不进入已批准计划摘要。 */
  source?: string;
  creator?: string;
  basis?: string;
  /** 角色资格限制。 */
  role?: string;
  /** 明确限定的执行者名称及解析后的成员 ID。 */
  assignee?: string;
  assigneeId?: string;
  /** 计划推荐负责人解析后的成员 ID。 */
  recommendedId?: string;
  /** 实际负责人成员 ID；缺省表示待认领。 */
  owner?: string;
  /** 等待资源或消息的原因。 */
  wait?: string;
  /** 阻塞原因。 */
  blocker?: string;
};
export type TeamNoticeView = {
  id: string;
  kind: string;
  task?: string;
  revision: number;
  candidates?: string[];
  at: number;
};
export type { ReviewDetails, ReviewReply, ReviewIssue, RevisionScope } from '@weave/tool';
export type TeamBoardView = {
  reviews?: {
    slot: string; candidate: string; text: string; verdict: string; passed: boolean;
    checks?: import('@weave/tool').RevisionCheck[];
    issues?: import('@weave/tool').ReviewIssue[];
    evidence: import('@weave/tool').ReviewDetails['evidence'];
    reply?: import('@weave/tool').ReviewReply;
    scope?: import('@weave/tool').RevisionScope;
    changes?: string[];
  }[];
  frame: string;
  owner: string;
  instance: string;
  plans: {
    slot?: string;
    id: string;
    version: number;
    reason: string;
    reuse?: string;
    digest: string;
    /** 本版本计划调用的实例调用 ID，用于回看编排器过程。 */
    invocation?: string;
    members: { name: string; template: string; model?: string }[];
    tasks: TeamTaskView[];
    decision?: { kind: string; opinion: string };
  }[];
  teams: {
    id: string;
    generation: number;
    version: number;
    status: string;
    wakes: number;
    coordinated?: boolean;
    /** 本代团队编排器协调调用的实例调用 ID。 */
    invocations?: string[];
    notices?: TeamNoticeView[];
    claims?: { task: string; member: string; invocation?: string; at: number }[];
    members: {
      id: string; instance: string; name: string; status: string; template: string; model?: string;
      source?: string; creator?: string;
    }[];
    tasks: TeamTaskView[];
    assignments: {
      id: string; member: string; task?: string; invocation?: string; started: number; ended?: number;
      text?: string; blocked?: string; released?: string; sha?: string; unchanged?: boolean;
    }[];
    messages: {
      id: string; from: string; to: string; sequence: number; body: string;
      sentAt?: string; wake: boolean; task?: string; delivered?: string; kind?: string; replyTo?: string;
    }[];
  }[];
  trees: {
    id: string; generation: number; version: number; branch: string; path: string; head: string;
    /** Team generation that owns this lease when the same logical tree is leased again. */
    team?: string;
    writer?: string; reason?: string; removed?: boolean;
  }[];
};
export type Snapshot = Summary & {
  boards?: TeamBoardView[];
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
  discussion: Trace[];
  deliveries?: import('./delivery').ReviewedDelivery[];
  cleanup?: string[];
  workflow: Workflow;
  workspace: Workspace;
  graph: PublicFrame;
  interactions: Interaction[];
  operations: Operation[];
  actions: string[];
  output?: Values;
  reason?: string;
  memoryPools?: MemoryPoolView[];
  capabilityState?: CapabilityInstanceState[];
  archive?: { state: 'pending' | 'done'; error?: string };
};

export type Trace = { id: string; nodeInvocationId: string; time: string; type: string; detail: unknown };

export type PublicSpeaker = {
  round?: number;
  role: string;
  nodeInvocationId: string;
  discussion: string;
  topic: string;
};
