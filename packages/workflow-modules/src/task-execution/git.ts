import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, basename, dirname, isAbsolute, relative, sep, resolve } from 'node:path';
import { devNull, homedir } from 'node:os';
import type { Execution, Values } from '@weave/workflow';
import type { ModuleRuntime } from '../shared';
const run = promisify(execFile);
const env = Object.fromEntries(
  ['PATH', 'HOME', 'USER', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'TMP', 'TEMP', 'LANG'].map((k) => [
    k,
    process.env[k],
  ]),
);
export async function gitBytes(cwd: string, ...args: string[]) {
  const { stdout } = await run(
    'git',
    [
      '--no-optional-locks',
      '-c', 'commit.gpgSign=false',
      '-c', 'merge.autoStash=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=' + devNull,
      ...args,
    ],
    {
      cwd,
      encoding: 'buffer',
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' },
    },
  );
  return stdout;
}
export async function git(cwd: string, ...args: string[]) {
  const stdout = await gitBytes(cwd, ...args);
  return stdout.toString('utf8').replace(/\r?\n$/, '');
}
export type Base = { root: string; sha: string; common: string };
export type Tree = {
  repo: Base;
  path: string;
  branch: string;
  start: string;
  merges: { input: string; result: string }[];
  head: string;
  task: string;
  version: number;
  conflicts?: string[];
  removed?: boolean;
};
const shaPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export async function head(path: string) {
  const sha = await git(path, 'rev-parse', '--verify', 'HEAD^{commit}');
  if (!shaPattern.test(sha)) throw Error('INVALID_HEAD');
  return sha;
}
export async function common(path: string) {
  return realpathSync(resolve(path, await git(path, 'rev-parse', '--git-common-dir')));
}
export async function repository(path: string) {
  const root = realpathSync(path);
  const top = await git(root, 'rev-parse', '--show-toplevel').catch(() => null);
  if (!top || realpathSync(top) !== root) return { root, problem: 'NOT_REPOSITORY' } as const;
  const sha = await head(root).catch(() => null);
  if (!sha) return { root, problem: 'MISSING_HEAD' } as const;
  const base = { root, sha, common: await common(root) };
  const status = await git(root, 'status', '--porcelain=v1', '--untracked-files=all');
  return { root, base, status };
}
export function treeFor(
  repo: Base,
  runId: string,
  planId: string,
  version: number,
  task: string,
  root = join(homedir(), '.codex', 'worktrees'),
): Tree {
  if (
    ![runId, planId, task].every((s) => /^[a-zA-Z0-9-]+$/.test(s)) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !isAbsolute(root)
  )
    throw Error('INVALID_WORKTREE_ID');
  const label = 'weave-' + runId.slice(0, 12) + '-' + planId.slice(0, 8) + '-v' + version + '-' + task;
  const path = join(root, label, basename(repo.root));
  const rel = relative(repo.root, path);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw Error('WORKTREE_INSIDE_REPO');
  return {
    repo,
    path,
    branch: 'codex/' + label,
    task,
    version,
    start: repo.sha,
    head: repo.sha,
    merges: [],
  };
}
export async function ancestor(repo: Base, sha: string, of: string) {
  if (!shaPattern.test(sha) || !shaPattern.test(of)) throw Error('INVALID_COMMIT');
  try {
    await git(repo.root, 'merge-base', '--is-ancestor', sha, of);
    return true;
  } catch (e) {
    if ((e as { code?: number }).code === 1) return false;
    throw Error('COMMIT_UNAVAILABLE ' + sha);
  }
}
export async function reduceInputs(repo: Base, ordered: string[]) {
  const unique = [...new Set(ordered)],
    result: string[] = [];
  for (const sha of unique) {
    if (!(await ancestor(repo, repo.sha, sha))) throw Error('FOREIGN_COMMIT');
    let covered = false;
    for (const other of unique)
      if (other !== sha && (await ancestor(repo, sha, other))) {
        covered = true;
        break;
      }
    if (!covered) result.push(sha);
  }
  return result;
}
async function registered(tree: Tree) {
  const registry = await git(tree.repo.root, 'worktree', 'list', '--porcelain', '-z');
  const items = registry.split('\0\0').map((group) => group.split('\0'));
  const found = items.findIndex(
    (r) => r[0].startsWith('worktree ') && resolve(r[0].slice(9)) === tree.path,
  );
  return { found, fields: items[found] ?? [] };
}
export async function verifyTree(tree: Tree, expected?: string) {
  const { repo, path, branch } = tree;
  if (
    repo.root === path ||
    realpathSync(path) !== path ||
    lstatSync(path).isSymbolicLink() ||
    (await common(repo.root)) !== repo.common ||
    (await common(path)) !== repo.common
  )
    throw Error('WRONG_WORKTREE');
  const { found, fields } = await registered(tree);
  if (
    found <= 0 ||
    !fields.includes('branch refs/heads/' + branch) ||
    fields.some((f) => /^(locked|prunable)/.test(f))
  )
    throw Error('WORKTREE_UNAVAILABLE');
  const sha = await head(path);
  if (!fields.includes('HEAD ' + sha) || (expected && sha !== expected)) throw Error('HEAD_MOVED');
  return sha;
}
export async function changes(path: string) {
  return (await git(path, 'status', '--porcelain=v1', '--untracked-files=all', '--no-renames', '-z'))
    .split('\0')
    .filter(Boolean);
}
export function operationKey(slot: string, tree: Tree, step: string) {
  // A single exit may clean up several boards with identical task names and versions.
  if (step === 'remove') return JSON.stringify([slot, tree.path, step]);
  return slot + '-' + tree.version + '-' + tree.task + '-' + step;
}
export function journal(rt: ModuleRuntime, ctx: Execution) {
  return async function mutate(
    tree: Tree,
    step: string,
    command: () => Promise<void>,
    verify: () => Promise<Values | undefined>,
    details: Values = {},
    preflight?: () => Promise<void>,
  ) {
    const key = operationKey(ctx.slot.id, tree, step);
    const old = rt.operation(key);
    if (old?.status === 'confirmed') {
      if (step === 'remove' && !(await verify())) throw Error('WORKTREE_CHANGED');
      return old.evidence as Values;
    }
    if (ctx.signal.aborted) throw Error('CANCELLED');
    if (rt.workspace() !== tree.repo.root) throw Error('WORKSPACE_REVOKED');
    let failure: unknown;
    if (!old) {
      if (
        step === 'create' &&
        (lstatSync(tree.path, { throwIfNoEntry: false }) || (await registered(tree)).found !== -1)
      )
        throw Error('WORKTREE_EXISTS');
      await preflight?.();
      if (ctx.signal.aborted) throw Error('CANCELLED');
      if (rt.workspace() !== tree.repo.root) throw Error('WORKSPACE_REVOKED');
      rt.operation(key, {
        kind: 'git',
        status: 'unknown',
        intent: { step, source: ctx.slot.id, tree: structuredClone(tree), ...details },
      });
      ctx.save('operation.intent');
      try {
        await command();
      } catch (e) {
        failure = e;
      }
    }
    const evidence = await verify().catch(() => undefined);
    if (!evidence) throw Error('GIT_UNCONFIRMED ' + step + ' ' + (failure as Error | undefined)?.message);
    rt.operation(key, { kind: 'git', status: 'confirmed', intent: rt.operation(key)!.intent, evidence });
    ctx.save('operation.confirmed');
    if (ctx.signal.aborted) throw Error('CANCELLED');
    return evidence;
  };
}
export type Mutate = ReturnType<typeof journal>;
export async function createTree(t: Tree, mutate: Mutate) {
  await mutate(
    t,
    'create',
    async () => {
      if (existsSync(t.path) || (await common(t.repo.root)) !== t.repo.common)
        throw Error('WORKTREE_EXISTS');
      const parent = dirname(t.path);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (realpathSync(parent) !== parent) throw Error('UNSAFE_WORKTREE');
      await git(t.repo.root, 'worktree', 'add', '-b', t.branch, '--', t.path, t.repo.sha);
    },
    async () => ({ sha: await verifyTree(t, t.repo.sha) }),
  );
}
export async function integrationBranch(t:Tree,branch:string,mutate:Mutate) {
  const next={...t,branch};
  await mutate(t,'integration-branch',async()=>{
    await verifyTree(t,t.head);
    if((await changes(t.path)).length)throw Error('DIRTY_WORKTREE');
    await git(t.path,'switch','-c',branch,'--no-track',t.head);
  },async()=>({sha:await verifyTree(next,t.head)}),{branch});
  t.branch=branch;
}
export async function merge(t: Tree, inputs: string[], mutate: Mutate) {
  const ordered = await reduceInputs(t.repo, inputs);
  for (const sha of ordered) {
    if (t.merges.some((m) => m.input === sha)) continue;
    const evidence = await mutate(
      t,
      'merge-' + sha,
      async () => {
        await verifyTree(t, t.head);
        if ((await changes(t.path)).length) throw Error('DIRTY_WORKTREE');
        await git(t.path, 'merge', '--no-edit', '--no-stat', sha);
      },
      async () => {
        const result = await verifyTree(t);
        if (
          (result === sha && (await ancestor(t.repo, t.head, sha))) ||
          (result === t.head && (await ancestor(t.repo, sha, t.head))) ||
          (await git(t.path, 'log', '-1', '--format=%P', result)) === t.head + ' ' + sha
        )
          return { result };
        const conflicts = (await git(t.path, 'diff', '--name-only', '--diff-filter=U', '-z'))
          .split('\0')
          .filter(Boolean);
        if (result === t.head && conflicts.length && (await git(t.path, 'rev-parse', 'MERGE_HEAD')) === sha)
          return { conflicts };
      },
      { input: sha },
    );
    if (evidence.conflicts) {
      t.conflicts = evidence.conflicts as string[];
      return sha;
    }
    t.head = String(evidence.result);
    t.merges.push({ input: sha, result: t.head });
  }
  t.start = t.head;
  delete t.conflicts;
}
export class DeliveryError extends Error {}

