import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAgentDefinition, type AgentDefinition } from '@weave/agent-node';
import { Conflict, type Database, type Versioned } from '@weave/dao';
import { endpoints, json, runInputs, terminal, type Graph, type Ports } from '@weave/workflow';
import { builtins, defaultGrants, type Library } from './catalog';
import { handlers, type Extensions } from './handlers';
import type {
  Catalog,
  LibraryAgent,
  LibraryAgentImport,
  LibraryAgentPublish,
  LibraryAgentRemove,
  LibraryAgentRemoveResult,
  LibraryModule,
  LibraryReference,
  MissingDependency,
  MovePreview,
  ProjectContext,
  ProjectCreate,
  ProjectInfo,
  ProjectModule,
  ProjectOpen,
  ProjectRun,
  ProjectUpdate,
  RecentProject,
  Resource,
  Summary,
  Workflow,
  Workspace,
} from './public';
import { PROJECT_FORMAT, RESOURCE_FORMAT, RUN_FORMAT } from './project-types';
import type { Job } from './runtime';
import { trace as projectTrace } from './projection';
import { LocalState } from './local-state';
import { ProjectTemplates, type ProjectTemplate } from './project-templates';
import {
  contextAddEntry,
  contextClear,
  contextDeleteEntry,
  contextPreview,
  contextUpdateEntry,
  ensureWorkflowContexts,
  listContextResources,
  normalizeContext,
  readContextAt,
  saveContextAt,
  syncWarning,
  validateWorkflowContexts,
} from './contexts';
import { modulePortsOf } from './calls';
import {
  atomicWrite,
  copyWeaveDirectory,
  deleteRunFile as removeRunFileAt,
  ensureWritable,
  existingDirectory,
  existsPath,
  latestVersion,
  listResourceFiles,
  listRunFiles as listRunFilesAt,
  readManifestFrom,
  readResourceFile,
  readRunFile as readRunFileAt,
  removeResourceFile,
  resourceCollection,
  resourceFile,
  safeId,
  tryManifestAt,
  weaveDir,
  writeError,
  writeManifestFile,
  writeResourceFile,
  writeRunFile as writeRunFileAt,
  type ProjectManifest,
  type ProjectResourceFile,
  type ProjectRunFile,
  type ResourceKind,
} from './project-files';

export type ProjectDeps = {
  library: Library;
  db: Database;
  local: LocalState;
  templates?: string;
  extensions?: Extensions;
  log?: (event: string, fields: Record<string, string | number>) => void;
  hasClientFixture: () => boolean;
  validate: (projectId: string, graph: Graph, mode?: 'run' | 'draft') => void;
  workspacePolicyChanged: (id: string) => void;
};

export type WorkflowCreate = { value: Workflow; id?: string; note?: string };
export type WorkflowUpdate = { value: Workflow; expectedVersion: number; note?: string };
export type AgentCreate = { value: AgentDefinition; id?: string; note?: string };
export type AgentUpdate = { value: AgentDefinition; expectedVersion: number; note?: string };
export type ModuleCreate = { value: ProjectModule; id?: string; note?: string };
export type ModuleUpdate = { value: ProjectModule; expectedVersion: number; note?: string };

type Role = { id: string; version: number; value: AgentDefinition; project: boolean };

const bundledTemplates = fileURLToPath(new URL('../../../templates', import.meta.url));
const agentDefinitionKeys = [
  'name',
  'description',
  'tags',
  'systemPrompt',
  'model',
  'tools',
  'optionalTools',
  'maxSteps',
  'enableFinishTask',
  'maxOutput',
  'temperature',
  'context',
  'resultBudget',
  'parallel',
  'inputs',
  'outputs',
  'contexts',
  'agentManage',
  'graphEdit',
] as const;

/** Keep only portable AgentDefinition fields; local bookkeeping never leaves a project. */
function portableAgent(value: AgentDefinition): AgentDefinition {
  const source = value as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of agentDefinitionKeys)
    if (Object.hasOwn(source, key)) out[key] = structuredClone(source[key]);
  return out as unknown as AgentDefinition;
}

function rewriteAgentReferences(
  graph: Graph | undefined,
  from: string,
  to: string,
  projectVersion?: number,
) {
  if (!Array.isArray(graph?.nodes)) return;
  for (const node of graph.nodes) {
    if (node?.type === 'subgraph' && node.config?.graph)
      rewriteAgentReferences(node.config.graph as Graph, from, to, projectVersion);
    if (node?.type !== 'agent' || node.config?.template !== from) continue;
    const config: Record<string, unknown> = { ...node.config, template: to };
    if (projectVersion !== undefined) config.version = projectVersion;
    else delete config.version;
    node.config = config;
  }
}

/**
 * Owns project directories: `.weave/` manifests, versioned resources, run mirrors, template
 * copies, directory moves and the merged per-project catalog handed to a run.
 */
export class Projects {
  private readonly templates: ProjectTemplates;

  constructor(private readonly deps: ProjectDeps) {
    this.templates = new ProjectTemplates(deps.templates ?? bundledTemplates);
  }

  templatesSummary() {
    return this.templates.list();
  }

  recent(): RecentProject[] {
    return this.deps.local.recent();
  }

  forget(projectId: string) {
    this.deps.local.forget(projectId);
    return { projectId, forgotten: true as const };
  }

  // ---------------------------------------------------------------------------
  // Locating and reading projects
  // ---------------------------------------------------------------------------

  locate(projectId: string): { path: string; manifest: ProjectManifest } {
    const candidates: string[] = [];
    try {
      candidates.push(this.deps.library.current('workspaces', projectId).value.path);
    } catch {
      // A moved or copied project may only be discoverable through the recent list.
    }
    const recent = this.deps.local.entry(projectId);
    if (recent) candidates.push(recent.path);
    for (const candidate of candidates) {
      let path: string;
      try {
        path = realpathSync(candidate);
      } catch {
        continue;
      }
      const manifest = tryManifestAt(path);
      if (manifest && manifest.id === projectId) return { path, manifest };
    }
    throw Error('PROJECT_NOT_FOUND');
  }

  manifest(projectId: string): ProjectManifest {
    return this.locate(projectId).manifest;
  }

  isProjectWorkspace(projectId: string) {
    try {
      this.locate(projectId);
      return true;
    } catch {
      return false;
    }
  }

  ensureWorkspace(projectId: string): Versioned<Workspace> {
    const { path, manifest } = this.locate(projectId);
    return this.ensureWorkspaceAt(projectId, path, manifest);
  }

  private ensureWorkspaceAt(
    projectId: string,
    path: string,
    manifest: ProjectManifest,
  ): Versioned<Workspace> {
    const existing = this.deps.db.resource<Workspace>('workspaces', projectId);
    if (existing && !existing.deleted) return existing;
    const value: Workspace = { name: manifest.name, path, grants: { ...defaultGrants } };
    // A previously deleted workspace row must be revived with its recorded version.
    return this.deps.library.publish(
      'workspaces',
      value,
      projectId,
      existing?.version ?? 0,
    ) as Versioned<Workspace>;
  }

  private resources<T>(path: string, kind: ResourceKind): Resource<T>[] {
    return listResourceFiles<T>(path, kind).map((file) => {
      const latest = latestVersion(file);
      return { id: file.id, version: latest.version, value: latest.value };
    });
  }
  private resourceHistory<T>(path: string, kind: ResourceKind): Resource<T>[] {
    return listResourceFiles<T>(path, kind).flatMap((file) =>
      file.versions.map((entry) => ({
        id: file.id,
        version: entry.version,
        value: entry.value,
      })),
    );
  }

  info(projectId: string): ProjectInfo {
    const { path, manifest } = this.locate(projectId);
    const workspace = this.ensureWorkspaceAt(projectId, path, manifest);
    return {
      id: manifest.id,
      name: manifest.name,
      path,
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
      ...(manifest.defaultModelId ? { defaultModelId: manifest.defaultModelId } : {}),
      ...(manifest.template ? { template: manifest.template } : {}),
      handoffs: manifest.handoffs,
      workflows: this.resources<Workflow>(path, 'workflow'),
      agents: this.resources<AgentDefinition>(path, 'agent'),
      modules: this.resources<ProjectModule>(path, 'module'),
      moduleHistory: this.resourceHistory<ProjectModule>(path, 'module'),
      contexts: this.contexts(projectId),
      runs: this.runsAt(projectId, path),
      missing: this.missing(manifest, path),
      workspaceVersion: workspace.version,
    };
  }

