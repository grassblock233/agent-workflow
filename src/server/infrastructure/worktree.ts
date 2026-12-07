import { spawnSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, readdirSync, statSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { randomUUID } from 'node:crypto';
import { insist, str, obj } from '../runs/types.ts';
import { localPath } from './storage.ts';
const env = () => ({
  PATH: process.env.PATH || ['/usr/bin', '/bin'].join(delimiter),
  SystemRoot: process.env.SystemRoot,
  LANG: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: '',
  GIT_AUTHOR_NAME: 'Weave',
  GIT_AUTHOR_EMAIL: 'weave@localhost',
  GIT_COMMITTER_NAME: 'Weave',
  GIT_COMMITTER_EMAIL: 'weave@localhost'
});

function gitOutput(root: string, args: string[], input?: string, missing?: number) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'submodule.recurse=false', '-c', 'core.untrackedCache=false', ...args], {
    cwd: root,
    env: env(),
    input,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 4 << 20
  });
  if (!r.error && missing !== undefined && r.status === missing && !r.stderr) return undefined;
  if (r.error || r.status !== 0) throw new Error(r.error?.message || r.stderr.trim() || 'Git 操作失败');
  return r.stdout;
}

export function git(root: string, args: string[]) {
  return gitOutput(root, args)!.trimEnd();
}

// Repository discovery only: no HEAD resolution, status scan or config helpers.
export function requireWorktreeRoot(root: string) {
  const top = gitOutput(root, ['rev-parse', '--show-toplevel'])!.replace(/\r?\n$/, '');
  insist(realpathSync(top) === root, '请选择 Git 工作树根目录', 409);
}

export function safeConfig(root: string) {
  // Repository-local executable helpers (filters, signature verifiers, merge drivers,
  // etc.) must not turn a fixed Git operation into an unapproved shell command.
  const config = git(root, ['config', '--local', '--no-includes', '--list', '--name-only']);
  const passive = /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|hookspath|fsmonitor)|user\.(name|email)|remote\..+\.(url|pushurl|fetch)|branch\..+\.(remote|merge|pushremote|vscode-merge-base|description)|extensions\.objectformat|init\.defaultbranch)$/i;
  insist(config.split('\n').filter(Boolean).every(k => passive.test(k)), '工作区含未审核的 Git 本地配置；请检查后再执行', 409);
}

export function head(root: string) {
  return git(root, ['rev-parse', '--verify', 'HEAD']);
}

export function baseline(root: string) {
  safeConfig(root);
  requireWorktreeRoot(root);
  return {
    branch: git(root, ['symbolic-ref', 'HEAD']),
    head: head(root)
  };
}

export type GitBaseline = ReturnType<typeof baseline>;
type BaselineState = {kind: 'ready'; base: GitBaseline} | {kind: 'detached'; head: string} | {kind: 'empty'; branch: string};

function branchExists(root: string, branch: string) {
  return gitOutput(root, ['show-ref', '--verify', '--quiet', '--', branch], undefined, 1) !== undefined;
}

export function inspectBaseline(root: string): BaselineState {
  requireWorktreeRoot(root);
  safeConfig(root);
  const branch = gitOutput(root, ['symbolic-ref', '--quiet', 'HEAD'], undefined, 1)?.trimEnd();
  insist(branch === undefined || branch.startsWith('refs/heads/'), 'HEAD 必须指向本地分支或有效提交', 409);
  const commit = gitOutput(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], undefined, 1)?.trimEnd();
  if (commit !== undefined) {
    insist(!projectStatus(root),
      '请先处理未提交的工作区变更，再重新启动执行', 409);
    return branch === undefined ? {kind: 'detached', head: commit} : {kind: 'ready', base: {branch, head: commit}};
  }
  insist(branch && !branchExists(root, branch), 'HEAD 未指向有效的 Git 提交', 409);
  // Inspect the index and directory independently of ignore rules. .weave is reserved for service metadata.
  insist(!git(root, ['ls-files', '--cached', '-z']) && readdirSync(root).every(name => name === '.git' || name === '.weave'),
    '仓库已有项目文件或暂存内容，请自行完成首次提交后重新启动执行', 409);
  return {kind: 'empty', branch};
}

export function detachedBranch(root: string, runId: string) {
  const name = 'weave/run-' + runId;
  git(root, ['check-ref-format', 'refs/heads/' + name]);
  insist(!branchExists(root, 'refs/heads/' + name), '运行分支已存在，不会覆盖；请重新启动执行', 409);
  return name;
}

export function prepareDetached(root: string, name: string, commit: string): GitBaseline {
  const current = inspectBaseline(root);
  insist(current.kind === 'detached' && current.head === commit, '仓库状态已改变，不创建运行分支', 409);
  git(root, ['switch', '--no-guess', '--no-track', '-c', name, commit]);
  const branch = 'refs/heads/' + name;
  checkRoot(root, branch, commit);
  return {branch, head: commit};
}

export function prepareEmpty(root: string, branch: string): GitBaseline {
  let current = inspectBaseline(root);
  insist(current.kind === 'empty' && current.branch === branch, '仓库状态已改变，不创建首次提交', 409);
  // Construct a parentless commit from an empty tree, never from the user's index.
  const emptyTree = gitOutput(root, ['mktree'], '')!.trimEnd();
  const commit = git(root, ['commit-tree', emptyTree, '-m', 'Weave: initial empty commit']);
  current = inspectBaseline(root);
  insist(current.kind === 'empty' && current.branch === branch, '仓库状态已改变，不创建首次提交', 409);
  // Empty old value is a compare-and-set: never replace an existing ref.
  git(root, ['update-ref', '--no-deref', branch, commit, '']);
  checkRoot(root, branch, commit);
  return {branch, head: commit};
}

