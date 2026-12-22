import { isPlainObject, jsonDeepEqual, stableStringify } from './stable.ts';
import { redactJsonValue } from './redact.ts';
import type { McpDiagnostic } from './errors.ts';

export const DEFAULT_MAX_TEXT_CHARS = 100_000;
export const TRUNCATION_MARKER = '\n…[truncated]';

export type McpConvertedBlock = { type: string; supported: boolean };

export type McpToolResultConverted = {
  modelContent: string;
  originalChars: number;
  truncated: boolean;
  structuredContent?: unknown;
  blocks: readonly McpConvertedBlock[];
  diagnostics: readonly McpDiagnostic[];
};

export type ResultConvertOptions = {
  /** Maximum Unicode code points of model content; defaults to 100000. */
  maxChars?: number;
  /** Optional redactor applied to text and JSON strings. */
  redact?: (text: string) => string;
};

function codePointLength(value: string): number {
  // Count code points without allocating the full array; MCP result text can be very large.
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (codePointLength(text) <= maxChars) return { text, truncated: false };
  if (maxChars <= 0) return { text: '', truncated: true };
  const marker = Array.from(TRUNCATION_MARKER);
  if (maxChars <= marker.length) return { text: marker.slice(marker.length - maxChars).join(''), truncated: true };
  const body = Array.from(text).slice(0, maxChars - marker.length).join('');
  return { text: `${body}${TRUNCATION_MARKER}`, truncated: true };
}

function validJsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function unsupportedMarker(type: string, mimeType?: string): string {
  return mimeType === undefined ? `[unsupported ${type} content]` : `[unsupported ${type} content: ${mimeType}]`;
}

/**
 * Convert an MCP `tools/call` result into bounded model text and JSON data.
 * Text blocks keep their order. Binary blocks are reduced to type and an
 * unsupported hint, never base64. A valid structuredContent duplicate of a
 * text block is kept once; otherwise it is appended as JSON.
 */
export function convertCallToolResult(raw: unknown, options: ResultConvertOptions = {}): McpToolResultConverted {
  const maxChars = options.maxChars ?? DEFAULT_MAX_TEXT_CHARS;
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) throw new RangeError('maxChars must be a non-negative safe integer');
  const redact = options.redact ?? ((text: string) => text);
  const diagnostics: McpDiagnostic[] = [];
  const blocks: McpConvertedBlock[] = [];
  const entries: string[] = [];
  const record = isPlainObject(raw) ? raw : {};
  if (!isPlainObject(raw)) diagnostics.push({ code: 'MCP_RESULT_INVALID', message: 'tool result must be an object' });
  const content = Array.isArray(record.content) ? record.content : [];
  for (const item of content) {
    if (!isPlainObject(item)) {
      diagnostics.push({ code: 'MCP_RESULT_INVALID', message: 'tool result content block must be an object' });
      continue;
    }
    const type = typeof item.type === 'string' ? item.type : 'unknown';
    if (type === 'text' && typeof item.text === 'string') {
      blocks.push({ type: 'text', supported: true });
      entries.push(redact(item.text));
      continue;
    }
    if (type === 'resource' && isPlainObject(item.resource)) {
      const resource = item.resource;
      const mimeType = typeof resource.mimeType === 'string' ? resource.mimeType : undefined;
      if (typeof resource.text === 'string') {
        blocks.push({ type: 'resource', supported: true });
        entries.push(redact(resource.text));
        continue;
      }
      blocks.push({ type: 'resource', supported: false });
      entries.push(unsupportedMarker('resource', mimeType));
      continue;
    }
    blocks.push({ type, supported: false });
    const mimeType = typeof item.mimeType === 'string' ? item.mimeType : undefined;
    entries.push(unsupportedMarker(type, mimeType));
  }

  let structured: unknown;
  let hasStructured = false;
  if (record.structuredContent !== undefined) {
    try {
      const encoded = JSON.stringify(record.structuredContent);
      if (encoded === undefined) throw new Error('not JSON serializable');
      const parsed: unknown = JSON.parse(encoded);
      if (isPlainObject(parsed) || Array.isArray(parsed)) {
        structured = redactJsonValue(parsed, redact);
        hasStructured = true;
      } else {
        diagnostics.push({ code: 'MCP_STRUCTURED_INVALID', message: 'structuredContent must be a JSON object or array' });
      }
    } catch {
      diagnostics.push({ code: 'MCP_STRUCTURED_INVALID', message: 'structuredContent is not valid JSON' });
    }
  }

  if (hasStructured) {
    let represented = false;
    for (let index = 0; index < entries.length; index += 1) {
      const parsed = validJsonParse(entries[index]!.trim());
      if (!parsed.ok || !jsonDeepEqual(parsed.value, structured)) continue;
      if (!represented) {
        represented = true;
        continue;
      }
      entries.splice(index, 1);
      index -= 1;
    }
    if (!represented) entries.push(stableStringify(structured));
  }

  const joined = entries.join('\n');
  const originalChars = codePointLength(joined);
  const truncatedResult = truncateText(joined, maxChars);
  return {
    modelContent: truncatedResult.text,
    originalChars,
    truncated: truncatedResult.truncated,
    ...(hasStructured ? { structuredContent: structured } : {}),
    blocks,
    diagnostics,
  };
}
