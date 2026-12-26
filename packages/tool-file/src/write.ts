import { fileGuidance } from './guidance';
import { mkdir, rename, unlink, writeFile, stat, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { implement, type Definition, fail, ok, schema, type ToolContext } from '@weave/tool';
import { code, digest, load, target, sharedWrites, type FileAccess } from './paths';
import { parsePatch, patchText, type Op } from './patch';
async function prepare(access: FileAccess, ops: Op[], exact: boolean) {
  const used = new Set<string>();
  const changes = [];
  for (const op of ops) {
    const path = await target(access, op.path, true);
    const dest = op.move ? await target(access, op.move, true) : path;
    for (const p of op.move ? [path, dest] : [path]) {
      if (used.has(p)) throw Error('DUPLICATE_PATH');
      used.add(p);
    }
    const old = await load(path).catch((e) => {
      if (code(e) !== 'ENOENT') throw e;
    });
    if (
      (op.kind === 'Add' && old) ||
      (op.move &&
        (await stat(dest).catch((e) => {
          if (code(e) !== 'ENOENT') throw e;
        })))
    )
      throw Error('TARGET_EXISTS');
    if (!old && ['Delete', 'Update'].includes(op.kind)) throw Error('ENOENT');
    const lines = old?.lines ?? [];
    const eol = lines.filter((s) => s.endsWith('\r\n')).length > lines.length / 2 ? '\r\n' : '\n';
    const body =
      exact && op.kind === 'Write'
        ? op.content!
        : op.kind === 'Update'
          ? patchText(lines, op.chunks, eol)
          : (op.content ?? '').replace(/^\ufeff/, '').replace(/\r?\n/g, eol);
    if (body.includes('\0')) throw Error('BINARY_FILE');
    const text =
      op.kind === 'Delete' ? undefined : (old?.bom && !(exact && op.kind === 'Write') ? '\ufeff' : '') + body;
    changes.push({
      kind: op.kind,
      path,
      dest,
      text,
      before: old?.hash,
      after: text === undefined ? undefined : digest(text),
    });
  }
  return { changes, signature: JSON.stringify([...used]) };
}
async function apply(
  access: FileAccess,
  ops: Op[],
  ctx: ToolContext,
  locks: typeof sharedWrites,
  exact: boolean,
) {
  const paths: string[] = JSON.parse(ctx.target!);
  try {
    ctx.afterSave(await locks.acquire(paths));
  } catch (e) {
    return fail(code(e));
  }
  const prepared = await prepare(access, ops, exact).catch((e) => code(e));
  if (typeof prepared === 'string') return fail(prepared);
  if (prepared.signature !== ctx.target) return fail('TARGET_CHANGED');
  if (ctx.signal.aborted) return { status: 'cancelled' as const, reason: 'CANCELLED' };
  const results = prepared.changes.map(({ text, ...row }) => ({
    ...row,
    status: 'pending',
    error: '',
  }));
  ctx.intent({ kind: 'files', paths, changes: results });
  for (const [i, { path, dest, text }] of prepared.changes.entries()) {
    const row = results[i];
    let tmp: string | undefined;
    try {
      if (ctx.signal.aborted) throw Error('CANCELLED');
      if (text === undefined) await unlink(path);
      else {
        await mkdir(dirname(dest), { recursive: true });
        tmp = dest + '.weave-' + randomUUID();
        await writeFile(tmp, text, { flag: 'wx' });
        if (row.before) await chmod(tmp, (await stat(path)).mode);
        await rename(tmp, dest);
        tmp = undefined;
        if (dest !== path) {
          row.status = 'copied';
          await unlink(path);
        }
      }
      row.status = 'changed';
    } catch (e) {
      if (tmp) await unlink(tmp).catch(() => {});
      row.error = code(e);
      if (row.status === 'copied')
        return {
          status: 'waiting' as const,
          wait: { kind: 'reconciliation' as const, next: 'settle' as const, id: ctx.key,
            operation: results, failure: row.error },
        };
      row.status = 'failed';
      return fail('WRITE_FAILED', results);
    }
  }
  return ok(results);
}
const str = { type: 'string', minLength: 1 };
export const writeDefinition = {
  name: 'write_file',
  description: '创建或完整覆盖 UTF-8 文件',
  parameters: schema({ path: str, content: { type: 'string' } }),
};
export const patchDefinition = {
  name: 'apply_patch',
  description:
    '*** Begin Patch 到 *** End Patch，使用 *** Add File:、*** Update File:、*** Delete File:、*** Move to:，@@ 分块，空格/减号/加号标识上下文、删除、新增。',
  parameters: schema({ patch: str }),
};
export function writes(access: FileAccess, locks = sharedWrites, exact = false) {
  function writer<T>(definition: Definition, ops: (args: T) => Op[]) {
    return implement<T>(definition, (args, ctx) => apply(access, ops(args), ctx, locks, exact), {
      guidance: fileGuidance,
      async preflight(args) {
        try {
          return (await prepare(access, ops(args), exact)).signature;
        } catch (e) {
          throw Error(code(e));
        }
      },
    });
  }
  return [
    writer<{ path: string; content: string }>(writeDefinition, (a) => [{ ...a, kind: 'Write', chunks: [] }]),
    writer<{ patch: string }>(patchDefinition, (a) => parsePatch(a.patch)),
  ];
}
