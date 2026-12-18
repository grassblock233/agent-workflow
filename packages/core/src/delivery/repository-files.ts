import { git, gitBytes, type Base } from '@weave/workflow-modules/task-execution';
import type { DeliveryFile } from '@weave/contracts';

const maxFileSize = 8 * 1024 * 1024;

function literalPath(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    value.includes('\0') ||
    value.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw Error('INVALID_DELIVERY_PATH');
  return value;
}

export async function tree(root: string, sha: string, path?: string) {
  const output = await git(
    root,
    '--literal-pathspecs',
    'ls-tree',
    '-r',
    '-z',
    '-l',
    '--full-tree',
    sha,
    '--',
    ...(path ? [path] : []),
  );
  return output
    .split('\0')
    .filter(Boolean)
    .map((record): DeliveryFile => {
      const boundary = record.indexOf('\t');
      const [mode, , oid, size] = record.slice(0, boundary).trim().split(/\s+/);
      return {
        path: record.slice(boundary + 1),
        oid,
        kind: mode === '160000' ? 'submodule' : mode === '120000' ? 'symlink' : 'file',
        size: size === '-' ? null : Number(size),
        executable: mode === '100755',
      };
    });
}

export async function reviewedFile(root: string, sha: string, input: unknown) {
  const path = literalPath(input);
  const file = (await tree(root, sha, path)).find((entry) => entry.path === path);
  if (!file) throw Error('DELIVERY_FILE_NOT_FOUND');
  if (file.kind !== 'file') throw Error('UNSUPPORTED_DELIVERY_FILE');
  if (file.size === null || file.size > maxFileSize) throw Error('DELIVERY_FILE_TOO_LARGE');
  return { file, bytes: await gitBytes(root, 'cat-file', 'blob', file.oid) };
}

export function fileText(bytes: Buffer) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function reviewedDiff(base: Base, sha: string, input?: unknown) {
  const path = input === undefined ? [] : [literalPath(input)];
  return (
    await gitBytes(
      base.root,
      '--literal-pathspecs',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      base.sha,
      sha,
      '--',
      ...path,
    )
  ).toString('utf8');
}

export async function fileChanges(base: Base, sha: string) {
  const output = await git(
    base.root,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-status',
    '--no-renames',
    '-z',
    base.sha,
    sha,
    '--',
  );
  const records = output.split('\0');
  const files = [];
  for (let i = 0; i + 1 < records.length; i += 2) files.push({ status: records[i], path: records[i + 1] });
  return files;
}
