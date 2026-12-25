import { fileGuidance } from './guidance';
import { Worker } from 'node:worker_threads';
import { implement, ok, fail, schema, type Presenter, type Result } from '@weave/tool';
import type { ReadAccess } from './paths';
import type { Query, Page } from './search';

type Cursor = NonNullable<Page['next']>;
const token = (p: Cursor) => Buffer.from(JSON.stringify(p)).toString('base64url');
const hint = (p?: Cursor) => (p ? '续查 cursor=' + token(p) : '');
function format(page: Page, max: number) {
  const { rows, errors } = page;
  const warning = errors.length ? '部分文件未读取 ' + errors.join(',') + '\n' : '';
  if (!rows.length) return warning || '无匹配';
  let out = warning;
  let remaining = max - Array.from(out).length;
  for (const [i, row] of rows.entries()) {
    const after = rows[i + 1]?.cursor ?? page.next;
    const n = Array.from(row.text).length;
    if (n + 1 + hint(after).length <= remaining) {
      out += row.text + '\n';
      remaining -= n + 1;
      continue;
    }
    if (i) return out + hint(row.cursor);
    const room = remaining - hint({ ...row.cursor, offset: row.cursor.offset + n }).length - 2;
    if (room <= 0) return out + '额度不足，未展示。' + hint(row.cursor);
    return (
      out +
      Array.from(row.text).slice(0, room).join('') +
      '…\n' +
      hint({ ...row.cursor, offset: row.cursor.offset + room })
    );
  }
  return out + hint(page.next);
}
const presenter: Presenter = {
  version: 'search-v1',
  measure: (r) =>
    Math.min(
      Array.from(r.modelContent).length,
      r.status === 'success' ? Array.from(format(r.data as Page, 0)).length : Infinity,
    ),
  render: (r, n) => (r.status === 'success' ? format(r.data as Page, n) : r.modelContent),
};
export function finderDefinition(kind: 'glob' | 'grep') {
  const string = { type: 'string', minLength: 1 };
  const boolean = { type: 'boolean' };
  return {
    name: kind,
    description:
      kind === 'glob'
        ? '按路径模式查找文件，返回相对路径。path 指定搜索起点，默认使用工作目录。'
        : '搜索文本，path 指定搜索起点，默认使用工作目录。默认按字面量匹配。regex=true 时使用 JavaScript Unicode 正则，双引号无需正则转义。续页保持查询不变并传 cursor。',
    parameters: schema(
      {
        path: string,
        pattern: string,
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
        cursor: string,
        includeIgnored: boolean,
        ignoreCase: boolean,
        ...(kind === 'grep'
          ? {
              mode: { enum: ['content', 'files', 'count'] },
              regex: boolean,
              context: { type: 'integer', minimum: 0, maximum: 20 },
              include: string,
            }
          : {}),
      },
      ['pattern'],
    ),
  };
}
export function finder(access: ReadAccess, kind: 'glob' | 'grep') {
  return implement<Query>(
    finderDefinition(kind),
    (query, { signal }) =>
      new Promise<Result>((resolve) => {
        const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
          workerData: [access, kind, query],
        });
        const abort = () => finish({ status: 'cancelled', reason: 'CANCELLED' });
        const timer = setTimeout(() => finish(fail('SEARCH_TIMEOUT')), access.timeout ?? 10000);
        function finish(result: Result) {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          void worker.terminate();
          resolve(result);
        }
        worker.once('message', ({ page, error }: { page: Page; error?: string }) => {
          if (error === 'INVALID_PATTERN' && kind === 'grep' && query.regex)
            return finish(fail(error, '请检查 JavaScript Unicode 正则表达式。查找原文时使用 regex=false 并直接传入待查文本。'));
          finish(error ? fail(error) : ok(page, format(page, 30000)));
        });
        worker.once('error', () => finish(fail('SEARCH_FAILED')));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }),
    { concurrency: 'parallel', presenter, guidance: fileGuidance },
  );
}
