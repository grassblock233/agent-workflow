import type { AgentDefinition } from '@weave/agent-node';
import type { ProjectModule } from './project-model';
import type { ModelResource, Provider, Resource, Workflow, Workspace } from './resources';

export type Resources = {
  workspaces: Workspace;
  providers: Provider;
  models: ModelResource;
  'agent-templates': AgentDefinition;
  workflows: Workflow;
};

export type Catalog = { [K in keyof Resources]: Resource<Resources[K]>[] } & {
  /** Current workflows and module history injected by Projects.catalog; never DB collections. */
  defaultModelId?: string;
  projectWorkflows?: Resource<Workflow>[];
  projectModules?: Resource<ProjectModule>[];
};
