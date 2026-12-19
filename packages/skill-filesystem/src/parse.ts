import { parseDocument, isMap, isScalar, isSeq, type Document, type Node } from 'yaml';
import { parseSkillMeta, type SkillDiagnostic, type SkillMeta } from '@weave/skill';

export type SkillParseContext = { source?: string; id?: string; path?: string };

export type ParsedSkill = {
  meta?: SkillMeta;
  /** Markdown body after the closing frontmatter delimiter. */
  body: string;
  diagnostics: SkillDiagnostic[];
  valid: boolean;
  metadata?: Record<string, unknown>;
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const STANDARD_TAGS = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:seq',
]);

function walk(node: unknown, visit: (node: Node) => void): void {
  if (node === null || typeof node !== 'object') return;
  if (isScalar(node) || isMap(node) || isSeq(node)) visit(node);
  if (isMap(node)) {
    for (const pair of node.items) {
      walk(pair.key, visit);
      walk(pair.value, visit);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) walk(item, visit);
  } else if (isScalar(node)) {
    // Scalars have no children.
  }
}

function collectTags(document: Document.Parsed): string[] {
  const tags: string[] = [];
  if (document.contents !== null) {
    walk(document.contents, (node) => {
      if (typeof node.tag === 'string' && node.tag !== '' && !STANDARD_TAGS.has(node.tag)) tags.push(node.tag);
    });
  }
  return tags;
}

function hasCycleOrExcessDepth(value: unknown, depth = 0, seen = new WeakSet<object>(), budget = { nodes: 0 }): 'cycle' | 'depth' | 'nodes' | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  if (seen.has(value)) return 'cycle';
  if (depth > 64) return 'depth';
  budget.nodes += 1;
  if (budget.nodes > 10000) return 'nodes';
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const issue = hasCycleOrExcessDepth(item, depth + 1, seen, budget);
      if (issue !== undefined) return issue;
    }
  } else {
    for (const item of Object.values(value as Record<string, unknown>)) {
      const issue = hasCycleOrExcessDepth(item, depth + 1, seen, budget);
      if (issue !== undefined) return issue;
    }
  }
  seen.delete(value);
  return undefined;
}

const MAX_ALIAS_COUNT = 32;

/** Parse a UTF-8 SKILL.md document with restricted YAML frontmatter. */
export function parseSkill(content: string, context: SkillParseContext = {}): ParsedSkill {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const where = (field?: string): Pick<SkillDiagnostic, 'field' | 'source' | 'id' | 'path'> => ({
    ...(field === undefined ? {} : { field }),
    ...(context.source === undefined ? {} : { source: context.source }),
    ...(context.id === undefined ? {} : { id: context.id }),
    ...(context.path === undefined ? {} : { path: context.path }),
  });
  const match = FRONTMATTER.exec(text);
  if (match === null) {
    return {
      body: text,
      diagnostics: [{ code: 'SKILL_MISSING_FRONTMATTER', message: 'skill file must start with a YAML frontmatter block delimited by ---', ...where('frontmatter') }],
      valid: false,
    };
  }
  const yamlText = match[1]!;
  const body = text.slice(match[0].length).replace(/^\r?\n/, '');
  const diagnostics: SkillDiagnostic[] = [];
  let document: Document.Parsed;
  try {
    document = parseDocument(yamlText, {
      schema: 'core',
      uniqueKeys: true,
      customTags: [],
      prettyErrors: true,
    });
  } catch (error) {
    return {
      body,
      diagnostics: [{ code: 'SKILL_YAML_INVALID', message: `invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`, ...where('frontmatter') }],
      valid: false,
    };
  }
  for (const error of document.errors) {
    diagnostics.push({
      code: error.code === 'DUPLICATE_KEY' ? 'SKILL_YAML_DUPLICATE_KEY' : 'SKILL_YAML_INVALID',
      message: `invalid YAML frontmatter: ${error.message}`,
      ...where('frontmatter'),
    });
  }
  for (const warning of document.warnings) {
    diagnostics.push({ code: 'SKILL_YAML_INVALID', message: `invalid YAML frontmatter: ${warning.message}`, ...where('frontmatter') });
  }
  const unknownTags = collectTags(document);
  for (const tag of unknownTags) {
    diagnostics.push({ code: 'SKILL_YAML_CUSTOM_TAG', message: `custom YAML tag "${tag}" is not allowed`, ...where('frontmatter') });
  }
  if (diagnostics.length > 0) return { body, diagnostics, valid: false };

  let fields: unknown;
  try {
    fields = document.toJS({ maxAliasCount: MAX_ALIAS_COUNT, mapAsMap: false });
  } catch (error) {
    return {
      body,
      diagnostics: [{ code: 'SKILL_YAML_ALIAS_LIMIT', message: `YAML alias expansion was rejected: ${error instanceof Error ? error.message : String(error)}`, ...where('frontmatter') }],
      valid: false,
    };
  }
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    return {
      body,
      diagnostics: [{ code: 'SKILL_YAML_INVALID', message: 'frontmatter must be a YAML mapping', ...where('frontmatter') }],
      valid: false,
    };
  }
  const cycle = hasCycleOrExcessDepth(fields);
  if (cycle !== undefined) {
    return {
      body,
      diagnostics: [{
        code: 'SKILL_YAML_ALIAS_LIMIT',
        message: cycle === 'cycle' ? 'YAML aliases must not form cycles' : `YAML value graph is too complex (${cycle})`,
        ...where('frontmatter'),
      }],
      valid: false,
    };
  }
  const parsed = parseSkillMeta(fields as Record<string, unknown>, context);
  diagnostics.push(...parsed.diagnostics);
  if (parsed.meta !== undefined && context.id !== undefined && parsed.meta.name !== context.id) {
    diagnostics.push({
      code: 'SKILL_NAME_MISMATCH',
      message: `skill name "${parsed.meta.name}" must match its entry name "${context.id}"`,
      ...where('name'),
    });
  }
  return {
    meta: diagnostics.length === 0 ? parsed.meta : undefined,
    body,
    diagnostics,
    valid: diagnostics.length === 0 && parsed.meta !== undefined,
    ...(parsed.metadata === undefined ? {} : { metadata: parsed.metadata }),
  };
}

/** Read raw frontmatter fields from a valid document, ignoring body. Returns undefined when unparseable. */
export function readFrontmatterFields(content: string): Record<string, unknown> | undefined {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const match = FRONTMATTER.exec(text);
  if (match === null) return undefined;
  const document = parseDocument(match[1]!, { schema: 'core', uniqueKeys: true, customTags: [] });
  if (document.errors.length > 0) return undefined;
  try {
    const value = document.toJS({ maxAliasCount: MAX_ALIAS_COUNT, mapAsMap: false });
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
