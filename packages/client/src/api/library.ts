import type {
  AgentDefinition,
  AgentInputField,
  AgentOutputField,
  AgentTestReply,
  AgentTestRequest,
  AgentTestResult,
  AgentTestTool,
  ModelResource,
  Ports,
  Provider,
  Resource,
} from '@weave/core/public';
import { request } from './index';

export type { AgentDefinition, AgentTestReply, AgentTestRequest, AgentTestResult, AgentTestTool };

export type AgentScope = 'builtin' | 'global' | 'project';
export type ModuleScope = 'builtin' | 'project';

export type LibraryReference = {
  workflowId: string;
  workflowName?: string;
  nodeId: string;
  label?: string;
  version?: number;
};

export type LibraryAgent = {
  id: string;
  name: string;
  scope: AgentScope;
  version: number;
  versions: number[];
  builtIn?: boolean;
  modelId?: string;
  /** Latest definition value; builtin/global roles can be test-run directly. */
  value: AgentDefinition;
  references: LibraryReference[];
};

export type AgentOutputKind = NonNullable<AgentOutputField['kind']>;
export type AgentInputDefinition = AgentInputField;
export type AgentOutputDefinition = AgentOutputField;

export type LibraryModule = {
  id: string;
  name: string;
  scope: ModuleScope;
  version?: number;
  versions?: number[];
  inputs?: Ports;
  outputs?: Ports;
  editable?: boolean;
  references: LibraryReference[];
};

export type AgentImport = {
  id: string;
  scope: 'builtin' | 'global';
  version?: number;
  targetId?: string;
  name?: string;
};

export type AgentPublish = {
  agentId: string;
  version?: number;
  globalId?: string;
  name?: string;
  expectedVersion?: number;
};

export type AgentRemove = { expectedVersion?: number; replacementId?: string };

export type ProviderTestResponse = {
  ok?: boolean;
  code?: string;
  message?: string;
  requestSent?: boolean;
  durationMs?: number;
  [key: string]: unknown;
};

const project = (id: string) => 'projects/' + encodeURIComponent(id);
const agentBase = (projectId: string, agentId: string) =>
  project(projectId) + '/library/agents/' + encodeURIComponent(agentId);

export const libraryApi = {
  async agents(projectId: string, signal?: AbortSignal): Promise<LibraryAgent[]> {
    const data = await request<{ agents?: LibraryAgent[] }>(
      project(projectId) + '/library/agents',
      undefined,
      'GET',
      signal,
    );
    return data?.agents ?? [];
  },
  async agentReferences(
    projectId: string,
    agentId: string,
    signal?: AbortSignal,
  ): Promise<LibraryReference[]> {
    const data = await request<{ references?: LibraryReference[] }>(
      agentBase(projectId, agentId) + '/references',
      undefined,
      'GET',
      signal,
    );
    return data?.references ?? [];
  },
  async modules(projectId: string, signal?: AbortSignal): Promise<LibraryModule[]> {
    const data = await request<{ modules?: LibraryModule[] }>(
      project(projectId) + '/library/modules',
      undefined,
      'GET',
      signal,
    );
    return data?.modules ?? [];
  },
  importAgent: (projectId: string, body: AgentImport) =>
    request<Resource<AgentDefinition>>(project(projectId) + '/library/agents/import', body, 'POST'),
  publishAgent: (projectId: string, body: AgentPublish) =>
    request<Resource<AgentDefinition>>(project(projectId) + '/library/agents/publish', body, 'POST'),
  removeAgent: (projectId: string, agentId: string, body: AgentRemove = {}) =>
    request<{ id: string; deleted: true; workflows: { id: string; version: number }[] }>(
      agentBase(projectId, agentId) + '/remove',
      body,
      'POST',
    ),
  testProvider: (providerId: string, modelId: string, signal?: AbortSignal) =>
    request<ProviderTestResponse>(
      'providers/' + encodeURIComponent(providerId) + '/test',
      { modelId },
      'POST',
      signal,
    ),
};

export const providerApi = {
  save: (row: Resource<Provider> | undefined, value: Provider) =>
    request<Resource<Provider>>('providers', {
      ...(row ? { id: row.id } : {}),
      value,
      expectedVersion: row?.version ?? 0,
    }),
  remove: (id: string, expectedVersion: number) =>
    request<{ id: string; deleted: true }>(
      'providers/' + encodeURIComponent(id),
      { expectedVersion },
      'DELETE',
    ),
  credential: (id: string, expectedVersion: number, key: string) =>
    request<{ id: string; version: number; available: boolean }>(
      'providers/' + encodeURIComponent(id) + '/credential',
      { key, expectedVersion },
      'PUT',
    ),
};

export const modelApi = {
  save: (row: Resource<ModelResource> | undefined, value: ModelResource) =>
    request<Resource<ModelResource>>('models', {
      ...(row ? { id: row.id } : {}),
      value,
      expectedVersion: row?.version ?? 0,
    }),
  remove: (id: string, expectedVersion: number) =>
    request<{ id: string; deleted: true }>(
      'models/' + encodeURIComponent(id),
      { expectedVersion },
      'DELETE',
    ),
};
