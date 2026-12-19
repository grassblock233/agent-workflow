import type { Snapshot, Trace } from '@weave/contracts';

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

/** Side-card target for a cross-component focus request. */
export type RunFocus = {
  node?: string;
  slotId?: string;
  interactionId?: string;
  frameId?: string;
  /** `run` opens the side card 运行 tab; `canvas` only locates the node/frame. */
  tab?: 'canvas' | 'run';
  /** Monotonic token so repeated focuses of the same target still apply. */
  at?: number;
};

export type TraceQuery = {
  after?: number;
  limit?: number;
  node?: string;
  invocation?: string;
  evidence?: string;
};

export type TracePage = { entries: Trace[]; more: boolean; next: number };
