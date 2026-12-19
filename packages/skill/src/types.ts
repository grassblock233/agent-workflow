/** Shared skill types. This package is independent of Node's filesystem. */

export type BuiltinSkillSource = 'project' | 'project-agents' | 'local' | 'user-agents' | 'builtin';
export type CustomSkillSource = `custom:${string}`;
export type SkillSource = BuiltinSkillSource | CustomSkillSource;

/** Source tiers from highest to lowest priority. Custom sources share one tier and keep local root order. */
export const SKILL_SOURCE_ORDER = [
  'project',
  'project-agents',
  'custom:*',
  'local',
  'user-agents',
  'builtin',
] as const;

export type SkillDiagnostic = {
  code: string;
  message: string;
  field?: string;
  source?: string;
  id?: string;
  skillKey?: string;
  path?: string;
  references?: readonly { source: string; id: string; path?: string }[];
  retryable?: boolean;
};

export type SkillMeta = {
  name: string;
  description: string;
  whenToUse?: string;
  /** Raw `disable-model-invocation` flag, default false. */
  disableModelInvocation: boolean;
  /** Raw `user-invocable` flag, default true. */
  userInvocable: boolean;
  /** Derived convenience flag: `!disableModelInvocation`. */
  modelInvocable: boolean;
  /** Unknown frontmatter fields, preserved verbatim. `allowed-tools` stays here and never grants authorization. */
  metadata: Readonly<Record<string, unknown>>;
};

export type SkillFileInfo = {
  /** UTF-8, `/`-separated path relative to the skill bundle. */
  path: string;
  bytes: number;
  digest: string;
  /** Binary attachments are carried by the bundle but cannot be read as text resources. */
  binary?: boolean;
};

export type SkillCandidate = {
  source: SkillSource;
  id: string;
  skillKey: string;
  provider: string;
  meta: SkillMeta;
  /** Deterministic digest of the complete bundle (SKILL.md and attachments). */
  digest: string;
  /** Complete file manifest, sorted by relative path. */
  files: readonly SkillFileInfo[];
  /** Readable relative resources excluding `SKILL.md`. Flat-file skills have none. */
  resources: readonly SkillFileInfo[];
  /** Display path of the instruction file when the provider is file based. */
  path?: string;
  /** Opaque provider-owned locator; never sent to the model. */
  locator?: unknown;
  /** Optional provider-assigned priority within a source tier; lower wins. */
  priority?: number;
};

export type SkillDefinition = SkillCandidate & {
  /** Markdown instruction body after frontmatter removal. */
  content: string;
};

export type SkillProviderObservation = {
  candidates: readonly SkillCandidate[];
  complete: boolean;
  diagnostics: readonly SkillDiagnostic[];
};

export type SkillListOptions = { signal?: AbortSignal };

/** A provider owns one root family or virtual source. */
export interface SkillProvider {
  readonly name: string;
  /** Present for single-source providers. Multi-source providers also list `sources`. */
  readonly source?: SkillSource;
  readonly sources?: readonly SkillSource[];
  /** Local root order for `custom:*` sources; lower values win within the custom tier. */
  readonly order?: number;
  list(options?: SkillListOptions): Promise<SkillProviderObservation>;
  resolve(candidate: SkillCandidate, options?: SkillListOptions): Promise<SkillDefinition | undefined>;
}

export type SkillRef = { source?: SkillSource; id: string };

export type SkillListItem = {
  candidate: SkillCandidate;
  /** Same-id candidates from other sources, highest priority first. */
  alternatives: readonly SkillCandidate[];
};

export type SkillConflict = {
  id: string;
  source: SkillSource;
  candidates: readonly SkillCandidate[];
  diagnostics: readonly SkillDiagnostic[];
};

export type SkillCatalog = {
  items: readonly SkillListItem[];
  /** Every collected candidate, including overridden and conflicting ones. */
  candidates: readonly SkillCandidate[];
  conflicts: readonly SkillConflict[];
  complete: boolean;
  diagnostics: readonly SkillDiagnostic[];
  /** Deterministic version of the whole catalog, including candidates and diagnostics. */
  revision: string;
};

export type SkillResolution =
  | {
      ok: true;
      skill: SkillDefinition;
      candidate: SkillCandidate;
      alternatives: readonly SkillCandidate[];
      catalogRevision: string;
    }
  | {
      ok: false;
      diagnostics: readonly SkillDiagnostic[];
      catalogRevision: string;
    };
