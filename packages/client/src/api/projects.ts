import type {
  ContextCompression,
  ContextEntry,
  ContextEntrySource,
  ContextInjection,
  ContextPreview,
  ContextReadRule,
  ContextRules,
  ContextRunPool,
  ContextScope,
  ContextWriteTrigger,
  Graph,
  MovePreview,
  ProjectCreate,
  ProjectInfo,
  ProjectOpen,
  ProjectModule,
  ProjectRun,
  ProjectRunStart,
  ContextCompressResult,
  ProjectContext,
  ProjectTemplateSummary,
  ProjectUpdate,
  RecentProject,
  RerunOptions,
  RerunPreview,
  RerunRequest,
  Resource,
  Snapshot,
  Summary,
  Workflow,
} from '@weave/core/public';
import { request } from './index';
import type { RunInputField, TracePage, TraceQuery } from '../run/types';
import type { AgentDefinition, AgentTestRequest, AgentTestResult } from './library';

const base = 'projects';
const project = (id: string) => base + '/' + encodeURIComponent(id);
const workflow = (projectId: string, workflowId: string) =>
  project(projectId) + '/workflows/' + encodeURIComponent(workflowId);

export type WorkflowInput = { value: Workflow; id?: string; note?: string };
export type WorkflowSave = { value: Workflow; expectedVersion: number; note?: string };
export type RunStartResult = Summary & { runId: string };
export type ProjectMove = { path: string; expectedVersion: number };
export type AgentCreate = { value: AgentDefinition; id?: string; note?: string };
export type AgentSave = { value: AgentDefinition; expectedVersion: number; note?: string };
export type ModuleCreate = { value: ProjectModule; id?: string; note?: string };
export type ModuleSave = { value: ProjectModule; expectedVersion: number; note?: string };
export type RunModuleSave = { name: string; description?: string; nodeInvocationId?: string };

export type {
  ContextCompression,
  ContextCompressResult,
  ContextEntry,
  ContextEntrySource,
  ContextInjection,
  ContextPreview,
  ContextReadRule,
  ContextRules,
  ContextRunPool,
  ContextScope,
  ContextWriteTrigger,
  ProjectContext,
};

export type ContextResource = Resource<ProjectContext>;

/** Settings saves omit entries so the server keeps the existing entry stream. */
export type ContextSaveValue = Omit<ProjectContext, 'entries'> & { entries?: ContextEntry[] };
export type ContextSave = { value: ContextSaveValue; expectedVersion?: number };
export type ContextEntryAdd = {
  text: string;
  pinned?: boolean;
  key?: string;
  writer?: string;
  source?: ContextEntrySource;
};
export type ContextEntryUpdate = { text: string; pinned?: boolean; expectedVersion: number };
export type ContextEntryMutation = { context: ContextResource; entry: ContextEntry };
export type ContextEntryRemove = { context: ContextResource; removed: string };
export type ContextClear = { confirm: true; scope: ContextScope };

export type ContextRunSnapshot = Snapshot & { live: boolean };