function projectStatus(root: string) {
  return git(root, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).weave']);
}

export function clean(root: string) {
  safeConfig(root);
  return !projectStatus(root);
}

export function tree(root: string, commit: string) {
  safeConfig(root);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'weave-task-')));
  git(root, ['worktree', 'add', '--detach', dir, commit]);
  return dir;
}

export function integrate(dir: string, commits: string[]) {
  safeConfig(dir);
  for (const commit of new Set(commits)) git(dir, ['merge', '--no-edit', '--no-ff', commit]);
  return head(dir);
}

export function commitWork(dir: string) {
  safeConfig(dir);
  git(dir, ['add', '-A', '--', '.', ':(exclude).weave']);
  if (git(dir, ['diff', '--cached', '--name-only'])) git(dir, ['commit', '-m', 'Weave: task result']);
  return head(dir);
}

export function checkRoot(root: string, branch: string, expected: string) {
  const b = baseline(root);
  insist(b.branch === branch && b.head === expected && clean(root), '分支、提交或工作区文件已改变；保留候选结果，请对齐工作区后继续', 409);
}

export function fastForward(root: string, branch: string, base: string, candidate: string) {
  checkRoot(root, branch, base);
  insist(!git(root, ['diff', '--name-only', base, candidate, '--', '.weave']), '候选提交包含工作流元数据', 409);
  git(root, ['merge', '--ff-only', '--no-overwrite-ignore', candidate]);
  return head(root);
}
// These are evidence requirements, not commands executed by the server. The
// reviewer still requests the exact command and waits for one-time approval.

export function testCommands(dir: string) {
  const commands: string[] = [];
  if (existsSync(join(dir, 'package.json'))) {
    const file = localPath(dir, 'package.json');
    if (statSync(file).size < 512000) {
      let pkg;
      try {
        pkg = JSON.parse(readFileSync(file, 'utf8'));
      } catch {/* invalid manifest is visible to review */}
      if (typeof pkg?.scripts?.test === 'string' && pkg.scripts.test.trim()) commands.push(existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm test' : existsSync(join(dir, 'yarn.lock')) ? 'yarn test' : 'npm test');
    }
  }
  if (existsSync(join(dir, 'Cargo.toml'))) commands.push('cargo test');
  if (existsSync(join(dir, 'go.mod'))) commands.push('go test ./...');
  return commands;
}

export function files(dir: string, name: string, raw: unknown) {
  const x = obj(raw),
    path = localPath(dir, str(x.path));
  if (name === 'list_files') return readdirSync(path).filter(p => p !== '.git' && p !== '.weave').slice(0, 2000);
  if (name === 'read_file') {
    insist(statSync(path).isFile() && statSync(path).size <= 512000, '文件不可读或过大');
    return readFileSync(path, 'utf8');
  }
  insist(name === 'write_file' && typeof x.content === 'string' && Buffer.byteLength(x.content) <= 512000, '写入参数无效');
  mkdirSync(dirname(path), {
    recursive: true
  });
  const tmp = join(dirname(path), `.weave-${randomUUID()}.tmp`);
  writeFileSync(tmp, x.content, {
    flag: 'wx',
    mode: statMode(path)
  });
  renameSync(tmp, path);
  return '已写入';
}

function statMode(path: string) {
  return statSync(path, {
    throwIfNoEntry: false
  })?.mode ?? 0o600;
}

export type ShellResult = {
  code: number | null;
  output: string;
  truncated: boolean;
};

export function nativeShell(command: string, cwd: string, signal: AbortSignal,
                            onOutput?: (output: {stdout: string; stderr: string}) => void): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(command, {
      shell: true,
      cwd,
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: tmpdir(),
        SystemRoot: process.env.SystemRoot
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = Buffer.alloc(0),
      truncated = false;
    const chunks = {stdout: [] as Buffer[], stderr: [] as Buffer[]};
    const take = (stream: keyof typeof chunks, chunk: Buffer) => {
      const n = 65536 - output.length;
      if (chunk.length > n) truncated = true;
      if (n > 0) {
        const captured = chunk.subarray(0, n);
        output = Buffer.concat([output, captured]);
        if (onOutput) chunks[stream].push(captured);
      }
    };
    child.stdout.on('data', chunk => take('stdout', chunk));
    child.stderr.on('data', chunk => take('stderr', chunk));
    const kill = () => {
      if (process.platform === 'win32' && child.pid) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const taskkill = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
        taskkill.once('error', () => { try { child.kill('SIGKILL'); } catch {/* already exited */} });
        taskkill.once('close', () => { try { child.kill('SIGKILL'); } catch {/* already exited */} });
        return;
      }
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {/* already exited */}
    };
    const clear = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    };
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clear();
      try {
        onOutput?.({stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8')});
        resolve({code, output: output.toString('utf8'), truncated});
      } catch (error) { reject(error); }
    };
    const stop = () => {
      if (settled) return;
      // Background descendants can keep these pipes open after the shell exits.
      // Closing our read ends makes completion independent of process-tree cleanup.
      child.stdout.destroy();
      child.stderr.destroy();
      finish(null);
      kill();
    };
    const timer = setTimeout(stop, 120000);
    signal.addEventListener('abort', stop, {once: true});
    child.once('error', e => {
      if (settled) return;
      settled = true;
      clear();
      reject(e);
    });
    child.once('close', finish);
  });
}
