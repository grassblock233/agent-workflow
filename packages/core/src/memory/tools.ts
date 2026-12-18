import { randomUUID } from 'node:crypto';
import { implement, fail, ok, schema, type Presenter, type Tool } from '@weave/tool';
import type { Execution } from '@weave/workflow';
import { memoryGrants } from './authorization';
import { memoryGuidance } from './guidance';
import {
  appendMemory,
  codePoints,
  emptyPool,
  type MemoryEntry,
  type MemoryPoolState,
  type MemoryReceipt,
} from './pool';

export type MemoryState = {
  memoryPools?: Record<string, Record<string, MemoryPoolState>>;
  memoryReceipts?: Record<string, MemoryReceipt>;
};
type ReadResult = { pool: string; entries: MemoryEntry[]; total: number };
export function memoryDefinition(operation: 'read' | 'write', names: string[]) {
  const pool = { type: 'string', enum: names };
  const selection = names.length === 1 ? [] : ['pool'];
  return operation === 'read'
    ? {
        name: 'memory_read',
        description: '读取获授权的记忆池，按写入顺序返回。limit 选取最近条数，skip 跳过最新条目。收到 nextOffset 时，将条目的 id 传给 entryId，并将 nextOffset 传给 offset 继续读取。',
        parameters: schema(
          {
            pool,
            skip: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            entryId: { type: 'string', minLength: 1 },
            offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: Number.MAX_SAFE_INTEGER,
            },
          },
          selection,
        ),
      }
    : {
        name: 'memory_write',
        description: '将一条记忆追加到获授权的池，返回写入回执。',
        parameters: schema({ pool, text: { type: 'string', minLength: 1 } }, [...selection, 'text']),
      };
}
type ReadPage = ReadResult & { offset?: number; nextOffset?: number };
function readChunk(page: ReadPage, text: string, nextOffset: number) {
  return JSON.stringify({
    ...page,
    entries: [{ id: page.entries[0].id, text }],
    truncated: true,
    nextOffset,
  });
}
function readSummary(page: ReadPage, entries: MemoryEntry[]) {
  return JSON.stringify({
    ...page,
    entries,
    truncated: true,
    hint: '用较小的 limit 读取最近条目，或用 skip 跳过最新条目读取更早的记忆。',
  });
}
const readPresenter: Presenter = {
  version: 'memory-v1',
  measure(r) {
    if (r.status === 'error') return codePoints(r.modelContent);
    const page = r.data as ReadPage;
    const text = page.entries.length === 1 ? page.entries[0].text : '';
    const first = Array.from(text)[0];
    const minimum = page.entries.length === 1
      ? first && first !== text
        ? readChunk(page, first, (page.offset ?? 0) + 1)
        : r.modelContent
      : readSummary(page, []);
    return Math.min(codePoints(r.modelContent), codePoints(minimum));
  },
  render(r, maxChars) {
    if (r.status === 'error') return r.modelContent;
    const page = r.data as ReadPage;
    const { entries } = page;
    if (entries.length === 1) {
      const points = Array.from(entries[0].text);
      let lo = 1;
      let hi = points.length - 1;
      let best = '';
      while (lo <= hi) {
        const size = Math.floor((lo + hi) / 2);
        const candidate = readChunk(page, points.slice(0, size).join(''), (page.offset ?? 0) + size);
        if (codePoints(candidate) <= maxChars) {
          best = candidate;
          lo = size + 1;
        } else hi = size - 1;
      }
      if (best) return best;
    }
    let summary = readSummary(page, []);
    for (let start = entries.length - 1; start >= 0; start--) {
      const candidate = readSummary(page, entries.slice(start));
      if (codePoints(candidate) > maxChars) break;
      summary = candidate;
    }
    return summary;
  },
};

