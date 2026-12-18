import { endpoints, type Graph, type Values } from '@weave/workflow';
import { item } from '@weave/runtime';
import type { Job } from '@weave/runtime/host';
import type { Ref } from '@weave/workflow-modules/shared';
import type { ProjectManifest } from '@weave/projects';
import type { Catalog, Handoff } from '../public';

export function validateHandoff(catalog: Catalog, graph: Graph, handoff: Handoff): void {
  const { workflowId, version, input: port, output } = handoff;
  const target = item(catalog, 'workflows', workflowId);
  const shape = endpoints(target.value.graph);
  if (
    target.version !== version ||
    endpoints(graph).outputs[output] !== 'DesignSpec' ||
    shape.inputs[port] !== 'DesignSpec' ||
    Object.entries(shape.inputs).some(([k, t]) => k !== port && !t.endsWith('?'))
  )
    throw Error('INVALID_HANDOFF');
}

export function projectHandoff(
  manifest: ProjectManifest,
  catalog: Catalog,
  workflowId: string,
): Handoff | undefined {
  const row = manifest.handoffs.find((handoff) => handoff.from === workflowId);
  if (!row) return;
  const target = catalog.workflows.find((candidate) => candidate.id === row.to);
  if (!target) throw Error('INVALID_HANDOFF');
  return { workflowId: row.to, version: target.version, input: row.input, output: row.output };
}

export type HandoffCompletionDeps = {
  design(workspaceId: string, ref: Ref): unknown;
  projectCatalog(projectId: string): { catalog: Catalog; protectedRoles: Set<string> } | undefined;
  savepoint<T>(fn: () => T): T;
  start(
    input: {
      workflowId: string;
      workspaceId: string;
      version?: number;
      title?: string;
      inputs: Values;
      handoff?: Handoff;
    },
    catalog?: Catalog,
    protectedRoles?: Set<string>,
  ): { id: string };
};

/** Start the handoff target inside the completion transaction, recording only the original error. */
export function completeHandoff(job: Job, deps: HandoffCompletionDeps): void {
  const handoff = job.handoff;
  if (!handoff || handoff.runId || handoff.error) return;
  const source = job.run.root.output?.[handoff.output] as Ref | undefined;
  try {
    if (!source) throw Error('MISSING_DESIGN');
    deps.design(job.workspaceId, source);
    const explicit = deps.projectCatalog(job.workspaceId);
    handoff.runId = deps.savepoint(
      () =>
        deps.start(
          {
            workflowId: handoff.workflowId,
            workspaceId: job.workspaceId,
            version: handoff.version,
            title: job.title + ' · 执行',
            inputs: { [handoff.input]: { id: source.id, version: source.version } },
          },
          explicit?.catalog,
          explicit?.protectedRoles,
        ).id,
    );
  } catch (e) {
    handoff.error = (e as Error).message;
  }
}
