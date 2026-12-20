import type { AgentDefinition, Instance, Invocation } from '@weave/agent-node';
import type { Finished, Prompt, Wait, Tool } from '@weave/tool';
import type { Execution, Graph, Outcome, Slot, FramePolicy } from '@weave/workflow';
export type Partner = { agent: Instance; inv: Invocation; outcome: Outcome };
export type TeamMemberView = {
  id: string;
  role: string;
  template?: string;
  status: 'idle' | 'running' | 'released';
  tools: string[];
  model?: string;
  latest?: { id: string; task: string; status: string; text?: string; error?: string };
};
export type Effect = {
  kind: string;
  intent: Record<string, unknown>;
  status: 'unknown' | 'confirmed' | 'partial' | 'absent';
  evidence?: unknown;
};
export interface ModuleRuntime {
  workspace(): string;
  worktrees?: string;
  canClean(path: string): boolean;
  operation(key: string, value?: Effect): Effect | undefined;
  invalidate(slots: string[]): Promise<void>;

  document(ctx: Execution, doc: import('./export').Document): void;
  checkRole(d: AgentDefinition): void;
  roles(): string[];
  role(template: string, override?: { model?: string }): AgentDefinition;
  agent(
    ctx: Execution,
    o: {
      key: string;
      requireFinalText?: boolean;
      task: string;
      definition: AgentDefinition;
      cwd?: string;
      reuse?: string;
      frameOwner?: string;
      beforePrepare?: (agent: Instance, inv: Invocation) => void;
      grantedTools?: string[];
      permitted?: (name:string, args:unknown)=>boolean;
      publicSpeaker?: { discussion: string; topic: string };
      extra?: (agent: Instance, inv: Invocation) => Tool[];
      settle?: (wait: Wait) => Finished | undefined;
      blocked?: () => string | undefined;
      /** Management scope for member tools; defaults to the current frame. */
      scope?: string;
      /** Limits used when the management scope is created. */
      policy?: FramePolicy;
      /** Set to false to withhold graph editing tools from this call. */
      graph?: boolean;
    },
  ): Promise<Partner>;
  createRole(slot: Slot, definition: AgentDefinition): string;
  releaseRole(id: string, scope: string): Promise<void>;
  log(slot: Slot, type: string, detail: unknown): void;
  result(slot: Slot, id: string, prompt: Prompt): string[][] | undefined;
  validateGraph(graph: Graph): void;
  team(scope: string): TeamMemberView[];
  teams(): Record<string, TeamMemberView[]>;
}
export const nonempty = { type: 'string', pattern: '\\S' };
export const strings = { type: 'array', items: nonempty, uniqueItems: true };
export const missing: Outcome = { status: 'failed', reason: 'MISSING_REQUIRED_OUTPUT' };
export const waiting = (id: string, reason: string): Outcome => ({
  status: 'waiting',
  waits: [id],
  reason,
});
export function count(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw Error('INVALID_LIMIT');
  return value;
}
export type CapabilityGrant = {
  skills?: NonNullable<AgentDefinition['skills']>;
  mcp?: NonNullable<AgentDefinition['mcp']>;
};
/**
 * Remove capability bindings from a module-constrained role. Skills and MCP are never inherited:
 * a module may only pass an explicit grant when a constrained role is intentionally allowed to
 * load them. Capability loaders and business tools therefore stay out of module read-only roles.
 */
export function stripCapabilities(role: AgentDefinition, granted?: CapabilityGrant): AgentDefinition {
  const skills = granted?.skills ?? [];
  const mcp = granted?.mcp ?? [];
  const next: AgentDefinition = { ...role };
  if (skills.length) next.skills = structuredClone(skills);
  else delete next.skills;
  if (mcp.length) next.mcp = structuredClone(mcp);
  else delete next.mcp;
  return next;
}
export function readonlyRole(role: AgentDefinition, ask = true, granted?: CapabilityGrant) {
  const allowed = ['read_file', 'glob', 'grep', ...(ask ? ['ask_user'] : [])];
  return stripCapabilities(
    { ...role, tools: (role.tools ?? []).filter((x) => allowed.includes(x)), optionalTools: [] },
    granted,
  );
}
/** Constrain a module-internal role to an explicit built-in tool allowlist and clear capabilities. */
export function restrictedRole(
  role: AgentDefinition,
  tools: readonly string[],
  granted?: CapabilityGrant,
) {
  const allowed = new Set(tools);
  return stripCapabilities(
    { ...role, tools: (role.tools ?? []).filter((x) => allowed.has(x)), optionalTools: [] },
    granted,
  );
}
export * from './spec';
export * from './export';
export * from './stage';
