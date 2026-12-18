import { contentDigest } from './digest.ts';
import { decodeSkillKey } from './key.ts';
import { sourceTier } from './source.ts';
import type {
  SkillCandidate,
  SkillCatalog,
  SkillConflict,
  SkillDiagnostic,
  SkillListOptions,
  SkillListItem,
  SkillProvider,
  SkillRef,
  SkillResolution,
} from './types.ts';

type Collected = {
  candidates: SkillCandidate[];
  complete: boolean;
  diagnostics: SkillDiagnostic[];
  providerOrder: Map<string, number>;
};

function priorityKey(candidate: SkillCandidate, providerOrder: Map<string, number>): [number, number, string, string] {
  const providerIndex = providerOrder.get(candidate.provider) ?? Number.MAX_SAFE_INTEGER;
  return [sourceTier(candidate.source), candidate.priority ?? providerIndex, candidate.source, candidate.path ?? ''];
}

function compareCandidates(a: SkillCandidate, b: SkillCandidate, providerOrder: Map<string, number>): number {
  const ka = priorityKey(a, providerOrder);
  const kb = priorityKey(b, providerOrder);
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i]! < kb[i]!) return -1;
    if (ka[i]! > kb[i]!) return 1;
  }
  return 0;
}

/** Deterministic revision over every candidate, winner and diagnostic. */
export function skillCatalogRevision(input: {
  candidates: readonly SkillCandidate[];
  items: readonly SkillListItem[];
  conflicts: readonly SkillConflict[];
  diagnostics: readonly SkillDiagnostic[];
  complete: boolean;
}): string {
  const candidates = [...input.candidates]
    .map(candidate => ({
      source: candidate.source,
      id: candidate.id,
      skillKey: candidate.skillKey,
      digest: candidate.digest,
      provider: candidate.provider,
      path: candidate.path ?? null,
      description: candidate.meta.description,
      modelInvocable: candidate.meta.modelInvocable,
      userInvocable: candidate.meta.userInvocable,
    }))
    .sort((a, b) => {
      const left = `${a.source}\0${a.id}\0${a.provider}\0${a.path ?? ''}`;
      const right = `${b.source}\0${b.id}\0${b.provider}\0${b.path ?? ''}`;
      return left < right ? -1 : left > right ? 1 : 0;
    });
  const payload = {
    complete: input.complete,
    candidates,
    winners: input.items.map(item => `${item.candidate.source}\0${item.candidate.id}`).sort(),
    conflicts: input.conflicts.map(conflict => `${conflict.source}\0${conflict.id}`).sort(),
    diagnostics: input.diagnostics
      .map(diagnostic => `${diagnostic.code}\0${diagnostic.source ?? ''}\0${diagnostic.id ?? ''}\0${diagnostic.path ?? ''}\0${diagnostic.message}`)
      .sort(),
  };
  return contentDigest(JSON.stringify(payload));
}

export class SkillRegistry {
  private readonly providerList: SkillProvider[] = [];

  constructor(providers: readonly SkillProvider[] = []) {
    for (const provider of providers) this.add(provider);
  }

  /** Register a provider and return a disposer removing that exact registration. */
  add(provider: SkillProvider): () => void {
    this.providerList.push(provider);
    return () => {
      const index = this.providerList.indexOf(provider);
      if (index >= 0) this.providerList.splice(index, 1);
    };
  }

  /** Alias for `add`, matching the provider registration vocabulary. */
  register(provider: SkillProvider): () => void {
    return this.add(provider);
  }

  providers(): readonly SkillProvider[] {
    return [...this.providerList];
  }

