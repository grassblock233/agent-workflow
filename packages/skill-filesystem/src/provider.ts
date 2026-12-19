import { lstatSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  isSkillName,
  isWritableSource,
  isValidSkillSource,
  sourceTier,
  skillKey,
  contentDigest,
  type SkillCandidate,
  type SkillDefinition,
  type SkillDiagnostic,
  type SkillFileInfo,
  type SkillListOptions,
  type SkillProvider,
  type SkillProviderObservation,
  type SkillSource,
} from '@weave/skill';
import { readFileNoFollow, resolveLimits, snapshotBundle, assertWithinRoot, resolveBundleResource, type BundleLimits, type SnapshotOptions } from './bundle.ts';
import { parseSkill } from './parse.ts';
import { SkillFsError } from './errors.ts';
import { watchRoots, type RootWatcher, type RootWatcherOptions } from './watch.ts';

export type FilesystemRoot = {
  source: SkillSource;
  path: string;
  /** Default roots may be missing; explicit custom roots are required unless optional is true. */
  optional?: boolean;
  /** Explicit order for custom sources; lower values win. */
  order?: number;
  /** Writable managed roots are project and local by default. */
  writable?: boolean;
};

export type FilesystemProviderOptions = {
  roots: readonly FilesystemRoot[];
  limits?: Partial<BundleLimits>;
  providerName?: string;
  watch?: { settleMs?: number } | false;
  /** Injectable reader used by tests to control read order and content; defaults to fs.readFile. */
  readFile?: (path: string) => Promise<Buffer>;
};

export type FilesystemSnapshot = SkillProviderObservation & {
  revision: number;
  signature: string;
};

export type FilesystemWatchHandle = {
  close(): void;
  readonly active: boolean;
};

export type ResourceRead =
  | { path: string; bytes: number; binary: false; text: string }
  | { path: string; bytes: number; binary: true; unsupported: true };

type Locator = {
  kind: 'dir' | 'flat';
  path: string;
  root: string;
  source: SkillSource;
  id: string;
};

const SOURCE_ORDER: Record<string, number> = {
  project: 0,
  'project-agents': 1,
  local: 3,
  'user-agents': 4,
  builtin: 5,
};

function rootTier(source: SkillSource): number {
  return source.startsWith('custom:') ? 2 : SOURCE_ORDER[source] ?? 6;
}

function normaliseRoot(root: FilesystemRoot, index: number): FilesystemRoot & { index: number; order: number } {
  if (!isValidSkillSource(root.source)) throw new SkillFsError('SKILL_INVALID', `invalid skill source "${root.source}"`);
  if (typeof root.path !== 'string' || root.path.trim() === '') throw new SkillFsError('SKILL_INVALID', 'skill root path must be a non-empty string');
  const optional = root.optional ?? !root.source.startsWith('custom:');
  return {
    ...root,
    path: resolve(root.path),
    optional,
    index,
    order: root.order ?? index,
  };
}

function diagnosticFromError(error: unknown, context: { source?: string; id?: string; path?: string }): SkillDiagnostic {
  const code = error instanceof SkillFsError ? error.code : 'SKILL_READ_FAILED';
  const message = error instanceof Error ? error.message : String(error);
  return { code, message, ...context };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
}

export class FilesystemSkillProvider implements SkillProvider {
  readonly name: string;
  readonly sources: readonly SkillSource[];
  private readonly roots: readonly (FilesystemRoot & { index: number; order: number })[];
  private readonly limits: BundleLimits;
  private readonly read: (path: string) => Promise<Buffer>;
  private readonly watchConfig: false | { settleMs?: number };
  private cached?: FilesystemSnapshot;
  private signature = '';
  private revision = 0;
  private scanSequence = 0;
  private readonly listeners = new Set<(snapshot: FilesystemSnapshot) => void>();
  private readonly watchDiagnostics = new Map<string, SkillDiagnostic>();
  private watcher?: RootWatcher;
  private disposed = false;