export function memoryTools(
  state: MemoryState,
  ctx: Execution,
  invocationId: string,
  writer: string,
  redact: (text: string) => string,
): Tool[] {
  if (ctx.node.type !== 'agent') return [];
  const tools: Tool[] = [];
  for (const operation of ['read', 'write'] as const) {
    const eligible = () =>
      memoryGrants(ctx.frame.graph, ctx.node.id).filter(
        ({ access }) => access === operation || access === 'readwrite',
      );
    const names = eligible().map(({ name }) => name);
    if (!names.length) continue;
    const definition = memoryDefinition(operation, names);
    const select = (name: string | undefined) => {
      const allowed = eligible();
      return name === undefined && allowed.length === 1
        ? allowed[0]
        : allowed.find((grant) => grant.name === name);
    };
    const options = {
      guidance: memoryGuidance,
      invalidArguments: (args: unknown) => {
        const name = (args as { pool?: unknown } | undefined)?.pool;
        return typeof name === 'string' && !names.includes(name) ? fail('FORBIDDEN') : undefined;
      },
    };
    if (operation === 'read') {
      tools.push(
        implement<{ pool?: string; limit?: number; skip?: number; entryId?: string; offset?: number }>(
          definition,
          ({ pool, limit, skip, entryId, offset }) => {
            const grant = select(pool);
            if (!grant) return fail('FORBIDDEN');
            const entries = state.memoryPools?.[ctx.frame.id]?.[grant.nodeId]?.entries ?? [];
            if (entryId !== undefined) {
              if (limit !== undefined || skip !== undefined) return fail('INVALID_ARGUMENTS');
              const entry = entries.find(({ id }) => id === entryId);
              if (!entry) return fail('MEMORY_ENTRY_NOT_FOUND');
              const points = Array.from(entry.text);
              const start = offset ?? 0;
              if (start >= points.length) return fail('INVALID_ARGUMENTS');
              return ok({
                pool: grant.name,
                entries: [{ ...entry, text: points.slice(start).join('') }],
                total: entries.length,
                offset: start,
              } satisfies ReadPage);
            }
            if (offset !== undefined) return fail('INVALID_ARGUMENTS');
            const end = Math.max(0, entries.length - (skip ?? 0));
            return ok({
              pool: grant.name,
              entries: entries.slice(Math.max(0, end - (limit ?? end)), end),
              total: entries.length,
            } satisfies ReadResult);
          },
          { ...options, concurrency: 'parallel', presenter: readPresenter },
        ),
      );
    } else {
      tools.push(
        implement<{ pool?: string; text: string }>(
          definition,
          ({ pool, text }, call) => {
            const grant = select(pool);
            if (!grant) return fail('FORBIDDEN');
            const key = JSON.stringify([ctx.frame.id, grant.nodeId, invocationId, call.key]);
            const previous = state.memoryReceipts?.[key];
            if (previous) return ok(previous);
            const body = redact(text.trim()).trim();
            if (!body) return fail('INVALID_ARGUMENTS');
            if (codePoints(body) > grant.maxChars)
              return fail(
                'MEMORY_ENTRY_TOO_LARGE',
                { maxChars: grant.maxChars },
                'MEMORY_ENTRY_TOO_LARGE：请精简到 ' + grant.maxChars + ' 个字符。',
              );
            const frame = ((state.memoryPools ??= {})[ctx.frame.id] ??= {});
            const old = frame[grant.nodeId];
            const entry = {
              id: randomUUID(),
              text: body,
              writer: { nodeId: ctx.node.id, name: redact(writer) },
              createdAt: new Date().toISOString(),
            };
            const receipt: MemoryReceipt = {
              pool: grant.name,
              written: true,
              entryId: entry.id,
            };
            const receipts = (state.memoryReceipts ??= {});
            frame[grant.nodeId] = appendMemory(old ?? emptyPool(), entry, grant);
            receipts[key] = receipt;
            try {
              ctx.save('memory.written');
            } catch (error) {
              if (old) frame[grant.nodeId] = old;
              else delete frame[grant.nodeId];
              delete receipts[key];
              throw error;
            }
            return ok(receipt);
          },
          options,
        ),
      );
    }
  }
  return tools;
}
