import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));
const format = 'weave/2;engine/2;agent/1;tool/1;presenters/lines-v1,search-v1,shell-v1';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave file delivery '));
  const projectDir = join(root, 'project');
  mkdirSync(projectDir, { recursive: true });
  const create = (db = 'state.db') =>
    new Service({
      filename: join(root, db),
      stateDir: join(root, 'local'),
      templates: TEMPLATES,
    });
  let service = create();
  const project = service.projects.create({
    name: '交付历史工程',
    path: projectDir,
    templateId: 'blank',
  });
  t.after(async () => {
    try {
      await service.close();
    } catch {
      // The test may already have closed the active service.
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    projectDir: realpathSync(projectDir),
    project,
    create,
    get service() {
      return service;
    },
    use(next: Service) {
      service = next;
    },
  };
}

test('readRunAnywhere 校验外部工程清单并忽略非法、伪造与跨工程文件', async (t) => {
  const h = setup(t);
  const { service, project, projectDir, root } = h;
  const runId = 'file-only-anywhere';
  const now = new Date().toISOString();
  const snapshot = {
    format,
    version: 3,
    seq: 1,
    createdAt: now,
    updatedAt: now,
    run: { id: runId, revision: 1, status: 'completed', feedbackLimit: 100, root: {} },
    workflowId: 'text',
    workspaceId: project.id,
    interactions: {},
    agents: {},
    operations: {},
    trace: [],
    title: '历史运行',
  };
  const file = {
    format: 'weave.run/3',
    id: runId,
    projectId: project.id,
    createdAt: now,
    updatedAt: now,
    summary: {
      id: runId,
      version: 3,
      lastEventSeq: 1,
      status: 'completed',
      title: '历史运行',
      workspaceId: project.id,
      workflowId: 'text',
      createdAt: now,
      updatedAt: now,
      pending: 0,
    },
    snapshot,
  };
  const runs = join(projectDir, '.weave', 'runs');
  writeFileSync(join(runs, runId + '.json'), JSON.stringify(file));
  const found = service.projects.readRunAnywhere(runId);
  assert.ok(found);
  assert.equal(found.projectId, project.id);
  const mirror = found.snapshot as { run: { id: string }; workspaceId: string };
  assert.equal(mirror.run.id, runId);
  assert.equal(mirror.workspaceId, project.id);

  const otherDir = join(root, 'other');
  mkdirSync(otherDir, { recursive: true });
  const other = service.projects.create({
    name: '另一个工程',
    path: otherDir,
    templateId: 'blank',
  });
  const otherRuns = join(realpathSync(otherDir), '.weave', 'runs');
  writeFileSync(join(runs, 'broken-run.json'), '{"format":"weave.run/3"');
  writeFileSync(
    join(runs, 'wrong-owner-run.json'),
    JSON.stringify({
      ...file,
      id: 'wrong-owner-run',
      projectId: other.id,
      summary: { ...file.summary, id: 'wrong-owner-run' },
      snapshot: { ...snapshot, workspaceId: other.id },
    }),
  );
  writeFileSync(
    join(otherRuns, 'cross-run.json'),
    JSON.stringify({
      ...file,
      id: 'cross-run',
      projectId: project.id,
      summary: { ...file.summary, id: 'cross-run' },
    }),
  );
  writeFileSync(
    join(runs, 'wrong-snapshot-run.json'),
    JSON.stringify({
      ...file,
      id: 'wrong-snapshot-run',
      summary: { ...file.summary, id: 'wrong-snapshot-run' },
      snapshot: { ...snapshot, workspaceId: other.id },
    }),
  );
  const ghost = join(root, 'ghost');
  mkdirSync(ghost, { recursive: true });
  mkdirSync(join(ghost, '.weave', 'runs'), { recursive: true });
  writeFileSync(
    join(ghost, '.weave', 'runs', 'ghost-run.json'),
    JSON.stringify({
      ...file,
      id: 'ghost-run',
      summary: { ...file.summary, id: 'ghost-run' },
      snapshot: { ...snapshot, run: { ...snapshot.run, id: 'ghost-run' } },
    }),
  );
  service.library.publish(
    'workspaces',
    { name: '幽灵工作区', path: ghost, grants: {} },
    'ghost-workspace',
    0,
  );
  service.library.publish(
    'workspaces',
    { name: '错配工作区', path: projectDir, grants: {} },
    'mismatch-workspace',
    0,
  );
  for (const id of ['broken-run', 'wrong-owner-run', 'cross-run', 'wrong-snapshot-run'])
    assert.equal(service.projects.readRunAnywhere(id), undefined, id);
  assert.equal(service.projects.readRunAnywhere('ghost-run'), undefined);
  const still = service.projects.readRunAnywhere(runId);
  assert.equal(still?.projectId, project.id);
  assert.equal((still?.snapshot as { run: { id: string } }).run.id, runId);
});
