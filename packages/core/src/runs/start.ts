import { Conflict } from '@weave/dao';
import { checkWorkflowRecursion, item } from '@weave/runtime';
import { prepareRun, type Describe, type Graph, type Values } from '@weave/workflow';
import type { Job } from '@weave/runtime/host';
import type { ProjectManifest } from '@weave/projects';
import type { Ref } from '@weave/workflow-modules/shared';
import { applyAttachments } from '../attachments';
import type {
  Catalog,
  Handoff,
  ProjectRunStart,
  Workspace,
} from '../public';
import { projectHandoff, validateHandoff } from './handoff';

export type StartInput = {
  handoff?: Handoff;
  workflowId: string;
  workspaceId: string;
  version?: number;
  inputs: Values;
  title?: string;
  skillSelections?: { nodeId: string; source: string; id: string }[];
};

export type Prepared = { graph: Graph; input: Values; resolved: Values };

export type StartJobDeps = {
  catalog(): Catalog;
  pinRoles(catalog: Catalog, graph: Graph, protectedRoles?: Set<string>): void;
  format: string;
};

export function prepareStartJob(
  input: StartInput,
  explicit: Catalog | undefined,
  protectedRoles: Set<string> | undefined,
  prepared: Prepared | undefined,
  deps: StartJobDeps,
): { job: Job; graph: Graph } {
  const catalog = explicit ?? deps.catalog();
  const workspace = item(catalog, 'workspaces', input.workspaceId);
  const workflow = item(catalog, 'workflows', input.workflowId);
  deps.pinRoles(catalog, workflow.value.graph, protectedRoles);
  if (input.version != null && input.version !== workflow.version)
    throw new Conflict('VERSION_CONFLICT', workflow.version);
  const graph = prepared?.graph ?? workflow.value.graph;
  checkWorkflowRecursion(catalog, {
    id: input.workflowId,
    name: workflow.value.name,
    version: workflow.version,
    graph,
  });
  const now = new Date().toISOString();
  const titleInputs = prepared ? prepared.resolved : input.inputs;
  const title = String(input.title || titleInputs?.task || titleInputs?.brief || workflow.value.name)
    .trim()
    .slice(0, 160);
  const job: Job = {
    format: deps.format,
    workflowId: workflow.id,
    workflowVersion: workflow.version,
    workflow: prepared ? { ...workflow.value, graph } : workflow.value,
    workspaceId: workspace.id,
    version: 0,
    seq: 0,
    interactions: {},
    agents: {},
    operations: {},
    trace: [],
    startInputs: structuredClone(prepared ? prepared.resolved : (input.inputs ?? {})),
    catalog,
    createdAt: now,
    updatedAt: now,
    title,
    run: undefined!,
  };
  if (input.skillSelections?.length)
    job.capabilities = { skillSelections: structuredClone(input.skillSelections) };
  if (input.handoff) {
    validateHandoff(catalog, graph, input.handoff);
    job.handoff = {
      workflowId: input.handoff.workflowId,
      version: input.handoff.version,
      input: input.handoff.input,
      output: input.handoff.output,
    };
  }
  return { job, graph };
}

export type StartInputDeps = {
  design(workspaceId: string, ref: Ref): unknown;
  readDocument(workspaceId: string, ref: Ref): { kind: string; value: unknown };
};

export function resolveStartInputs(
  input: StartInput,
  prepared: Prepared | undefined,
  graph: Graph,
  job: Job,
  deps: StartInputDeps,
): Values {
  const inputs = structuredClone(prepared ? prepared.input : (input.inputs ?? {}));
  const fields = graph.nodes.find((node) => node.type === 'start')?.config.outputs as
    | Record<string, string>
    | undefined;
  for (const [name, type] of Object.entries(fields ?? {})) {
    if (['RepositoryBase', 'TaskPlan'].includes(type.replace(/\?$/, '')) && inputs[name] != null)
      throw Error('INTERNAL_PORT');
    if (type.replace(/\?$/, '') === 'DesignSpec' && inputs[name] != null)
      inputs[name] = deps.design(job.workspaceId, inputs[name] as Ref);
    if (type.replace(/\?$/, '') === 'RequirementSpec' && inputs[name] != null) {
      const doc = deps.readDocument(job.workspaceId, inputs[name] as Ref);
      if (doc.kind !== 'requirement') throw Error('INVALID_REQUIREMENT');
      inputs[name] = doc.value;
    }
  }
  return inputs;
}

export type ProjectStartDeps = {
  projectCatalog(projectId: string): { catalog: Catalog; protectedRoles: Set<string> };
  manifest(projectId: string): ProjectManifest;
  ensureWorkspace(projectId: string): { value: Workspace };
  describe(catalog: Catalog): Describe;
  records: Record<string, (value: unknown) => boolean>;
};

export function prepareProjectStart(
  projectId: string,
  input: ProjectRunStart,
  deps: ProjectStartDeps,
): {
  catalog: Catalog;
  protectedRoles: Set<string>;
  handoff?: Handoff;
  prepared: Prepared;
} {
  const workspace = deps.ensureWorkspace(projectId).value;
  const { catalog, protectedRoles } = deps.projectCatalog(projectId);
  const workflow = item(catalog, 'workflows', input.workflowId);
  if (input.version != null && input.version !== workflow.version)
    throw new Conflict('VERSION_CONFLICT', workflow.version);
  const manifest = deps.manifest(projectId);
  const prepared = applyAttachments(
    prepareRun(
      workflow.value.graph,
      deps.describe(catalog),
      deps.records,
      input.inputs ?? {},
    ),
    workspace,
  ) as Prepared;
  const handoff = projectHandoff(manifest, catalog, input.workflowId);
  return { catalog, protectedRoles, ...(handoff ? { handoff } : {}), prepared };
}
