import type { AgentDefinition } from '@weave/agent-node';
import type { Definition } from '@weave/tool';
import type { Graph } from '@weave/workflow';
import type { PromptSection } from '@weave/system-prompt';

export type PromptPreviewRequest = {
  definition: AgentDefinition;
  graph?: Graph;
  nodeId?: string;
  /** Optional user skill selections to preview the first request of a planned run. */
  skillSelections?: { nodeId?: string; source: string; id: string }[];
};

export type ToolCatalogGroup = { id: string; label: string };

export type ToolCatalogEntry = {
  example?: string;
  id: string;
  group: string;
  activation: string;
  guidance: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type ToolLibrary = {
  basePrompt: string;
  groups: ToolCatalogGroup[];
  tools: ToolCatalogEntry[];
};

export type PromptPreview = {
  sections: PromptSection[];
  system: string;
  tools: Definition[];
  environment: string[];
  warnings: string[];
  /** Bound skill catalog and availability details when the preview includes a project. */
  skillCatalog?: unknown;
  /** MCP catalogs for bound servers, including grants and loading modes. */
  mcpCatalog?: unknown;
  /** Tool names available on the first request, including role-bound capability tools. */
  initialTools?: string[];
  /** Deterministic revision across skill and MCP catalogs used for the preview. */
  catalogRevision?: string;
  /** Approximate first-request input in tokens for the role system prompt and tools. */
  estimatedInput?: number;
  /** Fixed skill bodies delivered on the first business request (always or selected manual). */
  fixedSkills?: { source: string; id: string; digest: string; content: string }[];
};
