import type { SkillDiagnostic, SkillMeta } from './types.ts';

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_LENGTH = 64;

export function isSkillName(name: string): boolean {
  return name.length >= 1 && name.length <= MAX_SKILL_NAME_LENGTH && SKILL_NAME_PATTERN.test(name);
}

const TRUE_FLAGS = new Set(['true', 'yes', 'on', '1']);
const FALSE_FLAGS = new Set(['false', 'no', 'off', '0']);

/**
 * Parse a frontmatter boolean flag. Accepts booleans, numbers 1/0 and the
 * case-insensitive strings true/false, yes/no, on/off, 1/0. Returns undefined
 * for anything else so callers report a diagnostic instead of downgrading.
 */
export function parseSkillFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (TRUE_FLAGS.has(text)) return true;
  if (FALSE_FLAGS.has(text)) return false;
  return undefined;
}

const KNOWN_KEYS = new Set([
  'name',
  'description',
  'whenToUse',
  'disable-model-invocation',
  'user-invocable',
]);

export type SkillMetaContext = { source?: string; id?: string; path?: string };
export type SkillMetaParseResult = {
  meta?: SkillMeta;
  diagnostics: SkillDiagnostic[];
  /** Validated raw fields are absent from `metadata`; unknown fields are preserved verbatim. */
  metadata?: Record<string, unknown>;
};

/** Parse normalized frontmatter fields into a SkillMeta. Any error diagnostic means no usable meta. */
export function parseSkillMeta(fields: Record<string, unknown>, context: SkillMetaContext = {}): SkillMetaParseResult {
  const diagnostics: SkillDiagnostic[] = [];
  const where = (field: string) => ({ field, ...(context.source === undefined ? {} : { source: context.source }), ...(context.id === undefined ? {} : { id: context.id }), ...(context.path === undefined ? {} : { path: context.path }) });

  const rawName = fields.name;
  let name: string | undefined;
  if (typeof rawName !== 'string' || rawName.trim() === '') {
    diagnostics.push({ code: 'SKILL_MISSING_FIELD', message: 'skill name is required and must be a non-empty string', ...where('name') });
  } else {
    name = rawName.trim();
    if (!isSkillName(name)) {
      diagnostics.push({ code: 'SKILL_INVALID_NAME', message: 'skill name must be 1-64 lowercase letters, digits or single hyphens, without leading, trailing or consecutive hyphens', ...where('name') });
    }
  }

  const rawDescription = fields.description;
  let description: string | undefined;
  if (typeof rawDescription !== 'string' || rawDescription.trim() === '') {
    diagnostics.push({ code: 'SKILL_MISSING_FIELD', message: 'skill description is required and must be a non-empty string', ...where('description') });
  } else {
    description = rawDescription.trim();
  }

  let whenToUse: string | undefined;
  if (fields.whenToUse !== undefined) {
    if (typeof fields.whenToUse !== 'string') {
      diagnostics.push({ code: 'SKILL_INVALID_META', message: 'whenToUse must be a string', ...where('whenToUse') });
    } else if (fields.whenToUse.trim() !== '') {
      whenToUse = fields.whenToUse.trim();
    }
  }

  const rawDisable = fields['disable-model-invocation'];
  let disableModelInvocation = false;
  if (rawDisable !== undefined) {
    const parsed = parseSkillFlag(rawDisable);
    if (parsed === undefined) {
      diagnostics.push({ code: 'SKILL_INVALID_BOOLEAN', message: 'disable-model-invocation must be a boolean or one of true/false, yes/no, on/off, 1/0', ...where('disable-model-invocation') });
    } else {
      disableModelInvocation = parsed;
    }
  }

  const rawUser = fields['user-invocable'];
  let userInvocable = true;
  if (rawUser !== undefined) {
    const parsed = parseSkillFlag(rawUser);
    if (parsed === undefined) {
      diagnostics.push({ code: 'SKILL_INVALID_BOOLEAN', message: 'user-invocable must be a boolean or one of true/false, yes/no, on/off, 1/0', ...where('user-invocable') });
    } else {
      userInvocable = parsed;
    }
  }

  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!KNOWN_KEYS.has(key)) metadata[key] = value;
  }

  if (diagnostics.length > 0 || name === undefined || description === undefined) {
    return { diagnostics, metadata };
  }
  return {
    meta: {
      name,
      description,
      ...(whenToUse === undefined ? {} : { whenToUse }),
      disableModelInvocation,
      userInvocable,
      modelInvocable: !disableModelInvocation,
      metadata,
    },
    diagnostics,
    metadata,
  };
}
