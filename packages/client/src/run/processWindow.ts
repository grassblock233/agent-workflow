import type { ProcessSegment, ProcessTextSegment } from './processModel';

const limit = 2048;

export function activityPreview(text: string): string {
  if (text.length <= 160) return text;
  const end = /[\uD800-\uDBFF]/.test(text[159]) ? 159 : 160;
  return text.slice(0, end) + '…';
}

// Keep fenced code intact across independent Markdown renders. Bound both long
// lines and dense markup, preferring a paragraph boundary over a hard split.
export function splitReply(text: string): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let fence = '';
  let opening = '';
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + limit);
    if (end < text.length) {
      const window = text.slice(start, end);
      const paragraph = window.lastIndexOf('\n\n');
      const line = window.lastIndexOf('\n');
      if (paragraph >= limit / 2) end = start + paragraph + 2;
      else if (line >= 0) end = start + line + 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    const raw = text.slice(start, end);
    const prefix = opening;
    for (const match of raw.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)/gm)) {
      if (!fence) {
        fence = match[1];
        opening = fence + match[2].slice(0, 80) + '\n';
      } else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) {
        fence = opening = '';
      }
    }
    // Markdown accepts an unclosed fence at the end of a document.
    parts.push(prefix + raw);
    start = end;
  }
  return parts;
}

export type ProcessRow = {
  segment: ProcessSegment | { kind: 'brief'; text: string };
  key: string;
  part: number;
  count: number;
};

// Streaming appends reuse the history objects. Avoid rebuilding every chunk
// each time a new fragment arrives, without retaining old snapshots.
const chunks = new WeakMap<ProcessTextSegment, ProcessRow[]>();

export function processRows(segments: ProcessSegment[], expanded: Set<string>, brief?: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  if (brief) {
    const parts: string[] = [];
    for (let start = 0; start < brief.length;) {
      let end = start + limit;
      if (end < brief.length && /[\uD800-\uDBFF]/.test(brief[end - 1])) end--;
      parts.push(brief.slice(start, end));
      start = end;
    }
    parts.forEach((text, part) => {
      rows.push({ segment: { kind: 'brief', text }, key: 'brief:' + part, part, count: parts.length });
    });
  }
  for (const segment of segments) {
    if (segment.kind === 'text' && segment.discussionType === 'discussion.topic') continue;
    if (segment.kind !== 'text' || segment.text.length <= limit) {
      rows.push({ segment, key: segment.id, part: 0, count: 1 });
      continue;
    }
    let parts = chunks.get(segment);
    if (!parts) {
      parts = splitReply(segment.text).map((text, part, all) => ({
        key: JSON.stringify([segment.id, part]),
        part,
        count: all.length,
        segment: {
          ...segment,
          text,
          rationale: part ? undefined : segment.rationale,
          discussionType: part ? undefined : segment.discussionType,
          streaming: segment.streaming && part === all.length - 1,
        },
      }));
      chunks.set(segment, parts);
    }
    if (segment.discussionType === 'discussion.speech' && !expanded.has(segment.id)) {
      rows.push(parts[0]);
    } else {
      for (const part of parts) rows.push(part);
    }
  }
  return rows;
}
