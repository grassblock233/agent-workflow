import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database, type Versioned } from '@weave/dao';
import { WriteCoordinator } from '@weave/tool-file';
import type { Artifact } from '@weave/workflow-modules/shared';
import type { Workspace } from '@weave/contracts';
import { Documents } from '../src/documents';

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'weave delivery documents ')));
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  const db = new Database(':memory:');
  const row: Versioned<Workspace> = {
    id: 'ws',
    version: 1,
    value: { name: '工程', path: project, grants: {}, write: true },
    deleted: false,
  };
  const notifications: string[] = [];
  const documents = new Documents(
    db,
    (id) => {
      if (id !== row.id) throw Error('RESOURCE_NOT_FOUND workspaces/' + id);
      return row;
    },
    new WriteCoordinator(),
    (runId) => notifications.push(runId),
  );
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, db, row, documents, notifications };
}

test('规格导入、读取与登记导出：写入目标目录并通知运行', async (t) => {
  const { project, db, row, documents, notifications } = setup(t);
  const ref = documents.import('ws', '标题', '去空格', ['全空白拒绝']);
  assert.equal(documents.read('ws', ref).title, '标题');
  assert.deepEqual(
    documents.designs('ws').map((row) => row.id),
    [ref.id],
  );
  assert.equal(documents.design('ws', ref).title, '标题');
  assert.throws(() => documents.read('other', ref), /DOCUMENT_NOT_FOUND/);
  assert.throws(() => documents.import('other', '标题', '正文', ['条件']), /RESOURCE_NOT_FOUND/);

  const design = documents.design('ws', ref);
  documents.register({
    workspaceId: 'ws',
    runId: 'run-1',
    workspace: row.value,
    document: {
      source: { id: design.id, version: 2 },
      group: design.id,
      title: design.title,
      kind: 'design',
      markdown: '新版正文',
      value: { ...design, version: 2 },
    },
  });
  await documents.idle();
  const artifacts = db.list<Artifact>('artifacts');
  assert.equal(artifacts.length, 1);
  const artifact = artifacts[0];
  assert.equal(artifact.value.status, 'written');
  assert.equal(artifact.value.workspaceId, 'ws');
  assert.equal(artifact.value.runId, 'run-1');
  assert.equal(artifact.value.path, join(project, '.weave', 'specs', '001-标题', 'design.md'));
  assert.equal(readFileSync(artifact.value.path, 'utf8'), '新版正文');
  assert.deepEqual(notifications, ['run-1']);
});

test('导出冲突：保留、覆盖、复制与重试，写文件复用共享目录', async (t) => {
  const { db, row, documents } = setup(t);
  const ref = documents.import('ws', '标题', '去空格', ['全空白拒绝']);
  const design = documents.design('ws', ref);
  documents.register({
    workspaceId: 'ws',
    runId: 'run-2',
    workspace: row.value,
    document: {
      source: { id: design.id, version: 2 },
      group: design.id,
      title: design.title,
      kind: 'design',
      markdown: '新版正文',
      value: { ...design, version: 2 },
    },
  });
  await documents.idle();
  const [created] = db.list<Artifact>('artifacts');
  const path = created.value.path;
  const current = () => db.resource<Artifact>('artifacts', created.id)!;
  const act = async (action: string) => {
    documents.retry(created.id, current().version, action);
    await documents.idle();
    return current().value.status;
  };
  writeFileSync(path, '用户修改');
  assert.equal(await act('retry'), 'conflict');
  assert.equal(await act('keep'), 'kept');
  assert.equal(readFileSync(path, 'utf8'), '用户修改');
  assert.equal(await act('copy'), 'copy');
  assert.equal(readFileSync(current().value.copy!, 'utf8'), '新版正文');
  assert.equal(readFileSync(path, 'utf8'), '用户修改');
  assert.equal(await act('retry'), 'conflict');
  assert.equal(await act('overwrite'), 'written');
  assert.equal(readFileSync(path, 'utf8'), '新版正文');
});

test('文档恢复支持按工程过滤与排除，未选中的工程保持待处理状态', async (t) => {
  const { db, documents } = setup(t);
  db.publish(
    'artifacts',
    'pending-artifact',
    0,
    { workspaceId: 'ws', status: 'queued' } as unknown as Artifact,
  );
  documents.recover('other-workspace');
  await documents.idle();
  assert.equal(
    db.resource<Artifact>('artifacts', 'pending-artifact')!.value.status,
    'queued',
  );
  documents.recoverExcluding(new Set(['ws']));
  await documents.idle();
  assert.equal(
    db.resource<Artifact>('artifacts', 'pending-artifact')!.value.status,
    'queued',
  );
});