function validatePaths(files: string[]) {
  const seen = new Set<string>();
  for (const file of files) {
    if (!file || file.includes('\0') || isAbsolute(file) || /^[A-Za-z]:/.test(file) ||
        file.includes('\\') || file.split('/').some(part =>
          !part || ['.', '..', '.git', '.weave'].includes(part.toLowerCase())))
      throw new DeliveryError('INVALID_DELIVERABLE 路径须相对工作树根目录，使用 / 分隔：' + JSON.stringify(file));
    if (seen.has(file)) throw new DeliveryError('UNDECLARED_CHANGES 重复路径：' + JSON.stringify(file));
    seen.add(file);
  }
}

export async function checkDeliverables(t: Tree, files: string[], mergeInput?: string) {
  validatePaths(files);
  await verifyTree(t, t.head);
  if (mergeInput && (await git(t.path, 'rev-parse', 'MERGE_HEAD')) !== mergeInput)
    throw Error('MERGE_CHANGED');
  const rows = await changes(t.path);
  if (mergeInput && rows.some(row => !t.conflicts?.includes(row.slice(3)) && row[1] !== ' '))
    throw Error('UNDECLARED_CHANGES');
  const actual = rows.map(row => row.slice(3));
  const extra = actual.filter(path => !files.includes(path));
  const missing = mergeInput ? [] : files.filter(path => !actual.includes(path));
  if (extra.length || missing.length)
    throw new DeliveryError('UNDECLARED_CHANGES 工作树 ' + t.path + '，声明但未变更 ' +
      JSON.stringify(missing) + '，变更但未声明 ' + JSON.stringify(extra));
  return actual;
}

