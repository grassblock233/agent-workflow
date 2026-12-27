import type {
  Answer,
  Graph,
  Interaction,
  MovePreview,
  ProjectCreate,
  ProjectInfo,
  ProjectLease,
  ProjectOpen,
  ProjectModule,
  ProjectRecoveryPending,
  ProjectRun,
  ProjectRunStart,
  ProjectTemplateSummary,
  ProjectUpdate,
  RecentProject,
  Resource,
  Snapshot,
  Summary,
  Workflow,
} from '@weave/contracts';
import { request } from './index';
import type { TracePage, TraceQuery } from '../run/types';
import type { AgentDefinition } from './library';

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

export const projects = {
  templates: (signal?: AbortSignal) =>
    request<ProjectTemplateSummary[]>('project-templates', undefined, 'GET', signal),
  recent: (signal?: AbortSignal) => request<RecentProject[]>(base + '/recent', undefined, 'GET', signal),
  create: (body: ProjectCreate, signal?: AbortSignal) => request<ProjectInfo>(base, body, 'POST', signal),
  open: (body: ProjectOpen, signal?: AbortSignal) =>
    request<ProjectInfo>(base + '/open', body, 'POST', signal),
  get: (id: string, signal?: AbortSignal) => request<ProjectInfo>(project(id), undefined, 'GET', signal),
  update: (id: string, body: ProjectUpdate) => request<ProjectInfo>(project(id), body, 'PUT'),
  close: (id: string, leaseId?: string, signal?: AbortSignal) =>
    request<{ id: string; closed: true }>(
      project(id) + '/close',
      leaseId ? { leaseId } : undefined,
      'POST',
      signal,
    ),
  lease: (id: string, owner: string, signal?: AbortSignal) =>
    request<ProjectLease>(project(id) + '/lease', { owner }, 'POST', signal),
  renewLease: (id: string, leaseId: string, signal?: AbortSignal) =>
    request<{ leaseId: string; expiresAt: number }>(
      project(id) + '/lease/renew',
      { leaseId },
      'POST',
      signal,
    ),
  recovery: (signal?: AbortSignal) =>
    request<ProjectRecoveryPending[]>(base + '/recovery', undefined, 'GET', signal),
  retryRecovery: (projectId?: string, signal?: AbortSignal) =>
    request<ProjectRecoveryPending[]>(
      base + '/recovery/retry',
      projectId ? { projectId } : {},
      'POST',
      signal,
    ),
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
  agent: (projectId: string, agentId: string, signal?: AbortSignal) =>
    request<Resource<AgentDefinition>>(
      project(projectId) + '/agents/' + encodeURIComponent(agentId),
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
  modules: (projectId: string, signal?: AbortSignal) =>
    request<Resource<ProjectModule>[]>(project(projectId) + '/modules', undefined, 'GET', signal),
  module: (projectId: string, moduleId: string, signal?: AbortSignal) =>
    request<Resource<ProjectModule>>(
      project(projectId) + '/modules/' + encodeURIComponent(moduleId),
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
  run: (projectId: string, runId: string, signal?: AbortSignal) =>
    request<Snapshot & { live: boolean }>(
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
  runRecovery: (runId: string) => request<{
    runId: string; version: number; manualHold: boolean; committed: string[]; directory?: string;
    unresolvedOperations: string[]; attempts: NonNullable<Summary['attempts']>;
    failures: (NonNullable<Summary['failures']>[number] & { actions: string[]; blockers: string[]; path?: string })[];
  }>('runs/' + encodeURIComponent(runId) + '/recovery', undefined, 'GET'),
  retry: (runId: string, failureId: string, expectedVersion: number) =>
    request<{ runId: string; version: number; attemptId?: string; status: string }>(
      'runs/' + encodeURIComponent(runId) + '/retry', { expectedVersion, failureId, mode: 'retry-node' }, 'POST'),
  controlRun: (runId: string, action: 'pause' | 'resume', expectedVersion: number) =>
    request<Summary>('runs/' + encodeURIComponent(runId) + '/' + action, { expectedVersion }, 'POST'),
  /** Terminate the active root run (covers active descendants, even from a subgraph). */
  cancelRun: (runId: string, expectedVersion: number, signal?: AbortSignal) =>
    request<{ status?: string; version?: number }>(
      'runs/' + encodeURIComponent(runId) + '/cancel',
      { expectedVersion },
      'POST',
      signal,
    ),
  /** Persist a business question draft without submitting an answer. */
  interactionDraft: (
    interactionId: string,
    answers: Answer,
    expectedVersion: number,
    signal?: AbortSignal,
  ) =>
    request<Interaction>(
      'interactions/' + encodeURIComponent(interactionId) + '/draft',
      { answers, expectedVersion },
      'PUT',
      signal,
    ),
  /** Submit formal business answers; only called after local validation. */
  interactionAnswer: (
    interactionId: string,
    answers: Answer,
    expectedVersion: number,
    signal?: AbortSignal,
  ) =>
    request<Interaction>(
      'interactions/' + encodeURIComponent(interactionId) + '/answer',
      { answers, expectedVersion },
      'POST',
      signal,
    ),
  runs: (projectId: string, signal?: AbortSignal) =>
    request<ProjectRun[]>(project(projectId) + '/runs', undefined, 'GET', signal),
};

export type ProjectApi = typeof projects;
