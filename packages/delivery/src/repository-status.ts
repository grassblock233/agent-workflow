import { createHash } from 'node:crypto';
import { existsSync, realpathSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, common } from '@weave/workflow-modules/task-execution';
import type { WorkspaceGit } from '@weave/contracts';

export async function branchAt(root: string) {
  return git(root, 'symbolic-ref', '--quiet', 'HEAD').catch((error) => {
    if ((error as { code?: number }).code === 1) return null;
    throw error;
  });
}

export async function operationInProgress(root: string) {
  const directory = await git(root, 'rev-parse', '--absolute-git-dir');
  return [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'BISECT_START',
    'index.lock',
  ].some((file) => existsSync(join(directory, file)));
}

export function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function trackedStatus(root: string) {
  return git(root, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none', '-z');
}

function directoryIdentity(path: string) {
  const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return [path, String(dev), String(ino), String(birthtimeNs)];
}

export async function initialConfirmation(root: string, branch: string, index: string) {
  return fingerprint(
    JSON.stringify([directoryIdentity(root), directoryIdentity(await common(root)), branch, index]),
  );
}

function checkMissing(root: string) {
  for (let path = root; ; path = dirname(path)) {
    try {
      if (lstatSync(join(path, '.git'), { throwIfNoEntry: false })) throw Error('REPOSITORY_UNAVAILABLE');
    } catch {
      throw Error('REPOSITORY_UNAVAILABLE');
    }
    if (path === dirname(path)) return;
  }
}

export async function inspectWorkspace(root: string, version: number): Promise<WorkspaceGit> {
  if (realpathSync(root) !== root) throw Error('WORKSPACE_REVOKED');
  const top = await git(root, 'rev-parse', '--show-toplevel').catch((error) => {
    if ((error as { code?: string }).code === 'ENOENT') throw Error('GIT_UNAVAILABLE');
    if (
      (error as { code?: number }).code !== 128 ||
      !String((error as { stderr?: unknown }).stderr).includes('not a git repository')
    )
      throw Error('REPOSITORY_UNAVAILABLE');
    return null;
  });
  if (!top) {
    checkMissing(root);
    return {
      root,
      version,
      status: 'missing',
      branch: null,
      head: null,
      changes: [],
      staged: [],
      action: {
        kind: 'init',
        command: ['git', 'init'],
        confirmation: fingerprint(JSON.stringify([directoryIdentity(root), 'init'])),
      },
    };
  }
  if (realpathSync(top) !== root) throw Error('WORKSPACE_NOT_REPOSITORY_ROOT ' + realpathSync(top));
  const branch = await branchAt(root);
  const [current, status, index] = await Promise.all([
    git(root, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}').catch(async (error) => {
      if ((error as { code?: number }).code !== 1 || !branch) throw Error('REPOSITORY_UNAVAILABLE');
      // An existing branch pointing at a missing object is not an unborn branch.
      return git(root, 'show-ref', '--verify', '--quiet', branch).then(
        () => {
          throw Error('REPOSITORY_UNAVAILABLE');
        },
        (failure) => {
          if (failure.code === 1) return null;
          throw Error('REPOSITORY_UNAVAILABLE');
        },
      );
    }),
    trackedStatus(root),
    git(root, 'ls-files', '--stage', '-z'),
  ]);
  const staged = !current
    ? index
        .split('\0')
        .filter(Boolean)
        .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    : [];
  return {
    root,
    version,
    status: current ? 'ready' : 'unborn',
    branch,
    head: current,
    changes: status.split('\0').filter(Boolean),
    staged,
    ...(!current && branch && !(await operationInProgress(root))
      ? {
          action: {
            kind: 'initial-commit',
            command: ['git', 'commit', '--allow-empty', '-m', 'Initial commit'],
            confirmation: await initialConfirmation(root, branch, index),
          },
        }
      : {}),
  };
}
