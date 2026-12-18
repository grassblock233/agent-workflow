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
        description: '读取获授权的记忆池。limit 指定最近条数，按写入顺序返回。',
        parameters: schema(
          {
            pool,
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
const readPresenter: Presenter = {
  version: 'memory-v1',
  measure: (r) =>
    r.status === 'error'
      ? codePoints(r.modelContent)
      : Math.min(
          codePoints(r.modelContent),
          codePoints(
            JSON.stringify({
              pool: (r.data as ReadResult).pool,
              entries: [],
              truncated: true,
              hint: '请使用更小的 limit。',
            }),
          ),
        ),
  render(r, maxChars) {
    if (r.status === 'error') return r.modelContent;
    const { pool, entries } = r.data as ReadResult;
    let first = entries.length;
    const truncated = {
      pool,
      entries: [] as MemoryEntry[],
      truncated: true,
      hint: '请使用更小的 limit。',
    };
    while (first > 0) {
      const candidate = entries.slice(first - 1);
      if (codePoints(JSON.stringify({ ...truncated, entries: candidate })) > maxChars) break;
      truncated.entries = candidate;
      first--;
    }
    return JSON.stringify(truncated);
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
        implement<{ pool?: string; limit?: number }>(
          definition,
          ({ pool, limit }) => {
            const grant = select(pool);
            if (!grant) return fail('FORBIDDEN');
            const entries = state.memoryPools?.[ctx.frame.id]?.[grant.nodeId]?.entries ?? [];
            return ok({
              pool: grant.name,
              entries: entries.slice(limit === undefined ? 0 : -limit),
              total: entries.length,
            });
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
