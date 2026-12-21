import type { Graph, Kind, Ports, Values } from '@weave/workflow';
import type { Model } from '@weave/llm-api';
import type { Policy } from '@weave/tool';

export type Resource<T> = { id: string; version: number; value: T; createdAt?: string };

export type SkillDisabledKey = { source: string; id: string };
export type McpBindingRef = { connectionId: string; targetDigest: string };
export type ReadOnlyMcpException = { serverId: string; targetDigest: string };

export type Workspace = {
  name: string;
  path: string;
  grants: Record<string, Policy>;
  write?: boolean;
  /** Skill source keys disabled for this project. */
  disabledSkills?: SkillDisabledKey[];
  /** Logical server alias -> local connection and confirmed target digest. */
  mcpBindings?: Record<string, McpBindingRef>;
  /** Logical server alias -> tool grant, default deny. */
  mcpGrants?: Record<string, Record<string, Policy>>;
  /** Explicit read-only workspace exceptions bound to a confirmed target digest. */
  readOnlyMcpExceptions?: ReadOnlyMcpException[];
};

export type Provider = {
  name: string;
  baseURL: string;
  protocol: Model['protocol'];
  available?: boolean;
  vendor?: string;
};

export type ModelResource = Omit<Model, 'baseURL' | 'protocol' | 'credential' | 'provider'> & {
  providerId: string;
  images?: boolean;
  name: string;
};

export type ProviderConfiguration = {
  id: string;
  expectedVersion: number;
  value: Provider;
  key?: string;
  models: { id?: string; expectedVersion: number; value: ModelResource | null }[];
};

export type Workflow = {
  name: string;
  graph: Graph;
  layout?: Record<string, { x: number; y: number }>;
  builtIn?: boolean;
};

export type NodeType = {
  type: Kind;
  name: string;
  title: string;
  version: number;
  inputs: Ports;
  outputs: Ports;
  form?: Values;
  defaults?: Values;
  portInfo?: {
    inputs?: Record<string, { description?: string; maxConnections?: number }>;
    outputs?: Record<string, { description?: string; maxConnections?: number }>;
  };
};