export async function collect(t: Tree, mutate: Mutate, files: string[], mergeInput?: string) {
  validatePaths(files);
  const message = 'chore(weave) : 收集 ' + t.task + ' 版本 ' + t.version;
  const before = t.head;
  const checkFiles = () => checkDeliverables(t, files, mergeInput);
  const proof = await mutate(
    t,
    mergeInput ? 'resolve-' + mergeInput : 'commit',
    async () => {
      const actual = await checkFiles();
      if (!actual.length && !mergeInput) return;
      if (actual.length) await git(t.path, '--literal-pathspecs', 'add', '-A', '--', ...actual);
      await git(t.path, 'commit', '-m', message);
    },
    async () => {
      const result = await verifyTree(t);
      if ((await changes(t.path)).length || !(await ancestor(t.repo, before, result))) return;
      if (
        result !== before &&
        ((await git(t.path, 'log', '-1', '--format=%s', result)) !== message ||
          (await git(t.path, 'log', '-1', '--format=%P', result)) !==
            (mergeInput ? before + ' ' + mergeInput : before))
      )
        return;
      if (result === before && (mergeInput || files.length)) return;
      const changed = (await git(t.path, 'diff', '--no-renames', '--name-only', '-z', before, result, '--'))
        .split('\0')
        .filter(Boolean);
      if (changed.some((p) => !files.includes(p)) || (!mergeInput && changed.length !== files.length))
        return;
      await verifyTree(t, result);
      return { result, noChange: before === result };
    },
    { files, expected: before },
    async () => { await checkFiles(); },
  );
  t.head = String(proof.result);
  if (mergeInput && !t.merges.some((m) => m.input === mergeInput))
    t.merges.push({ input: mergeInput, result: t.head });
  return proof;
}
export async function cleanup(
  t: Tree,
  delivery: { branch: string; sha: string },
  mutate: Mutate,
  processesClean: boolean,
  recovering = false,
) {
  if (!processesClean || t.conflicts?.length) return false;
  const guard = async () => {
    await verifyTree(t, t.head);
    if (
      (await git(t.repo.root, 'rev-parse', '--verify', 'refs/heads/' + delivery.branch)) !== delivery.sha ||
      !(await ancestor(t.repo, t.head, delivery.sha))
    )
      throw Error('UNPROTECTED_HEAD');
    if (
      (await git(
        t.path,
        'status',
        '--porcelain',
        '--ignored',
        '--untracked-files=all',
        '--ignore-submodules=none',
      )) ||
      (await git(t.path, 'ls-files', '--stage').then((s) => /^160000 /m.test(s)))
    )
      throw Error('UNCLEAN_TREE');
  };
  if (!recovering)
    try {
      await guard();
    } catch {
      return false;
    }
  await mutate(
    t,
    'remove',
    async () => {
      await guard();
      await git(t.repo.root, 'worktree', 'remove', '--', t.path);
    },
    async () => {
      return removedProof(t, delivery);
    },
    { delivery },
  );
  t.removed = true;
  return true;
}

