import type { Catalog, Resource, Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../../api/index';
import type { ModuleEditorHandle } from '../../library/ModuleEditor';
import type { RunFocus } from '../../run/types';
import type { TeamViewState } from '../../run/teamLogic';
import type { ProjectInfo } from '@weave/contracts';

export type Resources = { catalog: Catalog; types: NodeCatalog };

export type Guard = { kind: 'tab'; workflowId: string } | { kind: 'project'; dirtyIds: string[] };

/** Read-only view of an ended run inside the same workbench canvas. */
export type SnapshotContext = { runId: string };

export type CloseState =
  | { phase: 'busy'; activeRuns: number; pending: number }
  | { phase: 'failed'; message: string };

export type RunViewState = {
  runId?: string;
  frameId?: string;
  inline?: string[];
  selected?: string;
  edge?: number;
  /** Independent team-subgraph position; parent selected/edge stay untouched. */
  team?: TeamViewState;
};

export type PendingFocus = {
  runId: string;
  workflowId?: string;
  focus: RunFocus;
  mode: 'run' | 'snapshot';
};

export type ShellProject = ProjectInfo;
export type ShellWorkflow = Resource<Workflow>;

/** ModuleEditor 的离开确认；lib 侧补上 requestLeave 后用于关闭标签/工程前确认。 */
export type ShellModuleEditorHandle = ModuleEditorHandle & {
  requestLeave?: (onLeave: () => void) => void;
};
