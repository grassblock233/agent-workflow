import type { SkillSource } from './types.ts';

/**
 * Stable, opaque, URL-safe skill key for a (source, id) pair. It only encodes
 * addressing data; authorization must still re-check project ownership and source.
 */
export function skillKey(source: SkillSource | string, id: string): string {
  return `s-${Buffer.from(`${source}\0${id}`, 'utf8').toString('base64url')}`;
}

export function decodeSkillKey(key: string): { source: string; id: string } | undefined {
  if (!key.startsWith('s-')) return undefined;
  try {
    const decoded = Buffer.from(key.slice(2), 'base64url').toString('utf8');
    const separator = decoded.indexOf('\0');
    if (separator <= 0 || separator === decoded.length - 1) return undefined;
    return { source: decoded.slice(0, separator), id: decoded.slice(separator + 1) };
  } catch {
    return undefined;
  }
}
