import { open, realpath, lstat, readFile, stat } from 'node:fs/promises';
import { dirname, basename, resolve, join, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
export type FileAccess = {
  cwd: string;
  writable?: boolean;
  timeout?: number;
};
export type ReadAccess = FileAccess & { externalRead: boolean };
export function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('base64url');
}
export function code(e: unknown) {
  const err = e as NodeJS.ErrnoException;
  return err.code ?? err.message ?? 'FILE_ERROR';
}
export async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (e) {
    if (code(e) !== 'ENOENT' || dirname(path) === path) throw e;
    const link = await lstat(path).catch(() => null);
    if (link) throw Error('BROKEN_LINK');
    return join(await canonical(dirname(path)), basename(path));
  }
}
function inside(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}
export async function target(access: FileAccess | ReadAccess, path: string, write = false) {
  if (!path || path.includes('\0')) throw Error('INVALID_PATH');
  const absolute = resolve(access.cwd, path);
  const actual = await canonical(absolute);
  if (!write && 'externalRead' in access && access.externalRead) return actual;
  if (!inside(await realpath(access.cwd), actual) || (write && access.writable === false))
    throw Error('FORBIDDEN_PATH');
  if (write && (actual.split(sep).includes('.git') || actual.split(sep).includes('.weave')))
    throw Error('PROTECTED_PATH');
  return actual;
}
export function decode(buffer: Buffer, preserveBom = false) {
  if (buffer.includes(0) || buffer.subarray(0, 5).toString() === '%PDF-') throw Error('BINARY_FILE');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom }).decode(buffer);
  } catch {
    throw Error('UNSUPPORTED_ENCODING');
  }
}
export const textLimit = 4 * 1024 * 1024;

export async function readText(path: string) {
  const handle = await open(path, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw Error('NOT_FILE');
    if (before.size > BigInt(textLimit)) throw Error('FILE_TOO_LARGE');
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error('SOURCE_CHANGED');
      offset += bytesRead;
    }
    const after = await stat(path, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw Error('SOURCE_CHANGED');
    return decode(bytes, true);
  } finally {
    await handle.close();
  }
}
export async function load(path: string) {
  const info = await stat(path);
  if (!info.isFile()) throw Error('NOT_FILE');
  const bytes = await readFile(path);
  const text = decode(bytes);
  const bom = bytes.subarray(0, 3).toString() === '\ufeff';
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return {
    text,
    bom,
    lines,
    mark: digest(path + ':' + info.ino + ':' + digest(bytes)),
    hash: digest(bytes),
  };
}
export class WriteCoordinator {
  private tails = new Map<string, Promise<void>>();
  private held = new Set<string>();
  hold(paths: string[]) {
    for (const p of paths) this.held.add(p);
  }
  clear(paths: string[]) {
    for (const p of paths) this.held.delete(p);
  }
  async acquire(paths: string[]) {
    const keys = [...new Set(paths)].sort();
    const prior = keys.map((p) => this.tails.get(p));
    let done!: () => void;
    const next = new Promise<void>((resolve) => (done = resolve));
    for (const p of keys) this.tails.set(p, next);
    await Promise.all(prior);
    const release = (uncertain = false) => {
      if (uncertain) this.hold(keys);
      for (const p of keys) if (this.tails.get(p) === next) this.tails.delete(p);
      done();
    };
    if (keys.some((p) => this.held.has(p))) {
      release();
      throw Error('PENDING_RECONCILIATION');
    }
    return release;
  }
}
export const sharedWrites = new WriteCoordinator();
