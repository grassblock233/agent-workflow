import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, symlinkSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { environment, candidate, review, design } from '../fixtures/business';
import type { Artifact, DesignSpec } from '@weave/workflow-modules/shared';
test('导出来自正式章节，用户改动、再次修改、另存和覆盖分别核对，不重放模型', async (t) => {
  const { s, input, requests, dir } = environment(t, [...candidate(), ...review(), ...design()]);
  const id = (await s.start(input)).id;
  await s.idle();
  const list = s.db.list<Artifact>('artifacts');
  assert.equal(list.length, 2);
  const result = list.find((a) => a.value.kind === 'design')!;
  const current = () => s.db.resource<Artifact>('artifacts', result.id)!;
  const path = result.value.path;
  assert.equal(path, join(dir, '.weave', 'specs', '001-笔记', 'design.md'));
  assert.equal(result.value.status, 'written');
  const initial = readFileSync(path, 'utf8');
  assert.match(initial, /trim\(\)/);
  assert.match(initial, /AC-1/);
  assert.doesNotMatch(initial, /已提交/);
  const attempts = requests.length;
  const act = async (action: string) => {
    s.documents.retry(result.id, current().version, action);
    await s.idle();
    return current().value.status;
  };
  writeFileSync(path, '我的更改');
  assert.equal(await act('retry'), 'conflict');
  writeFileSync(path, '又改了');
  assert.equal(await act('overwrite'), 'conflict');
  assert.equal(readFileSync(path, 'utf8'), '又改了');
  assert.equal(await act('keep'), 'kept');
  assert.equal(await act('copy'), 'copy');
  assert.equal(readFileSync(current().value.copy!, 'utf8'), initial);
  assert.equal(readFileSync(path, 'utf8'), '又改了');
  assert.equal(await act('retry'), 'conflict');
  assert.equal(await act('overwrite'), 'written');
  assert.equal(readFileSync(path, 'utf8'), initial);
  assert.equal(requests.length, attempts);
  const d = s.snapshot(id).output!.design as DesignSpec;
  const v2 = { ...d, version: 2 };
  s.documents.register({
    workspaceId: input.workspaceId,
    runId: id,
    workspace: s.library.current('workspaces', input.workspaceId).value,
    document: {
      source: { id: d.id, version: 2 },
      group: result.value.group,
      title: d.title,
      kind: 'design',
      markdown: '新版',
      value: v2,
    },
  });
  await s.idle();
  assert.equal(await act('retry'), 'stale');
  assert.equal(readFileSync(path, 'utf8'), '新版');
  assert.deepEqual(s.documents.design(input.workspaceId, d), d);
  assert.throws(() => s.documents.design('other', d), /NOT_FOUND/);
  await s.close();
});
test('规格目录越界时保留内部结果，修复目录后单独重试', async (t) => {
  const { s, input, root, dir } = environment(t, [...candidate(), ...review(), ...design()]);
  const other = join(root, 'other');
  mkdirSync(other);
  const symlink = join(dir, '.weave');
  symlinkSync(other, symlink, 'junction');
  const id = (await s.start(input)).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed');
  const [record] = s.db.list<Artifact>('artifacts');
  assert.equal(record.value.status, 'failed');
  assert.equal(existsSync(join(other, 'specs')), false);
  const { unlinkSync } = await import('node:fs');
  unlinkSync(symlink);
  s.documents.retry(record.id, record.version);
  await s.idle();
  assert.equal(s.db.resource<Artifact>('artifacts', record.id)!.value.status, 'written');
  const external = s.documents.import(input.workspaceId, '测试', '正文', ['条件']);
  assert.equal(s.documents.design(input.workspaceId, external).sections[0].markdown, '正文');
  await s.close();
});
