import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { contentDigest, isPlainObject, sha256Hex, stableStringify } from './stable.ts';
import { McpError, type McpDiagnostic } from './errors.ts';

export const MAX_PUBLIC_TOOL_NAME_LENGTH = 64;
export const MAX_TOOL_DESCRIPTION_LENGTH = 2048;
export const MAX_SCHEMA_BYTES = 64 * 1024;
export const MAX_SCHEMA_DEPTH = 32;
export const MAX_SCHEMA_NODES = 2048;
export const RESERVED_RAW_TOOL_NAMES = new Set(['load_tools']);
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SERVER_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const VALID_NAME_CHARS = /^[A-Za-z0-9_-]+$/;

export type RawMcpTool = {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
};

export type McpToolDescriptor = {
  rawName: string;
  publicName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  digest: string;
  annotations?: Record<string, unknown>;
};

export type ToolConversionResult =
  | { ok: true; tool: McpToolDescriptor; diagnostics: [] }
  | { ok: false; diagnostics: McpDiagnostic[] };

const ALLOWED_SCHEMA_KEYWORDS = new Set([
  '$schema', '$id', '$comment', '$defs', 'definitions', '$ref',
  'title', 'description', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly',
  'type', 'enum', 'const',
  'properties', 'required', 'additionalProperties', 'patternProperties', 'propertyNames',
  'minProperties', 'maxProperties', 'dependentRequired', 'dependentSchemas',
  'items', 'prefixItems', 'minItems', 'maxItems', 'uniqueItems', 'contains', 'minContains', 'maxContains',
  'minLength', 'maxLength', 'pattern', 'format', 'contentEncoding', 'contentMediaType',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
  'nullable',
]);
const SCHEMA_SINGLE_KEYS = new Set(['additionalProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else', 'items']);
const SCHEMA_ARRAY_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas']);
const JSON_TYPES = new Set(['array', 'boolean', 'integer', 'null', 'number', 'object', 'string']);