  // ---------------------------------------------------------------------------
  // Create, open, update, close
  // ---------------------------------------------------------------------------

  create(input: ProjectCreate): ProjectInfo {
    if (!input || typeof input !== 'object') throw Error('INVALID_PROJECT');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw Error('INVALID_NAME');
    const path = existingDirectory(input.path, true);
    let templateId: string | undefined;
    if (input.templateId !== undefined) {
      if (typeof input.templateId !== 'string') throw Error('INVALID_TEMPLATE');
      templateId = input.templateId.trim() || undefined;
    }
    const template: ProjectTemplate | undefined = templateId
      ? this.templates.get(templateId)
      : this.templates.get('blank');
    if (templateId && !template) throw Error('TEMPLATE_NOT_FOUND');
    let defaultModelId: string | undefined;
    if (input.defaultModelId !== undefined && input.defaultModelId !== null) {
      if (typeof input.defaultModelId !== 'string') throw Error('MODEL_NOT_FOUND');
      const model = this.checkModel(input.defaultModelId);
      defaultModelId = model.id;
    }
    const weave = weaveDir(path);
    if (existsPath(weave)) {
      if (tryManifestAt(path)) throw new Conflict('PROJECT_EXISTS');
      throw Error('PROJECT_FORMAT_UNKNOWN');
    }
    ensureWritable(path);
    const id = randomUUID();
    const now = new Date().toISOString();
    const manifest: ProjectManifest = {
      format: PROJECT_FORMAT,
      id,
      name,
      createdAt: now,
      updatedAt: now,
      ...(defaultModelId ? { defaultModelId } : {}),
      ...(template
        ? { template: { id: template.id, name: template.name, version: template.version } }
        : {}),
      handoffs: template ? structuredClone(template.handoffs) : [],
    };
    const temp = join(path, '.weave.tmp-' + randomUUID());
    try {
      for (const kind of ['workflows', 'agents', 'runs'] as const) {
        mkdirSync(join(temp, kind), { recursive: true });
      }
      for (const workflow of template?.workflows ?? [])
        this.writeTemplateResource(temp, 'workflow', workflow.id, workflow.value, now, template!.name);
      for (const agent of template?.agents ?? [])
        this.writeTemplateResource(temp, 'agent', agent.id, agent.value, now, template!.name);
      atomicWrite(join(temp, 'project.json'), JSON.stringify(manifest, null, 2) + '\n');
      renameSync(temp, weave);
    } catch (error) {
      try {
        rmSync(temp, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures; the project was never renamed into place.
      }
      throw writeError(error);
    }
    let workspaceCreated = false;
    try {
      this.deps.library.publish('workspaces', { name, path, grants: { ...defaultGrants } }, id, 0);
      workspaceCreated = true;
      this.deps.local.touchRecent({
        projectId: id,
        path,
        name,
        lastOpenedAt: now,
        templateId: template?.id,
      });
    } catch (error) {
      try {
        if (workspaceCreated) {
          const row = this.deps.db.resource<Workspace>('workspaces', id);
          if (row && !row.deleted) this.deps.db.publish('workspaces', id, row.version, row.value, true);
        }
      } catch {
        // Best effort rollback of the machine-local workspace row.
      }
      try {
        this.deps.local.forget(id);
      } catch {
        // Recent state is written atomically; a failed write leaves the previous list.
      }
      try {
        rmSync(weave, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures; the project was never recorded.
      }
      throw error;
    }
    return this.info(id);
  }

  private writeTemplateResource(
    weave: string,
    kind: 'workflow' | 'agent',
    id: string,
    value: unknown,
    now: string,
    templateName: string,
  ) {
    const resourceId = safeId(id);
    const raw = value as { name?: unknown } | null;
    const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name : resourceId;
    const file: ProjectResourceFile<unknown> = {
      format: RESOURCE_FORMAT,
      kind,
      id: resourceId,
      name,
      versions: [
        {
          version: 1,
          createdAt: now,
          note: '来自模板 ' + templateName,
          value: structuredClone(value),
        },
      ],
    };
    atomicWrite(
      join(weave, resourceCollection(kind), resourceId + '.json'),
      JSON.stringify(file, null, 2) + '\n',
    );
  }

  open(input: ProjectOpen): ProjectInfo {
    if (!input || typeof input !== 'object') throw Error('INVALID_DIRECTORY');
    const path = existingDirectory(input.path);
    const manifest = tryManifestAt(path);
    if (!manifest) throw Error('PROJECT_FORMAT_UNKNOWN');
    const saveAs = input.saveAs === true;
    const old = this.existingCopy(manifest.id, path);
    if (old && !saveAs) throw new Conflict('PROJECT_COPY_DETECTED ' + old.path);
    if (old && saveAs) return this.saveAsCopy(manifest, path);
    return this.adopt(manifest, path);
  }

  private existingCopy(projectId: string, path: string): { path: string } | undefined {
    const candidates = new Set<string>();
    const recent = this.deps.local.entry(projectId);
    if (recent) candidates.add(recent.path);
    try {
      candidates.add(this.deps.library.current('workspaces', projectId).value.path);
    } catch {
      // The workspace row may already have been moved to this path.
    }
    for (const candidate of candidates) {
      let real: string;
      try {
        real = realpathSync(candidate);
      } catch {
        continue;
      }
      if (real === path) continue;
      const manifest = tryManifestAt(real);
      if (manifest && manifest.id === projectId) return { path: real };
    }
    return undefined;
  }

  private saveAsCopy(manifest: ProjectManifest, path: string): ProjectInfo {
    const weave = weaveDir(path);
    ensureWritable(weave);
    const now = new Date().toISOString();
    const id = randomUUID();
    const next: ProjectManifest = { ...manifest, id, createdAt: now, updatedAt: now };
    let workspaceCreated = false;
    try {
      writeManifestFile(path, next);
      this.deps.library.publish(
        'workspaces',
        { name: next.name, path, grants: { ...defaultGrants } },
        id,
        0,
      );
      workspaceCreated = true;
      this.deps.local.touchRecent({
        projectId: id,
        path,
        name: next.name,
        lastOpenedAt: now,
        templateId: next.template?.id,
      });
      return this.info(id);
    } catch (error) {
      try {
        writeManifestFile(path, manifest);
      } catch {
        // The original manifest remains the source of truth if restoring it fails.
      }
      try {
        if (workspaceCreated) {
          const row = this.deps.db.resource<Workspace>('workspaces', id);
          if (row && !row.deleted) this.deps.db.publish('workspaces', id, row.version, row.value, true);
        }
      } catch {
        // Best effort.
      }
      try {
        this.deps.local.forget(id);
      } catch {
        // Best effort.
      }
      throw writeError(error);
    }
  }

  private adopt(manifest: ProjectManifest, path: string): ProjectInfo {
    const existing = this.deps.db.resource<Workspace>('workspaces', manifest.id);
    let moved = false;
    if (!existing || existing.deleted) {
      this.ensureWorkspaceAt(manifest.id, path, manifest);
    } else {
      let samePath = existing.value.path === path;
      if (!samePath) {
        try {
          samePath = realpathSync(existing.value.path) === path;
        } catch {
          samePath = false;
        }
      }
      if (!samePath) {
        // The old directory is gone (or no longer holds this project): the old authorization
        // cannot be reused for the new location.
        const { roots: _roots, ...rest } = existing.value;
        const value: Workspace = {
          ...rest,
          name: manifest.name,
          path,
          grants: { ...defaultGrants },
        };
        this.deps.library.publish('workspaces', value, manifest.id, existing.version);
        moved = true;
      } else if (existing.value.path !== path || existing.value.name !== manifest.name) {
        this.deps.library.publish(
          'workspaces',
          { ...existing.value, name: manifest.name, path },
          manifest.id,
          existing.version,
        );
      }
    }
    this.deps.local.touchRecent({
      projectId: manifest.id,
      path,
      name: manifest.name,
      templateId: manifest.template?.id,
    });
    if (moved) this.deps.workspacePolicyChanged(manifest.id);
    return this.info(manifest.id);
  }

  update(projectId: string, input: ProjectUpdate): ProjectInfo {
    if (!input || typeof input !== 'object') throw Error('INVALID_PROJECT');
    const { path, manifest } = this.locate(projectId);
    const next: ProjectManifest = { ...manifest, handoffs: [...manifest.handoffs] };
    if (input.name !== undefined) {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name) throw Error('INVALID_NAME');
      next.name = name;
    }
    const rawModel = (input as { defaultModelId?: unknown }).defaultModelId;
    if (rawModel !== undefined) {
      if (rawModel === null) delete next.defaultModelId;
      else {
        if (typeof rawModel !== 'string') throw Error('MODEL_NOT_FOUND');
        next.defaultModelId = this.checkModel(rawModel).id;
      }
    }
    next.updatedAt = new Date().toISOString();
    ensureWritable(weaveDir(path));
    try {
      writeManifestFile(path, next);
    } catch (error) {
      throw writeError(error);
    }
    const workspace = this.deps.db.resource<Workspace>('workspaces', projectId);
    if (workspace && !workspace.deleted && workspace.value.name !== next.name) {
      try {
        this.deps.library.publish(
          'workspaces',
          { ...workspace.value, name: next.name },
          projectId,
          workspace.version,
        );
      } catch (error) {
        try {
          writeManifestFile(path, manifest);
        } catch {
          // Keep the updated manifest if restoring the old one fails.
        }
        throw error;
      }
    }
    const recent = this.deps.local.entry(projectId);
    if (recent) {
      this.deps.local.touchRecent({
        projectId,
        path,
        name: next.name,
        lastOpenedAt: recent.lastOpenedAt,
        templateId: next.template?.id,
      });
    }
    return this.info(projectId);
  }

  close(projectId: string) {
    return { id: projectId, closed: true as const };
  }

  // ---------------------------------------------------------------------------
  // Directory moves
  // ---------------------------------------------------------------------------

  private activeRuns(projectId: string) {
    return this.deps.db
      .runs<Summary>()
      .filter((row) => row.workspaceId === projectId && !terminal(row.status)).length;
  }

  movePreview(projectId: string, targetInput: unknown): MovePreview {
    const { path: from } = this.locate(projectId);
    const to = existingDirectory(targetInput);
    const contents = readdirSync(weaveDir(from)).sort();
    const target = tryManifestAt(to);
    return {
      projectId,
      from,
      to,
      contents,
      kept: ['.weave.bak', '源目录 .weave 重命名为 .weave.bak（保留可恢复副本）', '源目录业务文件保持不变'],
      requiresReauth: ['目录授权', '附加目录授权', '工具授权'],
      activeRuns: this.activeRuns(projectId),
      ...(target ? { target: { projectId: target.id, name: target.name, path: to } } : {}),
    };
  }

  move(projectId: string, targetInput: unknown, expectedVersion: number): ProjectInfo {
    const { path: from, manifest } = this.locate(projectId);
    const to = existingDirectory(targetInput);
    if (to === from || to.startsWith(weaveDir(from) + sep)) throw Error('INVALID_DIRECTORY');
    const ws = this.ensureWorkspaceAt(projectId, from, manifest);
    if (expectedVersion !== ws.version) throw new Conflict('VERSION_CONFLICT', ws.version);
    const targetWeave = weaveDir(to);
    if (existsPath(targetWeave)) {
      const target = tryManifestAt(to);
      if (target) throw new Conflict('PROJECT_EXISTS ' + target.id);
      throw new Conflict('PROJECT_PATH_OCCUPIED');
    }
    if (this.activeRuns(projectId) > 0) throw new Conflict('RUN_ACTIVE');
    ensureWritable(to);
    const temp = join(to, '.weave.tmp-' + randomUUID());
    const previousRecent = this.deps.local.entry(projectId);
    let targetCreated = false;
    let backupName: string | undefined;
    let workspaceUpdated = false;
    const restoreWorkspace = () => {
      if (!workspaceUpdated) return;
      try {
        const current = this.deps.db.resource<Workspace>('workspaces', projectId);
        if (current && !current.deleted)
          this.deps.db.publish('workspaces', projectId, current.version, ws.value);
      } catch {
        // Best effort rollback of the workspace path.
      }
    };
    try {
      copyWeaveDirectory(weaveDir(from), temp);
      const copied = readManifestFrom(temp);
      if (!copied || copied.id !== manifest.id) throw Error('COPY_VERIFY_FAILED');
      if (existsPath(targetWeave)) {
        const target = tryManifestAt(to);
        throw target ? new Conflict('PROJECT_EXISTS ' + target.id) : new Conflict('PROJECT_PATH_OCCUPIED');
      }
      renameSync(temp, targetWeave);
      targetCreated = true;
      let backup = join(from, '.weave.bak');
      if (existsPath(backup)) {
        const stamp = Date.now();
        backup = join(from, '.weave.bak-' + stamp);
        for (let i = 1; existsPath(backup); i++) backup = join(from, '.weave.bak-' + stamp + '-' + i);
      }
      renameSync(weaveDir(from), backup);
      backupName = backup;
      const { roots: _roots, ...rest } = ws.value;
      const value: Workspace = {
        ...rest,
        name: manifest.name,
        path: to,
        grants: { ...defaultGrants },
      };
      this.deps.library.publish('workspaces', value, projectId, ws.version);
      workspaceUpdated = true;
      this.deps.local.touchRecent({
        projectId,
        path: to,
        name: manifest.name,
        templateId: manifest.template?.id,
      });
    } catch (error) {
      restoreWorkspace();
      if (backupName) {
        try {
          renameSync(backupName, weaveDir(from));
        } catch {
          // The source backup remains at its .weave.bak name if it cannot be restored.
        }
      }
      if (targetCreated) {
        try {
          rmSync(targetWeave, { recursive: true, force: true });
        } catch {
          // Best effort rollback of the copied directory.
        }
      }
      try {
        rmSync(temp, { recursive: true, force: true });
      } catch {
        // Ignore.
      }
      try {
        if (previousRecent)
          this.deps.local.touchRecent({
            projectId,
            path: previousRecent.path,
            name: previousRecent.name,
            lastOpenedAt: previousRecent.lastOpenedAt,
            templateId: previousRecent.templateId,
          });
        else this.deps.local.forget(projectId);
      } catch {
        // Best effort recent restore.
      }
      if (
        error instanceof Error &&
        /^[A-Z_]{3,}/.test(error.message) &&
        !(error as NodeJS.ErrnoException).code
      )
        throw error;
      throw writeError(error);
    }
    this.deps.workspacePolicyChanged(projectId);
    return this.info(projectId);
  }

  // ---------------------------------------------------------------------------
  // Versioned project resources (workflows and agents)
  // ---------------------------------------------------------------------------

  workflows(projectId: string): Resource<Workflow>[] {
    const { path } = this.locate(projectId);
    return this.resources<Workflow>(path, 'workflow');
  }

  workflow(projectId: string, workflowId: string): Resource<Workflow> {
    return this.resource<Workflow>(projectId, 'workflow', workflowId);
  }

  workflowForm(projectId: string, workflowId: string) {
    const workflow = this.resource<Workflow>(projectId, 'workflow', workflowId);
    return runInputs(workflow.value.graph, handlers(this.catalog(projectId), this.deps.extensions ?? {}));
  }

  agents(projectId: string): Resource<AgentDefinition>[] {
    const { path } = this.locate(projectId);
    return this.resources<AgentDefinition>(path, 'agent');
  }

  agent(projectId: string, agentId: string, version?: number): Resource<AgentDefinition> {
    return this.resource<AgentDefinition>(projectId, 'agent', agentId, version);
  }

  private resource<T>(
    projectId: string,
    kind: ResourceKind,
    idInput: string,
    version?: number,
  ): Resource<T> {
    const { path } = this.locate(projectId);
    const id = safeId(idInput);
    const file = readResourceFile<T>(path, kind, id);
    if (!file) throw Error('RESOURCE_NOT_FOUND ' + kind + '/' + id);
    if (version !== undefined) {
      const found = file.versions.find((entry) => entry.version === version);
      if (!found) throw Error('VERSION_UNAVAILABLE ' + kind + '/' + id + '@' + version);
      return { id: file.id, version: found.version, value: found.value };
    }
    const latest = latestVersion(file);
    return { id: file.id, version: latest.version, value: latest.value };
  }

  createWorkflow(projectId: string, input: WorkflowCreate): Resource<Workflow> {
    const { path } = this.locate(projectId);
    const value = this.workflowValue(input?.value);
    this.validateDraft(projectId, value.graph);
    const id = input?.id !== undefined ? safeId(input.id) : randomUUID();
    validateWorkflowContexts(path, id, value.graph);
    const saved = this.saveResource<Workflow>(path, 'workflow', {
      id,
      value,
      note: input?.note,
    });
    ensureWorkflowContexts(path, saved.id, value.graph);
    return saved;
  }

  updateWorkflow(projectId: string, workflowId: string, input: WorkflowUpdate): Resource<Workflow> {
    const { path } = this.locate(projectId);
    const value = this.workflowValue(input?.value);
    this.validateDraft(projectId, value.graph);
    this.versionNumber(input?.expectedVersion);
    const id = safeId(workflowId);
    validateWorkflowContexts(path, id, value.graph);
    const saved = this.saveResource<Workflow>(path, 'workflow', {
      id,
      value,
      expectedVersion: input.expectedVersion,
      note: input?.note,
    });
    ensureWorkflowContexts(path, saved.id, value.graph);
    return saved;
  }

  deleteWorkflow(projectId: string, workflowId: string, expectedVersion?: number) {
    const { path } = this.locate(projectId);
    if (expectedVersion !== undefined) this.versionNumber(expectedVersion);
    return this.deleteResource(path, 'workflow', workflowId, expectedVersion);
  }

  createAgent(projectId: string, input: AgentCreate): Resource<AgentDefinition> {
    const { path } = this.locate(projectId);
    const value = this.agentValue(input?.value);
    return this.saveResource<AgentDefinition>(path, 'agent', {
      id: input?.id,
      value,
      note: input?.note,
    });
  }

  updateAgent(projectId: string, agentId: string, input: AgentUpdate): Resource<AgentDefinition> {
    const { path } = this.locate(projectId);
    const value = this.agentValue(input?.value);
    this.versionNumber(input?.expectedVersion);
    return this.saveResource<AgentDefinition>(path, 'agent', {
      id: safeId(agentId),
      value,
      expectedVersion: input.expectedVersion,
      note: input?.note,
    });
  }

  deleteAgent(projectId: string, agentId: string, expectedVersion?: number) {
    const { path } = this.locate(projectId);
    if (expectedVersion !== undefined) this.versionNumber(expectedVersion);
    return this.deleteResource(path, 'agent', agentId, expectedVersion);
  }

  // ---------------------------------------------------------------------------
  // Project modules: reusable subgraphs with public start/end ports
  // ---------------------------------------------------------------------------

  modules(projectId: string): Resource<ProjectModule>[] {
    const { path } = this.locate(projectId);
    return this.resources<ProjectModule>(path, 'module');
  }

  module(projectId: string, moduleId: string, version?: number): Resource<ProjectModule> {
    const { path } = this.locate(projectId);
    const id = safeId(moduleId);
    const file = readResourceFile<ProjectModule>(path, 'module', id);
    if (!file) throw Error('RESOURCE_NOT_FOUND module/' + id);
    if (version !== undefined) {
      this.versionNumber(version);
      const found = file.versions.find((entry) => entry.version === version);
      if (!found) throw Error('VERSION_UNAVAILABLE module/' + id + '@' + version);
      return { id: file.id, version: found.version, value: found.value };
    }
    const latest = latestVersion(file);
    return { id: file.id, version: latest.version, value: latest.value };
  }

  createModule(projectId: string, input: ModuleCreate): Resource<ProjectModule> {
    const { path } = this.locate(projectId);
    const value = this.moduleValue(projectId, input?.value);
    return this.saveResource<ProjectModule>(path, 'module', {
      id: input?.id,
      value,
      note: input?.note,
    });
  }

  updateModule(projectId: string, moduleId: string, input: ModuleUpdate): Resource<ProjectModule> {
    const { path } = this.locate(projectId);
    const value = this.moduleValue(projectId, input?.value);
    this.versionNumber(input?.expectedVersion);
    return this.saveResource<ProjectModule>(path, 'module', {
      id: safeId(moduleId),
      value,
      expectedVersion: input.expectedVersion,
      note: input?.note,
    });
  }

  deleteModule(projectId: string, moduleId: string, expectedVersion?: number) {
    const { path } = this.locate(projectId);
    if (expectedVersion !== undefined) this.versionNumber(expectedVersion);
    return this.deleteResource(path, 'module', moduleId, expectedVersion);
  }

  // ---------------------------------------------------------------------------
  // Context pools: project resources, entries, preview and clearing
  // ---------------------------------------------------------------------------

  contexts(projectId: string): Resource<ProjectContext>[] {
    const { path } = this.locate(projectId);
    return listContextResources(path);
  }

  context(projectId: string, contextId: string, version?: number): Resource<ProjectContext> {
    const { path } = this.locate(projectId);
    const id = safeId(contextId);
    if (version !== undefined) this.versionNumber(version);
    const file = readResourceFile<ProjectContext>(path, 'context', id);
    if (!file) throw Error('RESOURCE_NOT_FOUND context/' + id);
    if (version !== undefined) {
      const found = file.versions.find((entry) => entry.version === version);
      if (!found) throw Error('VERSION_UNAVAILABLE context/' + id + '@' + version);
      return { id: file.id, version: found.version, value: normalizeContext(found.value) };
    }
    return readContextAt(path, id)!;
  }

  upsertContext(
    projectId: string,
    contextId: string,
    input: unknown,
    expectedVersion?: number,
  ): Resource<ProjectContext> {
    const { path } = this.locate(projectId);
    const id = safeId(contextId);
    if (expectedVersion !== undefined) this.versionNumber(expectedVersion);
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw Error('INVALID_CONTEXT');
    const current = readContextAt(path, id);
    if (current && expectedVersion !== undefined && current.version !== expectedVersion)
      throw new Conflict('VERSION_CONFLICT', current.version);
    if (!current && expectedVersion !== undefined && expectedVersion !== 0)
      throw new Conflict('VERSION_CONFLICT', 0);
    const next = current
      ? normalizeContext(input, current.value)
      : normalizeContext(input);
    syncWarning(next);
    return saveContextAt(path, id, next, {
      expectedVersion: current ? expectedVersion ?? current.version : expectedVersion ?? 0,
    });
  }

  /** Persist an already-normalized value (used by compression). */
  saveContextValue(
    projectId: string,
    contextId: string,
    value: ProjectContext,
    expectedVersion?: number,
  ): Resource<ProjectContext> {
    const { path } = this.locate(projectId);
    const id = safeId(contextId);
    const current = readContextAt(path, id);
    if (!current) throw Error('RESOURCE_NOT_FOUND context/' + id);
    if (expectedVersion !== undefined && current.version !== expectedVersion)
      throw new Conflict('VERSION_CONFLICT', current.version);
    const next = normalizeContext(value);
    if (next.entries.length === 0 && next.warning) delete next.warning;
    return saveContextAt(path, id, next, { expectedVersion: current.version });
  }

  previewContext(projectId: string, contextId: string) {
    const { path } = this.locate(projectId);
    const current = readContextAt(path, safeId(contextId));
    if (!current) throw Error('RESOURCE_NOT_FOUND context/' + contextId);
    return contextPreview(current.value);
  }

  addContextEntry(
    projectId: string,
    contextId: string,
    input: {
      text?: unknown;
      pinned?: unknown;
      key?: unknown;
      writer?: unknown;
      source?: unknown;
    },
  ) {
    const { path } = this.locate(projectId);
    const id = safeId(contextId);
    const current = readContextAt(path, id);
    if (!current) throw Error('RESOURCE_NOT_FOUND context/' + id);
    const result = contextAddEntry(current.value, input);
    if (!result.added) return { context: current, entry: result.entry };
    const saved = saveContextAt(path, id, result.value, { expectedVersion: current.version });
    return { context: saved, entry: result.entry };
  }

  updateContextEntry(
    projectId: string,
    contextId: string,
    entryId: string,
    input: { text?: unknown; pinned?: unknown; expectedVersion?: unknown },
  ) {
    const { path } = this.locate(projectId);
    const id = safeId(contextId);
    const current = readContextAt(path, id);
    if (!current) throw Error('RESOURCE_NOT_FOUND context/' + id);
    const result = contextUpdateEntry(current.value, entryId, {
      text: input.text,
      pinned: input.pinned,
      expectedVersion: input.expectedVersion,
    });
    const saved = saveContextAt(path, id, result.value, { expectedVersion: current.version });
    return { context: saved, entry: result.entry };
  }

  deleteContextEntry(
    projectId: string,
    contextId: string,
    entryId: string,
    expectedVersion?: number,
  ) {
    const { path } = this.locate(projectId);
    const id = safeId(contextId);
    const current = readContextAt(path, id);
    if (!current) throw Error('RESOURCE_NOT_FOUND context/' + id);
    const result = contextDeleteEntry(current.value, entryId, expectedVersion);
    const saved = saveContextAt(path, id, result.value, { expectedVersion: current.version });
    return { context: saved, removed: entryId };
  }

  clearContext(projectId: string, contextId: string, input: { confirm?: unknown; scope?: unknown }) {
    const { path } = this.locate(projectId);
    const id = safeId(contextId);
    const current = readContextAt(path, id);
    if (!current) throw Error('RESOURCE_NOT_FOUND context/' + id);
    const next = contextClear(current.value, input);
    const saved = saveContextAt(path, id, next, { expectedVersion: current.version });
    return { context: saved };
  }

  // ---------------------------------------------------------------------------
  // Project library: merged agents/modules, copy/publish, references and removal
  // ---------------------------------------------------------------------------

  private libraryAgentHistory() {
    const latest = this.deps.db.list<AgentDefinition>('agent-templates');
    return latest.map((row) => {
      const versions: number[] = [];
      const rows: { version: number; value: AgentDefinition }[] = [];
      for (let version = 1; version <= row.version; version++) {
        const entry = this.deps.db.resource<AgentDefinition>('agent-templates', row.id, version);
        if (!entry || entry.deleted) continue;
        versions.push(entry.version);
        rows.push({ version: entry.version, value: entry.value });
      }
      return {
        id: row.id,
        builtIn: rows.some((entry) => !!(entry.value as { builtIn?: unknown })?.builtIn),
        versions,
        rows,
      };
    });
  }

  private workflowReferences(path: string) {
    const agents = new Map<string, LibraryReference[]>();
    const modules = new Map<string, LibraryReference[]>();
    const add = (target: Map<string, LibraryReference[]>, id: string, reference: LibraryReference) => {
      const list = target.get(id) ?? [];
      list.push(reference);
      target.set(id, list);
    };
    for (const workflow of this.resources<Workflow>(path, 'workflow')) {
      const workflowName = workflow.value.name || workflow.id;
      const visit = (graph: Graph | undefined) => {
        if (!Array.isArray(graph?.nodes)) return;
        for (const node of graph.nodes) {
          if (node?.type === 'subgraph' && node.config?.graph) visit(node.config.graph as Graph);
          if (node?.type === 'agent') {
            const template = node.config?.template;
            if (typeof template !== 'string' || !template) continue;
            const rawVersion = node.config?.version;
            const version =
              rawVersion != null && Number.isSafeInteger(Number(rawVersion))
                ? Number(rawVersion)
                : undefined;
            add(agents, template, {
              workflowId: workflow.id,
              workflowName,
              nodeId: node.id,
              ...(typeof node.label === 'string' && node.label ? { label: node.label } : {}),
              ...(version !== undefined ? { version } : {}),
            });
          } else if (node?.type === 'module') {
            const name = node.config?.name;
            if (typeof name !== 'string' || !name.trim()) continue;
            const rawVersion = node.config?.implementation;
            const version =
              rawVersion != null && Number.isSafeInteger(Number(rawVersion))
                ? Number(rawVersion)
                : undefined;
            add(modules, name.trim(), {
              workflowId: workflow.id,
              workflowName,
              nodeId: node.id,
              ...(typeof node.label === 'string' && node.label ? { label: node.label } : {}),
              ...(version !== undefined ? { version } : {}),
            });
          }
        }
      };
      visit(workflow.value?.graph);
    }
    return { agents, modules };
  }

  libraryAgents(projectId: string): { agents: LibraryAgent[] } {
    const { path } = this.locate(projectId);
    const references = this.workflowReferences(path).agents;
    const projectFiles = listResourceFiles<AgentDefinition>(path, 'agent');
    const projectIds = new Set(projectFiles.map((file) => file.id));
    const agents: LibraryAgent[] = [];
    for (const file of projectFiles) {
      const latest = latestVersion(file);
      const value = latest.value;
      agents.push({
        id: file.id,
        name: value.name || file.name || file.id,
        scope: 'project',
        version: latest.version,
        versions: file.versions.map((entry) => entry.version).sort((a, b) => a - b),
        ...(typeof value.model === 'string' && value.model ? { modelId: value.model } : {}),
        references: references.get(file.id) ?? [],
        value: structuredClone(value),
      });
    }
    for (const history of this.libraryAgentHistory()) {
      if (!history.rows.length) continue;
      const latest = history.rows[history.rows.length - 1];
      const overridden = projectIds.has(history.id);
      const value = structuredClone(latest.value) as AgentDefinition & { builtIn?: unknown };
      if (history.builtIn) delete value.builtIn;
      agents.push({
        id: history.id,
        name: latest.value.name || history.id,
        scope: history.builtIn ? 'builtin' : 'global',
        version: latest.version,
        versions: history.versions,
        ...(history.builtIn ? { builtIn: true } : {}),
        ...(typeof latest.value.model === 'string' && latest.value.model
          ? { modelId: latest.value.model }
          : {}),
        references: overridden ? [] : (references.get(history.id) ?? []),
        value,
      });
    }
    return { agents };
  }

  importAgent(projectId: string, input: LibraryAgentImport): Resource<AgentDefinition> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_AGENT_TEMPLATE');
    const sourceId = safeId(input.id);
    if (input.scope !== 'builtin' && input.scope !== 'global') throw Error('INVALID_SCOPE');
    const { path } = this.locate(projectId);
    const history = this.libraryAgentHistory().find((row) => row.id === sourceId);
    if (!history) throw Error('RESOURCE_NOT_FOUND agent-templates/' + sourceId);
    if ((input.scope === 'builtin') !== history.builtIn)
      throw Error('RESOURCE_NOT_FOUND agent-templates/' + sourceId);
    let source: { version: number; value: AgentDefinition } | undefined;
    if (input.version !== undefined) {
      const version = this.versionNumber(input.version);
      source = history.rows.find((entry) => entry.version === version);
    } else {
      source = history.rows[history.rows.length - 1];
    }
    if (!source)
      throw Error(
        'RESOURCE_NOT_FOUND agent-templates/' +
          sourceId +
          (input.version !== undefined ? '@' + String(input.version) : ''),
      );
    const targetId = input.targetId !== undefined ? safeId(input.targetId) : sourceId;
    const existing = readResourceFile<AgentDefinition>(path, 'agent', targetId);
    if (existing) throw new Conflict('AGENT_EXISTS', latestVersion(existing).version);
    const explicitName = input.name !== undefined;
    let name = source.value.name;
    if (explicitName) {
      if (typeof input.name !== 'string' || !input.name.trim()) throw Error('INVALID_RESOURCE');
      name = input.name.trim();
    }
    if (!explicitName) {
      const clash = listResourceFiles<AgentDefinition>(path, 'agent').some(
        (file) => (latestVersion(file).value.name ?? '').trim() === (name ?? '').trim(),
      );
      if (clash) throw new Conflict('NAME_CONFLICT');
    }
    const value = portableAgent({ ...source.value, name });
    return this.saveResource<AgentDefinition>(path, 'agent', {
      id: targetId,
      value,
      note: `从${input.scope === 'builtin' ? '内置' : '全局'}角色 ${sourceId} v${source.version} 复制`,
    });
  }

