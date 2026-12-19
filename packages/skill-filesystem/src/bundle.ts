import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { bundleDigest, contentDigest, type SkillDiagnostic, type SkillFileInfo } from '@weave/skill';
import { SkillFsError } from './errors.ts';

export type BundleLimits = {
  maxFiles: number;
  maxTotalBytes: number;
  maxSkillFileBytes: number;
};

export const DEFAULT_BUNDLE_LIMITS: BundleLimits = Object.freeze({
  maxFiles: 256,
  maxTotalBytes: 8 * 1024 * 1024,
  maxSkillFileBytes: 256 * 1024,
});

export type SnapshotOptions = {
  limits?: Partial<BundleLimits>;
  readFile?: (path: string) => Promise<Buffer>;
};

export type BundleSnapshot = {
  digest: string;
  files: readonly SkillFileInfo[];
  bytes: number;
  fileCount: number;
  /** True when the bundle came from a single flat `*.md` file rather than a directory. */
  flat: boolean;
};

export type BundleEntryInput = { path: string; content: string | Uint8Array };

export type CollectedBundle = BundleSnapshot & {
  issues: SkillDiagnostic[];
  /** File bytes keyed by relative path; only populated when requested. */
  contents?: Map<string, Buffer>;
};

export function resolveLimits(limits?: Partial<BundleLimits>): BundleLimits {
  const resolved = { ...DEFAULT_BUNDLE_LIMITS, ...limits };
  for (const key of ['maxFiles', 'maxTotalBytes', 'maxSkillFileBytes'] as const) {
    const value = resolved[key];
    if (!Number.isSafeInteger(value) || value < 1) throw new SkillFsError('SKILL_INVALID', `${key} must be a positive safe integer`);
  }
  return resolved;
}

export function assertSafeRelativePath(path: string): string {
  if (path === '' || path.includes('\0')) throw new SkillFsError('SKILL_PATH_DENIED', 'bundle path must be non-empty and must not contain NUL');
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) throw new SkillFsError('SKILL_PATH_DENIED', `bundle path "${path}" must be relative`);
  if (path.includes('\\')) throw new SkillFsError('SKILL_PATH_DENIED', `bundle path "${path}" must use / separators`);
  const segments = path.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new SkillFsError('SKILL_PATH_DENIED', `bundle path "${path}" must not contain empty, . or .. segments`);
  }
  return path;
}

export function isBinary(data: Uint8Array): boolean {
  if (data.includes(0)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
    return false;
  } catch {
    return true;
  }
}

function sortFiles(files: SkillFileInfo[]): SkillFileInfo[] {
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
}

function entryFromBytes(path: string, data: Buffer): SkillFileInfo {
  const binary = isBinary(data);
  return {
    path,
    bytes: data.byteLength,
    digest: contentDigest(data),
    ...(binary ? { binary: true } : {}),
  };
}

function inputBytes(content: string | Uint8Array): Buffer {
  return typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
}

/** Snapshot an in-memory list of bundle entries. Paths are validated and sorted by UTF-8 bytes. */
export function snapshotEntries(entries: readonly BundleEntryInput[], options: SnapshotOptions = {}): BundleSnapshot {
  const limits = resolveLimits(options.limits);
  if (entries.length > limits.maxFiles) {
    throw new SkillFsError('SKILL_TOO_MANY_FILES', `bundle has ${entries.length} files; the limit is ${limits.maxFiles}`);
  }
  const seen = new Set<string>();
  const files: SkillFileInfo[] = [];
  let bytes = 0;
  let hasSkillMd = false;
  for (const entry of entries) {
    const path = assertSafeRelativePath(entry.path);
    if (seen.has(path)) throw new SkillFsError('SKILL_CONFLICT', `duplicate bundle path "${path}"`);
    seen.add(path);
    const data = inputBytes(entry.content);
    if (path === 'SKILL.md') {
      hasSkillMd = true;
      if (data.byteLength > limits.maxSkillFileBytes) {
        throw new SkillFsError('SKILL_INSTRUCTION_TOO_LARGE', `SKILL.md is ${data.byteLength} bytes; the limit is ${limits.maxSkillFileBytes}`);
      }
    }
    bytes += data.byteLength;
    if (bytes > limits.maxTotalBytes) {
      throw new SkillFsError('SKILL_BUNDLE_TOO_LARGE', `bundle exceeds the ${limits.maxTotalBytes}-byte limit`);
    }
    files.push(entryFromBytes(path, data));
  }
  if (!hasSkillMd) throw new SkillFsError('SKILL_NOT_FOUND', 'skill bundle has no SKILL.md');
  sortFiles(files);
  return { digest: bundleDigest(files), files, bytes, fileCount: files.length, flat: false };
}

