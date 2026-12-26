import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promises as fs } from 'node:fs';
import type { AgentDefinition, Instance, Invocation } from '@weave/agent-node';
import type { Workspace } from '@weave/contracts';
import { fail, implement, ok, schema, type Call, type Policy, type Tool, type ToolContext } from '@weave/tool';
import {
  isWritableSource,
  skillKey,
  type SkillCandidate,
  type SkillCatalog,
  type SkillDefinition,
  type SkillDiagnostic,
  type SkillMeta,
  type SkillProviderObservation,
  type SkillSource,
} from '@weave/skill';
import {
  createFilesystemProvider,
  createManagedWriter,
  type FilesystemRoot,
  type FilesystemSkillProvider,
  type ManagedSkillWriter,
} from '@weave/skill-filesystem';
import {
  createSkillTools,
  readSkillResourceDefinition,
  skillToolDefinition,
  type BoundSkill,
  type SkillToolScope,
} from '@weave/tool-skill';
import { McpManager, targetFingerprint } from '@weave/mcp-manager';
import {
  contentDigest,
  publicToolName,
  stableStringify,
  type McpCallResult,
  type McpToolCatalog,
  type McpToolDescriptor,
} from '@weave/mcp-client';
import type { LocalState } from '@weave/projects';
import type {
  CapabilityContext,
  CapabilityHost,
  CapabilityPreparation,
  CapabilityPrepareContext,
} from '@weave/runtime';

export type SkillRootEntry = { alias: string; path: string };
export type SkillRootConfig = { version: number; roots: SkillRootEntry[] };

type StoredSkill = {
  source: SkillSource;
  id: string;
  mode: 'auto' | 'always' | 'manual';
  required: boolean;
  selected: boolean;
  skillKey: string;
  meta: SkillMeta;
  digest: string;
  content: string;
  files: { path: string; bytes: number; digest: string; binary?: boolean }[];
  resources: { path: string; bytes: number; digest: string; binary?: boolean }[];
  texts: Record<string, string>;
  skillRevision?: string;
};
type StoredSkillState = {
  bound: StoredSkill[];
  loaded: string[];
  diagnostics: SkillDiagnostic[];
  catalogRevision?: string;
  modelTools: boolean;
};
type StoredMcpTool = {
  rawName: string;
  publicName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  digest: string;
  loading: 'direct' | 'on-demand';
  required: boolean;
  loaded: boolean;
  grantBaseline: Policy;
};
type StoredMcpState = {
  serverId: string;
  connectionId: string;
  targetDigest: string;
  catalogRevision?: string;
  configVersion?: number;
  configGeneration?: number;
  credentialVersions?: Record<string, number>;
  readOnlyAllowedBaseline?: boolean;
  tools: StoredMcpTool[];
  diagnostics: SkillDiagnostic[];
};
type StoredCapabilities = {
  version: 1;
  /** Original role prompt before runtime capability material was appended (mirror-only). */
  baseSystemPrompt?: string;
  skills?: StoredSkillState;
  mcp?: StoredMcpState[];
};

type RunSkillSnapshot = {
  source: SkillSource;
  id: string;
  skillKey: string;
  mode: string;
  required: boolean;
  meta: SkillMeta;
  digest: string;
  content: string;
  files: StoredSkill['files'];
  resources: StoredSkill['resources'];
  texts: Record<string, string>;
  skillRevision?: string;
};
type RunMcpToolSnapshot = {
  rawName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  digest: string;
  grantBaseline: Policy;
};
type RunMcpSnapshot = {
  serverId: string;
  connectionId: string;
  targetDigest: string;
  catalogRevision?: string;
  configVersion?: number;
  configGeneration?: number;
  credentialVersions?: Record<string, number>;
  readOnlyAllowed: boolean;
  /** Catalog acquisition code captured at snapshot time; later instances must not re-resolve live. */
  error?: string;
  tools: RunMcpToolSnapshot[];
};
type RunCapabilitySnapshot = {
  version: 1;
  catalogRevision?: string;
  skills: Record<string, RunSkillSnapshot>;
  mcp: Record<string, RunMcpSnapshot>;
};

function mirrorCapabilityTexts(caps: StoredCapabilities): string[] {
  const texts = new Set<string>();
  for (const skill of caps.skills?.bound ?? []) {
    if (skill.content.length) texts.add(skill.content);
    for (const value of Object.values(skill.texts ?? {})) if (value.length) texts.add(value);
  }
  return [...texts];
}

function collectMirrorStrings(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 12) return;
  if (typeof value === 'string') {
    if (value.length >= 4) into.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMirrorStrings(item, into, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>))
      collectMirrorStrings(item, into, depth + 1);
  }
}

/**
 * 身份、状态与结构字段不参与正文擦除：MCP 参数或结果中偶然出现角色名、槽位标识、工具名等
 * 短字符串时，不能因此改写快照中的实例、槽位、服务别名和工具身份。
 */
const WASH_PROTECTED_KEYS = new Set([
  'id',
  'instanceId',
  'invocationId',
  'requestId',
  'callId',
  'key',
  'type',
  'kind',
  'name',
  'role',
  'instance',
  'agent',
  'source',
  'sourceNode',
  'node',
  'nodeInvocationId',
  'slot',
  'slotId',
  'scope',
  'serverId',
  'connectionId',
  'tool',
  'tools',
  'rawName',
  'publicName',
  'toolDigest',
  'targetDigest',
  'argumentDigest',
  'digest',
  'configVersion',
  'configGeneration',
  'catalogRevision',
  'credentialVersions',
  'status',
  'code',
  'reason',
  'version',
  'omitted',
  'cwd',
  'runId',
  'workspaceId',
  'workflowId',
  'workflowVersion',
  'operationId',
  'command',
  'interpreter',
]);

function washCapabilityStrings(value: unknown, texts: string[]): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const text of texts) if (out.includes(text)) out = out.split(text).join('[正文已省略]');
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => washCapabilityStrings(item, texts));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>))
      out[key] = WASH_PROTECTED_KEYS.has(key) ? item : washCapabilityStrings(item, texts);
    return out;
  }
  return value;
}

function isMcpEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const value = entry as { call?: { name?: unknown }; intent?: { kind?: unknown } };
  return (
    (typeof value.call?.name === 'string' && value.call.name.startsWith('mcp__')) ||
    value.intent?.kind === 'mcp'
  );
}

function pickMcpIntent(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const keys = [
    'kind',
    'serverId',
    'connectionId',
    'tool',
    'publicName',
    'toolDigest',
    'targetDigest',
    'configVersion',
    'argumentDigest',
    'instanceId',
    'invocationId',
    'callId',
    'reason',
  ];
  const picked: Record<string, unknown> = {};
  for (const key of keys) if (Object.hasOwn(source, key)) picked[key] = source[key];
  return Object.keys(picked).length ? picked : undefined;
}

function projectMcpEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const result = entry.result as Record<string, unknown> | undefined;
  const intent = pickMcpIntent(entry.intent);
  const { modelContent: _modelContent, result: _result, intent: _intent, ...rest } = entry;
  return {
    ...rest,
    call: {
      ...((entry.call as Record<string, unknown>) ?? {}),
      arguments: { omitted: true },
    },
    ...(result
      ? {
          result: {
            status: result.status,
            ...(typeof result.code === 'string' ? { code: result.code } : {}),
            omitted: true,
          },
        }
      : {}),
    ...(intent ? { intent } : {}),
  };
}

function projectCapabilityOperations(operations: unknown): unknown {
  if (!operations || typeof operations !== 'object' || Array.isArray(operations)) return operations;
  const out: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(operations as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || (raw as { kind?: unknown }).kind !== 'mcp') {
      out[id] = raw;
      continue;
    }
    const op = raw as Record<string, unknown>;
    const intent = pickMcpIntent(op.intent) ?? { kind: 'mcp' };
    out[id] = {
      id: op.id,
      kind: 'mcp',
      status: op.status,
      version: op.version,
      intent,
      ...(typeof op.source === 'string' ? { source: op.source } : {}),
      ...(typeof op.cwd === 'string' ? { cwd: op.cwd } : {}),
      ...(Array.isArray(op.remarks) ? { remarks: op.remarks } : {}),
      ...(Array.isArray(op.decisions) ? {
        decisions: op.decisions.map(({ action, outcome, version, observation }) =>
          ({ action, outcome, version, observation })),
      } : {}),
      omitted: true,
    };
  }
  return out;
}

function projectMirrorInteractions(interactions: unknown): unknown {
  if (!interactions || typeof interactions !== 'object' || Array.isArray(interactions))
    return interactions;
  const out: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(interactions as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      out[id] = raw;
      continue;
    }
    const item = raw as Record<string, unknown>;
    if (item.kind === 'approval' && /mcp__/.test(String(item.title ?? ''))) {
      const details = item.details as Record<string, unknown> | undefined;
      out[id] = {
        ...item,
        ...(details
          ? { details: { ...details, arguments: { omitted: true } } }
          : {}),
      };
      continue;
    }
    if (item.kind === 'reconciliation') {
      const details = item.details as Record<string, unknown> | undefined;
      if (details?.kind === 'mcp') {
        out[id] = {
          ...item,
          details: {
            id: details.id,
            kind: 'mcp',
            status: details.status,
            version: details.version,
            intent: pickMcpIntent(details.intent) ?? { kind: 'mcp' },
            omitted: true,
          },
        };
        continue;
      }
    }
    out[id] = item;
  }
  return out;
}

/**
 * Project a job snapshot for the project run mirror: keep capability state summaries,
 * operation states and routing metadata, but never copy fixed skill bodies, resources,
 * MCP tool schemas or raw MCP arguments/results into the shared project directory.
 */
