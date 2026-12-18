import type {
  Snapshot,
  Trace,
  RerunOrigin,
  RerunOptions,
  RerunRequest,
  RerunPreview,
  RerunPreviewNode,
  RerunPreviewInput,
  RerunPreviewIssue,
  RerunPreviewOperation,
} from '@weave/core/public';
import type { NodeCatalog } from '../api/index';

export type {
  RerunOrigin,
  RerunOptions,
  RerunRequest,
  RerunPreview,
  RerunPreviewNode,
  RerunPreviewInput,
  RerunPreviewIssue,
  RerunPreviewOperation,
};

export type RunInputField = {
  key: string;
  node: string;
  port: string;
  name: string;
  description?: string;
  type: string;
  required: boolean;
  defaultValue?: unknown;
  order: number;
  source: 'start' | 'input';
};

/** Project run snapshot plus the live flag returned by the project run route. */
export type RunSnapshot = Snapshot & { live?: boolean };

export type RunTab = 'canvas' | 'logs' | 'discussion' | 'delivery' | 'frames';

/** Cross-component request to focus a run, a node, or a pending interaction. */
export type RunFocus = {
  node?: string;
  slotId?: string;
  interactionId?: string;
  tab?: RunTab;
  /** Monotonic token so repeated focuses of the same target still apply. */
  at?: number;
};

export type RunViewProps = {
  projectId: string;
  runId: string;
  nodes?: NodeCatalog;
  focus?: RunFocus | null;
  /** Switch back to the editor of the run's workflow. */
  onEdit?: () => void;
  onOpenHistory?: () => void;
  onOpenRun?: (runId: string) => void;
  onSavedModule?: () => void | Promise<unknown>;
  /** Called whenever a new snapshot is loaded so the shell and bottom panel stay in sync. */
  onSnapshot?: (snapshot: RunSnapshot) => void;
  /** Called after control/rerun/delete/save actions that change project run summaries. */
  onRunChanged?: () => void;
};

export type TraceQuery = {
  after?: number;
  limit?: number;
  node?: string;
  invocation?: string;
  evidence?: string;
};

export type TracePage = { entries: Trace[]; more: boolean; next: number };
