import type { AgentDefinition, Instance, Invocation, Step } from '@weave/agent-node';
import type { Call, Policy, Tool } from '@weave/tool';
import type { Workspace } from '@weave/contracts';
import type { Job } from './runtime';

export type CapabilityContext = {
  job: Job;
  workspaceId: string;
  runId: string;
  slotId: string;
  nodeId: string;
  workspace: Workspace;
  definition: AgentDefinition;
  agent: Instance;
  invocation: Invocation;
  step?: Step;
  log?: (type: string, detail: unknown) => void;
};

export type CapabilityPrepareContext = Omit<
  CapabilityContext,
  'agent' | 'invocation' | 'step'
> & {
  /** Validation/preview mode: must not start MCP processes or open remote connections. */
  readOnly?: boolean;
};

export type CapabilityPreparation = {
  /** Definition used when creating a new agent instance (for example with fixed always-loaded skills). */
  definition?: AgentDefinition;
  /** Initial persisted instance capability state. */
  capabilities?: Record<string, unknown>;
};

/**
 * Narrow interface injected by Core. Runtime owns invocation lifecycle and tool binding,
 * while the host resolves skill snapshots and MCP catalogs/connections.
 */
export type CapabilityHost = {
  /** Called once when an agent instance is first created for this run. */
  prepare(
    context: CapabilityPrepareContext,
  ): CapabilityPreparation | undefined | Promise<CapabilityPreparation | undefined>;
  /** Extra tools available to this agent invocation (skill tools, MCP loaders and business tools). */
  tools(context: CapabilityContext): Tool[];
  /** Capability tool names visible in the next business step. */
  visible(context: CapabilityContext, step?: Step): string[];
  /** Effective policy for a capability tool call, or undefined for tools owned by the module. */
  policy(context: CapabilityContext, call: Call): Policy | undefined;
  /** Called after an agent invocation reaches a terminal state or an instance is released. */
  release?(context: CapabilityContext): void | Promise<void>;
};
