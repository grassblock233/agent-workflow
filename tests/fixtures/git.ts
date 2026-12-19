import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function repositoryFixture(dir: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Weave Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  writeFileSync(join(dir, 'note.txt'), '旧标题\n');
  git('add', 'note.txt');
  git('commit', '-m', 'baseline');
  return { git, base: git('rev-parse', 'HEAD') };
}

/** Empty, isolated baseline for tests which do not need tracked files. */
export function emptyRepository(dir: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Weave Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  git('commit', '--allow-empty', '-m', 'baseline');
}