/** Read one file without following a symbolic link at the final path component. */
export async function readFileNoFollow(path: string, read: (path: string) => Promise<Buffer> = readFile): Promise<Buffer> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', `symbolic link is not allowed: ${path}`);
  if (!info.isFile()) throw new SkillFsError('SKILL_SPECIAL_FILE', `only regular files are allowed: ${path}`);
  if (read !== readFile) {
    // Injected readers are used by tests to control read order/content; still verify the final path type.
    return read(path);
  }
  const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new SkillFsError('SKILL_SPECIAL_FILE', `only regular files are allowed: ${path}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

type WalkIssue = { path: string; diagnostic: SkillDiagnostic };

type WalkResult = {
  files: SkillFileInfo[];
  bytes: number;
  issues: SkillDiagnostic[];
  contents?: Map<string, Buffer>;
  flat: boolean;
};

async function walkBundle(
  target: string,
  limits: BundleLimits,
  options: { readFile?: (path: string) => Promise<Buffer>; contents?: boolean; lenient: boolean },
): Promise<WalkResult> {
  const issues: SkillDiagnostic[] = [];
  const files: SkillFileInfo[] = [];
  const contents = options.contents === true ? new Map<string, Buffer>() : undefined;
  let bytes = 0;
  const read = options.readFile ?? readFile;
  const recordIssue = (path: string, diagnostic: SkillDiagnostic): void => {
    issues.push({ ...diagnostic, path });
    if (!options.lenient) throw new SkillFsError(diagnostic.code as never, diagnostic.message, { path });
  };
  const addFile = async (relativePath: string, absolutePath: string): Promise<void> => {
    assertSafeRelativePath(relativePath);
    let info;
    try {
      info = await lstat(absolutePath);
    } catch (error) {
      recordIssue(relativePath, { code: 'SKILL_READ_FAILED', message: `cannot stat file: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    if (info.isSymbolicLink()) {
      recordIssue(relativePath, { code: 'SKILL_SYMLINK_DENIED', message: 'symbolic links are not allowed in a skill bundle' });
      return;
    }
    if (!info.isFile()) {
      recordIssue(relativePath, { code: 'SKILL_SPECIAL_FILE', message: 'only regular files are allowed in a skill bundle' });
      return;
    }
    if (files.length + 1 > limits.maxFiles) {
      recordIssue(relativePath, { code: 'SKILL_TOO_MANY_FILES', message: `bundle exceeds the ${limits.maxFiles}-file limit` });
      return;
    }
    let data: Buffer;
    try {
      data = await readFileNoFollow(absolutePath, read);
    } catch (error) {
      if (error instanceof SkillFsError) {
        recordIssue(relativePath, { code: error.code, message: error.message });
      } else {
        recordIssue(relativePath, { code: 'SKILL_READ_FAILED', message: `cannot read file: ${error instanceof Error ? error.message : String(error)}` });
      }
      return;
    }
    if (relativePath === 'SKILL.md' && data.byteLength > limits.maxSkillFileBytes) {
      recordIssue(relativePath, { code: 'SKILL_INSTRUCTION_TOO_LARGE', message: `SKILL.md is ${data.byteLength} bytes; the limit is ${limits.maxSkillFileBytes}` });
      return;
    }
    if (bytes + data.byteLength > limits.maxTotalBytes) {
      recordIssue(relativePath, { code: 'SKILL_BUNDLE_TOO_LARGE', message: `bundle exceeds the ${limits.maxTotalBytes}-byte limit` });
      return;
    }
    bytes += data.byteLength;
    files.push(entryFromBytes(relativePath, data));
    contents?.set(relativePath, data);
  };

  let rootInfo;
  try {
    rootInfo = await lstat(target);
  } catch (error) {
    throw new SkillFsError('SKILL_NOT_FOUND', `skill path is not readable: ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (rootInfo.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', `symbolic link is not allowed: ${target}`);
  if (rootInfo.isFile()) {
    await addFile('SKILL.md', target);
    if (files.length === 0) {
      if (issues.length > 0) throw new SkillFsError(issues[0]!.code as never, issues[0]!.message, { path: target });
      throw new SkillFsError('SKILL_NOT_FOUND', 'skill file is missing');
    }
    return { files: sortFiles(files), bytes, issues, ...(contents === undefined ? {} : { contents }), flat: true };
  }
  if (!rootInfo.isDirectory()) throw new SkillFsError('SKILL_SPECIAL_FILE', `skill path must be a directory or regular file: ${target}`);

  const walk = async (directory: string, relativeDirectory: string, depth: number): Promise<void> => {
    if (depth > 16) {
      recordIssue(relativeDirectory || '.', { code: 'SKILL_PATH_DENIED', message: 'bundle directory nesting is limited to 16 levels' });
      return;
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      recordIssue(relativeDirectory || '.', { code: 'SKILL_READ_FAILED', message: `cannot list directory: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    const sorted = entries.map(entry => entry.name).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    const dirents = new Map(entries.map(entry => [entry.name, entry]));
    for (const name of sorted) {
      const dirent = dirents.get(name)!;
      const absolute = join(directory, name);
      const relativePath = relativeDirectory === '' ? name : `${relativeDirectory}/${name}`;
      if (dirent.isSymbolicLink()) {
        recordIssue(relativePath, { code: 'SKILL_SYMLINK_DENIED', message: 'symbolic links are not allowed in a skill bundle' });
        continue;
      }
      if (dirent.isDirectory()) {
        await walk(absolute, relativePath, depth + 1);
        continue;
      }
      if (dirent.isFile()) {
        await addFile(relativePath, absolute);
        continue;
      }
      recordIssue(relativePath, { code: 'SKILL_SPECIAL_FILE', message: 'only regular files and directories are allowed in a skill bundle' });
    }
  };
  await walk(target, '', 0);
  if (!files.some(file => file.path === 'SKILL.md')) {
    recordIssue('SKILL.md', { code: 'SKILL_NOT_FOUND', message: 'skill directory has no readable SKILL.md' });
  }
  return { files: sortFiles(files), bytes, issues, ...(contents === undefined ? {} : { contents }), flat: false };
}

