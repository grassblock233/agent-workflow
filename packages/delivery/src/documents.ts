import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Conflict, type Database, type Versioned } from '@weave/dao';
import { digest, type WriteCoordinator } from '@weave/tool-file';
import {
  ref,
  importDesign,
  renderSpec,
  folder,
  validRef,
  directories,
  fingerprint,
  replaceFile,
  type Document,
  type Artifact,
  type DesignSpec,
  type Ref,
} from '@weave/workflow-modules/shared';
import type { Workspace } from '@weave/contracts';
type Target = { generation: number; artifact: string; lastHash?: string; lastSource?: Ref };
type Source = Document & { workspaceId: string; runId?: string };
const key = (v: Ref) => v.id + '-' + v.version;
export class Documents {
  private active = new Map<string, Promise<void>>();
  constructor(
    private db: Database,
    private readWorkspace: (id: string) => Versioned<Workspace>,
    private locks: WriteCoordinator,
    private notify: (id: string) => void,
    private guard?: <T>(workspaceId: string, run: () => Promise<T>) => Promise<T>,
  ) {}
  import(workspaceId: string, title: string, markdown: string, criteria: string[]) {
    this.readWorkspace(workspaceId);
    const d = importDesign(title, markdown, criteria);
    this.db.publish<Source>('documents', key(d), 0, {
      workspaceId,
      group: d.id,
      kind: 'design',
      title,
      source: ref(d),
      value: d,
      markdown: renderSpec(d),
    });
    return ref(d);
  }
  read(workspaceId: string, id: Ref) {
    const row = validRef(id) && this.db.resource<Source>('documents', key(id));
    if (!row || row.value.workspaceId !== workspaceId) throw Error('DOCUMENT_NOT_FOUND');
    return row.value;
  }
  designs(workspaceId: string) {
    return this.db
      .list<Source>('documents')
      .map((d) => d.value)
      .filter((d) => d.kind === 'design' && d.workspaceId === workspaceId)
      .map((d) => ({ ...d.source, title: d.title, runId: d.runId }));
  }
  design(workspaceId: string, id: Ref) {
    const d = this.read(workspaceId, id);
    if (d.kind !== 'design') throw Error('INVALID_DESIGN');
    return structuredClone(d.value as DesignSpec);
  }
  register(input: { workspaceId: string; runId: string; workspace: Workspace; document: Document }) {
    const { workspaceId, runId, workspace, document: doc } = input;
    const id = key(doc.source);
    if (this.db.resource('documents', id)) return;
    const ws = workspace;
    this.db.publish<Source>('documents', id, 0, { ...doc, workspaceId, runId });
    const group = ws.path + '#' + doc.group;
    let directory = this.db.resource<string>('folders', group)?.value;
    if (!directory) {
      const serial = this.db.resource<number>('sequence', ws.path);
      const n = (serial?.value ?? 0) + 1;
      this.db.publish('sequence', ws.path, serial?.version ?? 0, n);
      directory = join(ws.path, '.weave', 'specs', folder(n, doc.title));
      this.db.publish('folders', group, 0, directory);
    }
    const path = join(directory, doc.kind + '.md');
    const previous = this.db.resource<Target>('targets', path),
      generation = (previous?.value.generation ?? 0) + 1;
    this.db.publish<Target>('targets', path, previous?.version ?? 0, {
      ...previous?.value,
      generation,
      artifact: id,
    });
    this.db.publish<Artifact>('artifacts', id, 0, {
      source: doc.source,
      group: doc.group,
      workspaceId,
      runId,
      path,
      root: ws.path,
      kind: doc.kind,
      status: 'queued',
      generation,
      writable: ws.write !== false,
    });
    this.db.afterCommit(() => this.enqueue(id));
  }
  retry(id: string, version: number, action = 'retry') {
    const a = this.db.resource<Artifact>('artifacts', id);
    if (!a || a.version !== version || ['queued', 'writing'].includes(a.value.status))
      throw new Conflict('VERSION_CONFLICT', a?.version);
    if (!['keep', 'overwrite', 'copy', 'retry'].includes(action)) throw Error('INVALID_ACTION');
    const value = a.value;
    if (action === 'overwrite' && value.status !== 'conflict') throw Error('MISSING_CONFIRMATION');
    value.status = action === 'keep' ? 'kept' : 'queued';
    value.mode = action === 'copy' || action === 'overwrite' ? action : 'retry';
    delete value.copy;
    delete value.reason;
    delete value.before;
    delete value.expected;
    if (action === 'copy') value.copy = value.path.replace(/\.md$/, '-' + randomUUID() + '.md');
    const row = this.db.publish('artifacts', id, version, value);
    if (value.status === 'queued') this.db.afterCommit(() => this.enqueue(id));
    return row;
  }
  recover(workspaceId?: string) {
    for (const a of this.db.list<Artifact>('artifacts'))
      if (
        (workspaceId === undefined || a.value.workspaceId === workspaceId) &&
        ['queued', 'writing'].includes(a.value.status)
      )
        this.enqueue(a.id);
  }
  recoverExcluding(excluded?: ReadonlySet<string>) {
    for (const a of this.db.list<Artifact>('artifacts'))
      if (
        !excluded?.has(a.value.workspaceId) &&
        ['queued', 'writing'].includes(a.value.status)
      )
        this.enqueue(a.id);
  }
  private enqueue(id: string) {
    const work = this.write(id)
      .catch((e) => {
        const a = this.db.resource<Artifact>('artifacts', id);
        if (a && ['writing', 'queued'].includes(a.value.status))
          this.db.publish('artifacts', id, a.version, {
            ...a.value,
            status: 'failed',
            reason: (e as Error).message,
          });
      })
      .finally(() => {
        this.active.delete(id);
        const a = this.db.resource<Artifact>('artifacts', id);
        if (a) this.notify(a.value.runId);
      });
    this.active.set(id, work);
  }
  async idle() {
    await Promise.all(this.active.values());
  }
  private async write(id: string) {
    const a = this.db.resource<Artifact>('artifacts', id)!;
    const v = a.value,
      path = v.copy ?? v.path;
    const release = await this.locks.acquire([v.path, path]);
    try {
      const body = async () => {
        const ws = this.readWorkspace(v.workspaceId).value;
        if (!v.writable || ws.write === false || ws.path !== v.root)
          throw Error('WORKSPACE_READ_ONLY');
        const target = this.db.resource<Target>('targets', v.path)!;
        const doc = this.read(v.workspaceId, v.source);
        const finish = (status: Artifact['status']) =>
          this.db.publish('artifacts', id, a.version, { ...v, status });
        if (!v.copy && (target.value.artifact !== id || target.value.generation !== v.generation))
          return void finish('stale');
        directories(v.root, path);
        const current = fingerprint(path),
          hash = digest(doc.markdown);
        const uncertain = v.status === 'writing';
        if (!(uncertain && v.expected === hash && current === hash)) {
          const allowed = uncertain
            ? current === v.before
            : v.copy
              ? current === 'missing'
              : v.mode === 'overwrite'
                ? current === v.observed
                : current === 'missing' || current === target.value.lastHash;
          if (!allowed) {
            v.observed = current;
            return void finish('conflict');
          }
          v.before = current;
          v.expected = hash;
          a.version = finish('writing').version;
          replaceFile(v.root, path, doc.markdown, current);
          if (fingerprint(path) !== hash) throw Error('EXPORT_UNCONFIRMED');
        }
        this.db.transaction(() => {
          v.hash = hash;
          finish(v.copy ? 'copy' : 'written');
          if (!v.copy)
            this.db.publish<Target>('targets', v.path, target.version, {
              ...target.value,
              lastHash: hash,
              lastSource: v.source,
            });
        });
      };
      if (this.guard) await this.guard(v.workspaceId, body);
      else await body();
    } finally {
      release();
    }
  }
}
