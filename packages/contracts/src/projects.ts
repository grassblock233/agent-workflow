import type { AgentDefinition } from '@weave/agent-node';
import type { Ports, Values } from '@weave/workflow';
import type { ProjectHandoff, ProjectModule, ProjectTemplateRef, MissingDependency } from './project-model';
import type { ModelResource, Resource, Workflow } from './resources';
import type { Summary } from './runs';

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
  runs: ProjectRun[];
  missing: MissingDependency[];
  workspaceVersion: number;
  /** 当前调用登记的编辑会话句柄；由 `open`、`create` 或 `saveAs` 在带会话标识时返回。 */
  leaseId?: string;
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
  /** 页面或工程窗口的会话标识；提供时打开结果为编辑会话保留工程锁。 */
  session?: string;
};

export type ProjectOpen = { path: string; saveAs?: boolean; session?: string };

export type ProjectLease = {
  leaseId: string;
  projectId: string;
  path: string;
  expiresAt?: number;
};

export type ProjectRecoveryPending = {
  projectId: string;
  name?: string;
  path?: string;
  /** 待处理原因码，例如 `PROJECT_BUSY`、`PROJECT_PATH_CHANGED`、`PROJECT_IDENTITY_MISMATCH`。 */
  code: string;
  message: string;
};

export type ProjectRecoveryRetry = {
  pending: ProjectRecoveryPending[];
  recovered: string[];
};

export type ProjectUpdate = {
  name?: string;
  defaultModelId?: string | null;
};

export type SkillSelection = { nodeId: string; source: string; id: string };

export type ProjectRunStart = {
  workflowId: string;
  version?: number;
  inputs: Values;
  title?: string;
  /** Explicit user-selected skills for root agent nodes; never merged into workflow inputs. */
  skillSelections?: SkillSelection[];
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
