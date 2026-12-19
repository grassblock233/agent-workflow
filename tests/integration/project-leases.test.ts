import { emptyRepository } from '../fixtures/git';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Service } from '@weave/core';
import { ProjectLeaseRegistry } from '@weave/projects';
import { createHttp } from '@weave/http';
import type { Graph, Interaction, ProjectInfo } from '@weave/core/public';

const TEMPLATES = fileURLToPath(new URL('../../templates', import.meta.url));

const waitGraph: Graph = {
  nodes: [
    { id: 'in', type: 'start', config: { outputs: {} } },
    {
      id: 'q',
      type: 'tool',
      config: { name: 'ask_user', arguments: { questions: [{ question: '继续？', type: 'text' }] } },
    },
    { id: 'out', type: 'end', config: { inputs: { text: 'String' } } },
  ],
  edges: [
    { kind: 'control', from: 'in', to: 'q' },
    { kind: 'data', from: ['q', 'text'], to: ['out', 'text'] },
  ],
};


type Served = {
  base: string;
  headers: Record<string, string>;
  call: (method: string, route: string, body?: unknown, extra?: Record<string, string>) => Promise<Response>;
  json: <T>(
    method: string,
    route: string,
    body?: unknown,
    extra?: Record<string, string>,
  ) => Promise<{ status: number; body: T }>;
};

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave project leases '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const create = (
    name: string,
    extra: { leases?: ProjectLeaseRegistry } = {},
  ) =>
    new Service({
      filename: join(root, name + '.db'),
      stateDir: join(root, name + '-state'),
      templates: TEMPLATES,
      ...(extra.leases ? { leases: extra.leases } : {}),
    });
  const serve = async (service: Service) => {
    const server = createHttp(service).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      server.close();
      try {
        await service.close();
      } catch {
        // 测试可先关闭服务以模拟重启。
      }
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('NO_ADDRESS');
    const base = 'http://127.0.0.1:' + address.port + '/api/v1/';
    const auth = await fetch(base + 'session');
    const cookie = auth.headers.get('set-cookie')!.split(';')[0];
    const headers = {
      Cookie: cookie,
      'X-Weave-CSRF': (await auth.json()).csrf,
      'Content-Type': 'application/json',
    };
    const call = (
      method: string,
      route: string,
      body?: unknown,
      extra: Record<string, string> = {},
    ) =>
      fetch(base + route, {
        method,
        headers: { ...headers, ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const json = async <T>(method: string, route: string, body?: unknown, extra?: Record<string, string>) => {
      const response = await call(method, route, body, extra);
      return { status: response.status, body: (await response.json()) as T };
    };
    return { base, headers, call, json };
  };
  const project = async (
    server: Served,
    path: string,
    session?: string,
  ) => {
    const result = await server.json<ProjectInfo>('POST', 'projects', {
      name: '互斥工程',
      path,
      templateId: 'blank',
      ...(session ? { session } : {}),
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  return { root, dir, create, serve, project };
}

function errorCode(body: unknown) {
  return (body as { code?: string } | undefined)?.code;
}

async function startWaitRun(
  server: Served,
  projectId: string,
  id: string,
) {
  const created = await server.json('POST', `projects/${projectId}/workflows`, {
    id,
    value: { name: '等待流程', graph: waitGraph },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const started = await server.json<{ runId: string }>('POST', `projects/${projectId}/runs`, {
    workflowId: id,
    inputs: {},
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  return started.body.runId;
}

test('Web 两端打开同一目录只有一端可写，关闭句柄后可重试，旧关闭不会误释放', async (t) => {
  const { dir, create, serve, project } = setup(t);
  const serviceA = create('a');
  const serverA = await serve(serviceA);
  const projectDir = dir('shared');
  const info = await project(serverA, projectDir, 'page-a');
  assert.ok(info.leaseId, '带会话标识的打开结果应返回 leaseId');
  assert.equal(serviceA.projects.leases.referenceCount(info.id), 1);

  const serviceB = create('b');
  const serverB = await serve(serviceB);
  const busy = await serverB.json<{ code?: string }>('POST', 'projects/open', {
    path: projectDir,
    session: 'page-b',
  });
  assert.equal(busy.status, 409);
  assert.equal(errorCode(busy.body), 'PROJECT_BUSY');

  // 旧调用方未提供句柄时，关闭只确认请求，不批量释放未知持有者。
  const legacyClose = await serverA.json<{ id: string; closed: boolean }>(
    'POST',
    `projects/${info.id}/close`,
  );
  assert.equal(legacyClose.status, 200);
  assert.deepEqual(legacyClose.body, {
    id: info.id,
    closed: true,
    terminals: { projectId: info.id, closed: [], failed: [] },
  });
  assert.equal(serviceA.projects.leases.referenceCount(info.id), 1);
  assert.equal(
    (await serverB.json('POST', 'projects/open', { path: projectDir, session: 'page-b' })).status,
    409,
  );

  // 错误句柄不会关闭当前会话。
  await serverA.call('POST', `projects/${info.id}/close`, { leaseId: 'not-a-real-lease' });
  assert.equal(serviceA.projects.leases.referenceCount(info.id), 1);
  assert.equal(
    (await serverB.json('POST', 'projects/open', { path: projectDir, session: 'page-b' })).status,
    409,
  );

  // 携带正确句柄后释放，另一端可以重试取得。
  const closed = await serverA.json<{ id: string; closed: boolean }>(
    'POST',
    `projects/${info.id}/close`,
    { leaseId: info.leaseId },
  );
  assert.equal(closed.status, 200);
  assert.equal(serviceA.projects.leases.referenceCount(info.id), 0);
  const opened = await serverB.json<ProjectInfo>('POST', 'projects/open', {
    path: projectDir,
    session: 'page-b',
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.equal(opened.body.id, info.id);
  assert.ok(opened.body.leaseId);
});

test('两个页面会话续约、共用锁与过期回收；过期句柄不能关闭其他会话', async (t) => {
  let now = 1_000_000;
  const registry = new ProjectLeaseRegistry({
    now: () => now,
    sweepIntervalMs: false,
    editorTtlMs: 120_000,
  });
  const { dir, create, serve, project } = setup(t);
  const service = create('a', { leases: registry });
  const server = await serve(service);
  const projectDir = dir('pages');
  const info = await project(server, projectDir);
  t.after(() => registry.close());

  const first = await server.json<{ leaseId: string; expiresAt: number }>(
    'POST',
    `projects/${info.id}/lease`,
    { owner: 'page-a' },
  );
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await server.json<{ leaseId: string; expiresAt: number }>(
    'POST',
    `projects/${info.id}/lease`,
    { owner: 'page-a' },
  );
  // 同一页面刷新或重复登记复用并续约同一句柄，不重复占引用。
  assert.equal(again.body.leaseId, first.body.leaseId);
  assert.equal(registry.referenceCount(info.id), 1);

  const second = await server.json<{ leaseId: string; expiresAt: number }>(
    'POST',
    `projects/${info.id}/lease`,
    { owner: 'page-b' },
  );
  assert.equal(second.status, 200);
  assert.notEqual(second.body.leaseId, first.body.leaseId);
  assert.equal(registry.referenceCount(info.id), 2);

  // 约 20 秒续约：假时钟下在第 60 秒续约 A。
  now += 60_000;
  const renewed = await server.json<{ leaseId: string; expiresAt: number }>(
    'POST',
    `projects/${info.id}/lease/renew`,
    { leaseId: first.body.leaseId },
  );
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.expiresAt, now + 120_000);

  now += 61_000;
  registry.sweep();
  assert.equal(registry.referenceCount(info.id), 1, '只回收超时未续约的页面 B');
  const expiredRenew = await server.json<{ code?: string }>(
    'POST',
    `projects/${info.id}/lease/renew`,
    { leaseId: second.body.leaseId },
  );
  assert.equal(expiredRenew.status, 409);
  assert.equal(errorCode(expiredRenew.body), 'PROJECT_LEASE_INVALID');

  // 过期句柄的关闭请求不会释放仍有效的页面 A。
  const staleClose = await server.json<{ closed: boolean }>(
    'POST',
    `projects/${info.id}/close`,
    { leaseId: second.body.leaseId },
  );
  assert.equal(staleClose.status, 200);
  assert.equal(registry.referenceCount(info.id), 1);
  const competitor = create('b');
  const competitorServer = await serve(competitor);
  assert.equal(
    (await competitorServer.json('POST', 'projects/open', { path: projectDir, session: 'other' }))
      .status,
    409,
  );

  const closeFirst = await server.json<{ closed: boolean }>(
    'POST',
    `projects/${info.id}/close`,
    { leaseId: first.body.leaseId },
  );
  assert.equal(closeFirst.status, 200);
  assert.equal(registry.referenceCount(info.id), 0);
  const opened = await competitorServer.json<ProjectInfo>('POST', 'projects/open', {
    path: projectDir,
    session: 'other',
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
});

test('运行持有引用时关闭页面不释放工程，最后一个引用结束后另一端可取得', async (t) => {
  const { dir, create, serve, project } = setup(t);
  const service = create('a');
  const server = await serve(service);
  const projectDir = dir('run-lease');
  const info = await project(server, projectDir, 'page-a');
  emptyRepository(info.path);
  const runId = await startWaitRun(server, info.id, 'wait');
  await service.idle();
  assert.equal(service.snapshot(runId).status, 'waiting');

  // 关闭页面只结束编辑引用；等待审批的运行引用仍保护工程。
  await server.call('POST', `projects/${info.id}/close`, { leaseId: info.leaseId });
  assert.equal(service.projects.leases.referenceCount(info.id), 1);
  const other = create('b');
  const otherServer = await serve(other);
  assert.equal(
    (await otherServer.json('POST', 'projects/open', { path: projectDir, session: 'page-b' }))
      .status,
    409,
  );

  const view = service.snapshot(runId);
  const cancel = await server.call(
    'POST',
    'runs/' + runId + '/cancel',
    { expectedVersion: view.version },
    { 'Idempotency-Key': 'cancel-wait-' + runId },
  );
  assert.equal(cancel.status, 200, await cancel.text());
  await service.idle();
  assert.equal(service.snapshot(runId).status, 'cancelled');
  assert.equal(service.projects.leases.referenceCount(info.id), 0);
  const opened = await otherServer.json<ProjectInfo>('POST', 'projects/open', {
    path: projectDir,
    session: 'page-b',
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
});

test('移动目标被占用时失败不改源目录且源锁仍有效；成功后切换锁', async (t) => {
  const { dir, create, serve, project } = setup(t);
  const serviceA = create('a');
  const serverA = await serve(serviceA);
  const sourceDir = dir('move-source');
  const source = await project(serverA, sourceDir, 'page-a');
  const sourceBytes = readFileSync(join(sourceDir, '.weave/project.json'), 'utf8');
  const sourceVersion = source.workspaceVersion;

  const serviceB = create('b');
  const serverB = await serve(serviceB);
  const targetDir = dir('move-target');
  const occupied = await project(serverB, targetDir, 'page-b');
  const targetManifest = readFileSync(join(targetDir, '.weave/project.json'), 'utf8');

  const blocked = await serverA.json<{ code?: string }>('POST', `projects/${source.id}/move`, {
    path: targetDir,
    expectedVersion: sourceVersion,
  });
  assert.equal(blocked.status, 409);
  assert.equal(errorCode(blocked.body), 'PROJECT_BUSY');
  assert.equal(readFileSync(join(sourceDir, '.weave/project.json'), 'utf8'), sourceBytes);
  assert.equal(readFileSync(join(targetDir, '.weave/project.json'), 'utf8'), targetManifest);
  assert.equal(serviceA.projects.leases.referenceCount(source.id), 1);
  // 源锁仍可写入。
  const renamed = await serverA.json<ProjectInfo>('PUT', `projects/${source.id}`, { name: '源工程' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(occupied.id, JSON.parse(targetManifest).id);

  // 释放目标占用并发起成功迁移到空目录。
  await serverB.call('POST', `projects/${occupied.id}/close`, { leaseId: occupied.leaseId });
  const emptyDir = dir('move-free');
  const current = await serverA.json<ProjectInfo>('GET', `projects/${source.id}`);
  const moved = await serverA.json<ProjectInfo>('POST', `projects/${source.id}/move`, {
    path: emptyDir,
    expectedVersion: current.body.workspaceVersion,
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.path, emptyDir);
  assert.equal(existsSync(join(emptyDir, '.weave/project.json')), true);
  assert.equal(serviceA.projects.leases.referenceCount(source.id), 1);
  // 目标路径仍由原会话持锁。
  const competitor = create('c');
  const competitorServer = await serve(competitor);
  assert.equal(
    (await competitorServer.json('POST', 'projects/open', { path: emptyDir, session: 'page-c' }))
      .status,
    409,
  );
  // 源目录锁已释放：新的工程可以在源目录创建。
  const reused = await competitorServer.json<ProjectInfo>('POST', 'projects', {
    name: '复用源目录',
    path: sourceDir,
    templateId: 'blank',
    session: 'page-c',
  });
  assert.equal(reused.status, 200, JSON.stringify(reused.body));
  assert.ok(existsSync(join(sourceDir, '.weave/project.json')));
});

test('恢复早于窗口：占用工程进入待处理，不自动调度或写镜像，其他工程可恢复，重试只恢复一次', async (t) => {
  const { dir, create, serve, project } = setup(t);
  const serviceA = create('a');
  const serverA = await serve(serviceA);
  const busyDir = dir('recover-busy');
  const otherDir = dir('recover-other');
  const busyProject = await project(serverA, busyDir);
  const otherProject = await project(serverA, otherDir);
  emptyRepository(busyDir);
  emptyRepository(otherProject.path);
  const busyRun = await startWaitRun(serverA, busyProject.id, 'wait');
  const otherRun = await startWaitRun(serverA, otherProject.id, 'wait');
  await serviceA.idle();
  assert.equal(serviceA.snapshot(busyRun).status, 'waiting');
  assert.equal(serviceA.snapshot(otherRun).status, 'waiting');
  const busyMirror = join(busyDir, '.weave/runs', busyRun + '.json');
  const beforeMirror = readFileSync(busyMirror, 'utf8');
  await serviceA.close();

  // 另一端先占用 busy 工程。
  const occupant = create('occupant');
  const occupantServer = await serve(occupant);
  const held = await occupantServer.json<ProjectInfo>('POST', 'projects/open', {
    path: busyDir,
    session: 'desktop-window',
  });
  assert.equal(held.status, 200, JSON.stringify(held.body));

  // 重启：同一数据库与状态目录。
  const restarted = create('a');
  restarted.recover();
  const pending = restarted.recoveryPending();
  assert.equal(pending.length, 1, JSON.stringify(pending));
  assert.equal(pending[0].projectId, busyProject.id);
  assert.equal(pending[0].code, 'PROJECT_BUSY');
  assert.equal(pending[0].path, busyDir);
  // 被占用工程保留原检查点与镜像，不自动调度、不修改任务状态。
  assert.equal(restarted.snapshot(busyRun).status, 'waiting');
  assert.equal(readFileSync(busyMirror, 'utf8'), beforeMirror);
  await restarted.idle();
  assert.equal(restarted.snapshot(busyRun).status, 'waiting');

  // 其他工程已恢复，可继续处理待办并完成。
  const otherView = restarted.snapshot(otherRun);
  const otherQuestion = otherView.interactions.find((item: Interaction) => item.status === 'Pending');
  assert.ok(otherQuestion);
  restarted.answer(otherQuestion.id, otherQuestion.revision, {
    [otherQuestion.questions[0].id]: { text: '继续' },
  });
  await restarted.idle();
  assert.equal(restarted.snapshot(otherRun).status, 'completed');

  // 解除占用后重试只恢复一次。
  await occupantServer.call('POST', `projects/${busyProject.id}/close`, {
    leaseId: held.body.leaseId,
  });
  const afterRetry = restarted.retryRecovery(busyProject.id);
  assert.deepEqual(afterRetry, []);
  assert.equal(restarted.snapshot(busyRun).status, 'waiting');
  assert.equal(restarted.projects.leases.referenceCount(busyProject.id), 1);
  const busyView = restarted.snapshot(busyRun);
  const busyQuestion = busyView.interactions.find((item: Interaction) => item.status === 'Pending');
  assert.ok(busyQuestion);
  restarted.answer(busyQuestion.id, busyQuestion.revision, {
    [busyQuestion.questions[0].id]: { text: '继续' },
  });
  await restarted.idle();
  assert.equal(restarted.snapshot(busyRun).status, 'completed');
  // 再次重试不会重复恢复已完成的运行，也不会重复调度。
  assert.deepEqual(restarted.retryRecovery(busyProject.id), []);
  assert.equal(restarted.snapshot(busyRun).status, 'completed');
  assert.equal(restarted.snapshot(otherRun).status, 'completed');
  await restarted.close();
});

test('最近列表只读探测不占锁，工程被其他进程占用时仍可读取', async (t) => {
  const { root, dir, create, serve, project } = setup(t);
  const serviceA = create('a');
  const serverA = await serve(serviceA);
  const projectDir = dir('recent');
  const info = await project(serverA, projectDir, 'page-a');
  // 另一个服务使用同一最近记录文件但不同数据库；最近列表只探测目录存在性。
  const other = new Service({
    filename: join(root, 'other.db'),
    stateDir: join(root, 'a-state'),
    templates: TEMPLATES,
  });
  t.after(() => other.close());
  const recent = other.projects.recent();
  assert.equal(recent.length, 1);
  assert.equal(recent[0].projectId, info.id);
  assert.equal(recent[0].exists, true);
  assert.equal(other.projects.leases.referenceCount(info.id), 0);
  assert.equal(serviceA.projects.leases.referenceCount(info.id), 1);
  // 只读信息读取同样不占锁。
  const detail = other.projects.info(info.id);
  assert.equal(detail.id, info.id);
  assert.equal(other.projects.leases.referenceCount(info.id), 0);
});