function pointerResolve(root: unknown, ref: string): unknown {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  const segments = ref.slice(2).split('/').map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'));
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isPlainObject(current)) {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function refChainCycle(root: unknown, startRef: string): boolean {
  const seen = new Set<string>();
  let ref: string | undefined = startRef;
  while (ref !== undefined) {
    if (seen.has(ref)) return true;
    seen.add(ref);
    const target = pointerResolve(root, ref);
    if (!isPlainObject(target)) return false;
    ref = typeof target.$ref === 'string' ? target.$ref : undefined;
  }
  return false;
}

/** Validate a tool input schema structurally and compile it locally with AJV. */
export function validateToolInputSchema(schema: unknown, options: { maxBytes?: number } = {}): McpDiagnostic[] {
  const maxBytes = options.maxBytes ?? MAX_SCHEMA_BYTES;
  const diagnostics: McpDiagnostic[] = [];
  if (!isPlainObject(schema)) {
    return [{ code: 'MCP_SCHEMA_INVALID', message: 'tool inputSchema must be a JSON object', path: 'inputSchema' }];
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(schema);
  } catch (error) {
    return [{ code: 'MCP_SCHEMA_INVALID', message: `tool inputSchema is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, path: 'inputSchema' }];
  }
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    return [{ code: 'MCP_SCHEMA_TOO_LARGE', message: `tool inputSchema is ${Buffer.byteLength(encoded, 'utf8')} bytes; the limit is ${maxBytes}`, path: 'inputSchema' }];
  }
  if (schema.type !== 'object') {
    diagnostics.push({ code: 'MCP_SCHEMA_NOT_OBJECT', message: 'tool inputSchema must declare type "object"', path: 'inputSchema.type' });
  }
  let nodes = 0;
  const walk = (node: unknown, path: string, depth: number): void => {
    if (diagnostics.length > 0) return;
    if (!isPlainObject(node)) {
      diagnostics.push({ code: 'MCP_SCHEMA_INVALID', message: 'schema node must be an object', path });
      return;
    }
    nodes += 1;
    if (nodes > MAX_SCHEMA_NODES) {
      diagnostics.push({ code: 'MCP_SCHEMA_TOO_COMPLEX', message: `schema exceeds the ${MAX_SCHEMA_NODES}-node limit`, path });
      return;
    }
    if (depth > MAX_SCHEMA_DEPTH) {
      diagnostics.push({ code: 'MCP_SCHEMA_TOO_DEEP', message: `schema nesting exceeds ${MAX_SCHEMA_DEPTH} levels`, path });
      return;
    }
    for (const key of Object.keys(node)) {
      if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
        diagnostics.push({ code: 'MCP_SCHEMA_UNSUPPORTED_KEYWORD', message: `schema keyword "${key}" is not supported by the safe compiler`, path: `${path}.${key}` });
        return;
      }
    }
    if (typeof node.$ref === 'string') {
      if (!node.$ref.startsWith('#')) {
        diagnostics.push({ code: 'MCP_SCHEMA_EXTERNAL_REF', message: `external schema reference "${node.$ref}" is not allowed`, path: `${path}.$ref` });
        return;
      }
      if (pointerResolve(schema, node.$ref) === undefined) {
        diagnostics.push({ code: 'MCP_SCHEMA_REF_UNRESOLVED', message: `schema reference "${node.$ref}" cannot be resolved locally`, path: `${path}.$ref` });
        return;
      }
      if (refChainCycle(schema, node.$ref)) {
        diagnostics.push({ code: 'MCP_SCHEMA_REF_CYCLE', message: `schema reference "${node.$ref}" forms an unresolvable reference cycle`, path: `${path}.$ref` });
        return;
      }
    } else if (node.$ref !== undefined) {
      diagnostics.push({ code: 'MCP_SCHEMA_INVALID', message: '$ref must be a string', path: `${path}.$ref` });
      return;
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (types.length === 0 || types.some(type => typeof type !== 'string' || !JSON_TYPES.has(type))) {
        diagnostics.push({ code: 'MCP_SCHEMA_INVALID', message: 'schema type must be a JSON type name or a non-empty array of them', path: `${path}.type` });
        return;
      }
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.some(item => typeof item !== 'string')) {
        diagnostics.push({ code: 'MCP_SCHEMA_INVALID', message: 'required must be an array of property names', path: `${path}.required` });
        return;
      }
    }
    for (const key of SCHEMA_SINGLE_KEYS) {
      const value = node[key];
      if (value === undefined) continue;
      if (key === 'additionalProperties' && typeof value === 'boolean') continue;
      walk(value, `${path}.${key}`, depth + 1);
      if (diagnostics.length > 0) return;
    }
    for (const key of SCHEMA_ARRAY_KEYS) {
      const value = node[key];
      if (value === undefined) continue;
      if (!Array.isArray(value)) {
        diagnostics.push({ code: 'MCP_SCHEMA_INVALID', message: `${key} must be an array of schemas`, path: `${path}.${key}` });
        return;
      }
      value.forEach((item, index) => walk(item, `${path}.${key}[${index}]`, depth + 1));
      if (diagnostics.length > 0) return;
    }
    for (const key of SCHEMA_MAP_KEYS) {
      const value = node[key];
      if (value === undefined) continue;
      if (!isPlainObject(value)) {
        diagnostics.push({ code: 'MCP_SCHEMA_INVALID', message: `${key} must be an object of schemas`, path: `${path}.${key}` });
        return;
      }
      for (const [name, child] of Object.entries(value)) walk(child, `${path}.${key}.${name}`, depth + 1);
      if (diagnostics.length > 0) return;
    }
  };
  walk(schema, 'inputSchema', 0);
  if (diagnostics.length > 0) return diagnostics;
  try {
    const validator = new AjvJsonSchemaValidator();
    validator.getValidator(schema as never);
  } catch (error) {
    diagnostics.push({
      code: 'MCP_SCHEMA_INVALID',
      message: `tool inputSchema cannot be compiled locally: ${error instanceof Error ? error.message : String(error)}`,
      path: 'inputSchema',
    });
  }
  return diagnostics;
}

/** Derive the deterministic model-facing tool name for one server/tool identity. */
export function publicToolName(serverId: string, rawName: string): string {
  if (!SERVER_ID_PATTERN.test(serverId)) throw new McpError('MCP_INVALID_CONFIG', `invalid MCP server id "${serverId}"`);
  if (rawName === '') throw new McpError('MCP_INVALID_ARGUMENTS', 'MCP tool name must not be empty');
  const joined = `mcp__${serverId}__${rawName}`;
  const clean = VALID_NAME_CHARS.test(rawName) && !RESERVED_RAW_TOOL_NAMES.has(rawName);
  if (clean && joined.length <= MAX_PUBLIC_TOOL_NAME_LENGTH && TOOL_NAME_PATTERN.test(joined)) return joined;
  const hash = sha256Hex(`${serverId}\0${rawName}`).slice(0, 12);
  const safeRaw = rawName.replace(/[^A-Za-z0-9_-]/g, '_');
  const baseRaw = RESERVED_RAW_TOOL_NAMES.has(rawName) ? `tool_${safeRaw}` : safeRaw === '' ? 'tool' : safeRaw;
  const prefix = `mcp__${serverId}__${baseRaw}`;
  const usable = prefix.slice(0, MAX_PUBLIC_TOOL_NAME_LENGTH - 1 - hash.length);
  const result = `${usable}_${hash}`;
  if (!TOOL_NAME_PATTERN.test(result)) throw new McpError('MCP_INVALID_CONFIG', 'normalized MCP tool name is invalid');
  return result;
}

/** Alias for {@link publicToolName}. */
export const normalizeToolName = publicToolName;

function truncateDescription(description: string, maxLength = MAX_TOOL_DESCRIPTION_LENGTH): string {
  const chars = Array.from(description);
  if (chars.length <= maxLength) return description;
  if (maxLength <= 1) return chars.slice(0, maxLength).join('');
  return `${chars.slice(0, maxLength - 1).join('')}…`;
}

/** Convert one raw MCP tool description into a locally validated descriptor. */
export function convertToolDescriptor(serverId: string, raw: unknown, options: { maxSchemaBytes?: number; maxDescriptionLength?: number } = {}): ToolConversionResult {
  if (!SERVER_ID_PATTERN.test(serverId)) {
    return { ok: false, diagnostics: [{ code: 'MCP_INVALID_CONFIG', message: `invalid MCP server id "${serverId}"`, field: 'serverId' }] };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, diagnostics: [{ code: 'MCP_TOOL_INVALID', message: 'tool entry must be an object' }] };
  }
  const diagnostics: McpDiagnostic[] = [];
  const name = raw.name;
  if (typeof name !== 'string' || name === '') {
    return { ok: false, diagnostics: [{ code: 'MCP_TOOL_INVALID', message: 'tool name must be a non-empty string' }] };
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    diagnostics.push({ code: 'MCP_TOOL_INVALID', message: 'tool description must be a string', rawName: name });
  }
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  let publicName: string;
  try {
    publicName = publicToolName(serverId, name);
  } catch (error) {
    diagnostics.push({ code: 'MCP_TOOL_NAME_INVALID', message: error instanceof Error ? error.message : String(error), rawName: name });
    return { ok: false, diagnostics };
  }
  const schemaDiagnostics = validateToolInputSchema(raw.inputSchema, options.maxSchemaBytes === undefined ? {} : { maxBytes: options.maxSchemaBytes });
  for (const diagnostic of schemaDiagnostics) diagnostics.push({ ...diagnostic, rawName: name, publicName });
  if (diagnostics.length > 0) return { ok: false, diagnostics };
  const inputSchema = raw.inputSchema as Record<string, unknown>;
  const normalizedDescription = truncateDescription(description, options.maxDescriptionLength);
  const digest = contentDigest(stableStringify({ publicName, description: normalizedDescription, inputSchema }));
  const annotations = isPlainObject(raw.annotations) ? raw.annotations : undefined;
  return {
    ok: true,
    tool: {
      rawName: name,
      publicName,
      description: normalizedDescription,
      inputSchema,
      digest,
      ...(annotations === undefined ? {} : { annotations }),
    },
    diagnostics: [],
  };
}

/** Deterministic revision over the valid tool descriptors. */
export function toolCatalogRevision(tools: readonly Pick<McpToolDescriptor, 'publicName' | 'digest'>[]): string {
  const rows = [...tools].map(tool => `${tool.publicName}\0${tool.digest}`).sort();
  return contentDigest(rows.join('\n'));
}

/** Build a tool descriptor from already-safe fields (used by catalog tests and runtime maps). */
export function toolDescriptor(serverId: string, rawName: string, inputSchema: Record<string, unknown>, description = ''): McpToolDescriptor {
  const result = convertToolDescriptor(serverId, { name: rawName, description, inputSchema });
  if (!result.ok) throw new McpError('MCP_SCHEMA_INVALID', result.diagnostics.map(item => item.message).join('; '));
  return result.tool;
}
