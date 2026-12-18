import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Summary } from './public';
import {
  PROJECT_FORMAT,
  RESOURCE_FORMAT,
  RUN_FORMAT,
  type ProjectHandoff,
  type ProjectTemplateRef,
} from './project-types';

export type ProjectManifest = {
  format: typeof PROJECT_FORMAT;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  defaultModelId?: string;
  template?: ProjectTemplateRef;
  handoffs: ProjectHandoff[];
  source?: string;
};

export type ResourceVersion<T> = { version: number; createdAt: string; note?: string; value: T };
export type ProjectResourceFile<T> = {
  format: typeof RESOURCE_FORMAT;
  kind: ResourceKind;
  id: string;
  name: string;
  versions: ResourceVersion<T>[];
};

export type ResourceKind = 'workflow' | 'agent' | 'module';

export type ProjectRunFile = {
  format: typeof RUN_FORMAT;
  id: string;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  summary: Summary;
  snapshot: unknown;
};

export const weaveDir = (projectPath: string) => join(projectPath, '.weave');
export const manifestFile = (projectPath: string) => join(weaveDir(projectPath), 'project.json');
export const runsDir = (projectPath: string) => join(weaveDir(projectPath), 'runs');

export function existsPath(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function isDirectory(path: string) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function existingDirectory(input: unknown, absolute = false): string {
  if (typeof input !== 'string' || !input.trim()) throw Error('INVALID_DIRECTORY');
  if (absolute && !isAbsolute(input)) throw Error('INVALID_DIRECTORY');
  let path: string;
  try {
    path = realpathSync(input);
  } catch {
    throw Error('INVALID_DIRECTORY');
  }
  if (!isDirectory(path)) throw Error('INVALID_DIRECTORY');
  return path;
}

export function ensureWritable(dir: string) {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch {
    throw Error('DIRECTORY_NOT_WRITABLE');
  }
}

/** Translate filesystem write failures into the project directory error code. */
export function writeError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOTDIR')
    return Error('DIRECTORY_NOT_WRITABLE');
  return error instanceof Error ? error : Error(String(error));
}

export function atomicWrite(file: string, content: string, mode?: number) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = join(dirname(file), '.' + basename(file) + '.tmp-' + randomUUID());
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode: mode ?? 0o666 });
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // The temporary file may not have been created.
    }
    throw error;
  }
}

export function parseManifest(value: unknown): ProjectManifest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (v.format !== PROJECT_FORMAT) return;
  if (typeof v.id !== 'string' || !v.id.trim()) return;
  if (typeof v.name !== 'string' || !v.name.trim()) return;
  const date = (x: unknown) => (typeof x === 'string' && x ? x : undefined);
  const now = new Date().toISOString();
  const handoffs: ProjectHandoff[] = Array.isArray(v.handoffs)
    ? v.handoffs.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const h = entry as Record<string, unknown>;
        return ['from', 'output', 'to', 'input'].every((k) => typeof h[k] === 'string')
          ? [
              {
                from: h.from as string,
                output: h.output as string,
                to: h.to as string,
                input: h.input as string,
              },
            ]
          : [];
      })
    : [];
  let template: ProjectTemplateRef | undefined;
  if (v.template && typeof v.template === 'object' && !Array.isArray(v.template)) {
    const t = v.template as Record<string, unknown>;
    if (typeof t.id === 'string' && typeof t.name === 'string' && Number.isSafeInteger(t.version))
      template = { id: t.id, name: t.name, version: t.version as number };
  }
  return {
    format: PROJECT_FORMAT,
    id: v.id,
    name: v.name,
    createdAt: date(v.createdAt) ?? now,
    updatedAt: date(v.updatedAt) ?? date(v.createdAt) ?? now,
    ...(typeof v.defaultModelId === 'string' && v.defaultModelId
      ? { defaultModelId: v.defaultModelId }
      : {}),
    ...(template ? { template } : {}),
    handoffs,
    ...(typeof v.source === 'string' ? { source: v.source } : {}),
  };
}

export function readManifestFrom(weave: string): ProjectManifest | undefined {
  try {
    return parseManifest(JSON.parse(readFileSync(join(weave, 'project.json'), 'utf8')));
  } catch {
    return;
  }
}

export function tryManifestAt(projectPath: string): ProjectManifest | undefined {
  return readManifestFrom(weaveDir(projectPath));
}

export function readManifest(projectPath: string): ProjectManifest {
  const manifest = tryManifestAt(projectPath);
  if (!manifest) throw Error('PROJECT_FORMAT_UNKNOWN');
  return manifest;
}

export function writeManifestFile(projectPath: string, manifest: ProjectManifest) {
  atomicWrite(manifestFile(projectPath), JSON.stringify(manifest, null, 2) + '\n');
}

export function safeId(value: unknown): string {
  if (typeof value !== 'string') throw Error('INVALID_RESOURCE_ID');
  const id = value.trim();
  if (!id || id.length > 128 || id === '.' || id === '..' || id.startsWith('.') || /[\\/\0\r\n]/.test(id))
    throw Error('INVALID_RESOURCE_ID');
  return id;
}