export function mirrorCapabilityJob<T>(job: T): T {
  const source = job as unknown as {
    agents?: Record<string, { capabilities?: StoredCapabilities; definition?: AgentDefinition }>;
    capabilities?: Record<string, unknown>;
    operations?: unknown;
    interactions?: unknown;
    trace?: unknown;
  };
  if (!source.agents) return job;
  const allTexts = new Set<string>();
  let changed = false;
  const jobCaps = source.capabilities as
    | { snapshot?: RunCapabilitySnapshot; [key: string]: unknown }
    | undefined;
  if (jobCaps?.snapshot?.version === 1) {
    changed = true;
    for (const skill of Object.values(jobCaps.snapshot.skills)) {
      if (skill.content.length) allTexts.add(skill.content);
      for (const text of Object.values(skill.texts ?? {})) if (text.length) allTexts.add(text);
    }
  }
  const operations = source.operations as Record<string, { kind?: unknown }> | undefined;
  for (const [id, agent] of Object.entries(source.agents)) {
    const caps = agent.capabilities;
    if (!caps) continue;
    changed = true;
    for (const text of mirrorCapabilityTexts(caps)) allTexts.add(text);
    const invocations = (agent as unknown as { invocations?: unknown[] }).invocations ?? [];
    for (const invocation of invocations) {
      const requests = (invocation as { requests?: unknown[] }).requests ?? [];
      for (const request of requests) {
        const entries = (request as { batch?: { entries?: unknown[] } }).batch?.entries ?? [];
        for (const entry of entries) if (isMcpEntry(entry)) collectMirrorStrings(entry, allTexts);
      }
    }
    void id;
  }
  for (const [id, operation] of Object.entries(operations ?? {})) {
    if (operation?.kind === 'mcp') {
      changed = true;
      collectMirrorStrings(operation, allTexts);
      void id;
    }
  }
  const texts = [...allTexts];
  const agents: Record<string, unknown> = {};
  for (const [id, agent] of Object.entries(source.agents)) {
    const caps = agent.capabilities;
    if (!caps) {
      agents[id] = agent;
      continue;
    }
    const projected: Record<string, unknown> = { version: 1 };
    if (caps.skills) {
      projected.skills = {
        modelTools: caps.skills.modelTools,
        loaded: caps.skills.loaded,
        diagnostics: caps.skills.diagnostics,
        ...(caps.skills.catalogRevision !== undefined ? { catalogRevision: caps.skills.catalogRevision } : {}),
        bound: caps.skills.bound.map((skill) => ({
          source: skill.source,
          id: skill.id,
          mode: skill.mode,
          required: skill.required,
          selected: skill.selected,
          skillKey: skill.skillKey,
          meta: skill.meta,
          digest: skill.digest,
          files: skill.files,
          resources: skill.resources.map(({ path, bytes, digest, binary }) => ({ path, bytes, digest, binary })),
          ...(skill.skillRevision !== undefined ? { skillRevision: skill.skillRevision } : {}),
        })),
      };
    }
    if (caps.mcp) {
      projected.mcp = caps.mcp.map((entry) => ({
        serverId: entry.serverId,
        connectionId: entry.connectionId,
        targetDigest: entry.targetDigest,
        ...(entry.catalogRevision !== undefined ? { catalogRevision: entry.catalogRevision } : {}),
        ...(entry.configVersion !== undefined ? { configVersion: entry.configVersion } : {}),
        ...(entry.configGeneration !== undefined ? { configGeneration: entry.configGeneration } : {}),
        diagnostics: entry.diagnostics,
        tools: entry.tools.map(({ rawName, publicName, digest, loading, required, loaded, grantBaseline }) => ({
          rawName,
          publicName,
          digest,
          loading,
          required,
          loaded,
          grantBaseline,
        })),
      }));
    }
    const definition = agent.definition
      ? {
          ...agent.definition,
          systemPrompt:
            caps.baseSystemPrompt ??
            agent.definition.systemPrompt
              .replace(/\n*<fixed_skill[\s\S]*?<\/fixed_skill>/g, '')
              .replace(/\n*可用技能目录[\s\S]*$/m, '')
              .replace(/\n*MCP 服务 [\s\S]*$/m, ''),
        }
      : undefined;
    const raw = agent as unknown as {
      invocations?: Array<{ requests?: Array<{ batch?: { entries?: unknown[] } }> }>;
    };
    const invocations = raw.invocations?.map((invocation) => ({
      ...invocation,
      requests: invocation.requests?.map((request) =>
        request.batch
          ? {
              ...request,
              batch: {
                ...request.batch,
                entries: request.batch.entries?.map((entry) =>
                  isMcpEntry(entry) && entry && typeof entry === 'object'
                    ? projectMcpEntry(entry as Record<string, unknown>)
                    : entry,
                ),
              },
            }
          : request,
      ),
    }));
    const washed = washCapabilityStrings(
      {
        ...agent,
        ...(definition ? { definition } : {}),
        capabilities: projected,
        ...(invocations ? { invocations } : {}),
      },
      texts,
    ) as Record<string, unknown>;
    agents[id] = washed;
  }
  if (!changed) return job;
  let sanitizedCapabilities: Record<string, unknown> | undefined;
  if (jobCaps) {
    sanitizedCapabilities = { ...jobCaps };
    if (jobCaps.snapshot?.version === 1) {
      const snapshot = jobCaps.snapshot;
      sanitizedCapabilities.snapshot = {
        version: 1,
        ...(snapshot.catalogRevision !== undefined ? { catalogRevision: snapshot.catalogRevision } : {}),
        skills: Object.fromEntries(
          Object.entries(snapshot.skills).map(([key, skill]) => [
            key,
            {
              source: skill.source,
              id: skill.id,
              skillKey: skill.skillKey,
              meta: skill.meta,
              digest: skill.digest,
              files: skill.files,
              resources: skill.resources,
              ...(skill.skillRevision !== undefined ? { skillRevision: skill.skillRevision } : {}),
            },
          ]),
        ),
        mcp: Object.fromEntries(
          Object.entries(snapshot.mcp).map(([serverId, entry]) => [
            serverId,
            {
              serverId: entry.serverId,
              connectionId: entry.connectionId,
              targetDigest: entry.targetDigest,
              ...(entry.catalogRevision !== undefined ? { catalogRevision: entry.catalogRevision } : {}),
              ...(entry.configVersion !== undefined ? { configVersion: entry.configVersion } : {}),
              ...(entry.configGeneration !== undefined ? { configGeneration: entry.configGeneration } : {}),
              ...(entry.credentialVersions !== undefined
                ? { credentialVersions: entry.credentialVersions }
                : {}),
              readOnlyAllowed: entry.readOnlyAllowed,
              tools: entry.tools.map(({ rawName, digest, grantBaseline }) => ({
                rawName,
                digest,
                grantBaseline,
              })),
            },
          ]),
        ),
      };
    }
    sanitizedCapabilities = washCapabilityStrings(sanitizedCapabilities, texts) as Record<string, unknown>;
  }
  const projectedOps = projectCapabilityOperations(source.operations);
  const projectedInteractions = washCapabilityStrings(
    projectMirrorInteractions(source.interactions),
    texts,
  );
  return {
    ...(job as Record<string, unknown>),
    agents,
    ...(sanitizedCapabilities ? { capabilities: sanitizedCapabilities } : {}),
    ...(projectedOps !== source.operations ? { operations: projectedOps } : {}),
    ...(source.interactions !== undefined ? { interactions: projectedInteractions } : {}),
    ...(source.trace !== undefined ? { trace: washCapabilityStrings(source.trace, texts) } : {}),
  } as T;
}

const policyRank: Record<Policy, number> = { allow: 0, ask: 1, deny: 2 };
export const stricterPolicy = (a: Policy, b: Policy): Policy =>
  policyRank[a] >= policyRank[b] ? a : b;

type ProviderState = {
  workspacePath: string;
  rootsVersion: number;
  provider: FilesystemSkillProvider;
  writer: ManagedSkillWriter;
};

export type CapabilitiesOptions = {
  local: LocalState;
  workspace: (workspaceId: string) => Workspace;
  templates?: string;
  stateDir?: string;
  log?: (event: string, fields: Record<string, string | number>) => void;
  onChange?: (event: { type: string; workspaceId?: string; connectionId?: string }) => void;
  skillReferences?: (workspaceId: string, source: string, id: string) => number;
  catalog?: (workspaceId: string) => unknown;
};

export class Capabilities implements CapabilityHost {
  readonly mcp: McpManager;
  private readonly providers = new Map<string, ProviderState>();
  private readonly writers = new Map<string, ManagedSkillWriter>();
  private readonly leases = new Map<string, import('@weave/mcp-manager').McpLease>();
  private readonly snapshotPromises = new Map<string, Promise<RunCapabilitySnapshot | undefined>>();
  private rootConfig: SkillRootConfig;
  private readonly options: CapabilitiesOptions;
  private readonly operations = new Map<
    string,
    { operationId: string; status: 'running' | 'completed' | 'failed'; result?: unknown; error?: { code: string; message: string }; cleanup?: unknown }
  >();
  private operationSeq = 0;

  constructor(options: CapabilitiesOptions) {
    this.options = options;
    this.rootConfig = this.readRoots();
    this.mcp = new McpManager({
      credentialResolver: (ref) => options.local.credential('mcp:' + ref),
      stableResetMs: 60_000,
      onEvent: (event) => {
        if (event.type === 'catalog') options.onChange?.({ type: 'mcp.tools.changed', connectionId: event.connectionId });
        else options.onChange?.({ type: 'mcp.status', connectionId: event.connectionId });
      },
    });
    const saved = options.local.read<unknown[]>('mcp-servers', []);
    if (Array.isArray(saved)) this.mcp.hydrate(saved);
  }

  async close() {
    for (const lease of this.leases.values()) await lease.release().catch(() => undefined);
    this.leases.clear();
    for (const state of this.providers.values()) await state.provider.dispose().catch(() => undefined);
    this.providers.clear();
    await this.mcp.dispose().catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // Skill roots and filesystem providers
  // ---------------------------------------------------------------------------

  private readRoots(): SkillRootConfig {
    const stored = this.options.local.read<SkillRootConfig>('skill-roots', { version: 1, roots: [] });
    if (
      !stored ||
      typeof stored.version !== 'number' ||
      !Array.isArray(stored.roots) ||
      stored.roots.some(
        (entry) =>
          !entry ||
          typeof entry.alias !== 'string' ||
          typeof entry.path !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(entry.alias) ||
          !isAbsolute(entry.path),
      )
    )
      return { version: 1, roots: [] };
    return { version: stored.version, roots: stored.roots.map((entry) => ({ ...entry })) };
  }

  skillRoots(): SkillRootConfig {
    return { version: this.rootConfig.version, roots: this.rootConfig.roots.map((entry) => ({ ...entry })) };
  }

  setSkillRoots(expectedVersion: unknown, roots: unknown): SkillRootConfig {
    if (expectedVersion !== this.rootConfig.version) throw Error('VERSION_CONFLICT');
    if (!Array.isArray(roots)) throw Error('INVALID_SKILL_ROOTS');
    const seen = new Set<string>();
    const entries: SkillRootEntry[] = [];
    for (const raw of roots) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('INVALID_SKILL_ROOTS');
      const { alias, path } = raw as { alias?: unknown; path?: unknown };
      if (
        typeof alias !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(alias) ||
        seen.has(alias) ||
        typeof path !== 'string' ||
        !path.trim() ||
        !isAbsolute(path)
      )
        throw Error('INVALID_SKILL_ROOTS');
      seen.add(alias);
      entries.push({ alias, path });
    }
    this.rootConfig = { version: this.rootConfig.version + 1, roots: entries };
    this.options.local.write('skill-roots', this.rootConfig);
    this.providers.clear();
    this.writers.clear();
    this.options.onChange?.({ type: 'skills.changed' });
    return this.skillRoots();
  }