  private async collect(options: SkillListOptions): Promise<Collected> {
    const candidates: SkillCandidate[] = [];
    const diagnostics: SkillDiagnostic[] = [];
    const providerOrder = new Map<string, number>();
    let complete = true;
    const providers = [...this.providerList].sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER));
    for (const [index, provider] of providers.entries()) {
      providerOrder.set(provider.name, index);
      try {
        const observation = await provider.list(options);
        candidates.push(...observation.candidates);
        diagnostics.push(...observation.diagnostics);
        if (!observation.complete) complete = false;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        complete = false;
        diagnostics.push({
          code: 'SKILL_PROVIDER_FAILED',
          message: `skill provider "${provider.name}" failed: ${error instanceof Error ? error.message : String(error)}`,
          source: provider.source,
          retryable: true,
        });
      }
    }
    return { candidates, complete, diagnostics, providerOrder };
  }

  /** Merge provider catalogs, choose a default candidate per id and retain other sources as alternatives. */
  async list(options: SkillListOptions = {}): Promise<SkillCatalog> {
    const collected = await this.collect(options);
    const diagnostics = [...collected.diagnostics];
    const groups = new Map<string, SkillCandidate[]>();
    for (const candidate of collected.candidates) {
      const group = groups.get(candidate.id);
      if (group === undefined) groups.set(candidate.id, [candidate]);
      else group.push(candidate);
    }

    const items: SkillListItem[] = [];
    const conflicts: SkillConflict[] = [];
    for (const [id, group] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const bySource = new Map<string, SkillCandidate[]>();
      for (const candidate of group) {
        const sourceGroup = bySource.get(candidate.source);
        if (sourceGroup === undefined) bySource.set(candidate.source, [candidate]);
        else sourceGroup.push(candidate);
      }
      const conflictedSources = new Set<string>();
      for (const [source, sourceGroup] of bySource) {
        if (sourceGroup.length <= 1) continue;
        conflictedSources.add(source);
        const sortedGroup = [...sourceGroup].sort((a, b) => compareCandidates(a, b, collected.providerOrder));
        const conflictDiagnostic: SkillDiagnostic = {
          code: 'SKILL_DUPLICATE',
          message: `conflicting definitions for skill "${id}" in source "${source}": ${sortedGroup.map(item => item.path ?? item.skillKey).join(', ')}`,
          source,
          id,
          references: sortedGroup.map(item => ({ source: item.source, id: item.id, ...(item.path === undefined ? {} : { path: item.path }) })),
        };
        diagnostics.push(conflictDiagnostic);
        conflicts.push({ id, source: source as SkillCandidate['source'], candidates: sortedGroup, diagnostics: [conflictDiagnostic] });
      }
      const valid = group
        .filter(candidate => !conflictedSources.has(candidate.source))
        .sort((a, b) => compareCandidates(a, b, collected.providerOrder));
      if (valid.length === 0) continue;
      const winner = valid[0]!;
      const alternatives = [...valid.slice(1), ...group.filter(candidate => conflictedSources.has(candidate.source))]
        .sort((a, b) => compareCandidates(a, b, collected.providerOrder));
      items.push({ candidate: winner, alternatives });
    }

    const revision = skillCatalogRevision({
      candidates: collected.candidates,
      items,
      conflicts,
      diagnostics,
      complete: collected.complete,
    });
    return {
      items,
      candidates: collected.candidates,
      conflicts,
      complete: collected.complete,
      diagnostics,
      revision,
    };
  }

  /**
   * Resolve one skill. A string ref picks the default candidate by name; an
   * explicit source never falls back to another source when it is missing.
   */
  async resolve(ref: string | SkillRef, options: SkillListOptions = {}): Promise<SkillResolution> {
    const explicitSource = typeof ref === 'string' ? undefined : ref.source;
    const id = typeof ref === 'string' ? ref : ref.id;
    if (typeof ref === 'string') {
      const decoded = decodeSkillKey(ref);
      if (decoded !== undefined) return this.resolve({ source: decoded.source as SkillCandidate['source'], id: decoded.id }, options);
    } else if (ref.source === undefined) {
      const decoded = decodeSkillKey(id);
      if (decoded !== undefined) return this.resolve({ source: decoded.source as SkillCandidate['source'], id: decoded.id }, options);
    }
    const catalog = await this.list(options);
    if (explicitSource !== undefined) {
      const sourceExists = this.providerList.some(provider => provider.source === explicitSource || provider.sources?.includes(explicitSource) === true);
      const candidates = catalog.candidates.filter(candidate => candidate.source === explicitSource && candidate.id === id);
      if (candidates.length === 0) {
        const diagnostic: SkillDiagnostic = sourceExists
          ? { code: 'SKILL_NOT_FOUND', message: `skill "${id}" is not present in fixed source "${explicitSource}"`, source: explicitSource, id }
          : { code: 'SKILL_SOURCE_MISSING', message: `skill source "${explicitSource}" is not available; a fixed source never falls back`, source: explicitSource, id };
        return { ok: false, diagnostics: [diagnostic], catalogRevision: catalog.revision };
      }
      if (candidates.length > 1) {
        return {
          ok: false,
          diagnostics: [{
            code: 'SKILL_DUPLICATE',
            message: `skill "${id}" is duplicated in source "${explicitSource}"`,
            source: explicitSource,
            id,
            references: candidates.map(candidate => ({ source: candidate.source, id: candidate.id, ...(candidate.path === undefined ? {} : { path: candidate.path }) })),
          }],
          catalogRevision: catalog.revision,
        };
      }
      const candidate = candidates[0]!;
      return this.load(candidate, [], catalog.revision, options);
    }
    const item = catalog.items.find(entry => entry.candidate.id === id);
    if (item === undefined) {
      const conflict = catalog.conflicts.find(entry => entry.id === id);
      if (conflict !== undefined) {
        return {
          ok: false,
          diagnostics: [{
            code: 'SKILL_DUPLICATE',
            message: `skill "${id}" has conflicting default definitions`,
            source: conflict.source,
            id,
            references: conflict.candidates.map(candidate => ({ source: candidate.source, id: candidate.id, ...(candidate.path === undefined ? {} : { path: candidate.path }) })),
          }],
          catalogRevision: catalog.revision,
        };
      }
      return {
        ok: false,
        diagnostics: [{ code: 'SKILL_NOT_FOUND', message: `skill "${id}" is not available`, id }],
        catalogRevision: catalog.revision,
      };
    }
    return this.load(item.candidate, item.alternatives, catalog.revision, options);
  }

  private async load(
    candidate: SkillCandidate,
    alternatives: readonly SkillCandidate[],
    catalogRevision: string,
    options: SkillListOptions,
  ): Promise<SkillResolution> {
    const provider = this.providerList.find(entry => entry.name === candidate.provider && entry.source === candidate.source)
      ?? this.providerList.find(entry => entry.name === candidate.provider);
    if (provider === undefined) {
      return {
        ok: false,
        diagnostics: [{ code: 'SKILL_SOURCE_MISSING', message: `provider "${candidate.provider}" for skill "${candidate.id}" is no longer registered`, source: candidate.source, id: candidate.id }],
        catalogRevision,
      };
    }
    try {
      const skill = await provider.resolve(candidate, options);
      if (skill === undefined) {
        return {
          ok: false,
          diagnostics: [{ code: 'SKILL_NOT_FOUND', message: `skill "${candidate.id}" is no longer available from source "${candidate.source}"`, source: candidate.source, id: candidate.id }],
          catalogRevision,
        };
      }
      if (skill.source !== candidate.source || skill.id !== candidate.id) {
        return {
          ok: false,
          diagnostics: [{ code: 'SKILL_STALE', message: `provider returned a different skill identity for "${candidate.source}/${candidate.id}"`, source: candidate.source, id: candidate.id }],
          catalogRevision,
        };
      }
      return { ok: true, skill, candidate, alternatives, catalogRevision };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return {
        ok: false,
        diagnostics: [{
          code: 'SKILL_READ_FAILED',
          message: `failed to read skill "${candidate.id}" from source "${candidate.source}": ${error instanceof Error ? error.message : String(error)}`,
          source: candidate.source,
          id: candidate.id,
          retryable: true,
        }],
        catalogRevision,
      };
    }
  }
}
