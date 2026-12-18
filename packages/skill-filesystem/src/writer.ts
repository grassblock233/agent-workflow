import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  isSkillName,
  isWritableSource,
  isValidSkillSource,
  type SkillDiagnostic,
  type SkillFileInfo,
  type SkillSource,
} from '@weave/skill';
import { assertSafeRelativePath, collectBundle, readBundleContents, resolveLimits, snapshotBundle, type BundleLimits } from './bundle.ts';
import { parseSkill, readFrontmatterFields } from './parse.ts';
import { SkillFsError } from './errors.ts';
import type { FilesystemRoot } from './provider.ts';

const KNOWN_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'whenToUse',
  'disable-model-invocation',
  'user-invocable',
]);

export type ManagedWriterOptions = {
  roots: readonly FilesystemRoot[];
  limits?: Partial<BundleLimits>;
  /** Import preview lifetime; defaults to 5 minutes. */
  previewTtlMs?: number;
  now?: () => number;
  idGenerator?: () => string;
  /** Called after a successful create, import or edit so the caller can refresh its catalog. */
  onChange?: (change: { source: SkillSource; id: string; action: 'create' | 'import' | 'edit' }) => void | Promise<void>;
};

export type SkillWriteResult = {
  source: SkillSource;
  id: string;
  digest: string;
  files: readonly SkillFileInfo[];
  bytes: number;
  /** Absolute path of the managed SKILL.md. */
  path: string;
};

export type ImportTarget = { source: SkillSource; id: string; path: string };

export type ImportPreview = {
  previewId: string;
  target: ImportTarget;
  /** Fingerprint of the complete source bundle. */
  digest: string;
  files: readonly SkillFileInfo[];
  bytes: number;
  issues: readonly SkillDiagnostic[];
  expiresAt: number;
};

export type ImportPreviewInput = {
  /** Local directory containing SKILL.md or a single flat `.md` file. */
  path: string;
  targetSource: SkillSource;
  targetId?: string;
};

export type ImportConfirmInput = {
  previewId: string;
  expectedDigest: string;
};

type PreviewRecord = {
  sourcePath: string;
  sourceRealPath: string;
  targetSource: SkillSource;
  targetId: string;
  digest: string;
  files: readonly SkillFileInfo[];
  bytes: number;
  issues: readonly SkillDiagnostic[];
  expiresAt: number;
};

const DEFAULT_PREVIEW_TTL_MS = 5 * 60 * 1000;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
}

function yamlKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
}

function yamlValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? undefined : encoded;
  } catch {
    return undefined;
  }
}

/** Insert unknown frontmatter fields before the closing delimiter without reformatting existing content. */
function injectFrontmatterFields(content: string, fields: Record<string, unknown>): string {
  const entries = Object.entries(fields).filter(([key]) => !KNOWN_FRONTMATTER_KEYS.has(key));
  if (entries.length === 0) return content;
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const match = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/.exec(text);
  if (match === null) return content;
  const closingStart = match[0].length - 3;
  const lines: string[] = [];
  for (const [key, value] of entries) {
    const encoded = yamlValue(value);
    if (encoded === undefined) continue;
    lines.push(`${yamlKey(key)}: ${encoded}`);
  }
  if (lines.length === 0) return text;
  const before = text.slice(0, closingStart);
  const separator = before.endsWith('\n') ? '' : '\n';
  return `${before}${separator}${lines.join('\n')}\n${text.slice(closingStart)}`;
}

export class ManagedSkillWriter {
  private readonly roots: readonly FilesystemRoot[];
  private readonly limits: BundleLimits;
  private readonly previewTtlMs: number;
  private readonly now: () => number;
  private readonly idGenerator: () => string;
  private readonly onChange?: ManagedWriterOptions['onChange'];
  private readonly previews = new Map<string, PreviewRecord>();

