import type { Graph, Kind, Ports, Values } from '@weave/workflow';
import type { Model } from '@weave/llm-api';
import type { Policy } from '@weave/tool';

export type Resource<T> = { id: string; version: number; value: T };

export type Workspace = {
  name: string;
  path: string;
  grants: Record<string, Policy>;
  write?: boolean;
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
  name: string;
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
