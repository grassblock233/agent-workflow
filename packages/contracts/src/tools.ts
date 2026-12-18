import type { AgentDefinition } from '@weave/agent-node';
import type { Definition } from '@weave/tool';
import type { Graph } from '@weave/workflow';
import type { PromptSection } from '@weave/system-prompt';

export type PromptPreviewRequest = { definition: AgentDefinition; graph?: Graph; nodeId?: string };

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
};
