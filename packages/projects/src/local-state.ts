import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RecentProject } from '@weave/contracts';
import { LOCAL_FORMAT } from './format';
import { atomicWrite, existsPath, tryManifestAt } from './project-files';

type StoredRecent = {
  projectId: string;
  path: string;
  name: string;
  lastOpenedAt: string;
  templateId?: string;
};

/**
 * Machine-local state that never travels with a project directory: the recent list and provider
 * credentials. Without a state directory the state is only kept in memory.
 */
export class LocalState {
  private recentEntries: StoredRecent[] = [];
  private credentials: Record<string, string> = {};
  private settings = new Map<string, unknown>();

  constructor(private readonly dir?: string) {
    if (!dir) return;
    this.dir = resolve(dir);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsPath(this.file('recent.json')))
      atomicWrite(
        this.file('recent.json'),
        JSON.stringify({ format: LOCAL_FORMAT, recent: [] }, null, 2) + '\n',
      );
    if (!existsPath(this.file('credentials.json')))
      atomicWrite(
        this.file('credentials.json'),
        JSON.stringify({ format: LOCAL_FORMAT, credentials: {} }, null, 2) + '\n',
        0o600,
      );
    this.recentEntries = this.readRecent();
    this.credentials = this.readCredentials();
  }

  private file(name: string) {
    return join(this.dir!, name);
  }

  private readRecent(): StoredRecent[] {
    let raw: string;
    try {
      raw = readFileSync(this.file('recent.json'), 'utf8');
    } catch {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as { recent?: unknown } | unknown[];
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray(parsed.recent)
          ? parsed.recent
          : [];
      const out: StoredRecent[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        if (
          typeof e.projectId !== 'string' ||
          typeof e.path !== 'string' ||
          typeof e.name !== 'string' ||
          typeof e.lastOpenedAt !== 'string'
        )
          continue;
        if (out.some((x) => x.projectId === e.projectId)) continue;
        out.push({
          projectId: e.projectId,
          path: e.path,
          name: e.name,
          lastOpenedAt: e.lastOpenedAt,
          ...(typeof e.templateId === 'string' && e.templateId ? { templateId: e.templateId } : {}),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private readCredentials(): Record<string, string> {
    let raw: string;
    try {
      raw = readFileSync(this.file('credentials.json'), 'utf8');
    } catch {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as { credentials?: unknown } | Record<string, unknown>;
      const map =
        parsed && typeof parsed === 'object' && 'credentials' in parsed
          ? (parsed as { credentials?: unknown }).credentials
          : parsed;
      if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(map as Record<string, unknown>))
        if (typeof value === 'string') out[key] = value;
      return out;
    } catch {
      return {};
    }
  }

  private persistRecent() {
    if (!this.dir) return;
    atomicWrite(
      this.file('recent.json'),
      JSON.stringify({ format: LOCAL_FORMAT, recent: this.recentEntries }, null, 2) + '\n',
    );
  }

  private persistCredentials() {
    if (!this.dir) return;
    atomicWrite(
      this.file('credentials.json'),
      JSON.stringify({ format: LOCAL_FORMAT, credentials: this.credentials }, null, 2) + '\n',
      0o600,
    );
  }

  private stored(projectId: string) {
    return this.recentEntries.find((entry) => entry.projectId === projectId);
  }

  recent(): RecentProject[] {
    return [...this.recentEntries]
      .sort((a, b) => {
        const left = Date.parse(a.lastOpenedAt);
        const right = Date.parse(b.lastOpenedAt);
        return (Number.isNaN(right) ? 0 : right) - (Number.isNaN(left) ? 0 : left);
      })
      .map((entry) => {
        const manifest = tryManifestAt(entry.path);
        return {
          projectId: entry.projectId,
          path: entry.path,
          name: entry.name,
          lastOpenedAt: entry.lastOpenedAt,
          exists: !!manifest && manifest.id === entry.projectId,
          ...(entry.templateId ? { templateId: entry.templateId } : {}),
        } satisfies RecentProject;
      });
  }

  entry(projectId: string): RecentProject | undefined {
    const entry = this.stored(projectId);
    if (!entry) return;
    const manifest = tryManifestAt(entry.path);
    return {
      projectId: entry.projectId,
      path: entry.path,
      name: entry.name,
      lastOpenedAt: entry.lastOpenedAt,
      exists: !!manifest && manifest.id === entry.projectId,
      ...(entry.templateId ? { templateId: entry.templateId } : {}),
    };
  }

  touchRecent(entry: {
    projectId: string;
    path: string;
    name: string;
    lastOpenedAt?: string;
    templateId?: string;
  }) {
    const previous = this.stored(entry.projectId);
    const templateId = entry.templateId ?? previous?.templateId;
    const next: StoredRecent = {
      projectId: entry.projectId,
      path: entry.path,
      name: entry.name,
      lastOpenedAt: entry.lastOpenedAt ?? new Date().toISOString(),
      ...(templateId ? { templateId } : {}),
    };
    this.recentEntries = [next, ...this.recentEntries.filter((x) => x.projectId !== entry.projectId)];
    this.persistRecent();
  }

  forget(projectId: string): boolean {
    const before = this.recentEntries.length;
    this.recentEntries = this.recentEntries.filter((entry) => entry.projectId !== projectId);
    if (this.recentEntries.length !== before) this.persistRecent();
    return this.recentEntries.length !== before;
  }

  credential(key: string): string | undefined {
    return this.credentials[key];
  }

  setCredential(key: string, value: string) {
    this.credentials = { ...this.credentials, [key]: value };
    this.persistCredentials();
  }

  credentialValues(): string[] {
    return Object.values(this.credentials);
  }

  credentialKeys(): string[] {
    return Object.keys(this.credentials);
  }

  deleteCredential(key: string): boolean {
    if (!(key in this.credentials)) return false;
    const next = { ...this.credentials };
    delete next[key];
    this.credentials = next;
    this.persistCredentials();
    return true;
  }

  /** Read a machine-local JSON setting such as skill roots or MCP server definitions. */
  read<T>(name: string, fallback: T): T {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('INVALID_STATE_NAME');
    if (this.settings.has(name)) return structuredClone(this.settings.get(name) as T);
    if (!this.dir) return structuredClone(fallback);
    const file = this.file(name + '.json');
    if (!existsPath(file)) return structuredClone(fallback);
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as T;
      this.settings.set(name, value);
      return structuredClone(value);
    } catch {
      return structuredClone(fallback);
    }
  }

  write(name: string, value: unknown): void {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('INVALID_STATE_NAME');
    this.settings.set(name, structuredClone(value));
    if (!this.dir) return;
    atomicWrite(this.file(name + '.json'), JSON.stringify(value, null, 2) + '\n', 0o600);
  }
}
