import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillRegistry, contentDigest, parseSkillMeta } from '@weave/skill';
import {
  createFilesystemProvider,
  createManagedWriter,
  parseSkill,
  snapshotBundle,
  snapshotEntries,
  watchRoots,
  type FilesystemSnapshot,
} from '@weave/skill-filesystem';

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'weave-skill-fs-'));
  dirs.push(dir);
  return dir;
}
test.afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function writeSkill(root: string, id: string, body: string, extra = ''): Promise<string> {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} description\n${extra}---\n\n${body}\n`);
  return dir;
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await delay(10);
  }
}

test('parseSkill accepts safe metadata, preserves body and rejects unsafe YAML', () => {
  const parsed = parseSkill(`---\nname: code-review\ndescription: 审查\nwhenToUse: 合并前\nuser-invocable: no\nallowed-tools: [read]\n---\n\nBody text\n`);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.meta?.userInvocable, false);
  assert.equal(parsed.body, 'Body text\n');
  assert.deepEqual(parsed.meta?.metadata, { 'allowed-tools': ['read'] });

  const duplicate = parseSkill('---\nname: a\ndescription: x\nname: b\n---\nbody');
  assert.equal(duplicate.valid, false);
  assert.ok(duplicate.diagnostics.some(item => item.code === 'SKILL_YAML_DUPLICATE_KEY'));
  const tag = parseSkill('---\nname: a\ndescription: x\nvalue: !custom thing\n---\nbody');
  assert.equal(tag.valid, false);
  assert.ok(tag.diagnostics.some(item => item.code === 'SKILL_YAML_CUSTOM_TAG'));
  const script = parseSkill('---\nname: a\ndescription: x\nvalue: !!js/function "function(){}"\n---\nbody');
  assert.equal(script.valid, false);
  const cycle = parseSkill('---\nname: a\ndescription: x\nvalue: &a [*a]\n---\nbody');
  assert.equal(cycle.valid, false);
  const alias = parseSkill('---\nname: a\ndescription: x\na: &x 1\nb: *x\n---\nbody');
  assert.equal(alias.valid, true);
  const missing = parseSkill('no frontmatter');
  assert.equal(missing.valid, false);
  assert.equal(missing.diagnostics[0]?.code, 'SKILL_MISSING_FRONTMATTER');
  const mismatch = parseSkill('---\nname: other\ndescription: x\n---\nbody', { id: 'expected' });
  assert.equal(mismatch.valid, false);
  assert.ok(mismatch.diagnostics.some(item => item.code === 'SKILL_NAME_MISMATCH'));
  const invalidFlag = parseSkill('---\nname: a\ndescription: x\nuser-invocable: perhaps\n---\nbody');
  assert.equal(invalidFlag.valid, false);
  assert.ok(invalidFlag.diagnostics.some(item => item.code === 'SKILL_INVALID_BOOLEAN'));
});

test('discovery scans only top-level entries, applies source priority and reports missing roots', async () => {
  const base = await tempDir();
  const project = join(base, 'project');
  const agents = join(base, 'agents');
  const custom = join(base, 'custom');
  const local = join(base, 'local');
  await writeSkill(join(project, '.weave', 'skills'), 'shared', 'project body');
  await writeSkill(join(agents, '.agents', 'skills'), 'shared', 'agents body');
  await writeSkill(custom, 'shared', 'custom body');
  await mkdir(join(project, '.weave', 'skills'), { recursive: true });
  await writeFile(join(project, '.weave', 'skills', 'flat-only.md'), '---\nname: flat-only\ndescription: flat\n---\nflat body\n');
  const nested = await writeSkill(join(project, '.weave', 'skills'), 'with-resources', 'body');
  await mkdir(join(nested, 'references'), { recursive: true });
  await writeFile(join(nested, 'references', 'severity.md'), '---\nname: nested\ndescription: nested\n---\nnot a skill\n');
  await mkdir(join(project, '.weave', 'skills', 'not-a-skill'), { recursive: true });
  await writeFile(join(project, '.weave', 'skills', 'not-a-skill', 'notes.md'), 'plain');

  const provider = createFilesystemProvider({
    roots: [
      { source: 'builtin', path: join(base, 'missing-builtin'), optional: true },
      { source: 'project', path: join(project, '.weave', 'skills'), optional: true },
      { source: 'project-agents', path: join(agents, '.agents', 'skills'), optional: true },
      { source: 'custom:team', path: custom },
      { source: 'local', path: local, optional: true },
    ],
  });
  const listed = await provider.list();
  assert.equal(listed.complete, true);
  assert.deepEqual(listed.candidates.map(item => item.id).sort(), ['flat-only', 'shared', 'shared', 'shared', 'with-resources']);
  const shared = listed.candidates.filter(item => item.id === 'shared');
  assert.equal(shared.length, 3);
  assert.equal(shared.find(item => item.source === 'project')?.meta.description, 'shared description');
  assert.equal(shared.find(item => item.source === 'custom:team')?.meta.description, 'shared description');
  // provider.get/list sorted candidates; registry resolves priorities and alternatives.
  const registry = new SkillRegistry([provider]);
  const catalog = await registry.list();
  assert.equal(catalog.items.find(item => item.candidate.id === 'shared')?.candidate.source, 'project');
  assert.deepEqual(catalog.items.find(item => item.candidate.id === 'shared')?.alternatives.map(item => item.source), ['project-agents', 'custom:team']);
  const flat = await provider.resolve(catalog.candidates.find(item => item.id === 'flat-only')!);
  assert.equal(flat?.content, 'flat body\n');
  assert.equal(flat?.resources.length, 0);
  const resources = await provider.resolve(catalog.candidates.find(item => item.id === 'with-resources')!);
  assert.deepEqual(resources?.resources.map(item => item.path), ['references/severity.md']);

  const missingCustom = createFilesystemProvider({ roots: [{ source: 'custom:team', path: join(base, 'absent') }] });
  const missing = await missingCustom.list();
  assert.equal(missing.complete, false);
  assert.ok(missing.diagnostics.some(item => item.code === 'SKILL_ROOT_UNREADABLE'));
  const optionalMissing = createFilesystemProvider({ roots: [{ source: 'project', path: join(base, 'absent-optional') }] });
  const optional = await optionalMissing.list();
  assert.equal(optional.complete, true);
  assert.equal(optional.diagnostics.length, 0);
});

test('duplicate roots, flat/directory conflicts, name mismatch and symlinks are reported', async () => {
  const base = await tempDir();
  const root = join(base, 'skills');
  const other = join(base, 'other');
  await writeSkill(root, 'dup', 'dir body');
  await writeFile(join(root, 'dup.md'), '---\nname: dup\ndescription: flat\n---\nflat body\n');
  const mismatch = await writeSkill(root, 'wrong-dir', 'body');
  await writeFile(join(mismatch, 'SKILL.md'), '---\nname: other-name\ndescription: x\n---\nbody');
  await writeSkill(other, 'external', 'external');
  await symlink(join(other, 'external'), join(root, 'linked-skill'));
  await symlink(join(other, 'external', 'SKILL.md'), join(root, 'linked.md'));
  const rootAlias = join(base, 'root-alias');
  await symlink(root, rootAlias);

  const provider = createFilesystemProvider({
    roots: [
      { source: 'project', path: root, optional: true },
      { source: 'local', path: rootAlias, optional: true },
    ],
  });
  const listed = await provider.list();
  assert.equal(listed.complete, true);
  assert.equal(listed.candidates.filter(item => item.id === 'dup').length, 2);
  assert.ok(listed.diagnostics.some(item => item.code === 'SKILL_NAME_CONFLICT'));
  assert.ok(listed.diagnostics.some(item => item.code === 'SKILL_NAME_MISMATCH'));
  assert.ok(listed.diagnostics.some(item => item.code === 'SKILL_SYMLINK_DENIED'));
  assert.ok(listed.diagnostics.some(item => item.code === 'SKILL_ROOT_DUPLICATE'));
  assert.equal(listed.candidates.some(item => item.source === 'local'), false);
  assert.equal(listed.candidates.some(item => item.id === 'linked-skill' || item.id === 'linked'), false);
  const registry = new SkillRegistry([provider]);
  const catalog = await registry.list();
  assert.equal(catalog.items.some(item => item.candidate.id === 'dup'), false);
  assert.ok(catalog.conflicts.some(item => item.id === 'dup'));
});

test('snapshotBundle is deterministic, bounded and marks binary attachments', async () => {
  const base = await tempDir();
  const dir = join(base, 'skill');
  await writeSkill(base, 'skill', 'body');
  await writeFile(join(dir, 'b.bin'), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(dir, 'a.txt'), 'alpha');
  const snapshot = await snapshotBundle(dir);
  assert.equal(snapshot.fileCount, 3);
  assert.deepEqual(snapshot.files.map(file => file.path), ['SKILL.md', 'a.txt', 'b.bin']);
  assert.equal(snapshot.files.find(file => file.path === 'b.bin')?.binary, true);
  assert.equal(snapshot.files.find(file => file.path === 'a.txt')?.binary, undefined);
  assert.match(snapshot.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal((await snapshotBundle(dir)).digest, snapshot.digest);
  assert.equal(snapshotEntries([
    { path: 'SKILL.md', content: 'x' },
    { path: 'a.txt', content: 'alpha' },
  ]).digest, snapshotEntries([
    { path: 'a.txt', content: 'alpha' },
    { path: 'SKILL.md', content: 'x' },
  ]).digest);
  assert.throws(() => snapshotEntries([{ path: '/abs', content: 'x' }]), /relative/);
  assert.throws(() => snapshotEntries([{ path: '../escape', content: 'x' }]), /\.\./);
  await assert.rejects(snapshotBundle(dir, { limits: { maxFiles: 2 } }), (error: { code?: string }) => error.code === 'SKILL_TOO_MANY_FILES');
  await assert.rejects(snapshotBundle(dir, { limits: { maxTotalBytes: 10 } }), (error: { code?: string }) => error.code === 'SKILL_BUNDLE_TOO_LARGE');
  await assert.rejects(snapshotBundle(dir, { limits: { maxSkillFileBytes: 5 } }), (error: { code?: string }) => error.code === 'SKILL_INSTRUCTION_TOO_LARGE');
  await symlink(join(dir, 'a.txt'), join(dir, 'link.txt'));
  await assert.rejects(snapshotBundle(dir), (error: { code?: string }) => error.code === 'SKILL_SYMLINK_DENIED');
});

test('resource reads stay inside the fixed manifest and report binary content', async () => {
  const base = await tempDir();
  const root = join(base, 'skills');
  const dir = await writeSkill(root, 'reader', 'body');
  await mkdir(join(dir, 'references'), { recursive: true });
  await writeFile(join(dir, 'references', 'guide.md'), 'guide text');
  await writeFile(join(dir, 'data.bin'), Buffer.from([0, 1, 2]));
  const provider = createFilesystemProvider({ roots: [{ source: 'project', path: root, optional: true }] });
  const listed = await provider.list();
  const candidate = listed.candidates.find(item => item.id === 'reader')!;
  const text = await provider.readResource(candidate, 'references/guide.md');
  assert.equal(text.binary, false);
  assert.equal(text.binary === false && text.text, 'guide text');
  const binary = await provider.readResource(candidate, 'data.bin');
  assert.equal(binary.binary, true);
  await assert.rejects(provider.readResource(candidate, '../SKILL.md'), (error: { code?: string }) => error.code === 'SKILL_RESOURCE_NOT_FOUND');
  await assert.rejects(provider.readResource(candidate, '/etc/passwd'), (error: { code?: string }) => error.code === 'SKILL_RESOURCE_NOT_FOUND');
  await assert.rejects(provider.readResource(candidate, 'references/missing.md'), (error: { code?: string }) => error.code === 'SKILL_RESOURCE_NOT_FOUND');
});

test('watchRoots merges events and reports watcher failures', async () => {
  const base = await tempDir();
  const root = join(base, 'watch-root');
  await mkdir(root, { recursive: true });
  const changes: string[][] = [];
  const handle = watchRoots([root], { settleMs: 30, onChange: roots => changes.push([...roots]) });
  await writeFile(join(root, 'a.txt'), 'one');
  await writeFile(join(root, 'b.txt'), 'two');
  await waitFor(() => changes.length >= 1);
  assert.deepEqual(changes[0], [root]);
  handle.close();
  assert.equal(handle.active, false);
  const afterClose = changes.length;
  await writeFile(join(root, 'a.txt'), 'three');
  await delay(80);
  assert.equal(changes.length, afterClose);

  const diagnostics: string[] = [];
  const missing = watchRoots([join(base, 'does-not-exist')], {
    settleMs: 10,
    onChange: () => undefined,
    onDiagnostic: diagnostic => diagnostics.push(diagnostic.code),
  });
  assert.ok(diagnostics.includes('SKILL_WATCH_FAILED'));
  missing.close();
});

test('filesystem watcher pushes only changed snapshots and discards stale scans', async () => {
  const base = await tempDir();
  const root = join(base, 'skills');
  const dir = await writeSkill(root, 'live', 'old body');
  const provider = createFilesystemProvider({
    roots: [{ source: 'project', path: root, optional: true }],
    watch: { settleMs: 20 },
  });
  const initial = await provider.refresh();
  assert.equal(initial.revision, 1);
  const pushes: FilesystemSnapshot[] = [];
  const handle = provider.watch(snapshot => pushes.push(snapshot));
  await writeFile(join(dir, 'SKILL.md'), await readFile(join(dir, 'SKILL.md')));
  await delay(120);
  assert.equal(pushes.length, 0);
  assert.equal(provider.snapshot()?.revision, 1);
  await writeSkill(root, 'live', 'new body');
  await waitFor(() => pushes.length >= 1);
  assert.ok(pushes[0]!.revision > initial.revision);
  assert.ok(pushes[0]!.candidates[0]!.files.some(file => file.path === 'SKILL.md'));
  await handle.close();
  await provider.dispose();

  // Overlapping scans: an older slow scan must not overwrite the newer result.
  const seqRoot = join(base, 'seq');
  const seqDir = await writeSkill(seqRoot, 'seq-skill', 'old body');
  const oldContent = await readFile(join(seqDir, 'SKILL.md'));
  const newContent = Buffer.from(oldContent.toString('utf8').replace('old body', 'new body'));
  let started = false;
  let reads = 0;
  let secondReadStarted!: () => void;
  const secondRead = new Promise<void>(resolve => { secondReadStarted = resolve; });
  const injected = createFilesystemProvider({
    roots: [{ source: 'project', path: seqRoot, optional: true }],
    readFile: async (path) => {
      if (!path.endsWith('SKILL.md')) return readFile(path);
      const snapshotRead = reads === 1;
      reads += 1;
      if (started) return newContent;
      if (snapshotRead) {
        secondReadStarted();
        await delay(80);
      }
      return oldContent;
    },
  });
  const first = injected.refresh();
  await secondRead;
  started = true;
  const second = await injected.refresh();
  const firstResult = await first;
  assert.equal(second.candidates[0]?.meta.description, 'seq-skill description');
  assert.equal(firstResult.revision, second.revision);
  assert.ok((await readFile(join(seqDir, 'SKILL.md'))).toString('utf8').includes('old body'));
  await injected.dispose();
});
