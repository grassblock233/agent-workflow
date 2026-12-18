import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManagedWriter, parseSkill, snapshotBundle } from '@weave/skill-filesystem';

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'weave-skill-writer-'));
  dirs.push(dir);
  return dir;
}
test.afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const skillContent = (name: string, body = 'body', extra = '') => `---\nname: ${name}\ndescription: ${name} description\n${extra}---\n\n${body}\n`;

test('create publishes atomically, rejects conflicts and never writes shared roots', async () => {
  const base = await tempDir();
  const projectRoot = join(base, 'project-skills');
  const changes: string[] = [];
  const writer = createManagedWriter({
    roots: [
      { source: 'project', path: projectRoot },
      { source: 'project-agents', path: join(base, 'agents-skills') },
    ],
    onChange: change => { changes.push(`${change.action}:${change.source}:${change.id}`); },
  });
  const created = await writer.create({ source: 'project', id: 'new-skill', content: skillContent('new-skill') });
  assert.match(created.digest, /^sha256:/);
  assert.equal(created.files.length, 1);
  assert.equal((await readFile(join(projectRoot, 'new-skill', 'SKILL.md'), 'utf8')).includes('new-skill'), true);
  assert.deepEqual(changes, ['create:project:new-skill']);
  await assert.rejects(writer.create({ source: 'project', id: 'new-skill', content: skillContent('new-skill') }), (error: { code?: string }) => error.code === 'SKILL_CONFLICT');
  await writeFile(join(projectRoot, 'flat-conflict.md'), skillContent('flat-conflict'));
  await assert.rejects(writer.create({ source: 'project', id: 'flat-conflict', content: skillContent('flat-conflict') }), (error: { code?: string }) => error.code === 'SKILL_CONFLICT');
  await assert.rejects(writer.create({ source: 'project', id: 'bad', content: 'no frontmatter' }), (error: { code?: string }) => error.code === 'SKILL_INVALID');
  await assert.rejects(writer.create({ source: 'project-agents', id: 'shared', content: skillContent('shared') }), (error: { code?: string }) => error.code === 'SKILL_SOURCE_READONLY');
});

test('edit checks the whole-bundle digest and preserves unknown metadata and attachments', async () => {
  const base = await tempDir();
  const root = join(base, 'skills');
  const writer = createManagedWriter({ roots: [{ source: 'project', path: root }] });
  const initial = skillContent('editable', 'old body', 'allowed-tools: [read]\ncustom-flag: yes\nx-note: 你好\n');
  await writer.create({ source: 'project', id: 'editable', content: initial });
  await writeFile(join(root, 'editable', 'attachment.txt'), 'keep me');
  const before = await snapshotBundle(join(root, 'editable'));
  const latest = await writer.edit({
    source: 'project',
    id: 'editable',
    content: skillContent('editable', 'new body'),
    expectedDigest: before.digest,
  });
  assert.notEqual(latest.digest, before.digest);
  const result = parseSkill(await readFile(join(root, 'editable', 'SKILL.md'), 'utf8'), { id: 'editable' });
  assert.equal(result.valid, true);
  assert.equal(result.body, 'new body\n');
  assert.deepEqual(result.meta?.metadata, { 'allowed-tools': ['read'], 'custom-flag': 'yes', 'x-note': '你好' });
  assert.equal(await readFile(join(root, 'editable', 'attachment.txt'), 'utf8'), 'keep me');
  await assert.rejects(writer.edit({
    source: 'project',
    id: 'editable',
    content: skillContent('editable', 'stale'),
    expectedDigest: before.digest,
  }), (error: { code?: string }) => error.code === 'SKILL_DIGEST_CHANGED');
  assert.equal((await readFile(join(root, 'editable', 'SKILL.md'), 'utf8')).includes('new body'), true);
});

