import type { Json } from '../workflow/graph.ts';
import type { ReviewResults } from '../../shared/execution-results.ts';
import type { RunStatus } from './log-types.ts';

export type Kind = 'analysis' | 'execution';

export const analysisDefaultVersion = 'analysis-default-2';

export type Agent = {
  id: string;
  role: string;
  prompt: string;
  task: string;
};

export type NodeKind = 'host' | 'review_host' | 'participant' | 'review_participant' | 'publish' | 'planner' | 'executor' | 'merge' | 'review' | 'deliver';

export type Diagram = {
  nodes: {
    id: string;
    kind: NodeKind;
    agentId?: string;
    label?: string;
    detail?: string;
  }[];
  edges: {
    from: string;
    to: string;
    outcome?: string;
  }[];
  agents: Agent[];
  maxRoundsPerTopic: number;
};

export type SpecRef = {
  specId: string;
  version: number;
};

export type Run = {
  id: string;
  workspaceId: string;
  kind: Kind;
  status: RunStatus;
  phase: string;
  graphVersion: string;
  currentAnalysisFlow?: true;
  graph: Diagram;
  revision: number;
  input: {
    text?: string;
    autoExecute?: boolean;
    specRef?: SpecRef;
  };
  round: number;
  specRef?: SpecRef;
  mergedCommit?: string;
  review?: Json;
  reviewResults?: ReviewResults;
  error?: string;
  deletedAt?: string;
  gatewayRetries?: Record<string, number>;
  handoff?: {
    status: 'started' | 'failed';
    runId?: string;
    error?: string;
  };
  states: Record<string, string>;
};

export function isCurrentAnalysis(run: Run) {
  return run.kind === 'analysis' && (run.currentAnalysisFlow === true || run.graphVersion === analysisDefaultVersion);
}

export class Fault extends Error {
  constructor(readonly status: number, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export class Wait extends Error {}

export class Interrupted extends Error {}

export function insist(ok: unknown, message: string, status = 422): asserts ok {
  if (!ok) throw new Fault(status, message);
}

export function obj(x: unknown): Record<string, unknown> {
  insist(x && typeof x === 'object' && !Array.isArray(x), '需要对象');
  return x as Record<string, unknown>;
}

export function str(x: unknown): string {
  insist(typeof x === 'string' && x.trim(), '需要非空文本');
  return x;
}

export function list(x: unknown): unknown[] {
  insist(Array.isArray(x), '需要列表');
  return x;
}

export function texts(x: unknown): string[] {
  return list(x).map(str);
}

export function ident(x: unknown) {
  const v = str(x);
  insist(/^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(v) && !(v in Object.prototype), '无效标识');
  return v;
}
export const message = (e: unknown) => e instanceof Error ? e.message : String(e);
