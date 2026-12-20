import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { Conflict, type Command, type Database, type Versioned } from '@weave/dao';
import { ancestor, common, git, gitBytes, head, type Base } from '@weave/workflow-modules/task-execution';
import { fileChanges, fileText, reviewedDiff, reviewedFile, tree } from './repository-files';
import {
  branchAt,
  initialConfirmation,
  inspectWorkspace,
  operationInProgress,
  trackedStatus,
} from './repository-status';
import type { DeliveryRepository, Workspace, WorkspaceGit } from '@weave/contracts';

type Repo = { version: number; root: string; writable: boolean };
export type ReviewedRun = { version: number; workspaceId: string; delivery: unknown };
type Change = { root: string; candidate?: string; result?: unknown };
type Apply = {
  confirmed?: unknown;
  expectedVersion: number;
  expectedBranch?: unknown;
  expectedHead?: unknown;
  reviewedSha?: unknown;
  deliveryId?:string;
};
const branchName = /^refs\/heads\/.+$/;
const fullSha = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const collection = 'repository-commands';

export class Repositories {
  private active = new Map<string, Promise<unknown>>();
  private closing = false;

  constructor(
    private readonly database: Database,
    private readonly readWorkspace: (id: string) => Versioned<Workspace>,
    private readonly reviewed: (run: string, deliveryId?:string) => ReviewedRun,
    private readonly changed: (run: string) => void,
    private readonly write?: <T>(workspaceId: string, run: () => Promise<T>) => Promise<T>,
  ) {}

  private guarded<T>(workspaceId: string, run: () => Promise<T>): Promise<T> {
    return this.write ? this.write(workspaceId, run) : run();
  }

  async close() {
    this.closing = true;
    await Promise.allSettled(this.active.values());
  }

  private workspace(id: string, expected?: number): Repo {
    const row = this.readWorkspace(id);
    if (expected !== undefined && expected !== row.version)
      throw new Conflict('VERSION_CONFLICT', row.version);
    if (realpathSync(row.value.path) !== row.value.path) throw Error('WORKSPACE_REVOKED');
    return { version: row.version, root: row.value.path, writable: row.value.write !== false };
  }

  async inspect(id: string) {
    const { root, version, writable } = this.workspace(id);
    const state = await inspectWorkspace(root, version);
    return writable ? state : { ...state, action: undefined };
  }

