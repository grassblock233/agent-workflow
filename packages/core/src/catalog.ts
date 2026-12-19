import { realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { Database, Conflict } from '@weave/dao';
import { DEFAULT_MAX_OUTPUT, validateModel } from '@weave/llm-api';
import { validateAgentDefinition } from '@weave/agent-node';
import { json, type Graph, type Values } from '@weave/workflow';
import { builtins, resolveModel } from '@weave/runtime';
import type { Catalog, Resources, Workspace, ModelResource, Provider } from './public';
import type { LocalState } from '@weave/projects';
export const collections = ['providers', 'models', 'workspaces', 'agent-templates', 'workflows'] as const;
export type Collection = (typeof collections)[number];
export const defaultGrants: Workspace['grants'] = {
  read_file: 'allow',
  glob: 'allow',
  grep: 'allow',
  ask_user: 'allow',
  shell: 'ask',
  shell_stop: 'allow',
  write_file: 'allow',
  apply_patch: 'allow',
};
function policyMap(value: unknown, where: string) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVALID_' + where);
  const out: Record<string, Record<string, 'allow' | 'ask' | 'deny'>> = {};
  for (const [server, tools] of Object.entries(value as Record<string, unknown>)) {
    if (!server.trim() || server.length > 64) throw Error('INVALID_' + where);
    if (!tools || typeof tools !== 'object' || Array.isArray(tools)) throw Error('INVALID_' + where);
    const row: Record<string, 'allow' | 'ask' | 'deny'> = {};
    for (const [tool, policy] of Object.entries(tools as Record<string, unknown>)) {
      if (!tool.trim() || !['allow', 'ask', 'deny'].includes(policy as string))
        throw Error('INVALID_' + where);
      row[tool] = policy as 'allow' | 'ask' | 'deny';
    }
    out[server] = row;
  }
  return out;
}
export function workspace(value: Workspace): Workspace {
  const path = realpathSync(value.path);
  if (!isAbsolute(value.path) || !statSync(path).isDirectory()) throw Error('INVALID_DIRECTORY');
  const grants = { ...defaultGrants, ...value.grants };
  if (
    Object.entries(grants).some(([k, v]) => !builtins.includes(k) || !['allow', 'ask', 'deny'].includes(v))
  )
    throw Error('INVALID_GRANTS');
  const disabledSkills = value.disabledSkills ?? [];
  if (
    !Array.isArray(disabledSkills) ||
    disabledSkills.some(
      (entry) =>
        !entry ||
        typeof entry.source !== 'string' ||
        !entry.source.trim() ||
        typeof entry.id !== 'string' ||
        !entry.id.trim(),
    ) ||
    new Set(disabledSkills.map((entry) => entry.source + '/' + entry.id)).size !== disabledSkills.length
  )
    throw Error('INVALID_DISABLED_SKILLS');
  const mcpBindings = value.mcpBindings ?? {};
  if (!mcpBindings || typeof mcpBindings !== 'object' || Array.isArray(mcpBindings))
    throw Error('INVALID_MCP_BINDINGS');
  for (const [alias, binding] of Object.entries(mcpBindings)) {
    if (
      !alias.trim() ||
      !binding ||
      typeof binding.connectionId !== 'string' ||
      !binding.connectionId.trim() ||
      typeof binding.targetDigest !== 'string' ||
      !binding.targetDigest.trim()
    )
      throw Error('INVALID_MCP_BINDINGS');
  }
  const mcpGrants = policyMap(value.mcpGrants, 'MCP_GRANTS');
  const readOnlyMcpExceptions = value.readOnlyMcpExceptions ?? [];
  if (
    !Array.isArray(readOnlyMcpExceptions) ||
    readOnlyMcpExceptions.some(
      (entry) =>
        !entry ||
        typeof entry.serverId !== 'string' ||
        !entry.serverId.trim() ||
        typeof entry.targetDigest !== 'string' ||
        !entry.targetDigest.trim(),
    )
  )
    throw Error('INVALID_READONLY_MCP_EXCEPTIONS');
  return {
    name: value.name,
    path,
    grants,
    write: value.write !== false,
    disabledSkills: structuredClone(disabledSkills),
    mcpBindings: structuredClone(mcpBindings),
    mcpGrants,
    readOnlyMcpExceptions: structuredClone(readOnlyMcpExceptions),
  };
}
export class Library {
  /** Called after a workspace resource transaction commits. */
  onWorkspacePublished?: (id: string) => void;
  private credentials = new Map<string, string>();
  constructor(
    readonly db: Database,
    readonly defaults?: { provider: Provider; model: ModelResource; key?: string },
    private readonly store?: LocalState,
  ) {
    if (defaults) {
      db.transaction(() => {
        if (!db.resource('providers', 'default')) db.publish('providers', 'default', 0, defaults.provider);
        const stored = db.resource<ModelResource>('models', 'default');
        if (!stored) db.publish('models', 'default', 0, defaults.model);
        else if (
          !stored.deleted &&
          stored.version === 1 &&
          stored.value.maxOutput === 8192 &&
          defaults.model.maxOutput === DEFAULT_MAX_OUTPUT &&
          Object.keys(stored.value).length === Object.keys(defaults.model).length &&
          Object.entries(defaults.model).every(
            ([key, value]) =>
              key === 'maxOutput' || Object.is(stored.value[key as keyof ModelResource], value),
          )
        ) {
          const provider = db.resource<Provider>('providers', 'default');
          if (!provider || provider.deleted) return;
          validateModel(resolveModel(defaults.model, provider.value));
          db.publish('models', 'default', stored.version, defaults.model);
        }
      });
      if (defaults.key)
        this.credentials.set(this.credentialKey('default', defaults.provider), defaults.key);
    }
  }
  private credentialKey(id: string, p: Provider) {
    return JSON.stringify([id, p.baseURL, p.protocol]);
  }
  credential(id: string, p: Provider) {
    const key = this.credentialKey(id, p);
    const saved = this.store?.credential(key);
    if (saved !== undefined) return saved || undefined;
    return this.credentials.get(key);
  }
  secrets() {
    return [
      ...new Set(
        [...this.credentials.values(), ...(this.store?.credentialValues() ?? [])].filter(
          (value) => typeof value === 'string' && value.length > 0,
        ),
      ),
    ];
  }
  setCredential(id: string, version: number, key: string) {
    const provider = this.current('providers', id);
    if (provider.version !== version) throw new Conflict('VERSION_CONFLICT', provider.version);
    if (typeof key !== 'string') throw Error('INVALID_CREDENTIAL');
    const result = this.db.publish('providers', id, version, provider.value);
    const credentialKey = this.credentialKey(id, provider.value);
    this.db.afterCommit(() => {
      this.credentials.set(credentialKey, key);
      try {
        this.store?.setCredential(credentialKey, key);
      } catch {
        // Keep the in-memory credential when the machine state directory cannot be written.
      }
    });
    return { id, version: result.version, available: !!key };
  }
  current<K extends Collection>(key: K, id: string) {
    const r = this.db.resource<Resources[K]>(key, id);
    if (!r || r.deleted) throw Error('RESOURCE_NOT_FOUND ' + key + '/' + id);
    return r;
  }
  catalog(): Catalog {
    const out = Object.fromEntries(collections.map((k) => [k, this.db.list(k)])) as unknown as Catalog;
    for (const p of out.providers) p.value.available = !!this.credential(p.id, p.value);
    return out;
  }
  pinRoles(catalog: Catalog, g: Graph, protect?: Set<string>) {
    if (!Array.isArray(g?.nodes)) return catalog;
    for (const node of g.nodes) {
      if (node?.type === 'subgraph' && node.config?.graph)
        this.pinRoles(catalog, node.config.graph as Graph);
      if (node?.type !== 'agent' || !node.config?.template || node.config.version == null) continue;
      const id = String(node.config.template),
        version = Number(node.config.version);
      if (protect?.has(id)) continue;
      const list = catalog['agent-templates'];
      if (
        !list.some((r) => r.id === id) ||
        !Number.isSafeInteger(version) ||
        list.some((r) => r.id === id && r.version === version)
      )
        continue;
      const r = this.db.resource<Resources['agent-templates']>('agent-templates', id, version);
      if (r && !r.deleted) list.push(r);
    }
    return catalog;
  }
  publish<K extends Collection>(key: K, value: Resources[K], id?: string, expected = 0) {
    if (
      !collections.includes(key) ||
      typeof value?.name !== 'string' ||
      !value.name.trim()
    )
      throw Error('INVALID_RESOURCE');
    json(value);
    const serialized = JSON.stringify(value);
    if (
      this.secrets().some(
        (secret) => secret.length >= 8 && serialized.includes(JSON.stringify(secret).slice(1, -1)),
      )
    )
      throw Error('CREDENTIAL_IN_RESOURCE');
    if (id) {
      const row = this.db.resource<Resources[K]>(key, id);
      if (row && !row.deleted && 'builtIn' in row.value && row.value.builtIn)
        throw Error('BUILTIN_READ_ONLY');
    }
    let body: Values = { ...value };
    if (key === 'workflows') {
      const { layout } = value as Resources['workflows'];
      if (
        layout != null &&
        (typeof layout !== 'object' ||
          Array.isArray(layout) ||
          Object.values(layout).some((p) => !Number.isFinite(p?.x) || !Number.isFinite(p?.y)))
      )
        throw Error('INVALID_LAYOUT');
      if (Object.keys(value).some((k) => !['name', 'graph', 'layout', 'builtIn'].includes(k)))
        throw Error('INVALID_WORKFLOW_FIELD');
    }
    if (key === 'workspaces') {
      const raw = value as Workspace;
      const existing = id ? this.db.resource<Workspace>('workspaces', id) : undefined;
      const prior = existing && !existing.deleted ? existing.value : undefined;
      body = workspace({
        ...raw,
        ...(raw.disabledSkills === undefined && prior?.disabledSkills !== undefined
          ? { disabledSkills: prior.disabledSkills }
          : {}),
        ...(raw.mcpBindings === undefined && prior?.mcpBindings !== undefined
          ? { mcpBindings: prior.mcpBindings }
          : {}),
        ...(raw.mcpGrants === undefined && prior?.mcpGrants !== undefined
          ? { mcpGrants: prior.mcpGrants }
          : {}),
        ...(raw.readOnlyMcpExceptions === undefined && prior?.readOnlyMcpExceptions !== undefined
          ? { readOnlyMcpExceptions: prior.readOnlyMcpExceptions }
          : {}),
      });
    }
    if (key === 'providers') {
      if (
        Object.keys(value).some((k) => !['name', 'vendor', 'protocol', 'baseURL', 'available'].includes(k))
      )
        throw Error('INVALID_PROVIDER_FIELD');
      const p = value as Provider;
      const url = new URL(p.baseURL);
      if (
        url.username ||
        url.password ||
        url.hash ||
        url.search ||
        !['http:', 'https:'].includes(url.protocol) ||
        !['chat', 'responses'].includes(p.protocol)
      )
        throw Error('INVALID_PROVIDER');
      delete body.available;
    }
    if (key === 'models') {
      if (
        Object.keys(value).some(
          (k) =>
            ![
              'name',
              'id',
              'providerId',
              'window',
              'maxInput',
              'maxOutput',
              'outputCapability',
              'tools',
              'temperature',
              'thinking',
            ].includes(k),
        )
      )
        throw Error('INVALID_MODEL_FIELD');
      const m = value as ModelResource;
      validateModel(resolveModel(m, this.current('providers', m.providerId).value));
    }
    if (key === 'agent-templates') {
      const a = value as Resources['agent-templates'];
      if (
        typeof a.systemPrompt !== 'string' ||
        !a.systemPrompt.trim() ||
        [a.tools, a.optionalTools].some(
          (list) => list != null && (!Array.isArray(list) || list.some((n) => !builtins.includes(n))),
        ) ||
        (a.maxSteps != null && (!Number.isSafeInteger(a.maxSteps) || a.maxSteps < 1))
      )
        throw Error('INVALID_AGENT_TEMPLATE');
      try {
        validateAgentDefinition(a);
      } catch {
        throw Error('INVALID_AGENT_TEMPLATE');
      }
      if (a.model) this.current('models', a.model);
    }
    delete body.builtIn;
    const result = this.db.publish(key, id ?? randomUUID(), expected, body);
    if (key === 'workspaces')
      this.db.afterCommit(() => this.onWorkspacePublished?.(result.id));
    return result;
  }
}