async function removedProof(tree: Tree, delivery: { branch: string; sha: string }) {
  if (
    (await common(tree.repo.root)) !== tree.repo.common ||
    lstatSync(tree.path, { throwIfNoEntry: false }) ||
    (await registered(tree)).found !== -1
  )
    return;
  if (
    (await git(tree.repo.root, 'rev-parse', '--verify', 'refs/heads/' + delivery.branch)) !==
      delivery.sha ||
    !(await ancestor(tree.repo, tree.head, delivery.sha))
  )
    return;
  return { removed: true };
}

// Only pass the verifier to this adapter. A missing result must never dispatch the original mutation.
export async function inspectGit(intent: Values, workspace: string): Promise<Values | undefined> {
  const tree = structuredClone(intent.tree as Tree);
  if (tree.repo.root !== workspace || (await common(workspace)) !== tree.repo.common)
    throw Error('WRONG_WORKTREE');
  const step = String(intent.step);
  if (step === 'remove') return removedProof(tree, intent.delivery as { branch: string; sha: string });
  let proof: Values | undefined;
  const readOnly: Mutate = async (_tree, action, _command, verify) => {
    if (action !== step) throw Error('WRONG_OPERATION');
    proof = await verify();
    if (!proof) throw Error('INSUFFICIENT_EVIDENCE');
    return proof;
  };
  if (step === 'create') await createTree(tree, readOnly);
  else if(step==='integration-branch')await integrationBranch(tree,String(intent.branch),readOnly);
  else if (step === 'merge-' + intent.input) await merge(tree, [String(intent.input)], readOnly);
  else if (step === 'commit' || step.startsWith('resolve-')) {
    if (tree.head !== intent.expected) return;
    await collect(
      tree,
      readOnly,
      intent.files as string[],
      step === 'commit' ? undefined : step.slice('resolve-'.length),
    );
  }
  return proof;
}
