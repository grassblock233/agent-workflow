import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { git, head } from '@weave/workflow-modules/task-execution';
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

export async function inspectWorkspace(root: string, version: number): Promise<WorkspaceGit> {
  if (realpathSync(root) !== root) throw Error('WORKSPACE_REVOKED');
  const top = await git(root, 'rev-parse', '--show-toplevel').catch((error) => {
    if (
      (error as { code?: number }).code !== 128 ||
      !String((error as { stderr?: unknown }).stderr).includes('not a git repository')
    )
      throw Error('REPOSITORY_UNAVAILABLE');
    return null;
  });
  if (!top) {
    if (existsSync(join(root, '.git'))) throw Error('REPOSITORY_UNAVAILABLE');
    return {
      root,
      version,
      status: 'missing',
      branch: null,
      head: null,
      changes: [],
      staged: [],
      action: { kind: 'init', command: ['git', 'init'], confirmation: fingerprint(root + '\0init') },
    };
  }
  if (realpathSync(top) !== root) throw Error('WORKSPACE_NOT_REPOSITORY_ROOT');
  const branch = await branchAt(root);
  const [current, status, index] = await Promise.all([
    head(root).catch((error) => {
      if ((error as { code?: number }).code === 128) return null;
      throw error;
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
    action:
      !current && branch && !(await operationInProgress(root))
        ? {
            kind: 'initial-commit',
            command: ['git', 'commit', '--allow-empty', '-m', 'Initial commit'],
            confirmation: fingerprint(branch + '\0' + index),
          }
        : undefined,
  };
}