  private async command<T>(
    command: Command,
    owner: string,
    prepare: () => string,
    mutate: (state: Change, save: (change: Change) => void) => Promise<T>,
    committed?: () => void,
  ) {
    if (this.closing) throw Error('SERVICE_STOPPED');
    const db = this.database;
    const id = db.command(command, () => {
      const id = randomUUID();
      db.publish(collection, id, 0, { root: prepare() } satisfies Change);
      return { reply: id, owner };
    });
    const intent = db.resource<Change>(collection, id)!;
    const { root } = intent.value;
    const operation = (this.active.get(root) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        let row = db.resource<Change>(collection, id)!;
        const save = (change: Change) => {
          row = db.publish(collection, id, row.version, change);
        };
        if (row.value.result !== undefined) return row.value.result as T;
        const result = await mutate(row.value, save);
        save({ ...row.value, result });
        committed?.();
        return result;
      });
    this.active.set(root, operation);
    try {
      return await operation;
    } finally {
      if (this.active.get(root) === operation) this.active.delete(root);
    }
  }

  initialize(id: string, version: number, kind: unknown, confirmation: unknown, command: Command) {
    if ((kind !== 'init' && kind !== 'initial-commit') || typeof confirmation !== 'string')
      throw Error('INVALID_GIT_ACTION');
    return this.command<WorkspaceGit>(
      command,
      'workspaces/' + id,
      () => this.workspace(id, version).root,
      async (state, save) =>
        this.guarded(id, async () => {
        const workspace = this.workspace(id, version);
        if (workspace.root !== state.root) throw Error('WORKSPACE_REVOKED');
        if (!workspace.writable) throw Error('WORKSPACE_READ_ONLY');
        const { root } = workspace;
        const current = await inspectWorkspace(root, version);
        if (kind === 'init' && state.candidate === 'init' && current.status === 'unborn') return current;
        if (state.candidate && current.head === state.candidate) return current;
        if (current.action?.kind !== kind || current.action.confirmation !== confirmation)
          throw new Conflict('GIT_STATE_CHANGED', version);
        if (kind === 'init') {
          save({ ...state, candidate: 'init' });
          if (this.workspace(id, version).root !== root) throw Error('WORKSPACE_REVOKED');
          await git(root, 'init');
        } else {
          const branch = current.branch!;
          if (!branchName.test(branch)) throw Error('DETACHED_HEAD');
          const indexTree = await git(root, 'write-tree');
          const index = await git(root, 'ls-files', '--stage', '-z');
          const staged = async () => {
            const entries = await git(root, 'ls-tree', '-r', '-z', indexTree);
            return entries.replace(/(^|\0)([0-7]+) (?:blob|commit) ([0-9a-f]+)\t/g, '$1$2 $3 0\t');
          };
          if (confirmation !== (await initialConfirmation(root, branch, index)) || index !== (await staged()))
            throw new Conflict('GIT_STATE_CHANGED', version);
          const candidate = await git(root, 'commit-tree', indexTree, '-m', 'Initial commit');
          save({ ...state, candidate });
          const latest = await inspectWorkspace(root, version);
          if (latest.action?.confirmation !== confirmation || latest.branch !== branch)
            throw new Conflict('GIT_STATE_CHANGED', version);
          if (this.workspace(id, version).root !== root) throw Error('WORKSPACE_REVOKED');
          await git(
            root,
            'update-ref',
            '--no-deref',
            '-m',
            'weave: initial commit',
            branch,
            candidate,
            '0'.repeat(candidate.length),
          );
        }
        const finalized = await inspectWorkspace(root, version);
        if (finalized.status !== (kind === 'init' ? 'unborn' : 'ready')) throw Error('GIT_RESULT_UNKNOWN');
          return finalized;
        }),
    );
  }

  private delivery(id: string, expected?: number,deliveryId?:string) {
    if(deliveryId!==undefined&&(typeof deliveryId!=='string'||!deliveryId.trim()))throw Error('DELIVERY_NOT_FOUND');
    const source = this.reviewed(id,deliveryId);
    if (expected !== undefined && source.version !== expected)
      throw new Conflict('VERSION_CONFLICT', source.version);
    const delivery = source.delivery as
      | {
          base?: Base;
          value?: {
            deliveryId?:string;
            sha?: string;
            branch?: string;
            review?: { candidate?: string; passed?: boolean };
          };
        }
      | undefined;
    if (!delivery||deliveryId!==undefined&&delivery.value?.deliveryId!==deliveryId) throw Error('DELIVERY_NOT_FOUND');
    const base = delivery.base;
    const review = delivery.value?.review;
    const { sha, branch } = delivery.value ?? {};
    if (
      !sha ||
      !fullSha.test(sha) ||
      !branch ||
      !branch.startsWith('codex/') ||
      review?.candidate !== sha ||
      review.passed !== true ||
      !base ||
      !fullSha.test(base.sha)
    )
      throw Error('DELIVERY_NOT_FOUND');
    const { root, writable } = this.workspace(source.workspaceId);
    if (base.root !== root) throw Error('WORKSPACE_REVOKED');
    return {deliveryId:delivery.value?.deliveryId, version: source.version, workspaceId: source.workspaceId, base, sha, branch, root, writable };
  }

  private async checkedDelivery(id: string, expected?: number,deliveryId?:string) {
    const delivery = this.delivery(id, expected,deliveryId);
    const top = await git(delivery.root, 'rev-parse', '--show-toplevel');
    if (
      realpathSync(top) !== delivery.root ||
      (await common(delivery.root)) !== delivery.base.common ||
      !(await ancestor(delivery.base, delivery.base.sha, delivery.sha))
    )
      throw Error('DELIVERY_REPOSITORY_CHANGED');
    return delivery;
  }

  private async target(delivery: Awaited<ReturnType<Repositories['checkedDelivery']>>) {
    const { root, base, sha, branch } = delivery;
    const [currentBranch, currentHead, deliveryHead, status, busy, index, shallow] = await Promise.all([
      branchAt(root),
      head(root).catch(() => null),
      git(root, 'rev-parse', '--verify', 'refs/heads/' + branch).catch(() => null),
      trackedStatus(root),
      operationInProgress(root),
      git(root, 'ls-files', '-v', '-z'),
      git(root, 'rev-parse', '--is-shallow-repository'),
    ]);
    const merged = await (currentHead ? ancestor(base, sha, currentHead) : false);
    let applyError: string | undefined;
    if (!delivery.writable) applyError = 'WORKSPACE_READ_ONLY';
    else if (!currentHead || !currentBranch) applyError = 'BRANCH_REQUIRED';
    else if (currentBranch === 'refs/heads/' + branch) applyError = 'DELIVERY_BRANCH_CHECKED_OUT';
    else if (deliveryHead !== sha) applyError = 'DELIVERY_BRANCH_MOVED';
    else if (busy) applyError = 'GIT_OPERATION_IN_PROGRESS';
    else if (status) applyError = 'DIRTY_WORKTREE';
    else if (index.split('\0').some((entry) => /^[a-zS] /.test(entry)))
      applyError = 'UNSUPPORTED_GIT_INDEX';
    else if (shallow === 'true') applyError = 'SHALLOW_REPOSITORY';
    else if (merged) applyError = 'ALREADY_APPLIED';
    else if (!(await ancestor(base, currentHead, sha))) applyError = 'FAST_FORWARD_REQUIRED';
    return { currentBranch, currentHead, deliveryHead, merged, applyError };
  }

  async overview(id: string,deliveryId?:string): Promise<DeliveryRepository> {
    const delivery = await this.checkedDelivery(id,undefined,deliveryId);
    const state = await this.target(delivery);
    const changes = await fileChanges(delivery.base, delivery.sha);
    return {
      deliveryId:delivery.deliveryId,
      version: delivery.version,
      root: delivery.root,
      base: delivery.base.sha,
      sha: delivery.sha,
      deliveryBranch: delivery.branch,
      ...state,
      changes,
    };
  }

  async files(id: string,deliveryId?:string) {
    const { root, sha } = await this.checkedDelivery(id,undefined,deliveryId);
    return { sha, files: await tree(root, sha) };
  }

  async file(id: string, path: unknown,deliveryId?:string) {
    const { root, sha } = await this.checkedDelivery(id,undefined,deliveryId);
    const result = await reviewedFile(root, sha, path);
    return { ...result.file, sha, bytes: result.bytes, text: fileText(result.bytes) };
  }

  async diff(id: string, path?: unknown,deliveryId?:string) {
    const { base, sha } = await this.checkedDelivery(id,undefined,deliveryId);
    return { sha, base: base.sha, patch: await reviewedDiff(base, sha, path) };
  }

  async archive(id: string,deliveryId?:string) {
    const { root, sha } = await this.checkedDelivery(id,undefined,deliveryId);
    return { sha, bytes: await gitBytes(root, 'archive', '--format=zip', sha) };
  }

  apply(id: string, input: Apply, command: Command) {
    const { expectedBranch, expectedHead, expectedVersion, reviewedSha, confirmed } = input;
    if (
      confirmed !== true ||
      typeof expectedBranch !== 'string' ||
      !branchName.test(expectedBranch) ||
      typeof expectedHead !== 'string' ||
      !fullSha.test(expectedHead) ||
      typeof reviewedSha !== 'string' ||
      !fullSha.test(reviewedSha)
    )
      throw Error('DELIVERY_CONFIRMATION_REQUIRED');
    return this.command(
      command,
      'runs/' + id,
      () => this.delivery(id, expectedVersion,input.deliveryId).root,
      async (saved, save) => {
        const delivery = await this.checkedDelivery(id, expectedVersion,input.deliveryId);
        const { root, sha, workspaceId } = delivery;
        if (root !== saved.root || sha !== reviewedSha) throw Error('DELIVERY_CHANGED');
        const result = { branch: expectedBranch, before: expectedHead, sha, merged: true };
        const current = await this.target(delivery);
        if (
          saved.candidate === sha &&
          current.currentBranch === expectedBranch &&
          current.currentHead === sha
        )
          return result;
        if (current.currentBranch !== expectedBranch || current.currentHead !== expectedHead)
          throw new Conflict('CURRENT_BRANCH_MOVED', expectedVersion);
        if (current.applyError) throw new Conflict(current.applyError, expectedVersion);
        return this.guarded(workspaceId, async () => {
          const fresh = this.delivery(id, expectedVersion,input.deliveryId);
          if (fresh.root !== root || !fresh.writable) throw Error('WORKSPACE_REVOKED');
          const recheck=await this.target(fresh);
          if(recheck.applyError)throw new Conflict(recheck.applyError,expectedVersion);
          save({ ...saved, candidate: sha });
          if ((await branchAt(root)) !== expectedBranch || (await head(root)) !== expectedHead)
            throw new Conflict('CURRENT_BRANCH_MOVED', expectedVersion);
          if (this.delivery(id, expectedVersion,input.deliveryId).root !== root) throw Error('WORKSPACE_REVOKED');
          try {
            await git(root, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha);
          } catch (error) {
            if ((await branchAt(root)) !== expectedBranch || (await head(root)) !== sha)
              throw Error('FAST_FORWARD_FAILED: ' + String((error as { stderr?: unknown }).stderr ?? ''));
          }
          if ((await branchAt(root)) !== expectedBranch || (await head(root)) !== sha)
            throw Error('GIT_RESULT_UNKNOWN');
          return result;
        });
      },
      () => this.changed(id),
    );
  }
}