  constructor(options: FilesystemProviderOptions) {
    if (options.roots.length === 0) throw new SkillFsError('SKILL_INVALID', 'filesystem provider requires at least one root');
    this.name = options.providerName ?? 'filesystem';
    this.limits = resolveLimits(options.limits);
    this.read = options.readFile ?? readFile;
    this.watchConfig = options.watch ?? {};
    const normalised = options.roots.map(normaliseRoot);
    normalised.sort((a, b) => rootTier(a.source) - rootTier(b.source) || a.order - b.order || a.index - b.index);
    this.roots = normalised;
    this.sources = [...new Set(this.roots.map(root => root.source))];
  }

  /** Configured roots in scan priority order. */
  configuredRoots(): readonly FilesystemRoot[] {
    return this.roots.map(({ index: _index, order: _order, ...root }) => root);
  }

  async list(_options?: SkillListOptions): Promise<SkillProviderObservation> {
    const snapshot = this.cached ?? await this.refresh();
    return { candidates: snapshot.candidates, complete: snapshot.complete, diagnostics: snapshot.diagnostics };
  }

  /** Current cached snapshot without rescanning, if any. */
  snapshot(): FilesystemSnapshot | undefined {
    return this.cached;
  }

  private async scan(): Promise<Omit<FilesystemSnapshot, 'revision' | 'signature'>> {
    const candidates: SkillCandidate[] = [];
    const diagnostics: SkillDiagnostic[] = [];
    let complete = true;
    const seenRoots = new Map<string, { source: SkillSource; path: string }>();
    const rootRealPaths = new Map<FilesystemRoot, string>();
    let rootPosition = 0;

    for (const root of this.roots) {
      rootPosition += 1;
      const priority = rootPosition;
      let realRoot: string;
      try {
        const info = await lstat(root.path);
        if (!info.isDirectory() && !info.isSymbolicLink()) {
          if (root.optional === true) continue;
          complete = false;
          diagnostics.push({ code: 'SKILL_ROOT_UNREADABLE', message: `skill root is not a directory: ${root.path}`, source: root.source, path: root.path });
          continue;
        }
        realRoot = await realpath(root.path);
        const realInfo = await lstat(realRoot);
        if (!realInfo.isDirectory()) {
          if (root.optional === true) continue;
          complete = false;
          diagnostics.push({ code: 'SKILL_ROOT_UNREADABLE', message: `skill root is not a directory: ${root.path}`, source: root.source, path: root.path });
          continue;
        }
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          if (root.optional === true) continue;
          complete = false;
          diagnostics.push({ code: 'SKILL_ROOT_UNREADABLE', message: `explicit skill root is missing or unreadable: ${root.path}`, source: root.source, path: root.path, retryable: true });
          continue;
        }
        complete = false;
        diagnostics.push({ code: 'SKILL_ROOT_UNREADABLE', message: `cannot read skill root: ${error instanceof Error ? error.message : String(error)}`, source: root.source, path: root.path, retryable: true });
        continue;
      }
      const duplicate = seenRoots.get(realRoot);
      if (duplicate !== undefined) {
        diagnostics.push({
          code: 'SKILL_ROOT_DUPLICATE',
          message: `skill root "${root.path}" (${root.source}) resolves to the same path as root (${duplicate.source}); only the higher-priority root is scanned`,
          source: root.source,
          path: root.path,
        });
        continue;
      }
      seenRoots.set(realRoot, { source: root.source, path: root.path });
      rootRealPaths.set(root, realRoot);

      let entries;
      try {
        entries = await readdir(realRoot, { withFileTypes: true });
      } catch (error) {
        complete = false;
        diagnostics.push({ code: 'SKILL_ROOT_UNREADABLE', message: `cannot list skill root: ${error instanceof Error ? error.message : String(error)}`, source: root.source, path: root.path, retryable: true });
        continue;
      }
      const sortedEntries = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')));
      const rootCandidates: SkillCandidate[] = [];
      for (const entry of sortedEntries) {
        const absolute = join(realRoot, entry.name);
        let info;
        try {
          info = await lstat(absolute);
        } catch (error) {
          diagnostics.push({ ...diagnosticFromError(error, { source: root.source, path: absolute }), code: 'SKILL_READ_FAILED' });
          continue;
        }
        if (info.isSymbolicLink()) {
          diagnostics.push({
            code: 'SKILL_SYMLINK_DENIED',
            message: 'symbolic links are not followed when discovering skills',
            source: root.source,
            path: absolute,
          });
          continue;
        }
        if (info.isFile() && entry.name.endsWith('.md')) {
          const id = entry.name.slice(0, -3);
          if (!isSkillName(id)) {
            diagnostics.push({ code: 'SKILL_INVALID_NAME', message: `flat skill file name "${entry.name}" is not a valid skill name`, source: root.source, id, path: absolute });
            continue;
          }
          const candidate = await this.readCandidate(root, { kind: 'flat', path: absolute, root: realRoot, source: root.source, id }, priority, diagnostics);
          if (candidate !== undefined) rootCandidates.push(candidate);
          continue;
        }
        if (info.isDirectory()) {
          const instruction = join(absolute, 'SKILL.md');
          let instructionInfo;
          try {
            instructionInfo = await lstat(instruction);
          } catch (error) {
            if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') continue;
            diagnostics.push({ ...diagnosticFromError(error, { source: root.source, path: instruction }), code: 'SKILL_READ_FAILED' });
            continue;
          }
          if (instructionInfo.isSymbolicLink()) {
            diagnostics.push({ code: 'SKILL_SYMLINK_DENIED', message: 'SKILL.md must not be a symbolic link', source: root.source, path: instruction });
            continue;
          }
          if (!instructionInfo.isFile()) {
            diagnostics.push({ code: 'SKILL_SPECIAL_FILE', message: 'SKILL.md must be a regular file', source: root.source, path: instruction });
            continue;
          }
          if (!isSkillName(entry.name)) {
            diagnostics.push({ code: 'SKILL_INVALID_NAME', message: `skill directory name "${entry.name}" is not a valid skill name`, source: root.source, id: entry.name, path: absolute });
            continue;
          }
          const candidate = await this.readCandidate(root, { kind: 'dir', path: absolute, root: realRoot, source: root.source, id: entry.name }, priority, diagnostics);
          if (candidate !== undefined) rootCandidates.push(candidate);
          continue;
        }
        if (entry.name.endsWith('.md')) {
          diagnostics.push({ code: 'SKILL_SPECIAL_FILE', message: 'only regular files can provide flat skills', source: root.source, path: absolute });
        }
      }
      const byId = new Map<string, SkillCandidate[]>();
      for (const candidate of rootCandidates) {
        const list = byId.get(candidate.id);
        if (list === undefined) byId.set(candidate.id, [candidate]);
        else list.push(candidate);
      }
      for (const [id, group] of byId) {
        if (group.length <= 1) continue;
        diagnostics.push({
          code: 'SKILL_NAME_CONFLICT',
          message: `skill "${id}" has both a flat file and a directory in the same root: ${group.map(item => item.path ?? item.skillKey).join(', ')}`,
          source: root.source,
          id,
          references: group.map(item => ({ source: item.source, id: item.id, ...(item.path === undefined ? {} : { path: item.path }) })),
        });
      }
      candidates.push(...rootCandidates);
    }