/** Snapshot a directory or flat markdown file. Rejects links, special files and limit violations. */
export async function snapshotBundle(target: string, options: SnapshotOptions = {}): Promise<BundleSnapshot> {
  const limits = resolveLimits(options.limits);
  const walked = await walkBundle(target, limits, { ...(options.readFile === undefined ? {} : { readFile: options.readFile }), lenient: false });
  return {
    digest: bundleDigest(walked.files),
    files: walked.files,
    bytes: walked.bytes,
    fileCount: walked.files.length,
    flat: walked.flat,
  };
}

/** Lenient snapshot used by import preview: issues are returned instead of thrown for rejected entries. */
export async function collectBundle(target: string, options: SnapshotOptions = {}): Promise<CollectedBundle> {
  const limits = resolveLimits(options.limits);
  const walked = await walkBundle(target, limits, { ...(options.readFile === undefined ? {} : { readFile: options.readFile }), lenient: true });
  return {
    digest: bundleDigest(walked.files),
    files: walked.files,
    bytes: walked.bytes,
    fileCount: walked.files.length,
    flat: walked.flat,
    issues: walked.issues,
  };
}

/** Load every bundle entry into memory for a preview-confirmed copy. */
export async function readBundleContents(target: string, options: SnapshotOptions = {}): Promise<CollectedBundle & { contents: Map<string, Buffer> }> {
  const limits = resolveLimits(options.limits);
  const walked = await walkBundle(target, limits, { ...(options.readFile === undefined ? {} : { readFile: options.readFile }), contents: true, lenient: false });
  return {
    digest: bundleDigest(walked.files),
    files: walked.files,
    bytes: walked.bytes,
    fileCount: walked.files.length,
    flat: walked.flat,
    issues: walked.issues,
    contents: walked.contents ?? new Map(),
  };
}

/** Resolve a requested relative resource path and verify no path segment is a symbolic link. */
export async function resolveBundleResource(directory: string, relativePath: string): Promise<string> {
  assertSafeRelativePath(relativePath);
  const rootReal = await realpath(directory);
  let current = rootReal;
  for (const segment of relativePath.split('/')) {
    current = join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', `resource path crosses a symbolic link: ${relativePath}`);
  }
  const info = await lstat(current);
  if (!info.isFile()) throw new SkillFsError('SKILL_SPECIAL_FILE', `resource is not a regular file: ${relativePath}`);
  const targetReal = await realpath(current);
  const rel = relative(rootReal, targetReal);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw new SkillFsError('SKILL_PATH_DENIED', `resource path escapes the skill directory: ${relativePath}`);
  }
  return current;
}

/** Verify that an entry path stays inside one of the configured real roots. */
export async function assertWithinRoot(target: string, roots: readonly string[]): Promise<void> {
  const targetReal = await realpath(target);
  for (const root of roots) {
    let rootReal: string;
    try {
      rootReal = await realpath(root);
    } catch {
      continue;
    }
    const rel = relative(rootReal, targetReal);
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) return;
  }
  throw new SkillFsError('SKILL_PATH_DENIED', `skill path is outside its configured roots: ${basename(target)}`);
}
