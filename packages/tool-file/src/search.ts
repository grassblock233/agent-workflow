import { readdir, stat, readFile } from 'node:fs/promises';
import { closeSync, openSync, readSync } from 'node:fs';
import { basename, join, relative, sep, matchesGlob } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { code, digest, target, type ReadAccess } from './paths';
export type Query = {
  pattern: string;
  path?: string;
  include?: string;
  mode?: 'files' | 'count' | 'content';
  regex?: boolean;
  ignoreCase?: boolean;
  context?: number;
  limit?: number;
  cursor?: string;
  includeIgnored?: boolean;
};
type Cursor = { q: string; path: string; line: number; start: number; offset: number; mark: string };
export type Page = { rows: { text: string; cursor: Cursor }[]; next?: Cursor; errors: string[] };
const excluded = new Set(['node_modules', 'dist', 'coverage', 'build']);
const norm = (s: string) => s.split(sep).join('/');
async function* walk(
  dir: string,
  all: boolean,
  errors: string[],
  parents: [string, Ignore][] = [],
): AsyncGenerator<string> {
  const info = await stat(dir);
  if (info.isFile()) {
    yield dir;
    return;
  }
  if (!info.isDirectory()) return;
  let rules = parents;
  if (!all) {
    const gitignore = await readFile(join(dir, '.gitignore'), 'utf8').catch(() => '');
    if (gitignore) rules = [...parents, [dir, ignore().add(gitignore)]];
  }
  const children = await readdir(dir, { withFileTypes: true }).catch((e) => {
    errors.push(code(e));
    return [];
  });
  children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const c of children) {
    if (c.isSymbolicLink() || (!c.isFile() && !c.isDirectory()) || ['.git', '.weave'].includes(c.name))
      continue;
    const path = join(dir, c.name);
    if (
      !all &&
      (c.name.startsWith('.') ||
        excluded.has(c.name) ||
        rules.some(([root, r]) => r.ignores(norm(relative(root, path)) + (c.isDirectory() ? '/' : ''))))
    )
      continue;
    if (c.isDirectory()) yield* walk(path, all, errors, rules);
    else yield path;
  }
}
// 搜索独占一个 Worker。按块读取，避免每行都创建 Promise。
function* lines(path: string, buffer: Buffer) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const pending: string[] = [];
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const length = readSync(fd, buffer);
      if (!length) break;
      const raw = buffer.subarray(0, length);
      if (raw.includes(0)) throw Error('BINARY_FILE');
      const chunk = decoder.decode(raw, { stream: true });
      let start = 0;
      for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
        let line = chunk.slice(start, end);
        if (pending.length) {
          line = pending.join('') + line;
          pending.length = 0;
        }
        yield line.endsWith('\r') ? line.slice(0, -1) : line;
        start = end + 1;
      }
      if (start < chunk.length) pending.push(chunk.slice(start));
    }
    const last = pending.join('') + decoder.decode();
    if (last) yield last;
  } finally {
    closeSync(fd);
  }
}
export async function search(access: ReadAccess, kind: 'glob' | 'grep', query: Query): Promise<Page> {
  const { cursor, limit = 200, ...filter } = query;
  const root = await target(access, filter.path ?? '.');
  const q = digest(JSON.stringify([root, access.cwd, kind, Object.entries(filter).sort()]));
  let from: Cursor | undefined;
  if (cursor) {
    try {
      from = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    } catch {
      throw Error('INVALID_CURSOR');
    }
    if (from?.q !== q || !Number.isSafeInteger(from.offset) || from.offset < 0)
      throw Error('INVALID_CURSOR');
  }
  const page: Page = { rows: [], errors: [] };
  const flags = filter.ignoreCase ? 'iu' : 'u';
  let regex: RegExp;
  try {
    regex = new RegExp(
      kind === 'glob'
        ? ''
        : filter.regex
          ? filter.pattern
          : filter.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      flags,
    );
  } catch {
    throw Error('INVALID_PATTERN');
  }
  const matches = new RegExp(regex.source, flags + 'g');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const mode = kind === 'glob' ? 'files' : (filter.mode ?? 'content');
  const lower = (s: string) => (filter.ignoreCase ? s.toLowerCase() : s);
  const mask = kind === 'glob' ? filter.pattern : filter.include;
  let size = 0;
  for await (const file of walk(root, !!filter.includeIgnored, page.errors)) {
    const path = norm(relative(access.cwd, file));
    if (from && from.path !== path) continue;
    if (
      mask &&
      !matchesGlob(
        lower(mask.includes('/') ? norm(relative(root, file)) || basename(file) : basename(file)),
        lower(mask),
      )
    )
      continue;
    try {
      await target(access, file);
      const s = await stat(file, { bigint: true });
      const mark = digest([s.ino, s.mtimeNs, s.size].join('/'));
      if (from && mark !== from.mark) throw Error('SOURCE_CHANGED');
      const add = (text: string, line = 0, start = 0) => {
        if (from && (from.line !== line || from.start !== start)) return false;
        const position = { q, path, line, start, mark, offset: from?.offset ?? 0 };
        from = undefined;
        if (page.rows.length >= limit || size >= 30000) {
          page.next = position;
          return true;
        }
        const chars = Array.from(text);
        if (position.offset > chars.length) throw Error('INVALID_CURSOR');
        const fragment = chars.slice(position.offset, position.offset + 30000);
        page.rows.push({ text: fragment.join(''), cursor: position });
        size += fragment.length + 1;
        if (fragment.length + position.offset < chars.length) {
          page.next = { ...position, offset: position.offset + fragment.length };
          return true;
        }
        return false;
      };
      if (kind === 'glob') {
        if (add(path)) return page;
        continue;
      }
      let count = 0,
        line = 0;
      const context = filter.context ?? 0;
      const window: string[] = [];
      const pending: { line: number; start: number; parts: string[] }[] = [];
      const flush = () => {
        const row = pending.shift()!;
        return add(
          path + ':' + row.line + ':' + row.start + ': ' + row.parts.join('\n'),
          row.line,
          row.start,
        );
      };
      for (const text of lines(file, buffer)) {
        line++;
        for (const p of pending) p.parts.push(text);
        while (pending.length && pending[0].line + context <= line) if (flush()) return page;
        if (!context && !regex.test(text)) continue;
        for (const m of text.matchAll(matches)) {
          count++;
          if (mode === 'files') break;
          if (mode === 'content') {
            const start = m.index!;
            if (from && (line < from.line || (line === from.line && start < from.start))) continue;
            pending.push({ line, start, parts: [...window, text] });
            if (!context && flush()) return page;
            if (pending.length > limit + 1) break;
          }
        }
        if (count && mode === 'files') break;
        if (context) {
          window.push(text);
          if (window.length > context) window.shift();
        }
      }
      while (pending.length) if (flush()) return page;
      if (mode !== 'content' && count && add(mode === 'count' ? path + ': ' + count : path)) return page;
      if (from) throw Error('SOURCE_CHANGED');
    } catch (e) {
      if (['SOURCE_CHANGED', 'INVALID_CURSOR'].includes(code(e))) throw e;
      if (code(e) !== 'BINARY_FILE' && page.errors.length < 20) page.errors.push(code(e));
    }
  }
  if (from) throw Error('SOURCE_CHANGED');
  return page;
}