  publishAgent(projectId: string, input: LibraryAgentPublish): Resource<AgentDefinition> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_AGENT_TEMPLATE');
    this.locate(projectId);
    const agentId = safeId(input.agentId);
    const source =
      input.version !== undefined
        ? this.resource<AgentDefinition>(projectId, 'agent', agentId, this.versionNumber(input.version))
        : this.resource<AgentDefinition>(projectId, 'agent', agentId);
    const globalId = input.globalId !== undefined ? safeId(input.globalId) : agentId;
    let expectedVersion: number | undefined;
    if (input.expectedVersion !== undefined) expectedVersion = this.versionNumber(input.expectedVersion);
    const current = this.deps.db.resource<AgentDefinition>('agent-templates', globalId);
    if (current && !current.deleted && (current.value as { builtIn?: unknown })?.builtIn)
      throw Error('BUILTIN_READ_ONLY');
    let expected: number;
    if (!current) {
      expected = 0;
    } else if (current.deleted) {
      throw new Conflict('GLOBAL_EXISTS ' + globalId, current.version);
    } else {
      if (expectedVersion === undefined)
        throw new Conflict('GLOBAL_EXISTS ' + (current.value.name || globalId), current.version);
      if (expectedVersion !== current.version) throw new Conflict('VERSION_CONFLICT', current.version);
      expected = expectedVersion;
    }
    const value = portableAgent(source.value);
    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || !input.name.trim()) throw Error('INVALID_RESOURCE');
      value.name = input.name.trim();
    }
    const published = this.deps.library.publish(
      'agent-templates',
      value,
      globalId,
      expected,
    ) as unknown as Versioned<AgentDefinition>;
    return { id: published.id, version: published.version, value: published.value };
  }

  agentReferences(projectId: string, agentIdInput: string) {
    const { path } = this.locate(projectId);
    const agentId = safeId(agentIdInput);
    const project = readResourceFile<AgentDefinition>(path, 'agent', agentId);
    const global = this.deps.db.resource<AgentDefinition>('agent-templates', agentId);
    if (!project && (!global || global.deleted)) throw Error('RESOURCE_NOT_FOUND agent/' + agentId);
    return {
      agentId,
      references: this.workflowReferences(path).agents.get(agentId) ?? [],
    };
  }

  removeAgent(
    projectId: string,
    agentIdInput: string,
    input: LibraryAgentRemove = {},
  ): LibraryAgentRemoveResult {
    const { path } = this.locate(projectId);
    const agentId = safeId(agentIdInput);
    const file = readResourceFile<AgentDefinition>(path, 'agent', agentId);
    if (!file) throw Error('RESOURCE_NOT_FOUND agent/' + agentId);
    const latest = latestVersion(file);
    let expected: number | undefined;
    if (input?.expectedVersion !== undefined) expected = this.versionNumber(input.expectedVersion);
    if (expected !== undefined && latest.version !== expected)
      throw new Conflict('VERSION_CONFLICT', latest.version);
    const references = this.workflowReferences(path).agents.get(agentId) ?? [];
    let replacementId: string | undefined;
    if (input?.replacementId !== undefined) {
      if (typeof input.replacementId !== 'string' || !input.replacementId.trim())
        throw Error('INVALID_REPLACEMENT');
      replacementId = safeId(input.replacementId);
      if (replacementId === agentId) throw Error('INVALID_REPLACEMENT');
    }
    let replacementVersion: number | undefined;
    if (replacementId) {
      const projectReplacement = readResourceFile<AgentDefinition>(path, 'agent', replacementId);
      if (projectReplacement) {
        replacementVersion = latestVersion(projectReplacement).version;
      } else {
        const global = this.deps.db.resource<AgentDefinition>('agent-templates', replacementId);
        if (!global || global.deleted) throw Error('RESOURCE_NOT_FOUND agent-templates/' + replacementId);
      }
    }
    const updated: { id: string; version: number }[] = [];
    if (references.length) {
      if (!replacementId) {
        const affected = references
          .map((reference) => reference.workflowId + ':' + reference.nodeId)
          .join(', ');
        throw new Conflict('AGENT_REFERENCED ' + affected);
      }
      const affected = new Set(references.map((reference) => reference.workflowId));
      for (const workflow of this.resources<Workflow>(path, 'workflow')) {
        if (!affected.has(workflow.id)) continue;
        const next = structuredClone(workflow.value);
        rewriteAgentReferences(next.graph, agentId, replacementId, replacementVersion);
        const saved = this.saveResource<Workflow>(path, 'workflow', {
          id: workflow.id,
          value: next,
          expectedVersion: workflow.version,
          note: `将角色 ${agentId} 的引用替换为 ${replacementId}`,
        });
        updated.push({ id: workflow.id, version: saved.version });
      }
    }
    this.deleteResource(path, 'agent', agentId, expected);
    return { id: agentId, deleted: true, workflows: updated };
  }

  libraryModules(projectId: string): { modules: LibraryModule[] } {
    const { path } = this.locate(projectId);
    const references = this.workflowReferences(path).modules;
    const projectFiles = listResourceFiles<ProjectModule>(path, 'module');
    const projectById = new Map(projectFiles.map((file) => [file.id, file]));
    const modules: LibraryModule[] = [];
    const addProject = (file: ProjectResourceFile<ProjectModule>) => {
      const latest = latestVersion(file);
      const ports = modulePortsOf(latest.value);
      modules.push({
        id: file.id,
        name: typeof latest.value?.name === 'string' && latest.value.name ? latest.value.name : file.id,
        scope: 'project',
        version: latest.version,
        versions: file.versions.map((entry) => entry.version).sort((a, b) => a - b),
        ...(ports ? { inputs: ports.inputs, outputs: ports.outputs } : {}),
        editable: true,
        references: references.get(file.id) ?? [],
      });
    };
    for (const [id, handler] of Object.entries(this.deps.extensions?.modules?.() ?? {}) as [
      string,
      {
        title?: string;
        version: number;
        ports?: (config: Record<string, unknown>) => { inputs: Ports; outputs: Ports };
      },
    ][]) {
      const project = projectById.get(id);
      let ports: { inputs: Ports; outputs: Ports } | undefined;
      try {
        ports = handler.ports ? handler.ports({}) : undefined;
      } catch {
        ports = undefined;
      }
      const version = Number.isSafeInteger(handler.version) ? handler.version : 1;
      modules.push({
        id,
        name: typeof handler.title === 'string' && handler.title ? handler.title : id,
        scope: 'builtin',
        version,
        versions: [version],
        ...(ports ? { inputs: ports.inputs, outputs: ports.outputs } : {}),
        editable: false,
        references: project ? [] : (references.get(id) ?? []),
      });
    }
    for (const file of projectFiles) addProject(file);
    return { modules };
  }

  private versionNumber(value: unknown) {
    if (!Number.isSafeInteger(value) || (value as number) < 0) throw Error('INVALID_VERSION');
    return value as number;
  }

  /**
   * Draft saves validate structure but must not block editing a project whose dependencies are
   * currently missing. Missing resources/models are reported by `ProjectInfo.missing` and are
   * rejected again when the run starts.
   */
  private validateDraft(projectId: string, graph: Graph) {
    try {
      this.deps.validate(projectId, graph, 'draft');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        /RESOURCE_NOT_FOUND|MISSING_AGENT|VERSION_UNAVAILABLE|UNKNOWN_HANDLER|INVALID_WORKFLOW|TOOLS_NOT_SUPPORTED|INVALID_TEMPLATE|MODEL_NOT_FOUND|PROVIDER_NOT_FOUND|MISSING_CREDENTIAL/.test(
          message,
        )
      )
        return;
      throw error;
    }
  }

  private saveResource<T extends { name: string }>(
    path: string,
    kind: 'workflow' | 'agent' | 'module',
    options: { id?: string; value: T; expectedVersion?: number; note?: string },
  ): Resource<T> {
    ensureWritable(weaveDir(path));
    const id = options.id !== undefined ? safeId(options.id) : randomUUID();
    const file = resourceFile(path, kind, id);
    const current = readResourceFile<T>(path, kind, id);
    if (!current && existsPath(file)) throw Error('INVALID_RESOURCE');
    const latest = current ? latestVersion(current) : undefined;
    if (options.expectedVersion !== undefined) {
      if (!current || !latest) throw Error('RESOURCE_NOT_FOUND ' + kind + '/' + id);
      if (latest.version !== options.expectedVersion)
        throw new Conflict('VERSION_CONFLICT', latest.version);
    } else if (current) {
      throw new Conflict('VERSION_CONFLICT', latest!.version);
    }
    if (options.note !== undefined && typeof options.note !== 'string') throw Error('INVALID_NOTE');
    const version = (latest?.version ?? 0) + 1;
    const now = new Date().toISOString();
    const entry = {
      version,
      createdAt: now,
      ...(options.note ? { note: options.note } : {}),
      value: structuredClone(options.value),
    };
    const next: ProjectResourceFile<T> = current
      ? {
          ...current,
          name: options.value.name,
          versions: kind === 'workflow' ? [entry] : [...current.versions, entry],
        }
      : { format: RESOURCE_FORMAT, kind, id, name: options.value.name, versions: [entry] };
    try {
      writeResourceFile(path, next);
    } catch (error) {
      throw writeError(error);
    }
    return { id, version, value: structuredClone(options.value) };
  }

  private deleteResource(
    path: string,
    kind: 'workflow' | 'agent' | 'module',
    idInput: string,
    expectedVersion?: number,
  ) {
    ensureWritable(weaveDir(path));
    const id = safeId(idInput);
    const current = readResourceFile<unknown>(path, kind, id);
    if (!current) throw Error('RESOURCE_NOT_FOUND ' + kind + '/' + id);
    const latest = latestVersion(current);
    if (expectedVersion !== undefined && latest.version !== expectedVersion)
      throw new Conflict('VERSION_CONFLICT', latest.version);
    try {
      removeResourceFile(path, kind, id);
    } catch (error) {
      throw writeError(error);
    }
    return { id, deleted: true as const };
  }

  private workflowValue(value: unknown): Workflow {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_RESOURCE');
    const raw = value as Record<string, unknown>;
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw Error('INVALID_RESOURCE');
    if (Object.keys(raw).some((key) => !['name', 'graph', 'layout'].includes(key)))
      throw Error('INVALID_WORKFLOW_FIELD');
    const layout = raw.layout;
    if (
      layout != null &&
      (typeof layout !== 'object' ||
        Array.isArray(layout) ||
        Object.values(layout as Record<string, unknown>).some((point) => {
          const p = point as Record<string, unknown> | null;
          return !p || !Number.isFinite(p.x) || !Number.isFinite(p.y);
        }))
    )
      throw Error('INVALID_LAYOUT');
    json(value);
    return structuredClone({
      name: raw.name,
      graph: raw.graph,
      ...(layout != null ? { layout } : {}),
    }) as Workflow;
  }

  private moduleValue(projectId: string, value: unknown): ProjectModule {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_RESOURCE');
    const raw = value as Record<string, unknown>;
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw Error('INVALID_RESOURCE');
    if (raw.description !== undefined && typeof raw.description !== 'string')
      throw Error('INVALID_RESOURCE');
    for (const key of Object.keys(raw))
      if (!['name', 'description', 'graph', 'layout'].includes(key))
        throw Error('INVALID_MODULE_FIELD ' + key);
    const graph = raw.graph;
    if (!graph || typeof graph !== 'object' || Array.isArray(graph))
      throw Error('INVALID_MODULE_GRAPH');
    const g = graph as Graph;
    if (!Array.isArray(g.nodes) || !Array.isArray(g.edges)) throw Error('INVALID_MODULE_GRAPH');
    if (
      g.nodes.filter((node) => node?.type === 'start').length !== 1 ||
      !g.nodes.some((node) => node?.type === 'end')
    )
      throw Error('INVALID_MODULE_GRAPH');
    try {
      endpoints(g);
    } catch {
      throw Error('INVALID_MODULE_GRAPH');
    }
    const layout = raw.layout;
    if (
      layout != null &&
      (typeof layout !== 'object' ||
        Array.isArray(layout) ||
        Object.values(layout as Record<string, unknown>).some((point) => {
          const p = point as Record<string, unknown> | null;
          return !p || !Number.isFinite(p.x) || !Number.isFinite(p.y);
        }))
    )
      throw Error('INVALID_LAYOUT');
    json(value);
    this.validateDraft(projectId, g);
    return structuredClone({
      name: raw.name,
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      graph: g,
      ...(layout != null ? { layout } : {}),
    }) as ProjectModule;
  }

  private agentValue(value: unknown): AgentDefinition {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_RESOURCE');
    const raw = value as Record<string, unknown>;
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw Error('INVALID_RESOURCE');
    if (typeof raw.systemPrompt !== 'string' || !raw.systemPrompt.trim())
      throw Error('INVALID_AGENT_TEMPLATE');
    for (const key of ['tools', 'optionalTools'] as const) {
      const list = raw[key];
      if (
        list != null &&
        (!Array.isArray(list) || list.some((name) => typeof name !== 'string' || !builtins.includes(name)))
      )
        throw Error('INVALID_AGENT_TEMPLATE');
    }
    if (raw.maxSteps != null && (!Number.isSafeInteger(raw.maxSteps) || (raw.maxSteps as number) < 1))
      throw Error('INVALID_AGENT_TEMPLATE');
    if (raw.parallel != null && (!Number.isSafeInteger(raw.parallel) || (raw.parallel as number) < 1))
      throw Error('INVALID_AGENT');
    if (
      raw.resultBudget != null &&
      (!Number.isSafeInteger(raw.resultBudget) || (raw.resultBudget as number) < 0)
    )
      throw Error('INVALID_AGENT');
    if (raw.temperature != null && !Number.isFinite(raw.temperature)) throw Error('INVALID_AGENT');
    if (raw.enableFinishTask != null && typeof raw.enableFinishTask !== 'boolean')
      throw Error('INVALID_AGENT');
    if (raw.maxOutput != null && (!Number.isSafeInteger(raw.maxOutput) || (raw.maxOutput as number) < 1))
      throw Error('INVALID_AGENT');
    try {
      validateAgentDefinition(raw as unknown as AgentDefinition);
    } catch {
      throw Error('INVALID_AGENT_TEMPLATE');
    }
    if (raw.model != null) {
      if (typeof raw.model !== 'string' || !raw.model.trim()) throw Error('MODEL_NOT_FOUND');
      this.checkModel(raw.model);
    }
    json(value);
    return structuredClone(raw) as unknown as AgentDefinition;
  }

  private checkModel(id: string) {
    if (typeof id !== 'string' || !id.trim()) throw Error('MODEL_NOT_FOUND');
    const row = this.deps.db.resource<{ name: string }>('models', id);
    if (!row || row.deleted) throw Error('MODEL_NOT_FOUND ' + id);
    return row;
  }

  // ---------------------------------------------------------------------------
  // Project catalog and missing dependencies
  // ---------------------------------------------------------------------------

  roleIds(projectId: string): Set<string> {
    const { path } = this.locate(projectId);
    return new Set(listResourceFiles<AgentDefinition>(path, 'agent').map((file) => file.id));
  }

  /** Merge machine-level resources with project files; project resources win on equal IDs. */
  catalog(projectId: string): Catalog {
    const { path, manifest } = this.locate(projectId);
    const base = this.deps.library.catalog();
    const workflows = this.resources<Workflow>(path, 'workflow');
    const moduleHistory = this.resourceHistory<ProjectModule>(path, 'module');
    const agentFiles = listResourceFiles<AgentDefinition>(path, 'agent');
    const projectWorkflowIds = new Set(workflows.map((row) => row.id));
    const projectAgentIds = new Set(agentFiles.map((file) => file.id));
    const agents: Resource<AgentDefinition>[] = [];
    for (const file of [...agentFiles].sort((a, b) => a.id.localeCompare(b.id))) {
      for (const version of [...file.versions].sort((a, b) => b.version - a.version)) {
        const value = structuredClone(version.value);
        if (!value.model && manifest.defaultModelId) value.model = manifest.defaultModelId;
        agents.push({ id: file.id, version: version.version, value });
      }
    }
    return {
      providers: base.providers,
      models: base.models,
      workspaces: base.workspaces,
      'agent-templates': [
        ...agents,
        ...base['agent-templates'].filter((row) => !projectAgentIds.has(row.id)),
      ],
      workflows: [...workflows, ...base.workflows.filter((row) => !projectWorkflowIds.has(row.id))],
      projectWorkflows: workflows,
      projectModules: moduleHistory,
    };
  }

  private missing(manifest: ProjectManifest, path: string): MissingDependency[] {
    const out: MissingDependency[] = [];
    const keys = new Set<string>();
    const add = (kind: MissingDependency['kind'], id: string, reason: string) => {
      const key = kind + '|' + id;
      if (keys.has(key)) return;
      keys.add(key);
      out.push({ kind, id, reason });
    };
    const base = this.deps.library.catalog();
    const models = new Map(base.models.map((row) => [row.id, row]));
    const providers = new Map(base.providers.map((row) => [row.id, row]));
    const libraryAgents = new Map(base['agent-templates'].map((row) => [row.id, row]));
    const projectsAgents = new Map(
      listResourceFiles<AgentDefinition>(path, 'agent').map((file) => [file.id, file]),
    );
    const moduleHandlers = this.deps.extensions?.modules?.() ?? {};
    const referenced: { id: string; version?: number }[] = [];
    const moduleReferenced: string[] = [];
    const inlineRoles: { id: string; value: AgentDefinition }[] = [];
    const visit = (graph: Graph | undefined) => {
      if (!Array.isArray(graph?.nodes)) return;
      for (const node of graph.nodes) {
        if (node?.type === 'subgraph' && node.config?.graph) visit(node.config.graph as Graph);
        if (node?.type === 'module') {
          const name = node.config?.name;
          if (typeof name === 'string' && name.trim()) {
            const moduleName = name.trim();
            moduleReferenced.push(moduleName);
            const form = Object.hasOwn(moduleHandlers, moduleName)
              ? moduleHandlers[moduleName]?.form
              : undefined;
            if (form && typeof form === 'object') {
              for (const [key, raw] of Object.entries(form as Record<string, unknown>)) {
                const field = raw as { resource?: unknown; default?: unknown } | null;
                if (field?.resource !== 'agent-templates') continue;
                const value = Object.hasOwn(node.config ?? {}, key) ? node.config?.[key] : field.default;
                for (const template of Array.isArray(value) ? value : [value])
                  if (typeof template === 'string' && template.trim())
                    referenced.push({ id: template.trim() });
              }
            }
          }
          continue;
        }
        if (node?.type !== 'agent') continue;
        const template = node.config?.template;
        if (typeof template === 'string' && template) {
          const rawVersion = node.config?.version;
          const version =
            rawVersion != null && Number.isSafeInteger(Number(rawVersion)) ? Number(rawVersion) : undefined;
          referenced.push({ id: template, version });
        } else if (node.config?.definition && typeof node.config.definition === 'object') {
          const definition = node.config.definition as AgentDefinition;
          inlineRoles.push({ id: node.id, value: definition });
        }
      }
    };
    for (const workflow of this.resources<Workflow>(path, 'workflow')) visit(workflow.value?.graph);
    const roles = new Map<string, Role>();
    const projectRole = (
      file: ProjectResourceFile<AgentDefinition>,
      version?: number,
    ): Role | undefined => {
      if (version !== undefined) {
        const found = file.versions.find((entry) => entry.version === version);
        return found
          ? { id: file.id, version: found.version, value: found.value, project: true }
          : undefined;
      }
      const latest = file.versions.at(-1);
      return latest
        ? { id: file.id, version: latest.version, value: latest.value, project: true }
        : undefined;
    };
    const libraryRole = (id: string, version?: number): Role | undefined => {
      if (version !== undefined) {
        const row = this.deps.db.resource<AgentDefinition>('agent-templates', id, version);
        return row && !row.deleted
          ? { id, version: row.version, value: row.value, project: false }
          : undefined;
      }
      const latest = libraryAgents.get(id);
      return latest ? { id, version: latest.version, value: latest.value, project: false } : undefined;
    };
    for (const ref of referenced) {
      const file = projectsAgents.get(ref.id);
      let found: Role | undefined;
      if (file) {
        found = projectRole(file, ref.version);
        if (!found) {
          add(
            'agent',
            ref.id,
            ref.version !== undefined ? `AGENT_VERSION_MISSING v${ref.version}` : 'AGENT_NOT_FOUND',
          );
          continue;
        }
      } else {
        found = libraryRole(ref.id, ref.version);
        if (!found) {
          add(
            'agent',
            ref.id,
            ref.version !== undefined ? `AGENT_VERSION_MISSING v${ref.version}` : 'AGENT_NOT_FOUND',
          );
          continue;
        }
      }
      roles.set(`${found.project ? 'p' : 'l'}|${found.id}|${found.version}`, found);
    }
    for (const file of projectsAgents.values()) {
      const found = projectRole(file);
      if (found) roles.set(`p|${found.id}|${found.version}`, found);
    }
    const checkRole = (roleId: string, value: AgentDefinition, project: boolean) => {
      const modelId = value.model ?? (project ? manifest.defaultModelId : undefined) ?? 'default';
      const model = models.get(modelId);
      if (!model) {
        add('model', modelId, `MODEL_NOT_FOUND ${roleId}`);
        return;
      }
      if (model.value.tools === false && (value.tools?.length || value.outputs?.length))
        add('model', modelId, `MODEL_TOOLS_UNSUPPORTED ${roleId}`);
      const provider = providers.get(model.value.providerId);
      if (!provider) {
        add('model', modelId, `PROVIDER_NOT_FOUND ${roleId}`);
        return;
      }
      if (!this.deps.hasClientFixture() && !this.deps.library.credential(provider.id, provider.value))
        add('credential', provider.id, `MISSING_CREDENTIAL ${modelId}`);
    };
    for (const role of roles.values()) checkRole(role.id, role.value, role.project);
    for (const role of inlineRoles) checkRole(role.id, role.value, false);
    const availableModules = new Set<string>();
    for (const id of Object.keys(moduleHandlers)) availableModules.add(id);
    for (const file of listResourceFiles<ProjectModule>(path, 'module')) availableModules.add(file.id);
    for (const name of moduleReferenced)
      if (!availableModules.has(name)) add('module', name, 'MODULE_NOT_FOUND');
    return out;
  }

  // ---------------------------------------------------------------------------
  // Run mirrors and per-project history
  // ---------------------------------------------------------------------------

  runs(projectId: string): ProjectRun[] {
    const { path } = this.locate(projectId);
    return this.runsAt(projectId, path);
  }

  private runsAt(projectId: string, path: string): ProjectRun[] {
    const rows = this.deps.db
      .runs<Summary>()
      .filter((row) => row.workspaceId === projectId)
      .map((row) => ({ ...row, live: true }));
    const seen = new Set(rows.map((row) => row.id));
    const files = listRunFilesAt(path)
      // A save-as copy keeps its run files unchanged, so the directory location is authoritative.
      .filter((file) => !seen.has(file.id))
      .map((file) => ({ ...file.summary, live: false }));
    return [...rows, ...files].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
    );
  }

  readRun(projectId: string, runId: string): ProjectRunFile | undefined {
    const { path } = this.locate(projectId);
    let file: ProjectRunFile | undefined;
    try {
      file = readRunFileAt(path, runId);
    } catch {
      return;
    }
    if (!file || file.id !== runId) return;
    return file;
  }

  /**
   * Find a run mirror in any known project workspace. The workspace path and its external
   * manifest are the source of truth; project metadata inside the file is only checked against
   * that manifest and never trusted on its own.
   */
  readRunAnywhere(runId: string): { projectId: string; job: Job } | undefined {
    let workspaces: Resource<Workspace>[] = [];
    try {
      workspaces = this.deps.library.catalog().workspaces;
    } catch {
      return;
    }
    for (const workspace of workspaces) {
      try {
        const path = workspace.value?.path;
        if (typeof path !== 'string' || !path) continue;
        const manifest = tryManifestAt(path);
        if (!manifest || manifest.id !== workspace.id) continue;
        const file = readRunFileAt(path, runId);
        if (!file || file.id !== runId || file.projectId !== manifest.id) continue;
        const job = file.snapshot as Partial<Job> | null;
        if (!job || typeof job !== 'object' || job.workspaceId !== manifest.id) continue;
        return { projectId: manifest.id, job: job as Job };
      } catch {
        // Stale workspace paths and unreadable or malformed mirrors are not candidates.
      }
    }
    return undefined;
  }

  removeRunFile(projectId: string, runId: string) {
    try {
      const { path } = this.locate(projectId);
      try {
        removeRunFileAt(path, runId);
      } catch (error) {
        this.deps.log?.('project.run.remove_failed', {
          run: runId,
          code: String((error as Error)?.message ?? error).slice(0, 120),
        });
      }
    } catch {
      // The project may no longer be locatable; there is no mirror file to remove.
    }
  }

  /** Write the latest committed job to `.weave/runs/`; failures never interrupt a run. */
  writeRun(job: Job, summary: Summary) {
    try {
      const workspace = this.deps.library.current('workspaces', job.workspaceId).value;
      const manifest = tryManifestAt(workspace.path);
      if (!manifest || manifest.id !== job.workspaceId) return;
      const file: ProjectRunFile = {
        format: RUN_FORMAT,
        id: job.run.id,
        projectId: job.workspaceId,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        summary,
        snapshot: job,
      };
      writeRunFileAt(workspace.path, file);
    } catch (error) {
      this.deps.log?.('project.run.mirror_failed', {
        run: job.run.id,
        code: String((error as Error)?.message ?? error).slice(0, 120),
      });
    }
  }

  traceRun(job: Job, after = 0, limit = 100, node?: string, invocation?: string, evidence?: string) {
    const all = projectTrace(job).filter(
      (row) =>
        (!node || row.nodeInvocationId === node) &&
        (!evidence ||
          ((row.detail as Record<string, unknown>)?.tools as Record<string, unknown>[] | undefined)?.some(
            (tool) => tool.evidenceRef === evidence,
          )) &&
        (!invocation ||
          row.id === invocation ||
          (row.detail as Record<string, unknown>)?.invocationId === invocation),
    );
    const entries = all.slice(after, after + limit);
    return { entries, more: after + entries.length < all.length, next: after + entries.length };
  }
}
