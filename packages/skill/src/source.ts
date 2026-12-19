import type { SkillSource } from './types.ts';

const BUILTIN_SOURCES = new Set(['project', 'project-agents', 'local', 'user-agents', 'builtin']);
const CUSTOM_SOURCE = /^custom:[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export function isBuiltinSource(source: string): boolean {
  return BUILTIN_SOURCES.has(source);
}

export function isCustomSource(source: string): source is `custom:${string}` {
  return CUSTOM_SOURCE.test(source);
}

export function isValidSkillSource(source: string): source is SkillSource {
  return isBuiltinSource(source) || isCustomSource(source);
}

/** Tier index used for default-candidate selection. Custom sources share tier 2. */
export function sourceTier(source: string): number {
  if (source === 'project') return 0;
  if (source === 'project-agents') return 1;
  if (isCustomSource(source)) return 2;
  if (source === 'local') return 3;
  if (source === 'user-agents') return 4;
  if (source === 'builtin') return 5;
  return 6;
}

/** Whether a source is managed and writable by Weave. Shared roots stay read-only. */
export function isWritableSource(source: string): boolean {
  return source === 'project' || source === 'local';
}