  private rootsFor(workspace: Workspace): FilesystemRoot[] {
    const roots: FilesystemRoot[] = [
      { source: 'project', path: join(workspace.path, '.weave', 'skills'), optional: true },
      { source: 'project-agents', path: join(workspace.path, '.agents', 'skills'), optional: true },
      ...this.rootConfig.roots.map((entry, index) => ({
        source: (`custom:${entry.alias}` as SkillSource),
        path: entry.path,
        order: index,
      })),
    ];
    if (this.options.stateDir)
      roots.push({ source: 'local', path: join(this.options.stateDir, 'skills'), optional: true });
    roots.push({ source: 'user-agents', path: join(homedir(), '.agents', 'skills'), optional: true });
    if (this.options.templates)
      roots.push({ source: 'builtin', path: join(this.options.templates, 'skills'), optional: true });
    return roots;
  }

  private providerState(workspaceId: string): ProviderState {
    const workspace = this.options.workspace(workspaceId);
    const cached = this.providers.get(workspaceId);
    if (cached && cached.workspacePath === workspace.path && cached.rootsVersion === this.rootConfig.version)
      return cached;
    if (cached) void cached.provider.dispose().catch(() => undefined);
    const roots = this.rootsFor(workspace);
    const provider = createFilesystemProvider({ roots, watch: { settleMs: 250 } });
    provider.watch(() => this.options.onChange?.({ type: 'skills.changed', workspaceId }));
    const writer = createManagedWriter({
      roots,
      onChange: () => {
        void provider.refresh();
        this.options.onChange?.({ type: 'skills.changed', workspaceId });
      },
    });
    const state = { workspacePath: workspace.path, rootsVersion: this.rootConfig.version, provider, writer };
    this.providers.set(workspaceId, state);
    return state;
  }

  private async observation(workspaceId: string, refresh = false): Promise<{
    catalog: SkillCatalog;
    provider: FilesystemSkillProvider;
    workspace: Workspace;
  }> {
    const workspace = this.options.workspace(workspaceId);
    const state = this.providerState(workspaceId);
    if (refresh) await state.provider.refresh();
    const { SkillRegistry } = await import('@weave/skill');
    const catalog = await new SkillRegistry([state.provider]).list();
    return { catalog, provider: state.provider, workspace };
  }

  async skills(workspaceId: string, refresh = false) {
    const { catalog, workspace } = await this.observation(workspaceId, refresh);
    const disabled = new Set((workspace.disabledSkills ?? []).map((entry) => entry.source + '/' + entry.id));
    const items = catalog.items.map((item) => {
      const candidate = item.candidate;
      return {
        skillKey: candidate.skillKey,
        id: candidate.id,
        source: candidate.source,
        description: candidate.meta.description,
        modelInvocable: candidate.meta.modelInvocable,
        userInvocable: candidate.meta.userInvocable,
        enabled: !disabled.has(candidate.source + '/' + candidate.id),
        writable: isWritableSource(candidate.source),
        digest: candidate.digest,
        references: this.options.skillReferences?.(workspaceId, candidate.source, candidate.id) ?? 0,
        alternatives: item.alternatives.map((alternative) => ({
          source: alternative.source,
          id: alternative.id,
          skillKey: alternative.skillKey,
        })),
      };
    });
    return {
      revision: catalog.revision,
      complete: catalog.complete,
      items,
      diagnostics: catalog.diagnostics,
    };
  }

  async resolveSkill(workspaceId: string, keyOrRef: string | { source?: string; id: string }) {
    const state = this.providerState(workspaceId);
    const { SkillRegistry } = await import('@weave/skill');
    const registry = new SkillRegistry([state.provider]);
    const resolution = await registry.resolve(
      typeof keyOrRef === 'string' ? keyOrRef : { ...keyOrRef, source: keyOrRef.source as SkillSource },
    );
    if (!resolution.ok) {
      const code = resolution.diagnostics[0]?.code ?? 'SKILL_NOT_FOUND';
      throw Error(code);
    }
    return { resolution, provider: state.provider, workspace: this.options.workspace(workspaceId) };
  }

  async skill(workspaceId: string, key: string) {
    const { resolution, workspace } = await this.resolveSkill(workspaceId, key);
    const skill = resolution.skill;
    const disabled = (workspace.disabledSkills ?? []).some(
      (entry) => entry.source === skill.source && entry.id === skill.id,
    );
    return {
      skillKey: skill.skillKey,
      id: skill.id,
      source: skill.source,
      description: skill.meta.description,
      modelInvocable: skill.meta.modelInvocable,
      userInvocable: skill.meta.userInvocable,
      enabled: !disabled,
      writable: isWritableSource(skill.source),
      digest: skill.digest,
      files: skill.files,
      content: skill.content,
      meta: skill.meta,
    };
  }

  async skillFile(workspaceId: string, key: string, path: string) {
    const { resolution, provider } = await this.resolveSkill(workspaceId, key);
    const skill = resolution.skill;
    if (path === 'SKILL.md' || path === '')
      return { path: 'SKILL.md', text: skill.content, bytes: Buffer.byteLength(skill.content), binary: false };
    if (!skill.resources.some((entry) => entry.path === path)) throw Error('SKILL_RESOURCE_NOT_FOUND');
    const read = await provider.readResource(skill, path);
    if (!read || read.binary) throw Error('SKILL_RESOURCE_UNSUPPORTED');
    return { path, text: read.text, bytes: read.bytes, binary: false };
  }

  async createSkill(workspaceId: string, input: { source: string; id: string; content: string }) {
    const state = this.providerState(workspaceId);
    const result = await state.writer.create({
      source: input.source as SkillSource,
      id: input.id,
      content: input.content,
    });
    await state.provider.refresh();
    return { ...(await this.skill(workspaceId, skillKey(result.source, result.id))) };
  }

  async editSkill(workspaceId: string, key: string, input: { content: string; expectedDigest: string }) {
    const { resolution } = await this.resolveSkill(workspaceId, key);
    const state = this.providerState(workspaceId);
    const result = await state.writer.edit({
      source: resolution.skill.source,
      id: resolution.skill.id,
      content: input.content,
      expectedDigest: input.expectedDigest,
    });
    await state.provider.refresh();
    return { ...(await this.skill(workspaceId, skillKey(result.source, result.id))) };
  }

  async deleteSkill(workspaceId: string, key: string, expectedDigest: string) {
    const { resolution, workspace } = await this.resolveSkill(workspaceId, key);
    const skill = resolution.skill;
    if (!isWritableSource(skill.source)) throw Error('SKILL_SOURCE_READONLY');
    if (skill.digest !== expectedDigest) throw Error('DIGEST_CHANGED');
    const references = this.options.skillReferences?.(workspaceId, skill.source, skill.id) ?? 0;
    if (references > 0) throw Error('RESOURCE_REFERENCED ' + references);
    const state = this.providerState(workspaceId);
    const roots = this.rootsFor(workspace);
    const root = roots.find((entry) => entry.source === skill.source);
    if (!root) throw Error('SKILL_SOURCE_MISSING');
    const rootPath = resolve(root.path);
    const target = skill.path ? resolve(skill.path) : undefined;
    if (!target || !target.startsWith(rootPath + sep) ||
        (target.endsWith('SKILL.md') && dirname(target) === rootPath)) throw Error('SKILL_PATH_DENIED');
    if (target.endsWith('SKILL.md')) await fs.rm(resolve(target, '..'), { recursive: true, force: false });
    else await fs.unlink(target);
    await state.provider.refresh();
    this.options.onChange?.({ type: 'skills.changed', workspaceId });
    const snapshot = state.provider.snapshot();
    return { removed: true, revision: snapshot ? String(snapshot.revision) : '' };
  }

  async importPreview(
    workspaceId: string,
    input: { path?: string; fromSkillKey?: string; targetSource: string; targetId?: string },
  ) {
    const state = this.providerState(workspaceId);
    let path = input.path;
    if (!path && input.fromSkillKey) {
      const { resolution } = await this.resolveSkill(workspaceId, input.fromSkillKey);
      const source = resolution.skill.path;
      if (!source) throw Error('SKILL_SOURCE_MISSING');
      path = source.endsWith('SKILL.md') ? dirname(source) : source;
    }
    if (!path) throw Error('INVALID_IMPORT_SOURCE');
    const preview = await state.writer.previewImport({
      path,
      targetSource: input.targetSource as SkillSource,
      ...(input.targetId ? { targetId: input.targetId } : {}),
    });
    return {
      previewId: preview.previewId,
      target: preview.target,
      digest: preview.digest,
      files: preview.files,
      bytes: preview.bytes,
      issues: preview.issues,
    };
  }

  async importConfirm(workspaceId: string, input: { previewId: string; expectedDigest: string }) {
    const state = this.providerState(workspaceId);
    const result = await state.writer.confirmImport(input);
    await state.provider.refresh();
    return { ...(await this.skill(workspaceId, skillKey(result.source, result.id))) };
  }

  // ---------------------------------------------------------------------------
  // MCP configuration, credentials and status
  // ---------------------------------------------------------------------------

  private saveMcp() {
    this.options.local.write('mcp-servers', this.mcp.configs());
  }