    for (const watchDiagnostic of this.watchDiagnostics.values()) diagnostics.push(watchDiagnostic);
    candidates.sort((a, b) => {
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      if (a.source !== b.source) return a.source < b.source ? -1 : 1;
      return (a.path ?? '') < (b.path ?? '') ? -1 : (a.path ?? '') > (b.path ?? '') ? 1 : 0;
    });
    return { candidates, complete, diagnostics };
  }

  private async readCandidate(
    root: FilesystemRoot,
    locator: Locator,
    priority: number,
    diagnostics: SkillDiagnostic[],
  ): Promise<SkillCandidate | undefined> {
    const instructionPath = locator.kind === 'flat' ? locator.path : join(locator.path, 'SKILL.md');
    let contentBytes: Buffer;
    try {
      contentBytes = await readFileNoFollow(instructionPath, this.read);
    } catch (error) {
      diagnostics.push(diagnosticFromError(error, { source: root.source, id: locator.id, path: instructionPath }));
      return undefined;
    }
    const content = contentBytes.toString('utf8');
    if (contentBytes.includes(0)) {
      diagnostics.push({ code: 'SKILL_INVALID', message: 'SKILL.md must be UTF-8 text', source: root.source, id: locator.id, path: instructionPath });
      return undefined;
    }
    const parsed = parseSkill(content, { source: root.source, id: locator.id, path: instructionPath });
    if (!parsed.valid || parsed.meta === undefined) {
      diagnostics.push(...parsed.diagnostics.map(item => ({ ...item, source: root.source, id: locator.id, path: instructionPath })));
      return undefined;
    }
    let snapshot;
    try {
      snapshot = await snapshotBundle(locator.kind === 'flat' ? locator.path : locator.path, { limits: this.limits, readFile: this.read });
    } catch (error) {
      diagnostics.push(diagnosticFromError(error, { source: root.source, id: locator.id, path: instructionPath }));
      return undefined;
    }
    const resources: SkillFileInfo[] = locator.kind === 'flat' ? [] : snapshot.files.filter(file => file.path !== 'SKILL.md');
    return {
      source: locator.source,
      id: locator.id,
      skillKey: skillKey(locator.source, locator.id),
      provider: this.name,
      meta: parsed.meta,
      digest: snapshot.digest,
      files: snapshot.files,
      resources,
      path: instructionPath,
      locator,
      priority,
    };
  }

  /** Rescan all roots. Older overlapping scans are discarded by sequence number. */
  async refresh(options?: { signal?: AbortSignal }): Promise<FilesystemSnapshot> {
    if (this.disposed) {
      if (this.cached !== undefined) return this.cached;
      throw new SkillFsError('SKILL_READ_FAILED', 'filesystem provider is disposed');
    }
    const sequence = ++this.scanSequence;
    const scanned = await this.scan();
    if (sequence !== this.scanSequence) {
      if (this.cached !== undefined) return this.cached;
    }
    if (options?.signal?.aborted === true) throw new DOMException('skill refresh aborted', 'AbortError');
    const signature = contentDigest(JSON.stringify({
      complete: scanned.complete,
      candidates: scanned.candidates.map(candidate => ({
        source: candidate.source,
        id: candidate.id,
        provider: candidate.provider,
        digest: candidate.digest,
        path: candidate.path ?? null,
        description: candidate.meta.description,
        whenToUse: candidate.meta.whenToUse ?? null,
        disable: candidate.meta.disableModelInvocation,
        user: candidate.meta.userInvocable,
        metadata: candidate.meta.metadata,
        files: candidate.files,
      })),
      diagnostics: scanned.diagnostics.map(item => `${item.code}\0${item.source ?? ''}\0${item.id ?? ''}\0${item.path ?? ''}\0${item.message}`).sort(),
    }));
    const hadCached = this.cached !== undefined;
    if (!hadCached || signature !== this.signature) {
      this.signature = signature;
      this.revision += 1;
      this.cached = { ...scanned, revision: this.revision, signature };
      if (hadCached) {
        for (const listener of this.listeners) {
          try {
            listener(this.cached);
          } catch {
            // Listener failures must not break scanning.
          }
        }
      }
    } else {
      this.cached = { ...scanned, revision: this.revision, signature };
    }
    return this.cached!;
  }

  /** Subscribe to changed snapshots (including manual refreshes) and optionally start watching roots. */
  watch(listener: (snapshot: FilesystemSnapshot) => void, options: RootWatcherOptions | { settleMs?: number; signal?: AbortSignal; onDiagnostic?: (diagnostic: SkillDiagnostic) => void } = {}): FilesystemWatchHandle {
    const provider = this;
    this.listeners.add(listener);
    if (this.watchConfig !== false && this.watcher === undefined) this.startRootWatcher(options);
    return {
      close: () => {
        provider.listeners.delete(listener);
        if (provider.listeners.size === 0) {
          provider.watcher?.close();
          provider.watcher = undefined;
        }
      },
      get active() {
        return !provider.disposed && (provider.watcher?.active ?? false);
      },
    };
  }

  private startRootWatcher(options: { settleMs?: number; signal?: AbortSignal; onDiagnostic?: (diagnostic: SkillDiagnostic) => void }): void {
    const existingRoots = this.roots.map(root => root.path).filter((path) => {
      try {
        return lstatSync(path).isDirectory();
      } catch {
        return false;
      }
    });
    this.watcher = watchRoots(existingRoots, {
      settleMs: options.settleMs ?? (this.watchConfig === false ? undefined : this.watchConfig.settleMs),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onChange: () => {
        void this.refresh();
      },
      onDiagnostic: (diagnostic) => {
        this.watchDiagnostics.set(diagnostic.path ?? diagnostic.message, diagnostic);
        options.onDiagnostic?.(diagnostic);
        void this.refresh();
      },
    });
  }

  async resolve(candidate: SkillCandidate, options: SkillListOptions = {}): Promise<SkillDefinition | undefined> {
    options.signal?.throwIfAborted();
    const locator = candidate.locator as Locator | undefined;
    if (locator === undefined || (locator.kind !== 'flat' && locator.kind !== 'dir')) return undefined;
    const sourceRoots = this.roots.filter(root => root.source === candidate.source).map(root => root.path);
    const instructionPath = locator.kind === 'flat' ? locator.path : join(locator.path, 'SKILL.md');
    let info;
    try {
      info = await lstat(locator.path);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) throw new SkillFsError('SKILL_SYMLINK_DENIED', 'skill entry is a symbolic link');
    try {
      await assertWithinRoot(locator.kind === 'flat' ? locator.path : locator.path, sourceRoots);
    } catch (error) {
      throw new SkillFsError('SKILL_PATH_DENIED', error instanceof Error ? error.message : String(error));
    }
    let contentBytes: Buffer;
    try {
      contentBytes = await readFileNoFollow(instructionPath, this.read);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    const parsed = parseSkill(contentBytes.toString('utf8'), { source: candidate.source, id: candidate.id, path: instructionPath });
    if (!parsed.valid || parsed.meta === undefined) {
      throw new SkillFsError('SKILL_INVALID', `skill "${candidate.id}" is no longer valid`, parsed.diagnostics);
    }
    const snapshot = await snapshotBundle(locator.path, { limits: this.limits, readFile: this.read });
    const resources = locator.kind === 'flat' ? [] : snapshot.files.filter(file => file.path !== 'SKILL.md');
    return {
      ...candidate,
      meta: parsed.meta,
      digest: snapshot.digest,
      files: snapshot.files,
      resources,
      content: parsed.body,
    };
  }

  /** Read one fixed-manifest resource as text. Binary attachments report unsupported instead of data. */
  async readResource(candidate: SkillCandidate, path: string, options: SkillListOptions = {}): Promise<ResourceRead> {
    options.signal?.throwIfAborted();
    const locator = candidate.locator as Locator | undefined;
    if (locator === undefined || locator.kind !== 'dir') throw new SkillFsError('SKILL_RESOURCE_NOT_FOUND', 'flat skills have no resource directory');
    const listed = candidate.resources.find(resource => resource.path === path);
    if (listed === undefined) throw new SkillFsError('SKILL_RESOURCE_NOT_FOUND', `resource "${path}" is not in the fixed skill manifest`);
    if (listed.binary === true) return { path, bytes: listed.bytes, binary: true, unsupported: true };
    const sourceRoots = this.roots.filter(root => root.source === candidate.source).map(root => root.path);
    await assertWithinRoot(locator.path, sourceRoots);
    const target = await resolveBundleResource(locator.path, path);
    const bytes = await readFileNoFollow(target, this.read);
    if (bytes.includes(0)) return { path, bytes: bytes.byteLength, binary: true, unsupported: true };
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { path, bytes: bytes.byteLength, binary: false, text };
    } catch {
      return { path, bytes: bytes.byteLength, binary: true, unsupported: true };
    }
  }

  /** Stop watching and reject further scans. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.watcher?.close();
    this.watcher = undefined;
    this.listeners.clear();
  }

  close(): Promise<void> {
    return this.dispose();
  }
}

export function createFilesystemProvider(options: FilesystemProviderOptions): FilesystemSkillProvider {
  return new FilesystemSkillProvider(options);
}
