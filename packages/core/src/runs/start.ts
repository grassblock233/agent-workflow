import { checkWorkflowRecursion, item } from '@weave/runtime';
import { prepareRun, type Describe, type Graph, type Values } from '@weave/workflow';
import type { Job } from '@weave/runtime/host';
import type { Ref } from '@weave/workflow-modules/shared';
import { applyAttachments } from '../attachments';
import type {
  Catalog,
  ProjectRunStart,
  Workspace,
} from '../public';

export type StartInput = {
  workflowId: string;
  workspaceId: string;
  inputs?: Values;
  title?: string;
  skillSelections?: { nodeId: string; source: string; id: string }[];
};

export type Prepared = { graph: Graph; input: Values; resolved: Values };

export function prepareStartJob(
  input: StartInput,
  catalog: Catalog,
  prepared: Prepared | undefined,
  format: string,
): { job: Job; graph: Graph } {
  const workspace = item(catalog, 'workspaces', input.workspaceId);
  const workflow = item(catalog, 'workflows', input.workflowId);
  const graph = prepared?.graph ?? workflow.value.graph;
  checkWorkflowRecursion(catalog, {
    id: input.workflowId,
    name: workflow.value.name,
    graph,
  });
  const now = new Date().toISOString();
  const titleInputs = prepared ? prepared.resolved : input.inputs;
  const title = String(input.title || titleInputs?.task || titleInputs?.brief || workflow.value.name)
    .trim()
    .slice(0, 160);
  const job: Job = {
    format,
    workflowId: workflow.id,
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

export function prepareProjectStart(
  workspace: Workspace,
  input: ProjectRunStart,
  catalog: Catalog,
  deps: { describe(catalog: Catalog): Describe; records: Record<string, (value: unknown) => boolean> },
): Prepared {
  const workflow = item(catalog, 'workflows', input.workflowId);
  return applyAttachments(
    prepareRun(workflow.value.graph, deps.describe(catalog), deps.records, input.inputs ?? {}),
    workspace,
  ) as Prepared;
}
