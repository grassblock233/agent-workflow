import { terminal } from '@weave/workflow';
import type { Versioned } from '@weave/dao';
import { builtins, promptPreview } from '@weave/runtime';
import {
  definition as nodeDefinition,
  modelFor,
  snapshot as projectSnapshot,
  trace as projectTrace,
  type Job,
} from '@weave/runtime/host';
import type { Catalog, PromptPreviewRequest, Snapshot, Trace, Values, Workspace } from './public';

export type PromptPreviewDeps = {
  catalog(projectId: string): Catalog;
  defaultModelId(projectId: string): string | undefined;
};

export function previewPrompt(projectId: string, input: PromptPreviewRequest, deps: PromptPreviewDeps) {
  const catalog = deps.catalog(projectId);
  const defaultModelId = deps.defaultModelId(projectId);
  const preview = promptPreview(input, (draft, config) => {
    const definition = config
      ? nodeDefinition(catalog, { ...config, template: undefined, version: undefined, definition: draft })
      : draft;
    return {
      definition,
      model: modelFor(catalog, { ...definition, model: definition.model || defaultModelId }),
    };
  });
  const workspace = catalog.workspaces.find(({ id }) => id === projectId)?.value;
  if (workspace) {
    for (const { name } of preview.tools) {
      if (!builtins.includes(name)) continue;
      const policy =
        workspace.write === false && (name === 'write_file' || name === 'apply_patch')
          ? 'deny'
          : workspace.grants[name] ?? 'deny';
      if (policy === 'deny') preview.warnings.push(name + ' 当前被工程策略禁止。');
      if (policy === 'ask') preview.warnings.push(name + ' 当前需要工程授权确认。');
    }
  }
  return preview;
}

export type RunQueryDeps = {
  load(id: string): Job;
  workspace(id: string): Versioned<Workspace> | undefined;
  clean<T>(value: T): T;
};

export function runSnapshot(id: string, deps: RunQueryDeps) {
  const job = deps.load(id);
  const view = projectSnapshot(job);
  const workspace = deps.workspace(job.workspaceId);
  const mode =
    !workspace || workspace.deleted || workspace.value.path !== view.workspace.path
      ? 'deny'
      : (workspace.value.grants.shell ?? 'ask');
  const override = job.shellPolicy ?? 'workspace';
  view.shell = {
    override,
    effective:
      !terminal(job.run.status) && mode !== 'deny' && override !== 'workspace' ? override : mode,
  };
  return deps.clean(view);
}

export type TraceQueryDeps = {
  load(id: string): Job;
  clean<T>(value: T): T;
};

export function runTrace(
  id: string,
  after: number,
  limit: number,
  slot: string | undefined,
  invocation: string | undefined,
  evidenceRef: string | undefined,
  deps: TraceQueryDeps,
) {
  const job = deps.load(id);
  const all = projectTrace(job).filter(
    (r) =>
      (!slot || r.nodeInvocationId === slot) &&
      (!evidenceRef ||
        ((r.detail as Values)?.tools as Values[] | undefined)?.some(
          (t) => t.evidenceRef === evidenceRef,
        )) &&
      (!invocation || r.id === invocation || (r.detail as Values)?.invocationId === invocation),
  );
  const entries = all.slice(after, after + limit).map(row => {
    const thought = slot && !invocation && !evidenceRef && row.type === 'business' && job.localThoughts?.[row.id];
    return thought ? { ...row, detail: { ...(row.detail as Values), localThought: thought } } : row;
  });
  return deps.clean({
    entries,
    more: after + entries.length < all.length,
    next: after + entries.length,
  });
}

export type ProjectRunViewDeps = {
  findProjectRun(projectId: string, runId: string): { job: Job; live: boolean } | undefined;
  snapshot(id: string): Snapshot;
  clean<T>(value: T): T;
};

export type ProjectRunTraceDeps = {
  findProjectRun(projectId: string, runId: string): { job: Job; live: boolean } | undefined;
  trace(
    id: string,
    after: number,
    limit: number,
    node?: string,
    invocation?: string,
    evidenceRef?: string,
  ): { entries: Trace[]; more: boolean; next: number };
  clean<T>(value: T): T;
};

export function projectRunView(projectId: string, runId: string, deps: ProjectRunViewDeps) {
  const found = deps.findProjectRun(projectId, runId);
  if (!found) throw Error('RUN_NOT_FOUND');
  if (!found.live) return deps.clean({ ...projectSnapshot(found.job), live: false, actions: [] });
  return { ...deps.snapshot(runId), live: true };
}

export function projectRunTrace(
  projectId: string,
  runId: string,
  after: number,
  limit: number,
  node: string | undefined,
  invocation: string | undefined,
  evidenceRef: string | undefined,
  deps: ProjectRunTraceDeps,
) {
  const found = deps.findProjectRun(projectId, runId);
  if (!found) throw Error('RUN_NOT_FOUND');
  if (found.live) return deps.trace(runId, after, limit, node, invocation, evidenceRef);
  const all = projectTrace(found.job).filter(
    (row) =>
      (!node || row.nodeInvocationId === node) &&
      (!evidenceRef ||
        ((row.detail as Values)?.tools as Values[] | undefined)?.some(
          (tool) => tool.evidenceRef === evidenceRef,
        )) &&
      (!invocation ||
        row.id === invocation ||
        (row.detail as Values)?.invocationId === invocation),
  );
  const entries = all.slice(after, after + limit);
  return deps.clean({
    entries,
    more: after + entries.length < all.length,
    next: after + entries.length,
  });
}
