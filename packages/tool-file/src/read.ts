import { fileGuidance } from './guidance';
import { implement, fail, ok, schema, type Presenter, type Finished } from '@weave/tool';
import { code, load, readText, target, type FileAccess } from './paths';
type Position = { offset: number; columnOffset: number; mark: string };
type Read = {
  path: string;
  lines: string[];
  start: Position;
  next?: Position;
  total: number;
};
const hint = (p: Position) => '续读 ' + JSON.stringify(p);
const count = (s: string) => {
  let n = 0;
  for (const _ of s) n += 1;
  return n;
};
function format(data: Read, limit: number) {
  let text = '',
    used = 0;
  const p = { ...data.start };
  const fallback = '额度不足，未展示。' + hint(p);
  for (const [i, line] of data.lines.entries()) {
    const row = p.offset + ' | ' + line + '\n';
    const next = i === data.lines.length - 1 ? data.next : { ...p, offset: p.offset + 1, columnOffset: 0 };
    if (used + count(row) + count(next ? hint(next) : '') > limit) return text ? text + hint(p) : fallback;
    text += row;
    used += count(row);
    p.offset++;
    p.columnOffset = 0;
  }
  return text + (data.next ? hint(data.next) : '');
}
function minimum(r: Finished) {
  if (r.status === 'error' || !(r.data as Read).lines?.length) return r.modelContent;
  return '额度不足，未展示。' + hint((r.data as Read).start);
}
const presenter: Presenter = {
  version: 'lines-v1',
  measure: (r) => Math.min(count(r.modelContent), count(minimum(r))),
  render: (r, n) => (r.status === 'success' ? format(r.data as Read, n) : r.modelContent),
};
type Input = {
  path: string;
  offset?: number;
  limit?: number;
  columnOffset?: number;
  mark?: string;
};
const num = { type: 'integer', minimum: 1 };
export const readDefinition = {
  name: 'read_file',
  description: '按行读取当前工作目录内的 UTF-8 文件。path 优先用相对路径，如 src/main.ts。offset 从 1 开始，columnOffset 从 0 开始，续读传入原 mark。',
  parameters: schema(
    {
      path: { type: 'string', minLength: 1 },
      offset: num,
      limit: num,
      columnOffset: { type: 'integer', minimum: 0 },
      mark: { type: 'string' },
    },
    ['path'],
  ),
};
function readFailure(access: FileAccess, error: unknown) {
  const reason = code(error);
  if (reason !== 'FORBIDDEN_PATH' && reason !== 'ENOENT') return fail(reason);
  const hint = reason === 'FORBIDDEN_PATH'
    ? '目标超出授权目录。请在当前目录内定位文件，使用相对路径，不要改用 Shell 绕过限制。'
    : '当前目录中找不到该路径。请核对文件名和目录。若工作树缺少项目文件，请报告阻塞。';
  return fail(reason, { cwd: access.cwd, hint });
}

export function read(access: FileAccess, exact = false) {
  if (exact)
    return implement<{ path: string }>(
      {
        ...readDefinition,
        description: '读取完整 UTF-8 原文',
        parameters: schema({ path: { type: 'string', minLength: 1 } }),
      },
      async ({ path }) => {
        try {
          const text = await readText(await target(access, path));
          return ok(text, text);
        } catch (error) {
          return readFailure(access, error);
        }
      },
    );
  return implement<Input>(
    readDefinition,
    async ({ path, offset = 1, columnOffset = 0, limit = 2000, mark }) => {
      try {
        const file = await load(await target(access, path));
        if (mark && mark !== file.mark) return fail('SOURCE_CHANGED');
        const data: Read = {
          path,
          lines: [],
          total: file.lines.length,
          start: { offset, columnOffset, mark: file.mark },
        };
        if (offset > data.total) return ok(data, data.total ? 'EOF' : '空文件');
        let remaining = 49700;
        for (let i = offset - 1; i < data.total && data.lines.length < Math.min(limit, 2000); i++) {
          const chars = Array.from(file.lines[i].replace(/\r?\n$/, ''));
          const column = i === offset - 1 ? columnOffset : 0;
          if (column > chars.length) return fail('INVALID_COLUMN');
          const value = chars.slice(column, column + 2000).join('');
          remaining -= count(value) + String(i + 1).length + 4;
          if (remaining < 0) break;
          data.lines.push(value);
          if (chars.length > column + 2000) {
            data.next = {
              offset: i + 1,
              columnOffset: column + 2000,
              mark: file.mark,
            };
            break;
          }
        }
        if (!data.next && offset + data.lines.length <= data.total)
          data.next = {
            offset: offset + data.lines.length,
            columnOffset: 0,
            mark: file.mark,
          };
        return ok(data, format(data, 50000));
      } catch (e) {
        return readFailure(access, e);
      }
    },
    { presenter, concurrency: 'parallel', guidance: fileGuidance },
  );
}