export const projects = {
  templates: (signal?: AbortSignal) =>
    request<ProjectTemplateSummary[]>('project-templates', undefined, 'GET', signal),
  recent: (signal?: AbortSignal) => request<RecentProject[]>(base + '/recent', undefined, 'GET', signal),
  create: (body: ProjectCreate, signal?: AbortSignal) => request<ProjectInfo>(base, body, 'POST', signal),
  open: (body: ProjectOpen, signal?: AbortSignal) =>
    request<ProjectInfo>(base + '/open', body, 'POST', signal),
  get: (id: string, signal?: AbortSignal) => request<ProjectInfo>(project(id), undefined, 'GET', signal),
  update: (id: string, body: ProjectUpdate) => request<ProjectInfo>(project(id), body, 'PUT'),
  close: (id: string, signal?: AbortSignal) =>
    request<{ id: string; closed: true }>(project(id) + '/close', undefined, 'POST', signal),
  movePreview: (id: string, path: string, signal?: AbortSignal) =>
    request<MovePreview>(
      project(id) + '/move-preview?path=' + encodeURIComponent(path),
      undefined,
      'GET',
      signal,
    ),
  move: (id: string, body: ProjectMove) => request<ProjectInfo>(project(id) + '/move', body, 'POST'),
  forgetRecent: (id: string, signal?: AbortSignal) =>
    request<{ projectId: string; forgotten: true }>(
      base + '/recent/' + encodeURIComponent(id),
      undefined,
      'DELETE',
      signal,
    ),
  workflow: (projectId: string, workflowId: string, signal?: AbortSignal) =>
    request<Resource<Workflow>>(workflow(projectId, workflowId), undefined, 'GET', signal),
  workflowForm: (projectId: string, workflowId: string, signal?: AbortSignal) =>
    request<RunInputField[]>(workflow(projectId, workflowId) + '/form', undefined, 'GET', signal),
  createWorkflow: (projectId: string, body: WorkflowInput, signal?: AbortSignal) =>
    request<Resource<Workflow>>(project(projectId) + '/workflows', body, 'POST', signal),
  saveWorkflow: (projectId: string, workflowId: string, body: WorkflowSave, signal?: AbortSignal) =>
    request<Resource<Workflow>>(workflow(projectId, workflowId), body, 'PUT', signal),
  removeWorkflow: (projectId: string, workflowId: string, expectedVersion: number) =>
    request<{ id: string; deleted: true }>(
      workflow(projectId, workflowId) + '?expectedVersion=' + expectedVersion,
      undefined,
      'DELETE',
    ),
  validate: (projectId: string, graph: Graph, signal?: AbortSignal) =>
    request<{ valid: true }>(project(projectId) + '/validate', { graph }, 'POST', signal),
  startRun: (projectId: string, body: ProjectRunStart, signal?: AbortSignal) =>
    request<RunStartResult>(project(projectId) + '/runs', body, 'POST', signal),
  agents: (projectId: string, signal?: AbortSignal) =>
    request<Resource<AgentDefinition>[]>(project(projectId) + '/agents', undefined, 'GET', signal),
  agent: (projectId: string, agentId: string, version?: number, signal?: AbortSignal) =>
    request<Resource<AgentDefinition>>(
      project(projectId) +
        '/agents/' +
        encodeURIComponent(agentId) +
        (version != null ? '?version=' + encodeURIComponent(String(version)) : ''),
      undefined,
      'GET',
      signal,
    ),
  createAgent: (projectId: string, body: AgentCreate, signal?: AbortSignal) =>
    request<Resource<AgentDefinition>>(project(projectId) + '/agents', body, 'POST', signal),
  saveAgent: (projectId: string, agentId: string, body: AgentSave, signal?: AbortSignal) =>
    request<Resource<AgentDefinition>>(
      project(projectId) + '/agents/' + encodeURIComponent(agentId),
      body,
      'PUT',
      signal,
    ),
  testAgent: (projectId: string, body: AgentTestRequest, signal?: AbortSignal) =>
    // Trial runs can span several model steps; allow more time than ordinary requests.
    request<AgentTestResult>(project(projectId) + '/agents/test', body, 'POST', signal, 180000),
  modules: (projectId: string, signal?: AbortSignal) =>
    request<Resource<ProjectModule>[]>(project(projectId) + '/modules', undefined, 'GET', signal),
  module: (projectId: string, moduleId: string, version?: number, signal?: AbortSignal) =>
    request<Resource<ProjectModule>>(
      project(projectId) +
        '/modules/' +
        encodeURIComponent(moduleId) +
        (version != null ? '?version=' + encodeURIComponent(String(version)) : ''),
      undefined,
      'GET',
      signal,
    ),
  createModule: (projectId: string, body: ModuleCreate, signal?: AbortSignal) =>
    request<Resource<ProjectModule>>(project(projectId) + '/modules', body, 'POST', signal),
  saveModule: (
    projectId: string,
    moduleId: string,
    body: ModuleSave,
    signal?: AbortSignal,
  ) =>
    request<Resource<ProjectModule>>(
      project(projectId) + '/modules/' + encodeURIComponent(moduleId),
      body,
      'PUT',
      signal,
    ),
  removeModule: (projectId: string, moduleId: string, expectedVersion?: number) =>
    request<{ id: string; deleted: true }>(
      project(projectId) +
        '/modules/' +
        encodeURIComponent(moduleId) +
        (expectedVersion != null ? '?expectedVersion=' + encodeURIComponent(String(expectedVersion)) : ''),
      undefined,
      'DELETE',
    ),
  contexts: (projectId: string, signal?: AbortSignal) =>
    request<ContextResource[]>(project(projectId) + '/contexts', undefined, 'GET', signal),
  context: (projectId: string, contextId: string, signal?: AbortSignal) =>
    request<ContextResource>(
      project(projectId) + '/contexts/' + encodeURIComponent(contextId),
      undefined,
      'GET',
      signal,
    ),
  saveContext: (projectId: string, contextId: string, body: ContextSave, signal?: AbortSignal) =>
    request<ContextResource>(
      project(projectId) + '/contexts/' + encodeURIComponent(contextId),
      body,
      'PUT',
      signal,
    ),
  contextAddEntry: (projectId: string, contextId: string, body: ContextEntryAdd, signal?: AbortSignal) =>
    request<ContextEntryMutation>(
      project(projectId) + '/contexts/' + encodeURIComponent(contextId) + '/entries',
      body,
      'POST',
      signal,
    ),
  contextUpdateEntry: (
    projectId: string,
    contextId: string,
    entryId: string,
    body: ContextEntryUpdate,
    signal?: AbortSignal,
  ) =>
    request<ContextEntryMutation>(
      project(projectId) +
        '/contexts/' +
        encodeURIComponent(contextId) +
        '/entries/' +
        encodeURIComponent(entryId),
      body,
      'PUT',
      signal,
    ),
  contextDeleteEntry: (
    projectId: string,
    contextId: string,
    entryId: string,
    expectedVersion?: number,
    signal?: AbortSignal,
  ) =>
    request<ContextEntryRemove>(
      project(projectId) +
        '/contexts/' +
        encodeURIComponent(contextId) +
        '/entries/' +
        encodeURIComponent(entryId) +
        (expectedVersion != null ? '?expectedVersion=' + encodeURIComponent(String(expectedVersion)) : ''),
      undefined,
      'DELETE',
      signal,
    ),
  clearContext: (projectId: string, contextId: string, body: ContextClear, signal?: AbortSignal) =>
    request<{ context: ContextResource }>(
      project(projectId) + '/contexts/' + encodeURIComponent(contextId) + '/clear',
      body,
      'POST',
      signal,
    ),
  contextPreview: (projectId: string, contextId: string, signal?: AbortSignal) =>
    request<ContextPreview>(
      project(projectId) + '/contexts/' + encodeURIComponent(contextId) + '/preview',
      undefined,
      'GET',
      signal,
    ),
  contextCompress: (
    projectId: string,
    contextId: string,
    body: { model?: string; prompt?: string } = {},
    signal?: AbortSignal,
  ) =>
    request<ContextCompressResult>(
      project(projectId) + '/contexts/' + encodeURIComponent(contextId) + '/compress',
      body,
      'POST',
      signal,
      180000,
    ),
  run: (projectId: string, runId: string, signal?: AbortSignal) =>
    request<ContextRunSnapshot>(
      project(projectId) + '/runs/' + encodeURIComponent(runId),
      undefined,
      'GET',
      signal,
    ),
  trace: (projectId: string, runId: string, params: TraceQuery = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (params.after != null) query.set('after', String(params.after));
    if (params.limit != null) query.set('limit', String(params.limit));
    if (params.node) query.set('node', params.node);
    if (params.invocation) query.set('invocation', params.invocation);
    if (params.evidence) query.set('evidence', params.evidence);
    const suffix = query.toString();
    return request<TracePage>(
      project(projectId) +
        '/runs/' +
        encodeURIComponent(runId) +
        '/trace' +
        (suffix ? '?' + suffix : ''),
      undefined,
      'GET',
      signal,
    );
  },
  rerunPreview: (projectId: string, runId: string, body: RerunOptions, signal?: AbortSignal) =>
    request<RerunPreview>(
      project(projectId) + '/runs/' + encodeURIComponent(runId) + '/rerun-preview',
      body,
      'POST',
      signal,
    ),
  rerunFrom: (projectId: string, runId: string, body: RerunRequest, signal?: AbortSignal) =>
    request<RunStartResult>(
      project(projectId) + '/runs/' + encodeURIComponent(runId) + '/rerun',
      body,
      'POST',
      signal,
    ),
  saveRunModule: (projectId: string, runId: string, body: RunModuleSave, signal?: AbortSignal) =>
    request<Resource<ProjectModule>>(
      project(projectId) + '/runs/' + encodeURIComponent(runId) + '/save-module',
      body,
      'POST',
      signal,
    ),
  runs: (projectId: string, signal?: AbortSignal) =>
    request<ProjectRun[]>(project(projectId) + '/runs', undefined, 'GET', signal),
};

export type ProjectApi = typeof projects;