  constructor(options: ManagedWriterOptions) {
    this.roots = options.roots;
    for (const root of this.roots) {
      if (!isValidSkillSource(root.source)) throw new SkillFsError('SKILL_INVALID', `invalid skill source "${root.source}"`);
    }
    this.limits = resolveLimits(options.limits);
    const ttl = options.previewTtlMs ?? DEFAULT_PREVIEW_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) throw new SkillFsError('SKILL_INVALID', 'previewTtlMs must be a positive finite number');
    this.previewTtlMs = ttl;
    this.now = options.now ?? Date.now;
    this.idGenerator = options.idGenerator ?? randomUUID;
    this.onChange = options.onChange;
  }

  private writableRootPath(source: SkillSource): string {
    if (!isWritableSource(source)) throw new SkillFsError('SKILL_SOURCE_READONLY', `source "${source}" is shared and read-only`);
    const root = this.roots.find(entry => entry.source === source && isWritableSource(entry.source));
    if (root === undefined) throw new SkillFsError('SKILL_SOURCE_READONLY', `source "${source}" has no managed root`);
    return resolve(root.path);
  }

  private async ensureWritableRoot(source: SkillSource): Promise<string> {
    const path = this.writableRootPath(source);
    await mkdir(path, { recursive: true });
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', `managed skill root must not be a symbolic link: ${path}`);
    if (!info.isDirectory()) throw new SkillFsError('SKILL_CONFLICT', `managed skill root is not a directory: ${path}`);
    return realpath(path);
  }

  private async targetPaths(source: SkillSource, id: string): Promise<{ root: string; directory: string; flat: string }> {
    const root = await this.ensureWritableRoot(source);
    return { root, directory: join(root, id), flat: join(root, `${id}.md`) };
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false;
      throw error;
    }
  }

  private async assertTargetFree(paths: { directory: string; flat: string }, id: string): Promise<void> {
    if (await this.exists(paths.directory) || await this.exists(paths.flat)) {
      throw new SkillFsError('SKILL_CONFLICT', `skill "${id}" already exists in the managed source; creating or importing never overwrites`);
    }
  }

  private validateContent(source: SkillSource, id: string, content: string): void {
    if (!isSkillName(id)) throw new SkillFsError('SKILL_INVALID', `invalid skill id "${id}"`);
    const parsed = parseSkill(content, { source, id });
    if (!parsed.valid || parsed.meta === undefined) {
      throw new SkillFsError('SKILL_INVALID', `skill "${id}" has invalid metadata`, parsed.diagnostics);
    }
  }

  private async publishDirectory(root: string, targetDirectory: string, files: Map<string, Buffer>, id: string): Promise<void> {
    const tempDirectory = await mkdtemp(join(dirname(root), '.weave-skill-tmp-'));
    let published = false;
    try {
      for (const [relativePath, data] of files) {
        assertSafeRelativePath(relativePath);
        const target = join(tempDirectory, ...relativePath.split('/'));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, data, { flag: 'wx' });
      }
      if (!(await this.exists(join(tempDirectory, 'SKILL.md')))) {
        throw new SkillFsError('SKILL_INVALID', 'skill bundle has no SKILL.md');
      }
      try {
        await rename(tempDirectory, targetDirectory);
      } catch (error) {
        if (errorCode(error) === 'EEXIST' || errorCode(error) === 'ENOTEMPTY' || errorCode(error) === 'ENOTDIR' || errorCode(error) === 'EISDIR') {
          throw new SkillFsError('SKILL_CONFLICT', `skill "${id}" already exists in the managed source`);
        }
        throw error;
      }
      published = true;
    } finally {
      if (!published) await rm(tempDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async resultFor(source: SkillSource, id: string, action: 'create' | 'import' | 'edit'): Promise<SkillWriteResult> {
    const root = await this.ensureWritableRoot(source);
    const instruction = join(root, id, 'SKILL.md');
    const snapshot = await snapshotBundle(join(root, id), { limits: this.limits });
    await this.onChange?.({ source, id, action });
    return {
      source,
      id,
      digest: snapshot.digest,
      files: snapshot.files,
      bytes: snapshot.bytes,
      path: instruction,
    };
  }

  /** Create a new managed skill directory. Existing flat or directory entries conflict. */
  async create(input: { source: SkillSource; id: string; content: string }): Promise<SkillWriteResult> {
    if (!isSkillName(input.id)) throw new SkillFsError('SKILL_INVALID', `invalid skill id "${input.id}"`);
    this.validateContent(input.source, input.id, input.content);
    const paths = await this.targetPaths(input.source, input.id);
    await this.assertTargetFree(paths, input.id);
    await this.publishDirectory(paths.root, paths.directory, new Map([['SKILL.md', Buffer.from(input.content, 'utf8')]]), input.id);
    return this.resultFor(input.source, input.id, 'create');
  }

  /** Replace only SKILL.md after verifying the whole-bundle digest; unknown metadata and attachments stay. */
  async edit(input: { source: SkillSource; id: string; content: string; expectedDigest: string }): Promise<SkillWriteResult> {
    if (typeof input.expectedDigest !== 'string' || input.expectedDigest === '') {
      throw new SkillFsError('SKILL_INVALID', 'expectedDigest is required to edit a skill');
    }
    if (!isSkillName(input.id)) throw new SkillFsError('SKILL_INVALID', `invalid skill id "${input.id}"`);
    this.validateContent(input.source, input.id, input.content);
    const root = await this.ensureWritableRoot(input.source);
    const directory = join(root, input.id);
    let directoryInfo;
    try {
      directoryInfo = await lstat(directory);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') throw new SkillFsError('SKILL_NOT_FOUND', `managed skill "${input.id}" does not exist`);
      throw error;
    }
    if (directoryInfo.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', 'managed skill directory must not be a symbolic link');
    if (!directoryInfo.isDirectory()) throw new SkillFsError('SKILL_NOT_FOUND', `managed skill "${input.id}" is not a directory skill`);
    const instruction = join(directory, 'SKILL.md');
    const info = await lstat(instruction).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') throw new SkillFsError('SKILL_NOT_FOUND', `managed skill "${input.id}" has no SKILL.md`);
      throw error;
    });
    if (info.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', 'SKILL.md must not be a symbolic link');
    if (!info.isFile()) throw new SkillFsError('SKILL_SPECIAL_FILE', 'SKILL.md must be a regular file');
    const current = await snapshotBundle(directory, { limits: this.limits });
    if (current.digest !== input.expectedDigest) {
      throw new SkillFsError('SKILL_DIGEST_CHANGED', 'skill changed since it was read; reload before editing', { currentDigest: current.digest });
    }
    const oldContent = await readFile(instruction, 'utf8');
    const oldFields = readFrontmatterFields(oldContent) ?? {};
    const newFields = readFrontmatterFields(input.content) ?? {};
    const preserved: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(oldFields)) {
      if (!KNOWN_FRONTMATTER_KEYS.has(key) && !Object.hasOwn(newFields, key)) preserved[key] = value;
    }
    const nextContent = injectFrontmatterFields(input.content, preserved);
    // Validate the merged result as well; preserving a field must not produce invalid metadata.
    this.validateContent(input.source, input.id, nextContent);
    const tempPath = join(root, `.weave-skill-tmp-${this.idGenerator()}`);
    let wrote = false;
    try {
      const handle = await open(tempPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      try {
        await handle.writeFile(nextContent, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      wrote = true;
      const again = await lstat(instruction);
      if (again.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', 'SKILL.md must not be a symbolic link');
      await rename(tempPath, instruction);
      wrote = false;
    } finally {
      if (wrote) await rm(tempPath, { force: true }).catch(() => undefined);
    }
    return this.resultFor(input.source, input.id, 'edit');
  }

  /** Build a fingerprinted import preview. Issues are returned; confirmation rejects changed or invalid sources. */
  async previewImport(input: ImportPreviewInput): Promise<ImportPreview> {
    if (!isValidSkillSource(input.targetSource)) throw new SkillFsError('SKILL_INVALID', `invalid target source "${input.targetSource}"`);
    if (!isWritableSource(input.targetSource)) throw new SkillFsError('SKILL_SOURCE_READONLY', `target source "${input.targetSource}" is read-only`);
    const root = this.writableRootPath(input.targetSource);
    const sourcePath = resolve(input.path);
    let sourceInfo;
    try {
      sourceInfo = await lstat(sourcePath);
    } catch (error) {
      throw new SkillFsError('SKILL_NOT_FOUND', `import source is not readable: ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (sourceInfo.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', 'import source must not be a symbolic link');
    const sourceRealPath = await realpath(sourcePath);
    const bundle = await (async () => {
      try {
        return await collectBundle(sourcePath, { limits: this.limits });
      } catch (error) {
        throw error instanceof SkillFsError ? error : new SkillFsError('SKILL_READ_FAILED', `cannot read import source: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
    const issues: SkillDiagnostic[] = [...bundle.issues];
    const instructionPath = sourceInfo.isFile() ? sourcePath : join(sourcePath, 'SKILL.md');
    let content = '';
    try {
      content = (await readFile(instructionPath, 'utf8'));
    } catch {
      issues.push({ code: 'SKILL_NOT_FOUND', message: 'import source has no readable SKILL.md', path: instructionPath });
    }
    let metaName: string | undefined;
    if (content !== '') {
      const parsed = parseSkill(content, { source: input.targetSource, path: instructionPath });
      metaName = parsed.meta?.name;
      for (const diagnostic of parsed.diagnostics) issues.push({ ...diagnostic, source: input.targetSource, path: instructionPath });
    }
    const fallbackId = sourceInfo.isFile()
      ? sourcePath.split(/[\\/]/).pop()!.replace(/\.md$/i, '')
      : sourcePath.split(/[\\/]/).pop()!.replace(/[\\/]+$/, '');
    const targetId = input.targetId ?? metaName ?? fallbackId;
    if (!isSkillName(targetId)) {
      issues.push({ code: 'SKILL_INVALID_NAME', message: `import target id "${targetId}" is not a valid skill name`, source: input.targetSource, id: targetId });
    }
    if (metaName !== undefined && metaName !== targetId) {
      issues.push({ code: 'SKILL_NAME_MISMATCH', message: `skill name "${metaName}" must match import target id "${targetId}"`, source: input.targetSource, id: targetId, path: instructionPath });
    }
    const targetDirectory = join(root, targetId);
    const targetFlat = join(root, `${targetId}.md`);
    if (await this.exists(targetDirectory) || await this.exists(targetFlat)) {
      issues.push({ code: 'SKILL_CONFLICT', message: `skill "${targetId}" already exists in source "${input.targetSource}"`, source: input.targetSource, id: targetId, path: targetDirectory });
    }
    const previewId = this.idGenerator();
    const expiresAt = this.now() + this.previewTtlMs;
    const record: PreviewRecord = {
      sourcePath,
      sourceRealPath,
      targetSource: input.targetSource,
      targetId,
      digest: bundle.digest,
      files: bundle.files,
      bytes: bundle.bytes,
      issues,
      expiresAt,
    };
    this.previews.set(previewId, record);
    return {
      previewId,
      target: { source: input.targetSource, id: targetId, path: targetDirectory },
      digest: bundle.digest,
      files: bundle.files,
      bytes: bundle.bytes,
      issues,
      expiresAt,
    };
  }

  /** Confirm a preview after re-reading the source and verifying its fingerprint. */
  async confirmImport(input: ImportConfirmInput): Promise<SkillWriteResult> {
    const record = this.previews.get(input.previewId);
    if (record === undefined) throw new SkillFsError('SKILL_PREVIEW_NOT_FOUND', 'import preview was not found; create a new preview');
    if (this.now() > record.expiresAt) {
      this.previews.delete(input.previewId);
      throw new SkillFsError('SKILL_PREVIEW_EXPIRED', 'import preview has expired; create a new preview');
    }
    if (input.expectedDigest !== record.digest) {
      this.previews.delete(input.previewId);
      throw new SkillFsError('SKILL_DIGEST_CHANGED', 'expected digest does not match the preview; create a new preview', { currentDigest: record.digest });
    }
    let sourceRealPath: string;
    try {
      const info = await lstat(record.sourcePath);
      if (info.isSymbolicLink()) throw new Error('source became a symbolic link');
      sourceRealPath = await realpath(record.sourcePath);
    } catch (error) {
      this.previews.delete(input.previewId);
      throw new SkillFsError('SKILL_DIGEST_CHANGED', `import source changed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (sourceRealPath !== record.sourceRealPath) {
      this.previews.delete(input.previewId);
      throw new SkillFsError('SKILL_DIGEST_CHANGED', 'import source location changed; create a new preview');
    }
    let bundle;
    try {
      bundle = await readBundleContents(record.sourcePath, { limits: this.limits });
    } catch (error) {
      this.previews.delete(input.previewId);
      throw new SkillFsError('SKILL_DIGEST_CHANGED', `import source changed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (bundle.digest !== record.digest) {
      this.previews.delete(input.previewId);
      throw new SkillFsError('SKILL_DIGEST_CHANGED', 'import source content changed since preview; create a new preview', { currentDigest: bundle.digest });
    }
    const skillMd = bundle.contents.get('SKILL.md');
    if (skillMd === undefined) {
      throw new SkillFsError('SKILL_INVALID', 'import source has no SKILL.md');
    }
    this.validateContent(record.targetSource, record.targetId, skillMd.toString('utf8'));
    const root = await this.ensureWritableRoot(record.targetSource);
    const targetPaths = { root, directory: join(root, record.targetId), flat: join(root, `${record.targetId}.md`) };
    await this.assertTargetFree(targetPaths, record.targetId);
    await this.publishDirectory(root, targetPaths.directory, bundle.contents, record.targetId);
    this.previews.delete(input.previewId);
    return this.resultFor(record.targetSource, record.targetId, 'import');
  }

  /** Drop previews without confirming them. */
  clearPreviews(): void {
    this.previews.clear();
  }
}

export function createManagedWriter(options: ManagedWriterOptions): ManagedSkillWriter {
  return new ManagedSkillWriter(options);
}