  private mcpCredentialRefs(transport: unknown): string[] {
    const value = transport as {
      env?: Record<string, string>;
      headers?: Record<string, string>;
    };
    const fields =
      value?.env && typeof value.env === 'object'
        ? Object.values(value.env)
        : value?.headers && typeof value.headers === 'object'
          ? Object.values(value.headers)
          : [];
    const refs = new Set<string>();
    for (const field of fields)
      if (typeof field === 'string')
        for (const match of field.matchAll(/\$\{credential:([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}/g))
          refs.add(match[1]!);
    return [...refs];
  }

  private mcpCredentialVersions(transport: unknown): Record<string, number> {
    const meta = this.options.local.read<Record<string, { version: number }>>(
      'mcp-credentials',
      {},
    );
    return Object.fromEntries(
      this.mcpCredentialRefs(transport).map((ref) => [ref, meta[ref]?.version ?? 0]),
    );
  }

  mcpServers() {
    return this.mcp.status();
  }

  mcpConfig(connectionId: string) {
    return this.mcp.config(connectionId);
  }

  mcpFingerprint(connectionId: string) {
    const config = this.mcp.config(connectionId);
    return config ? targetFingerprint(config) : undefined;
  }

  async applyMcp(input: unknown, expectedVersion?: unknown) {
    const result = await this.mcp.apply(input, {
      ...(expectedVersion === undefined ? {} : { expectedVersion: Number(expectedVersion) }),
    });
    this.saveMcp();
    return result;
  }

  async removeMcp(connectionId: string, expectedVersion?: unknown) {
    await this.mcp.remove(connectionId, {
      ...(expectedVersion === undefined ? {} : { expectedVersion: Number(expectedVersion) }),
    });
    this.saveMcp();
  }

  async enableMcp(connectionId: string, expectedVersion?: unknown) {
    const config = this.mcp.config(connectionId);
    if (!config) throw Error('MCP_SERVER_NOT_FOUND');
    const { version: _version, ...value } = config;
    const result = await this.mcp.apply(
      { ...value, enabled: true },
      expectedVersion === undefined ? {} : { expectedVersion: Number(expectedVersion) },
    );
    this.saveMcp();
    return result;
  }

  async disableMcp(connectionId: string, expectedVersion?: unknown) {
    const config = this.mcp.config(connectionId);
    if (!config) throw Error('MCP_SERVER_NOT_FOUND');
    const { version: _version, ...value } = config;
    const result = await this.mcp.apply(
      { ...value, enabled: false },
      expectedVersion === undefined ? {} : { expectedVersion: Number(expectedVersion) },
    );
    this.saveMcp();
    return result;
  }

  async restartMcp(connectionId: string) {
    return this.mcp.restart(connectionId);
  }

  async refreshMcp(connectionId: string) {
    const catalog = await this.mcp.refresh(connectionId);
    this.saveMcp();
    return catalog;
  }

  async probeMcp(input: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    return this.mcp.probe(input, options);
  }

  startOperation(kind: string, run: () => Promise<unknown>) {
    const operationId = kind + '-' + ++this.operationSeq;
    const record: {
      operationId: string;
      status: 'running' | 'completed' | 'failed';
      result?: unknown;
      error?: { code: string; message: string };
    } = { operationId, status: 'running' };
    this.operations.set(operationId, record);
    void (async () => {
      try {
        record.result = await run();
        record.status = 'completed';
      } catch (error) {
        record.status = 'failed';
        record.error = {
          code: (error as { code?: string }).code ?? 'INVALID_REQUEST',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      this.options.onChange?.({ type: 'mcp.operation' });
    })();
    return { operationId, status: 'running' as const };
  }

  operation(operationId: string) {
    return this.operations.get(operationId);
  }

  mcpCatalog(connectionId: string) {
    return this.mcp.catalog(connectionId);
  }

  mcpCredentials() {
    const meta = this.options.local.read<Record<string, { version: number }>>('mcp-credentials', {});
    const keys = this.options.local
      .credentialKeys()
      .filter((key) => key.startsWith('mcp:'))
      .map((key) => key.slice(4));
    const refs = new Set([...keys, ...Object.keys(meta)]);
    return [...refs]
      .sort()
      .map((ref) => ({
        ref,
        configured: !!this.options.local.credential('mcp:' + ref),
        version: meta[ref]?.version ?? 1,
      }));
  }

  setMcpCredential(ref: string, secret: unknown, expectedVersion?: unknown) {
    if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ref)) throw Error('INVALID_CREDENTIAL_REF');
    if (typeof secret !== 'string' || !secret) throw Error('INVALID_CREDENTIAL');
    const meta = this.options.local.read<Record<string, { version: number }>>('mcp-credentials', {});
    const current = meta[ref]?.version ?? 0;
    if (expectedVersion !== undefined && Number(expectedVersion) !== current) throw Error('VERSION_CONFLICT');
    this.options.local.setCredential('mcp:' + ref, secret);
    meta[ref] = { version: current + 1 };
    this.options.local.write('mcp-credentials', meta);
    void this.mcp.credentialsChanged(ref);
    return { ref, configured: true, version: current + 1 };
  }

  deleteMcpCredential(ref: string, expectedVersion?: unknown) {
    const meta = this.options.local.read<Record<string, { version: number }>>('mcp-credentials', {});
    const current = meta[ref]?.version ?? 0;
    if (expectedVersion !== undefined && Number(expectedVersion) !== current) throw Error('VERSION_CONFLICT');
    this.options.local.deleteCredential('mcp:' + ref);
    meta[ref] = { version: current + 1 };
    this.options.local.write('mcp-credentials', meta);
    void this.mcp.credentialsChanged(ref);
    return { ref, configured: false, version: current + 1 };
  }

  // ---------------------------------------------------------------------------
  // CapabilityHost: prepare, tools, visibility, policy, release
  // ---------------------------------------------------------------------------

  private modelInfo(context: CapabilityPrepareContext) {
    const id = context.definition.model ?? 'default';
    const model = context.job.catalog.models.find((entry) => entry.id === id)?.value;
    return {
      tools: model?.tools !== false,
      chars: model
        ? Math.max(2000, Math.floor((model.window - (context.definition.maxOutput ?? model.maxOutput)) * 2))
        : 8000,
    };
  }

  private async prepareSkills(
    context: CapabilityPrepareContext,
    workspace: Workspace,
    modelTools: boolean,
  ): Promise<StoredSkillState | undefined> {
    const bindings = context.definition.skills ?? [];
    if (!bindings.length) return undefined;
    const selections = ((context.job.capabilities?.skillSelections as unknown[]) ?? []).filter(
      (entry): entry is { nodeId?: string; source?: string; id?: string } =>
        !!entry && typeof entry === 'object' && (entry as { nodeId?: string }).nodeId === context.nodeId,
    );
    const runSnapshot = this.runSnapshot(context);
    const state = this.providerState(context.workspaceId);
    await state.provider.refresh();
    const { SkillRegistry } = await import('@weave/skill');
    const registry = new SkillRegistry([state.provider]);
    const bound: StoredSkill[] = [];
    const diagnostics: SkillDiagnostic[] = [];
    const loaded: string[] = [];
    for (const binding of bindings) {
      const required = binding.required === true;
      const selected = selections.some((entry) => entry.source === binding.source && entry.id === binding.id);
      const disabled = (workspace.disabledSkills ?? []).some(
        (entry) => entry.source === binding.source && entry.id === binding.id,
      );
      if (disabled) {
        if (required) throw Error('SKILL_DISABLED ' + binding.source + '/' + binding.id);
        diagnostics.push({ code: 'SKILL_DISABLED', message: 'skill is disabled', source: binding.source, id: binding.id });
        continue;
      }
      const snapshotSkill = runSnapshot?.skills?.[this.snapshotSkillKey(binding.source, binding.id)];
      if (!snapshotSkill && runSnapshot) {
        if (required) throw Error('SKILL_NOT_FOUND ' + binding.source + '/' + binding.id);
        diagnostics.push({
          code: 'SKILL_NOT_FOUND',
          message: 'skill is not part of the run capability snapshot',
          source: binding.source,
          id: binding.id,
        });
        continue;
      }
      if (snapshotSkill) {
        if ((binding.mode === 'manual' || selected) && !snapshotSkill.meta.userInvocable) {
          if (required || selected) throw Error('SKILL_NOT_USER_INVOCABLE ' + binding.id);
          diagnostics.push({ code: 'SKILL_NOT_USER_INVOCABLE', message: 'skill is not user invocable', source: snapshotSkill.source, id: snapshotSkill.id });
          continue;
        }
        if ((binding.mode === 'auto' || binding.mode === 'always') && !snapshotSkill.meta.modelInvocable) {
          if (required) throw Error('SKILL_NOT_MODEL_INVOCABLE ' + binding.id);
          diagnostics.push({ code: 'SKILL_NOT_MODEL_INVOCABLE', message: 'skill is not model invocable', source: snapshotSkill.source, id: snapshotSkill.id });
          continue;
        }
        if (!modelTools && binding.mode === 'auto') {
          if (required) throw Error('TOOLS_NOT_SUPPORTED ' + binding.id);
          diagnostics.push({ code: 'SKILL_TOOLS_NOT_SUPPORTED', message: 'model has no tool support', source: snapshotSkill.source, id: snapshotSkill.id });
          continue;
        }
        if (binding.mode === 'manual' && required && !selected)
          throw Error('SKILL_SELECTION_REQUIRED ' + snapshotSkill.id);
        const entry: StoredSkill = {
          source: snapshotSkill.source,
          id: snapshotSkill.id,
          mode: binding.mode,
          required,
          selected,
          skillKey: snapshotSkill.skillKey,
          meta: snapshotSkill.meta,
          digest: snapshotSkill.digest,
          content: snapshotSkill.content,
          files: snapshotSkill.files.map((file) => ({ ...file })),
          resources: snapshotSkill.resources.map((file) => ({ ...file })),
          texts: { ...snapshotSkill.texts },
          ...(snapshotSkill.skillRevision !== undefined
            ? { skillRevision: snapshotSkill.skillRevision }
            : {}),
        };
        bound.push(entry);
        if (binding.mode === 'always' || selected) loaded.push(entry.skillKey);
        continue;
      }
      const resolution = await registry.resolve({ source: binding.source as SkillSource, id: binding.id });
      if (!resolution.ok) {
        const diagnostic = resolution.diagnostics[0] ?? { code: 'SKILL_NOT_FOUND', message: 'skill not found' };
        if (required) throw Error(diagnostic.code + ' ' + binding.source + '/' + binding.id);
        diagnostics.push(diagnostic);
        continue;
      }
      const skill = resolution.skill;
      if ((binding.mode === 'manual' || selected) && !skill.meta.userInvocable) {
        if (required || selected) throw Error('SKILL_NOT_USER_INVOCABLE ' + binding.id);
        diagnostics.push({ code: 'SKILL_NOT_USER_INVOCABLE', message: 'skill is not user invocable', source: skill.source, id: skill.id });
        continue;
      }
      if ((binding.mode === 'auto' || binding.mode === 'always') && !skill.meta.modelInvocable) {
        if (required) throw Error('SKILL_NOT_MODEL_INVOCABLE ' + binding.id);
        diagnostics.push({ code: 'SKILL_NOT_MODEL_INVOCABLE', message: 'skill is not model invocable', source: skill.source, id: skill.id });
        continue;
      }
      if (!modelTools && binding.mode === 'auto') {
        if (required) throw Error('TOOLS_NOT_SUPPORTED ' + binding.id);
        diagnostics.push({ code: 'SKILL_TOOLS_NOT_SUPPORTED', message: 'model has no tool support', source: skill.source, id: skill.id });
        continue;
      }
      if (binding.mode === 'manual' && required && !selected)
        throw Error('SKILL_SELECTION_REQUIRED ' + skill.id);
      const texts: Record<string, string> = {};
      for (const resource of skill.resources) {
        if (resource.binary) continue;
        try {
          const read = await state.provider.readResource(skill, resource.path);
          if (read && !read.binary) texts[resource.path] = read.text;
        } catch {
          // A resource that cannot be snapshotted stays listed but unreadable.
        }
      }
      const entry: StoredSkill = {
        source: skill.source,
        id: skill.id,
        mode: binding.mode,
        required,
        selected,
        skillKey: skill.skillKey,
        meta: skill.meta,
        digest: skill.digest,
        content: skill.content,
        files: skill.files.map((file) => ({ ...file })),
        resources: skill.resources.map((file) => ({ ...file })),
        texts,
        skillRevision: resolution.catalogRevision,
      };
      bound.push(entry);
      if (binding.mode === 'always' || selected) loaded.push(entry.skillKey);
    }
    // A role must not bind two definitions with the same id.
    const ids = new Set<string>();
    for (const entry of bound) {
      if (ids.has(entry.id)) throw Error('SKILL_DUPLICATE_BINDING ' + entry.id);
      ids.add(entry.id);
    }
    return {
      bound,
      loaded,
      diagnostics,
      catalogRevision: this.runSnapshot(context)?.catalogRevision ?? (await registry.list()).revision,
      modelTools,
    };
  }

  private async mcpCatalogFor(connectionId: string, context: CapabilityPrepareContext) {
    const cached = this.mcp.catalog(connectionId);
    if (cached && !cached.stale && cached.catalog.complete) return cached.catalog;
    if (context.readOnly) throw Error('MCP_CATALOG_INCOMPLETE');
    const lease = await this.mcp.acquire({
      connectionId,
      purpose: 'catalog',
      workspaceId: context.workspaceId,
      runId: context.runId,
    });
    try {
      return lease.catalog;
    } finally {
      await lease.release().catch(() => undefined);
    }
  }

  private async prepareMcp(
    context: CapabilityPrepareContext,
    workspace: Workspace,
    modelTools: boolean,
  ): Promise<StoredMcpState[] | undefined> {
    const bindings = context.definition.mcp ?? [];
    if (!bindings.length) return undefined;
    const states: StoredMcpState[] = [];
    for (const binding of bindings) {
      const required = binding.required === true;
      const diagnostics: SkillDiagnostic[] = [];
      const resolved = workspace.mcpBindings?.[binding.serverId];
      if (!resolved) {
        if (required) throw Error('MCP_SERVER_NOT_FOUND ' + binding.serverId);
        states.push({
          serverId: binding.serverId,
          connectionId: '',
          targetDigest: '',
          tools: [],
          diagnostics: [{ code: 'MCP_SERVER_NOT_FOUND', message: 'server is not bound in this workspace', source: binding.serverId }],
        });
        continue;
      }
      const config = this.mcp.config(resolved.connectionId);
      if (!config) {
        if (required) throw Error('MCP_SERVER_NOT_FOUND ' + resolved.connectionId);
        states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: '', tools: [], diagnostics: [{ code: 'MCP_SERVER_NOT_FOUND', message: 'local MCP config not found' }] });
        continue;
      }
      if (!config.enabled) {
        if (required) throw Error('MCP_DISABLED ' + resolved.connectionId);
        states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: '', tools: [], diagnostics: [{ code: 'MCP_DISABLED', message: 'MCP server is disabled' }] });
        continue;
      }
      const fingerprint = targetFingerprint(config);
      if (resolved.targetDigest !== fingerprint) {
        if (required) throw Error('TARGET_CHANGED ' + binding.serverId);
        states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: fingerprint, tools: [], diagnostics: [{ code: 'TARGET_CHANGED', message: 'workspace binding target does not match local configuration' }] });
        continue;
      }
      const runSnapshot = this.runSnapshot(context);
      const snapshot = runSnapshot?.mcp?.[binding.serverId];
      const snapshotMatches =
        !!snapshot &&
        snapshot.connectionId === resolved.connectionId &&
        snapshot.targetDigest === fingerprint;
      if (runSnapshot && !snapshotMatches) {
        const code = snapshot ? 'TARGET_CHANGED' : 'MCP_SERVER_NOT_FOUND';
        if (required) throw Error(code + ' ' + binding.serverId);
        diagnostics.push({
          code,
          message: snapshot
            ? 'bound MCP target differs from the run capability snapshot'
            : 'MCP server is not part of the run capability snapshot',
          source: binding.serverId,
        });
        states.push({
          serverId: binding.serverId,
          connectionId: resolved.connectionId,
          targetDigest: fingerprint,
          tools: [],
          diagnostics,
        });
        continue;
      }
      const exception = (workspace.readOnlyMcpExceptions ?? []).some(
        (entry) => entry.serverId === binding.serverId && entry.targetDigest === fingerprint,
      );
      const readOnlyAllowedNow = workspace.write !== false || exception;
      const readOnlyAllowed = snapshotMatches
        ? snapshot.readOnlyAllowed && readOnlyAllowedNow
        : readOnlyAllowedNow;
      if (!modelTools) {
        if (required) throw Error('TOOLS_NOT_SUPPORTED ' + binding.serverId);
        diagnostics.push({ code: 'MCP_TOOLS_NOT_SUPPORTED', message: 'model has no tool support' });
        states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: fingerprint, readOnlyAllowedBaseline: readOnlyAllowed, tools: [], diagnostics });
        continue;
      }
      if (!readOnlyAllowed) {
        if (required) throw Error('MCP_FORBIDDEN ' + binding.serverId);
        states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: fingerprint, readOnlyAllowedBaseline: false, tools: [], diagnostics: [{ code: 'MCP_FORBIDDEN', message: 'read-only workspace does not allow external MCP calls' }] });
        continue;
      }
      if (snapshotMatches && snapshot?.error) {
        if (required) throw Error(snapshot.error + ' ' + binding.serverId);
        diagnostics.push({ code: snapshot.error, message: 'MCP catalog was unavailable in the run snapshot', source: binding.serverId });
        states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: fingerprint, catalogRevision: snapshot.catalogRevision, readOnlyAllowedBaseline: readOnlyAllowed, tools: [], diagnostics });
        continue;
      }
      let catalog: McpToolCatalog;
      let snapshotTools: RunMcpToolSnapshot[] | undefined;
      if (snapshotMatches && snapshot) {
        snapshotTools = snapshot.tools;
        catalog = {
          revision: snapshot.catalogRevision ?? '',
          complete: true,
          tools: snapshotTools.map((tool) => ({
            rawName: tool.rawName,
            description: tool.description,
            inputSchema: tool.inputSchema,
            digest: tool.digest,
          })),
        } as unknown as McpToolCatalog;
      } else {
        try {
          catalog = await this.mcpCatalogFor(resolved.connectionId, context);
        } catch (error) {
          const code =
            (error as { code?: string }).code ??
            (error instanceof Error
              ? error.message.match(/^[A-Z_]{3,}/)?.[0]
              : undefined) ??
            'MCP_UNAVAILABLE';
          if (required) throw Error(code + ' ' + binding.serverId);
          diagnostics.push({ code, message: error instanceof Error ? error.message : String(error), source: binding.serverId });
          states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: fingerprint, readOnlyAllowedBaseline: readOnlyAllowed, tools: [], diagnostics });
          continue;
        }
        if (!catalog.complete) {
          const incomplete = { code: 'MCP_CATALOG_INCOMPLETE', message: 'MCP tool catalog is incomplete', source: binding.serverId };
          if (required) throw Error('MCP_CATALOG_INCOMPLETE ' + binding.serverId);
          diagnostics.push(incomplete);
          states.push({ serverId: binding.serverId, connectionId: resolved.connectionId, targetDigest: fingerprint, catalogRevision: catalog.revision, readOnlyAllowedBaseline: readOnlyAllowed, tools: [], diagnostics });
          continue;
        }
      }
      const loading: 'direct' | 'on-demand' =
        binding.loading ?? (config.toolLoading === 'on-demand' ? 'on-demand' : 'direct');
      const tools: StoredMcpTool[] = [];
      const names = new Set<string>();
      const loader = `mcp__${binding.serverId}__load_tools`;
      if (loader.length > 64) {
        if (required) throw Error('MCP_TOOL_NAME_INVALID ' + binding.serverId);
        continue;
      }
      let unsupported = false;
      for (const rawName of binding.tools) {
        const descriptor = catalog.tools.find((tool) => tool.rawName === rawName);
        if (!descriptor) {
          if (required) throw Error('MCP_TOOL_NOT_FOUND ' + binding.serverId + '/' + rawName);
          diagnostics.push({ code: 'MCP_TOOL_NOT_FOUND', message: 'tool is not present in the catalog', source: binding.serverId, id: rawName });
          continue;
        }
        const currentGrant = workspace.mcpGrants?.[binding.serverId]?.[rawName] ?? 'deny';
        const baseGrant = snapshotTools
          ? (snapshotTools.find((tool) => tool.rawName === rawName)?.grantBaseline ?? 'deny')
          : currentGrant;
        const grant = snapshotTools ? stricterPolicy(baseGrant, currentGrant) : currentGrant;
        if (grant === 'deny') {
          if (required) throw Error('MCP_FORBIDDEN ' + binding.serverId + '/' + rawName);
          diagnostics.push({ code: 'MCP_FORBIDDEN', message: 'tool is not granted in this workspace', source: binding.serverId, id: rawName });
          continue;
        }
        let publicName: string;
        try {
          publicName = publicToolName(binding.serverId, rawName);
        } catch {
          if (required) throw Error('MCP_TOOL_NAME_INVALID ' + rawName);
          diagnostics.push({ code: 'MCP_TOOL_NAME_INVALID', message: 'tool name cannot be normalized', source: binding.serverId, id: rawName });
          continue;
        }
        if (publicName === loader || names.has(publicName)) {
          unsupported = true;
          diagnostics.push({ code: 'MCP_TOOL_NAME_CONFLICT', message: 'normalized tool name collides with another tool', source: binding.serverId, id: rawName });
          continue;
        }
        names.add(publicName);
        tools.push({
          rawName,
          publicName,
          description: descriptor.description,
          inputSchema: structuredClone(descriptor.inputSchema),
          digest: descriptor.digest,
          loading,
          required,
          loaded: loading === 'direct',
          grantBaseline: baseGrant,
        });
      }
      if (unsupported && required) throw Error('MCP_TOOL_NAME_CONFLICT ' + binding.serverId);
      states.push({
        serverId: binding.serverId,
        connectionId: resolved.connectionId,
        targetDigest: fingerprint,
        catalogRevision: snapshotMatches && snapshot ? snapshot.catalogRevision : catalog.revision,
        configVersion: snapshotMatches && snapshot ? (snapshot.configVersion ?? config.version) : config.version,
        configGeneration:
          snapshotMatches && snapshot
            ? snapshot.configGeneration
            : this.mcp.status(resolved.connectionId)?.configGeneration,
        credentialVersions:
          snapshotMatches && snapshot
            ? snapshot.credentialVersions
            : this.mcpCredentialVersions(config.transport),
        readOnlyAllowedBaseline: readOnlyAllowed,
        tools,
        diagnostics,
      });
    }
    return states;
  }

  private snapshotSkillKey(source: string, id: string) {
    return source + '|' + id;
  }

  private setRunSnapshot(job: CapabilityPrepareContext['job'], snapshot: RunCapabilitySnapshot) {
    const capabilities = (job.capabilities ??= {}) as Record<string, unknown>;
    capabilities.snapshot = snapshot;
  }

  private runSnapshot(context: CapabilityPrepareContext): RunCapabilitySnapshot | undefined {
    const snapshot = context.job.capabilities?.snapshot as RunCapabilitySnapshot | undefined;
    return snapshot?.version === 1 ? snapshot : undefined;
  }

  private jobDefinitions(job: CapabilityPrepareContext['job']): AgentDefinition[] {
    const definitions: AgentDefinition[] = [];
    for (const row of job.catalog['agent-templates'] ?? []) definitions.push(row.value);
    const visit = (graph: unknown) => {
      if (!graph || typeof graph !== 'object') return;
      for (const node of (graph as { nodes?: unknown[] }).nodes ?? []) {
        const config = (node as { config?: Record<string, unknown> })?.config;
        if (config?.definition) definitions.push(config.definition as AgentDefinition);
        if (config?.graph) visit(config.graph);
      }
    };
    visit(job.workflow?.graph);
    return definitions;
  }

  private jobHasCapabilityBindings(job: CapabilityPrepareContext['job']) {
    return this.jobDefinitions(job).some((definition) => definition.skills?.length || definition.mcp?.length);
  }

  /** Build the fixed capability snapshot a run keeps for all later instances. */
  private async buildRunSnapshot(
    job: CapabilityPrepareContext['job'],
    workspace: Workspace,
  ): Promise<RunCapabilitySnapshot | undefined> {
    const definitions = this.jobDefinitions(job);
    const skillBindings = new Map<
      string,
      { source: string; id: string; mode: string; required: boolean }
    >();
    const mcpBindings = new Map<string, { serverId: string; tools: Set<string> }>();
    for (const definition of definitions) {
      for (const binding of definition.skills ?? []) {
        if (!binding.source || !binding.id) continue;
        const key = this.snapshotSkillKey(binding.source, binding.id);
        const prior = skillBindings.get(key);
        skillBindings.set(key, {
          source: binding.source,
          id: binding.id,
          mode: prior?.mode ?? binding.mode,
          required: prior?.required === true || binding.required === true,
        });
      }
      for (const binding of definition.mcp ?? []) {
        const entry = mcpBindings.get(binding.serverId) ?? {
          serverId: binding.serverId,
          tools: new Set<string>(),
        };
        for (const tool of binding.tools ?? []) entry.tools.add(tool);
        mcpBindings.set(binding.serverId, entry);
      }
    }
    if (!skillBindings.size && !mcpBindings.size) return undefined;
    const state = this.providerState(job.workspaceId);
    await state.provider.refresh();
    const { SkillRegistry } = await import('@weave/skill');
    const registry = new SkillRegistry([state.provider]);
    const skills: Record<string, RunSkillSnapshot> = {};
    for (const [key, binding] of skillBindings) {
      try {
        const resolution = await registry.resolve({
          source: binding.source as SkillSource,
          id: binding.id,
        });
        if (!resolution.ok) continue;
        const skill = resolution.skill;
        const texts: Record<string, string> = {};
        for (const resource of skill.resources) {
          if (resource.binary) continue;
          try {
            const read = await state.provider.readResource(skill, resource.path);
            if (read && !read.binary) texts[resource.path] = read.text;
          } catch {
            // Unreadable resources stay listed without text.
          }
        }
        skills[key] = {
          source: skill.source,
          id: skill.id,
          skillKey: skill.skillKey,
          mode: binding.mode,
          required: binding.required === true,
          meta: skill.meta,
          digest: skill.digest,
          content: skill.content,
          files: skill.files.map((file) => ({ ...file })),
          resources: skill.resources.map((file) => ({ ...file })),
          texts,
          ...(resolution.catalogRevision !== undefined
            ? { skillRevision: resolution.catalogRevision }
            : {}),
        };
      } catch {
        // Missing skills are reported by prepare when they are actually required.
      }
    }
    const mcp: Record<string, RunMcpSnapshot> = {};
    for (const [serverId, requested] of mcpBindings) {
      const resolved = workspace.mcpBindings?.[serverId];
      const config = resolved ? this.mcp.config(resolved.connectionId) : undefined;
      const fingerprint = config ? targetFingerprint(config) : '';
      const exception = (workspace.readOnlyMcpExceptions ?? []).some(
        (entry) => entry.serverId === serverId && entry.targetDigest === fingerprint,
      );
      const readOnlyAllowed = workspace.write !== false || exception;
      const base = {
        serverId,
        connectionId: resolved?.connectionId ?? '',
        targetDigest: fingerprint,
        ...(config
          ? {
              configVersion: config.version,
              configGeneration: this.mcp.status(resolved!.connectionId)?.configGeneration,
              credentialVersions: this.mcpCredentialVersions(config.transport),
            }
          : {}),
        readOnlyAllowed,
      } satisfies Omit<RunMcpSnapshot, 'tools'>;
      if (
        !resolved ||
        !config ||
        resolved.targetDigest !== fingerprint ||
        !config.enabled ||
        !readOnlyAllowed
      ) {
        mcp[serverId] = { ...base, tools: [] };
        continue;
      }
      try {
        const catalog = await this.mcpCatalogFor(resolved.connectionId, {
          readOnly: false,
          workspaceId: job.workspaceId,
          runId: job.run?.id ?? 'snapshot',
        } as CapabilityPrepareContext);
        const tools: RunMcpToolSnapshot[] = [];
        for (const rawName of requested.tools) {
          const descriptor = catalog.tools.find((tool) => tool.rawName === rawName);
          if (!descriptor) continue;
          const grant = workspace.mcpGrants?.[serverId]?.[rawName] ?? 'deny';
          tools.push({
            rawName,
            description: descriptor.description,
            inputSchema: structuredClone(descriptor.inputSchema),
            digest: descriptor.digest,
            grantBaseline: readOnlyAllowed ? grant : 'deny',
          });
        }
        mcp[serverId] = { ...base, catalogRevision: catalog.revision, tools };
      } catch (error) {
        // Keep a fixed empty entry so later instances cannot fall back to live catalogs or grants.
        const code =
          (error as { code?: string }).code ??
          (error instanceof Error ? error.message.match(/^[A-Z_]{3,}/)?.[0] : undefined) ??
          'MCP_UNAVAILABLE';
        mcp[serverId] = { ...base, error: code, tools: [] };
      }
    }
    let catalogRevision: string | undefined;
    try {
      catalogRevision = (await registry.list()).revision;
    } catch {
      catalogRevision = undefined;
    }
    return { version: 1, ...(catalogRevision !== undefined ? { catalogRevision } : {}), skills, mcp };
  }

  /** Begin resolving the run's fixed capabilities before the first node runs. */
  primeRun(job: CapabilityPrepareContext['job']) {
    if ((job.capabilities?.snapshot as RunCapabilitySnapshot | undefined)?.version === 1) return;
    if (job.capabilities?.snapshot) return;
    if (!this.jobHasCapabilityBindings(job)) return;
    const runId = job.run?.id;
    if (!runId || this.snapshotPromises.has(runId)) return;
    let workspace: Workspace;
    try {
      workspace = this.options.workspace(job.workspaceId);
    } catch {
      return;
    }
    const promise = this.buildRunSnapshot(job, workspace)
      .then((snapshot) => {
        if (snapshot && !job.capabilities?.snapshot) this.setRunSnapshot(job, snapshot);
        return snapshot;
      })
      .catch(() => undefined)
      .finally(() => {
        this.snapshotPromises.delete(runId);
      });
    this.snapshotPromises.set(runId, promise);
  }

  private async ensureRunSnapshot(
    context: CapabilityPrepareContext,
  ): Promise<RunCapabilitySnapshot | undefined> {
    const existing = this.runSnapshot(context);
    if (existing) return existing;
    const runId = context.job.run?.id;
    const pending = runId ? this.snapshotPromises.get(runId) : undefined;
    const snapshot = pending
      ? await pending
      : await this.buildRunSnapshot(context.job, context.workspace);
    if (snapshot && !context.job.capabilities?.snapshot) this.setRunSnapshot(context.job, snapshot);
    return snapshot;
  }

  async preflight(
    definition: AgentDefinition,
    workspaceId: string,
    nodeId: string,
    skillSelections: { nodeId: string; source: string; id: string }[] = [],
  ) {
    if (!definition.skills?.length && !definition.mcp?.length)
      return { ok: true as const, warnings: [] as string[] };
    const workspace = this.options.workspace(workspaceId);
    const catalog = (this.options.catalog?.(workspaceId) ?? { models: [] }) as {
      models?: { id: string; value: { window: number; maxOutput: number; tools?: boolean } }[];
    };
    const job = {
      catalog: { models: catalog.models ?? [] },
      capabilities: skillSelections.length ? { skillSelections } : undefined,
    } as unknown as CapabilityPrepareContext['job'];
    try {
      const prepared = await this.prepare({
        job,
        workspaceId,
        runId: 'preflight',
        slotId: '',
        nodeId,
        workspace,
        definition,
        readOnly: true,
      });
      const state = prepared?.capabilities as
        | {
            skills?: { diagnostics?: { code: string; message: string }[] };
            mcp?: { diagnostics?: { code: string; message: string }[] }[];
          }
        | undefined;
      const warnings = [
        ...(state?.skills?.diagnostics ?? []).map((item) => item.code + ': ' + item.message),
        ...(state?.mcp ?? []).flatMap((entry) =>
          (entry.diagnostics ?? []).map((item) => item.code + ': ' + item.message),
        ),
      ];
      return { ok: true as const, warnings };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.match(/^[A-Z_]{3,}/)?.[0] ?? 'CAPABILITY_UNAVAILABLE';
      return { ok: false as const, code, message, warnings: [] as string[] };
    }
  }

  async prepare(context: CapabilityPrepareContext): Promise<CapabilityPreparation | undefined> {
    const def = context.definition;
    if (!def.skills?.length && !def.mcp?.length) return undefined;
    const model = this.modelInfo(context);
    const workspace = context.workspace;
    if (!context.readOnly) await this.ensureRunSnapshot(context);
    const skills = await this.prepareSkills(context, workspace, model.tools);
    const mcp = await this.prepareMcp(context, workspace, model.tools);
    const capabilities: StoredCapabilities = {
      version: 1,
      baseSystemPrompt: def.systemPrompt,
      ...(skills ? { skills } : {}),
      ...(mcp ? { mcp } : {}),
    };
    const appended: string[] = [];
    if (skills) {
      for (const entry of skills.bound) {
        if (entry.mode === 'always' || entry.selected) {
          const text =
            `<fixed_skill name="${entry.id}" source="${entry.source}" digest="${entry.digest}">\n` +
            entry.content +
            `\n</fixed_skill>`;
          if (text.length > model.chars) throw Error('SKILL_TOO_LARGE ' + entry.id);
          appended.push(text);
        }
      }
      const auto = skills.bound.filter((entry) => entry.mode === 'auto' && !entry.selected);
      if (auto.length) {
        appended.push(
          '可用技能目录（按需用 skill 工具加载正文）：\n' +
            auto
              .map((entry) => '- ' + entry.id + '（' + entry.source + '）：' + entry.meta.description)
              .join('\n'),
        );
      }
    }
    if (mcp) {
      for (const entry of mcp) {
        const onDemand = entry.tools.filter((tool) => tool.loading === 'on-demand');
        if (!onDemand.length) continue;
        appended.push(
          `MCP 服务 ${entry.serverId} 可按需加载：` +
            entry.tools.map((tool) => tool.publicName + '（' + tool.description + '）').join('；'),
        );
      }
    }
    const definition: AgentDefinition =
      appended.length > 0
        ? { ...def, systemPrompt: def.systemPrompt + '\n\n' + appended.join('\n\n') }
        : def;
    return {
      ...(appended.length > 0 ? { definition } : {}),
      capabilities: capabilities as unknown as Record<string, unknown>,
    };
  }

  private state(context: CapabilityContext): StoredCapabilities {
    return (context.agent.capabilities ?? { version: 1 }) as unknown as StoredCapabilities;
  }

  private modelBudgetChars(context: CapabilityContext) {
    const model = context.job.catalog.models.find(
      (item) => item.id === (context.definition.model ?? 'default'),
    )?.value;
    return model
      ? Math.max(2000, Math.floor((model.window - (context.definition.maxOutput ?? model.maxOutput)) * 2))
      : 8000;
  }

  private projectedToolChars(context: CapabilityContext, state: StoredCapabilities, selected?: Set<string>) {
    const definitions: unknown[] = [];
    if (state.skills?.modelTools) {
      if (state.skills.bound.some((entry) => entry.mode === 'auto'))
        definitions.push(skillToolDefinition());
      if (state.skills.loaded.length) definitions.push(readSkillResourceDefinition());
    }
    for (const entry of state.mcp ?? []) {
      const allowed = entry.tools.filter(
        (tool) => this.effectiveMcpPolicy(context, entry, tool) !== 'deny',
      );
      if (!allowed.length) continue;
      if (allowed.some((tool) => tool.loading === 'on-demand'))
        definitions.push({
          name: `mcp__${entry.serverId}__load_tools`,
          description:
            `加载 MCP 服务 ${entry.serverId} 中已授权的工具定义，使它们在下一轮请求可用。当前可选：` +
            entry.tools.map((tool) => tool.publicName + '=' + tool.rawName).join('、'),
          parameters: { type: 'object' },
        });
      for (const tool of allowed)
        if (tool.loaded || tool.loading === 'direct' || selected?.has(tool.publicName))
          definitions.push({
            name: tool.publicName,
            description: tool.description,
            parameters: tool.inputSchema,
          });
    }
    return JSON.stringify(definitions).length;
  }

  private effectiveMcpPolicy(context: CapabilityContext, entry: StoredMcpState, tool: StoredMcpTool): Policy {
    const workspace = context.workspace;
    const binding = workspace.mcpBindings?.[entry.serverId];
    if (!binding || binding.connectionId !== entry.connectionId || binding.targetDigest !== entry.targetDigest)
      return 'deny';
    const config = this.mcp.config(entry.connectionId);
    if (!config?.enabled || targetFingerprint(config) !== entry.targetDigest) return 'deny';
    const exception = (workspace.readOnlyMcpExceptions ?? []).some(
      (item) => item.serverId === entry.serverId && item.targetDigest === entry.targetDigest,
    );
    const readOnlyAllowedNow = workspace.write !== false || exception;
    const readOnlyAllowed =
      entry.readOnlyAllowedBaseline === undefined
        ? readOnlyAllowedNow
        : entry.readOnlyAllowedBaseline && readOnlyAllowedNow;
    if (!readOnlyAllowed) return 'deny';
    const current = workspace.mcpGrants?.[entry.serverId]?.[tool.rawName] ?? 'deny';
    return stricterPolicy(tool.grantBaseline, current);
  }

  private findMcpTool(context: CapabilityContext, name: string) {
    const state = this.state(context);
    for (const entry of state.mcp ?? []) {
      for (const tool of entry.tools)
        if (tool.publicName === name) return { entry, tool };
    }
  }

  tools(context: CapabilityContext): Tool[] {
    const state = this.state(context);
    const tools: Tool[] = [];
    if (state.skills && state.skills.bound.length) {
      const bound: BoundSkill[] = state.skills.bound.map((entry) => ({
        source: entry.source,
        id: entry.id,
        skillKey: entry.skillKey,
        meta: entry.meta,
        digest: entry.digest,
        content: entry.content,
        resources: entry.resources,
        enabled: true,
      }));
      const scope: SkillToolScope = {
        skills: bound,
        allowModelInvocation: (skill) => {
          const entry = state.skills!.bound.find((item) => item.skillKey === skill.skillKey);
          if (!entry) return false;
          if (entry.mode === 'auto' || entry.mode === 'always') return true;
          return state.skills!.loaded.includes(entry.skillKey);
        },
        readResource: (skill, path) => {
          const entry = state.skills!.bound.find((item) => item.skillKey === skill.skillKey);
          const text = entry?.texts[path];
          if (text !== undefined)
            context.log?.('skill.resource.read', {
              instanceId: context.agent.id,
              invocationId: context.invocation.id,
              step: context.invocation.steps,
              source: skill.source,
              id: skill.id,
              path,
              digest: skill.digest,
            });
          return text === undefined ? undefined : { text, bytes: Buffer.byteLength(text), binary: false };
        },
        budget: (request) => {
          const max = this.modelBudgetChars(context);
          return { allowed: request.requestedChars <= max, maxChars: max };
        },
        isLoaded: (key) => state.skills!.loaded.includes(key),
        onLoaded: (skill) => {
          if (!state.skills!.loaded.includes(skill.skillKey)) {
            state.skills!.loaded.push(skill.skillKey);
            context.log?.('skill.loaded', {
              instanceId: context.agent.id,
              invocationId: context.invocation.id,
              step: context.invocation.steps,
              source: skill.source,
              id: skill.id,
              digest: skill.digest,
              skillKey: skill.skillKey,
            });
          }
        },
      };
      const skillTools = createSkillTools(scope).map((tool) =>
        tool.definition.name !== 'skill'
          ? tool
          : {
              ...tool,
              execute: async (input: unknown, callCtx: ToolContext) => {
                const result = await tool.execute(input, callCtx);
                if (result.status === 'error') {
                  const name = (input as { name?: unknown } | undefined)?.name;
                  context.log?.('skill.load.failed', {
                    instanceId: context.agent.id,
                    invocationId: context.invocation.id,
                    step: context.invocation.steps,
                    name: typeof name === 'string' ? name : undefined,
                    code: result.code,
                  });
                }
                return result;
              },
            },
      );
      tools.push(...skillTools);
    }
    for (const entry of state.mcp ?? []) {
      if (!entry.tools.length) continue;
      const onDemand = entry.tools.filter((tool) => tool.loading === 'on-demand');
      if (onDemand.length) {
        const loaderName = `mcp__${entry.serverId}__load_tools`;
        tools.push(
          implement(
            {
              name: loaderName,
              description:
                `加载 MCP 服务 ${entry.serverId} 中已授权的工具定义，使它们在下一轮请求可用。当前可选：` +
                entry.tools.map((tool) => tool.publicName + '=' + tool.rawName).join('、'),
              parameters: schema({
                tools: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, uniqueItems: true },
              }),
            },
            ({ tools: names }: { tools: string[] }) => {
              const selected: StoredMcpTool[] = [];
              for (const name of names) {
                const tool = entry.tools.find(
                  (item) => item.publicName === name || item.rawName === name,
                );
                if (!tool) return fail('MCP_TOOL_NOT_BOUND', { name, serverId: entry.serverId });
                if (this.effectiveMcpPolicy(context, entry, tool) === 'deny')
                  return fail('MCP_FORBIDDEN', { name, serverId: entry.serverId });
                selected.push(tool);
              }
              const projected = this.projectedToolChars(
                context,
                state,
                new Set(selected.map((tool) => tool.publicName)),
              );
              const budget = this.modelBudgetChars(context);
              if (projected > budget) {
                const next = new Set(selected.map((tool) => tool.publicName));
                const after = this.projectedToolChars(context, state, next);
                if (after > budget)
                  return fail('TOOL_BUDGET_EXCEEDED', {
                    neededChars: after,
                    maxChars: budget,
                    tools: [...next],
                  });
              }
              for (const tool of selected) tool.loaded = true;
              context.log?.('mcp.tools.loaded', {
                instanceId: context.agent.id,
                invocationId: context.invocation.id,
                step: context.invocation.steps,
                serverId: entry.serverId,
                connectionId: entry.connectionId,
                tools: selected.map((tool) => tool.publicName),
              });
              return ok({
                serverId: entry.serverId,
                loaded: selected.map((tool) => tool.publicName),
                tools: entry.tools.filter((tool) => tool.loaded).map((tool) => tool.publicName),
              });
            },
            { concurrency: 'exclusive' },
          ),
        );
      }
      for (const tool of entry.tools) {
        tools.push(
          implement(
            {
              name: tool.publicName,
              description: `[MCP ${entry.serverId}] ${tool.description}`,
              parameters: tool.inputSchema,
            },
            async (args: Record<string, unknown>, callCtx: ToolContext) => {
              const current = this.state(context).mcp?.find((item) => item.serverId === entry.serverId);
              const currentTool = current?.tools.find((item) => item.publicName === tool.publicName);
              if (!current || !currentTool) return fail('TOOL_REVOKED', { tool: tool.publicName });
              if (this.effectiveMcpPolicy(context, current, currentTool) === 'deny')
                return fail('TOOL_REVOKED', { tool: tool.publicName });
              if (callCtx.permission && !callCtx.permission()) return fail('POLICY_CHANGED');
              let lease: import('@weave/mcp-manager').McpLease;
              const key = context.runId + ':' + context.agent.id + ':' + current.connectionId;
              try {
                let existing = this.leases.get(key);
                const status = this.mcp.status(current.connectionId);
                if (
                  existing &&
                  (existing.released ||
                    existing.connectionId !== current.connectionId ||
                    (current.configGeneration !== undefined &&
                      status?.configGeneration !== current.configGeneration))
                ) {
                  this.leases.delete(key);
                  void existing.release().catch(() => undefined);
                  existing = undefined;
                }
                if (!existing) {
                  existing = await this.mcp.acquire({
                    connectionId: current.connectionId,
                    purpose: 'business',
                    workspaceId: context.workspaceId,
                    runId: context.runId,
                    instanceId: context.agent.id,
                    expectedCatalogRevision: current.catalogRevision,
                    signal: callCtx.signal,
                  });
                  this.leases.set(key, existing);
                  current.configGeneration = status?.configGeneration;
                } else if (
                  current.catalogRevision !== undefined &&
                  existing.catalog.revision !== current.catalogRevision
                ) {
                  return fail('MCP_CATALOG_CHANGED', { serverId: current.serverId });
                }
                lease = existing;
              } catch (error) {
                const code = (error as { code?: string }).code ?? 'MCP_UNAVAILABLE';
                return fail(code, { serverId: current.serverId, message: error instanceof Error ? error.message : String(error) });
              }
              if (this.effectiveMcpPolicy(context, current, currentTool) === 'deny')
                return fail('TOOL_REVOKED', { tool: tool.publicName });
              if (callCtx.permission && !callCtx.permission()) return fail('POLICY_CHANGED');
              const latestConfig = this.mcp.config(current.connectionId);
              if (latestConfig) {
                const versions = this.mcpCredentialVersions(latestConfig.transport);
                const prior = current.credentialVersions ?? {};
                const changed = Object.keys(versions).some((ref) => versions[ref] !== (prior[ref] ?? 0));
                if (changed) {
                  current.credentialVersions = versions;
                  return fail('TARGET_CHANGED', {
                    serverId: current.serverId,
                    tool: currentTool.publicName,
                    reason: 'CREDENTIALS_CHANGED',
                  });
                }
              }
              const argumentDigest = contentDigest(stableStringify(args ?? {}));
              callCtx.intent({
                kind: 'mcp',
                serverId: current.serverId,
                connectionId: current.connectionId,
                tool: currentTool.rawName,
                publicName: currentTool.publicName,
                toolDigest: currentTool.digest,
                targetDigest: current.targetDigest,
                configVersion: current.configVersion,
                argumentDigest,
                instanceId: context.agent.id,
                invocationId: context.invocation.id,
                callId: callCtx.callId,
                invocationKey: context.invocation.id,
              });
              context.log?.('mcp.call.started', {
                instanceId: context.agent.id,
                invocationId: context.invocation.id,
                step: context.invocation.steps,
                serverId: current.serverId,
                tool: currentTool.rawName,
                publicName: currentTool.publicName,
                argumentDigest,
              });
              let result: McpCallResult;
              try {
                result = await lease.callTool(currentTool.rawName, (args ?? {}) as Record<string, unknown>, {
                  signal: callCtx.signal,
                });
              } catch {
                context.log?.('mcp.call.unknown', {
                  instanceId: context.agent.id,
                  invocationId: context.invocation.id,
                  step: context.invocation.steps,
                  serverId: current.serverId,
                  tool: currentTool.rawName,
                  publicName: currentTool.publicName,
                });
                throw Error('MCP_OUTCOME_UNKNOWN');
              }
              context.log?.(
                result.outcome === 'completed' || result.outcome === 'business_error'
                  ? 'mcp.call.completed'
                  : result.outcome === 'unknown'
                    ? 'mcp.call.unknown'
                    : 'mcp.call.failed',
                {
                  instanceId: context.agent.id,
                  invocationId: context.invocation.id,
                  step: context.invocation.steps,
                  serverId: current.serverId,
                  tool: currentTool.rawName,
                  publicName: currentTool.publicName,
                  outcome: result.outcome,
                  operationId: result.operationId,
                  sent: result.sent,
                },
              );
              if (result.outcome === 'completed')
                return ok(
                  { outcome: result.outcome, operationId: result.operationId, result: result.result },
                  result.result?.modelContent ?? '',
                );
              if (result.outcome === 'business_error')
                return fail(
                  'MCP_TOOL_ERROR',
                  { operationId: result.operationId, code: result.error?.code, message: result.error?.message },
                  result.result?.modelContent ?? result.error?.message ?? 'MCP tool error',
                );
              if (result.outcome === 'unknown')
                // The intent is already persisted. Let the tool executor turn this into a
                // reconciliation wait instead of giving the model a retryable error.
                throw Error(
                  'MCP_OUTCOME_UNKNOWN ' +
                    (result.operationId ?? '') +
                    ' MCP call outcome is unknown; verify the external effect before retrying',
                );
              return fail('MCP_NOT_SENT', {
                operationId: result.operationId,
                code: result.error?.code,
                message: result.error?.message ?? 'MCP call was not sent',
              });
            },
            { concurrency: 'exclusive' },
          ),
        );
      }
    }
    return tools;
  }

  visible(context: CapabilityContext, step?: unknown): string[] {
    const state = this.state(context);
    const names: string[] = [];
    if (state.skills) {
      const disabled = new Set(
        (context.workspace.disabledSkills ?? []).map((entry) => entry.source + '/' + entry.id),
      );
      if (state.skills.modelTools) {
        if (
          state.skills.bound.some(
            (entry) => entry.mode === 'auto' && !disabled.has(entry.source + '/' + entry.id),
          )
        )
          names.push('skill');
        if (
          state.skills.loaded.some((key) => {
            const entry = state.skills!.bound.find((item) => item.skillKey === key);
            return !!entry?.resources.length && !disabled.has(entry.source + '/' + entry.id);
          })
        )
          names.push('read_skill_resource');
      }
    }
    for (const entry of state.mcp ?? []) {
      const allowed = entry.tools.filter(
        (tool) => this.effectiveMcpPolicy(context, entry, tool) !== 'deny',
      );
      if (!allowed.length) continue;
      if (allowed.some((tool) => tool.loading === 'on-demand'))
        names.push(`mcp__${entry.serverId}__load_tools`);
      for (const tool of allowed)
        if (tool.loaded || tool.loading === 'direct') names.push(tool.publicName);
    }
    void step;
    return names;
  }

  policy(context: CapabilityContext, call: Call): Policy | undefined {
    const state = this.state(context);
    const name = call.name;
    if (name === 'skill' || name === 'read_skill_resource') {
      if (!state.skills) return 'deny';
      const args = call.arguments as { name?: unknown } | undefined;
      const entry = state.skills.bound.find((item) => item.id === args?.name);
      if (!entry) return 'deny';
      if (
        (context.workspace.disabledSkills ?? []).some(
          (item) => item.source === entry.source && item.id === entry.id,
        )
      )
        return 'deny';
      return 'allow';
    }
    if (name.startsWith('mcp__')) {
      for (const entry of state.mcp ?? []) {
        const loader = `mcp__${entry.serverId}__load_tools`;
        if (name === loader) return 'allow';
        const tool = entry.tools.find((item) => item.publicName === name);
        if (tool) return this.effectiveMcpPolicy(context, entry, tool);
      }
      return 'deny';
    }
    return undefined;
  }

  release(context: CapabilityContext): void {
    const prefix = context.runId + ':' + context.agent.id + ':';
    for (const [key, lease] of this.leases) {
      if (!key.startsWith(prefix)) continue;
      this.leases.delete(key);
      void lease.release().catch(() => undefined);
    }
  }
}