export function resourceCollection(kind: ResourceKind) {
  return kind === 'workflow'
    ? 'workflows'
    : kind === 'agent'
      ? 'agents'
      : 'modules';
}

export function resourceDir(projectPath: string, kind: ResourceKind) {
  return join(weaveDir(projectPath), resourceCollection(kind));
}

export function resourceFile(projectPath: string, kind: ResourceKind, id: string) {
  return join(resourceDir(projectPath, kind), safeId(id) + '.json');
}

export function parseResourceFile<T>(
  value: unknown,
  kind: ResourceKind,
): ProjectResourceFile<T> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (v.format !== RESOURCE_FORMAT || v.kind !== kind) return;
  if (typeof v.id !== 'string' || typeof v.name !== 'string' || !Array.isArray(v.versions)) return;
  const versions = v.versions.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const r = entry as Record<string, unknown>;
    if (!Number.isSafeInteger(r.version) || (r.version as number) < 1 || typeof r.createdAt !== 'string')
      return [];
    if (!('value' in r)) return [];
    return [
      {
        version: r.version as number,
        createdAt: r.createdAt,
        ...(typeof r.note === 'string' ? { note: r.note } : {}),
        value: r.value as T,
      },
    ];
  });
  if (!versions.length) return;
  versions.sort((a, b) => a.version - b.version);
  return { format: RESOURCE_FORMAT, kind, id: v.id, name: v.name, versions };
}

export function readResourceFile<T>(
  projectPath: string,
  kind: ResourceKind,
  id: string,
): ProjectResourceFile<T> | undefined {
  let raw: string;
  try {
    raw = readFileSync(resourceFile(projectPath, kind, id), 'utf8');
  } catch {
    return;
  }
  try {
    return parseResourceFile<T>(JSON.parse(raw), kind);
  } catch {
    return;
  }
}

export function listResourceFiles<T>(projectPath: string, kind: ResourceKind): ProjectResourceFile<T>[] {
  const dir = resourceDir(projectPath, kind);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ProjectResourceFile<T>[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    try {
      const parsed = parseResourceFile<T>(JSON.parse(readFileSync(join(dir, name), 'utf8')), kind);
      if (parsed && parsed.id === name.slice(0, -5)) out.push(parsed);
    } catch {
      // Ignore unreadable resource files; callers can still access the rest of the project.
    }
  }
  return out;
}

export function latestVersion<T>(file: ProjectResourceFile<T>): ResourceVersion<T> {
  const latest = file.versions.at(-1);
  if (!latest) throw Error('RESOURCE_NOT_FOUND');
  return latest;
}

export function writeResourceFile<T>(projectPath: string, file: ProjectResourceFile<T>) {
  atomicWrite(resourceFile(projectPath, file.kind, file.id), JSON.stringify(file, null, 2) + '\n');
}

export function removeResourceFile(projectPath: string, kind: ResourceKind, id: string) {
  rmSync(resourceFile(projectPath, kind, id), { force: true });
}

export function parseRunFile(value: unknown): ProjectRunFile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (v.format !== RUN_FORMAT) return;
  if (typeof v.id !== 'string' || typeof v.projectId !== 'string') return;
  if (!v.summary || typeof v.summary !== 'object' || Array.isArray(v.summary)) return;
  if (!v.snapshot || typeof v.snapshot !== 'object' || Array.isArray(v.snapshot)) return;
  const summary = v.summary as Summary;
  return {
    format: RUN_FORMAT,
    id: v.id,
    projectId: v.projectId,
    createdAt: typeof v.createdAt === 'string' ? v.createdAt : summary.createdAt,
    updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : summary.updatedAt,
    summary,
    snapshot: v.snapshot,
  };
}

export function runFile(projectPath: string, runId: string) {
  return join(runsDir(projectPath), safeId(runId) + '.json');
}

export function readRunFile(projectPath: string, runId: string): ProjectRunFile | undefined {
  let raw: string;
  try {
    raw = readFileSync(runFile(projectPath, runId), 'utf8');
  } catch {
    return;
  }
  try {
    return parseRunFile(JSON.parse(raw));
  } catch {
    return;
  }
}

export function listRunFiles(projectPath: string): ProjectRunFile[] {
  let names: string[];
  try {
    names = readdirSync(runsDir(projectPath));
  } catch {
    return [];
  }
  const out: ProjectRunFile[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    try {
      const parsed = parseRunFile(JSON.parse(readFileSync(join(runsDir(projectPath), name), 'utf8')));
      if (parsed && parsed.id === name.slice(0, -5)) out.push(parsed);
    } catch {
      // Ignore corrupt run records so the remaining history stays available.
    }
  }
  return out;
}

export function writeRunFile(projectPath: string, file: ProjectRunFile) {
  atomicWrite(runFile(projectPath, file.id), JSON.stringify(file));
}

export function deleteRunFile(projectPath: string, runId: string) {
  rmSync(runFile(projectPath, runId), { force: true });
}

export function copyWeaveDirectory(source: string, target: string) {
  cpSync(source, target, {
    recursive: true,
    dereference: false,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
  });
}