test('import preview reports issues, re-checks fingerprints and copies bundles', async () => {
  const base = await tempDir();
  const managed = join(base, 'managed');
  const sourceDir = join(base, 'source', 'imported');
  await mkdir(join(sourceDir, 'references'), { recursive: true });
  await writeFile(join(sourceDir, 'SKILL.md'), skillContent('imported', 'imported body'));
  await writeFile(join(sourceDir, 'references', 'notes.md'), 'notes');
  await writeFile(join(sourceDir, 'binary.dat'), Buffer.from([0, 255, 1]));
  let now = 1_000;
  const writer = createManagedWriter({
    roots: [{ source: 'project', path: managed }],
    now: () => now,
    previewTtlMs: 1_000,
  });
  const preview = await writer.previewImport({ path: sourceDir, targetSource: 'project' });
  assert.equal(preview.target.id, 'imported');
  assert.equal(preview.issues.length, 0);
  assert.equal(preview.files.length, 3);
  assert.equal(preview.bytes > 0, true);
  const confirmed = await writer.confirmImport({ previewId: preview.previewId, expectedDigest: preview.digest });
  assert.equal(confirmed.id, 'imported');
  assert.equal((await readFile(join(managed, 'imported', 'binary.dat')))[1], 255);
  assert.equal((await readFile(join(managed, 'imported', 'references', 'notes.md'), 'utf8')), 'notes');

  const flatFile = join(base, 'flat.md');
  await writeFile(flatFile, skillContent('flat-import', 'flat body'));
  const flatPreview = await writer.previewImport({ path: flatFile, targetSource: 'project' });
  assert.equal(flatPreview.target.id, 'flat-import');
  const flatConfirmed = await writer.confirmImport({ previewId: flatPreview.previewId, expectedDigest: flatPreview.digest });
  assert.equal(flatConfirmed.files.some(file => file.path === 'SKILL.md'), true);

  // Changed source content: confirmation must reject and require a new preview.
  const changingDir = join(base, 'changing');
  await mkdir(changingDir, { recursive: true });
  await writeFile(join(changingDir, 'SKILL.md'), skillContent('changing', 'first'));
  const changingPreview = await writer.previewImport({ path: changingDir, targetSource: 'project' });
  await writeFile(join(changingDir, 'SKILL.md'), skillContent('changing', 'second'));
  await assert.rejects(writer.confirmImport({ previewId: changingPreview.previewId, expectedDigest: changingPreview.digest }), (error: { code?: string }) => error.code === 'SKILL_DIGEST_CHANGED');
  await assert.rejects(writer.confirmImport({ previewId: changingPreview.previewId, expectedDigest: changingPreview.digest }), (error: { code?: string }) => error.code === 'SKILL_PREVIEW_NOT_FOUND');

  // Symlink entries are rejected paths in preview and block confirmation.
  const linkedDir = join(base, 'linked');
  await mkdir(linkedDir, { recursive: true });
  await writeFile(join(linkedDir, 'SKILL.md'), skillContent('linked', 'body'));
  await symlink(join(linkedDir, 'SKILL.md'), join(linkedDir, 'link.md'));
  const linkedPreview = await writer.previewImport({ path: linkedDir, targetSource: 'project' });
  assert.ok(linkedPreview.issues.some(item => item.code === 'SKILL_SYMLINK_DENIED' && item.path === 'link.md'));
  await assert.rejects(writer.confirmImport({ previewId: linkedPreview.previewId, expectedDigest: linkedPreview.digest }), (error: { code?: string }) => error.code === 'SKILL_DIGEST_CHANGED');

  // Preview expiry and target conflicts.
  const expiryDir = join(base, 'expiry');
  await mkdir(expiryDir, { recursive: true });
  await writeFile(join(expiryDir, 'SKILL.md'), skillContent('expiry', 'body'));
  const expiryPreview = await writer.previewImport({ path: expiryDir, targetSource: 'project' });
  now += 2_000;
  await assert.rejects(writer.confirmImport({ previewId: expiryPreview.previewId, expectedDigest: expiryPreview.digest }), (error: { code?: string }) => error.code === 'SKILL_PREVIEW_EXPIRED');

  const conflictDir = join(base, 'conflict-source');
  await mkdir(conflictDir, { recursive: true });
  await writeFile(join(conflictDir, 'SKILL.md'), skillContent('imported', 'again'));
  const conflictPreview = await writer.previewImport({ path: conflictDir, targetSource: 'project' });
  assert.ok(conflictPreview.issues.some(item => item.code === 'SKILL_CONFLICT'));
  await assert.rejects(writer.previewImport({ path: conflictDir, targetSource: 'project-agents' }), (error: { code?: string }) => error.code === 'SKILL_SOURCE_READONLY');
});
