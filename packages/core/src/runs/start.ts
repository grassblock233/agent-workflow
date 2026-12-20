import { item } from '@weave/runtime';
import type { Graph } from '@weave/workflow';
import type { Job } from '@weave/runtime/host';
import type { Catalog, ProjectRunStart } from '../public';

export type StartInput = ProjectRunStart & { workspaceId: string };

export function prepareStartJob(
  input: StartInput,
  catalog: Catalog,
  graph: Graph,
  format: string,
): { job: Job; graph: Graph } {
  const workspace = item(catalog, 'workspaces', input.workspaceId);
  const workflow = item(catalog, 'workflows', input.workflowId);
  const now = new Date().toISOString();
  const title = String(input.title || workflow.value.name)
    .trim()
    .slice(0, 160);
  const job: Job = {
    format,
    workflowId: workflow.id,
    workflow: { ...workflow.value, graph },
    workspaceId: workspace.id,
    version: 0,
    seq: 0,
    interactions: {},
    agents: {},
    operations: {},
    trace: [],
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
