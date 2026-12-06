import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Fault, insist } from '../runs/types.ts';

function segments(input: unknown): string[] {
  insist(typeof input === 'string', '需要相对目录路径', 400);
  if (input === '') return [];
  insist(!/^[\\/]|^[a-z]:|\0/i.test(input) && !input.split(/[\\/]/).includes('..'), '目录路径必须位于服务主目录内', 400);
  const parts = input.split(sep === '\\' ? /[\\/]/ : '/');
  insist(parts.every(part => part && part !== '.' && (sep !== '\\' || !/[. ]$|[<>:"|?*\x00-\x1f]/.test(part))), '无效的相对目录路径', 400);
  return parts;
}

function directory<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof Fault) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Fault(404, '目录已不存在');
    if (code === 'EACCES' || code === 'EPERM') throw new Fault(403, '没有权限访问该目录');
    if (code === 'ELOOP') throw new Fault(400, '不能选择符号链接或目录联接');
    throw error;
  }
}

function selectable(name: string) {
  try { return segments(name).length === 1; } catch (error) {
    if (error instanceof Fault) return false;
    throw error;
  }
}

export function workspaceDirectories(home = homedir) {
  function resolve(input: unknown) {
    const parts = segments(input);
    return directory(() => {
      const root = realpathSync.native(home());
      insist(lstatSync(root).isDirectory(), '服务主目录不可用', 404);
      let candidate = root;
      for (const part of parts) {
        candidate = join(candidate, part);
        const stat = lstatSync(candidate);
        insist(!stat.isSymbolicLink(), '不能选择符号链接或目录联接', 400);
        insist(stat.isDirectory(), '请选择目录', 404);
      }
      const actual = realpathSync.native(candidate);
      const fromHome = relative(root, actual);
      insist(!isAbsolute(fromHome) && fromHome !== '..' && !fromHome.startsWith(`..${sep}`) && relative(candidate, actual) === '', '目录路径必须位于服务主目录内', 400);
      return {actual, parts};
    });
  }

  return {
    resolve: (input: unknown) => resolve(input).actual,
    browse(input: unknown = '') {
      const {actual, parts} = resolve(input);
      const directories = directory(() => readdirSync(actual, {withFileTypes: true}))
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && selectable(entry.name))
        .map(({name}) => ({name, path: [...parts, name].join('/')}))
        .sort((a, b) => a.name.localeCompare(b.name));
      return {path: parts.join('/'), parentPath: parts.length ? parts.slice(0, -1).join('/') : null, directories};
    }
  };
}
