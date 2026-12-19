import type { Graph, Values } from '@weave/workflow';

export type ProjectTemplateSummary = {
  id: string;
  name: string;
  description: string;
  workflows: { id: string; name: string; nodes: number }[];
  agents: { id: string; name: string }[];
  prerequisites: string[];
  defaultWorkflow: string;
};

export type RecentProject = {
  projectId: string;
  path: string;
  name: string;
  lastOpenedAt: string;
  exists: boolean;
  templateId?: string;
};

export type ProjectTemplateRef = { id: string; name: string; version: number };
export type ProjectHandoff = { from: string; output: string; to: string; input: string };

export type ProjectModule = {
  name: string;
  description?: string;
  graph?: Graph;
  layout?: Record<string, { x: number; y: number }>;
  builtIn?: boolean;
  form?: Values;
};

export type MissingDependency = {
  kind:
    | 'model'
    | 'credential'
    | 'agent'
    | 'module'
    | 'tool'
    | 'git'
    | 'file'
    | 'skill'
    | 'mcp'
    | 'mcpTool';
  id: string;
  reason: string;
  /** Capability category for clients that distinguish skill and MCP repairs. */
  type?: 'skill' | 'mcp' | 'mcpTool' | 'capability';
  roleId?: string;
  ref?: string | { source: string; id: string } | { serverId: string; tool?: string };
  required?: boolean;
  nodeId?: string;
};
