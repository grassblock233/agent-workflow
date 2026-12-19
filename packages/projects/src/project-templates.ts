import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentDefinition,
  ProjectHandoff,
  ProjectTemplateSummary,
  Workflow,
} from '@weave/contracts';
import { safeId } from './project-files';

export const TEMPLATE_FORMAT = 'weave.project-template/1';

type RawAgent = { id?: unknown; ref?: unknown; value?: unknown };
type RawWorkflow = { id?: unknown; ref?: unknown; value?: unknown };
type RawHandoff = { from?: unknown; output?: unknown; to?: unknown; input?: unknown };

export type ProjectTemplate = {
  id: string;
  name: string;
  description: string;
  version: number;
  defaultWorkflow: string;
  prerequisites: string[];
  handoffs: ProjectHandoff[];
  agents: { id: string; value: AgentDefinition }[];
  workflows: { id: string; value: Workflow }[];
};

/**
 * Loads project templates from `<templates>/projects/*.json`. Templates reference the shared
 * `templates/agents` and `templates/workflows` sources, or inline their own values.
 */
export class ProjectTemplates {
  constructor(private readonly root?: string) {}

  list(): ProjectTemplateSummary[] {
    return this.load().map((template) => ({
      id: template.id,
      name: template.name,
      description: template.description,
      workflows: template.workflows.map((entry) => ({
        id: entry.id,
        name: entry.value.name || entry.id,
        nodes: Array.isArray(entry.value.graph?.nodes) ? entry.value.graph.nodes.length : 0,
      })),
      agents: template.agents.map((entry) => ({
        id: entry.id,
        name: entry.value.name || entry.id,
      })),
      prerequisites: template.prerequisites,
      defaultWorkflow: template.defaultWorkflow,
    }));
  }

  get(id: string): ProjectTemplate | undefined {
    return this.load().find((template) => template.id === id);
  }

  /**
   * 读取某个历史版本的模板快照。快照放在 `projects/legacy/<version>/` 下，保持与当前模板
   * 相同的自包含布局，使工程升级在三路合并时无需访问 git 或外部网络。
   */
  legacy(id: string, version: number): ProjectTemplate | undefined {
    if (!this.root || !Number.isSafeInteger(version) || version < 1) return;
    return new ProjectTemplates(join(this.root, 'projects', 'legacy', String(version))).get(id);
  }

  private load(): ProjectTemplate[] {
    if (!this.root) return [];
    const dir = join(this.root, 'projects');
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    const templates: ProjectTemplate[] = [];
    for (const name of names.sort()) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      try {
        const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as {
          format?: unknown;
          id?: unknown;
          name?: unknown;
          description?: unknown;
          version?: unknown;
          defaultWorkflow?: unknown;
          prerequisites?: unknown;
          agents?: unknown;
          workflows?: unknown;
          handoffs?: unknown;
        };
        if (!raw || typeof raw !== 'object' || raw.format !== TEMPLATE_FORMAT) continue;
        const template = this.resolve(raw);
        if (template) templates.push(template);
      } catch {
        // An unreadable template must not hide the remaining ones.
      }
    }
    return templates.sort((a, b) => a.id.localeCompare(b.id));
  }

  private resolve(raw: {
    id?: unknown;
    name?: unknown;
    description?: unknown;
    version?: unknown;
    defaultWorkflow?: unknown;
    prerequisites?: unknown;
    agents?: unknown;
    workflows?: unknown;
    handoffs?: unknown;
  }): ProjectTemplate | undefined {
    if (typeof raw.id !== 'string') return;
    const id = safeId(raw.id);
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    const description = typeof raw.description === 'string' ? raw.description : '';
    const version =
      Number.isSafeInteger(raw.version) && (raw.version as number) > 0 ? (raw.version as number) : 1;
    const prerequisites = Array.isArray(raw.prerequisites)
      ? raw.prerequisites.filter((value): value is string => typeof value === 'string')
      : [];
    const handoffs: ProjectHandoff[] = Array.isArray(raw.handoffs)
      ? (raw.handoffs as RawHandoff[]).flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return [];
          return ['from', 'output', 'to', 'input'].every(
            (key) => typeof entry[key as keyof RawHandoff] === 'string',
          )
            ? [
                {
                  from: entry.from as string,
                  output: entry.output as string,
                  to: entry.to as string,
                  input: entry.input as string,
                },
              ]
            : [];
        })
      : [];
    const agentIds = new Set<string>();
    const agents: ProjectTemplate['agents'] = [];
    for (const entry of Array.isArray(raw.agents) ? (raw.agents as RawAgent[]) : []) {
      if (!entry || typeof entry !== 'object') continue;
      const agent = this.agent(entry);
      if (!agent || agentIds.has(agent.id)) continue;
      agentIds.add(agent.id);
      agents.push(agent);
    }
    const workflowIds = new Set<string>();
    const workflows: ProjectTemplate['workflows'] = [];
    for (const entry of Array.isArray(raw.workflows) ? (raw.workflows as RawWorkflow[]) : []) {
      if (!entry || typeof entry !== 'object') continue;
      const workflow = this.workflow(entry);
      if (!workflow || workflowIds.has(workflow.id)) continue;
      workflowIds.add(workflow.id);
      workflows.push(workflow);
    }
    const defaultWorkflow =
      typeof raw.defaultWorkflow === 'string' && raw.defaultWorkflow
        ? safeId(raw.defaultWorkflow)
        : (workflows[0]?.id ?? '');
    return { id, name, description, version, defaultWorkflow, prerequisites, handoffs, agents, workflows };
  }

  private agent(entry: RawAgent): { id: string; value: AgentDefinition } | undefined {
    if (typeof entry.id !== 'string') return;
    const id = safeId(entry.id);
    let value: unknown;
    if (entry.value && typeof entry.value === 'object') value = entry.value;
    else if (typeof entry.ref === 'string' && entry.ref.trim()) {
      const ref = entry.ref.trim();
      const file = ref.endsWith('.json')
        ? join(this.root!, 'agents', ref)
        : join(this.root!, 'agents', ref + '.json');
      value = JSON.parse(readFileSync(file, 'utf8'));
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const definition = structuredClone(value) as AgentDefinition;
    if (typeof definition.name !== 'string' || !definition.name.trim())
      definition.name = definition.name || id;
    return { id, value: definition };
  }

  private workflow(entry: RawWorkflow): { id: string; value: Workflow } | undefined {
    if (typeof entry.id !== 'string') return;
    const id = safeId(entry.id);
    let value: unknown;
    if (entry.value && typeof entry.value === 'object') value = entry.value;
    else if (typeof entry.ref === 'string' && entry.ref.trim()) {
      const ref = entry.ref.trim();
      const file = ref.endsWith('.json')
        ? ref.startsWith('workflows/')
          ? join(this.root!, ref)
          : join(this.root!, 'workflows', ref)
        : join(this.root!, 'workflows', ref, 'workflow.json');
      value = JSON.parse(readFileSync(file, 'utf8'));
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const workflow = structuredClone(value) as Workflow;
    if (typeof workflow.name !== 'string' || !workflow.name.trim()) workflow.name = workflow.name || id;
    return { id, value: workflow };
  }
}
