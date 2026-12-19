import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttp } from '@weave/http';
import { repositoryFixture } from '../fixtures/git';
import { environment, candidate, design, review, reply } from '../fixtures/business';
import { executionModel } from '../fixtures/execution';
import { answer, model } from '../fixtures/model';
import type { Service } from '@weave/core';
import type { Ref } from '@weave/workflow-modules/shared';
const counterFixture = fileURLToPath(new URL('../fixtures/mcp-counter.mjs', import.meta.url));
async function bindCapabilities(t: TestContext, s: Service, workspaceId: string, dir: string) {
  for (const [id, description, body] of [
    ['auto-skill', '自动技能', '自动技能正文'],
    ['always-skill', '固定技能', '固定技能正文-不得进入模块角色'],
  ] as const) {
    const folder = join(dir, '.agents', 'skills', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'SKILL.md'),
      `---\nname: ${id}\ndescription: ${description}\nwhenToUse: 测试\n---\n\n${body}\n`,
    );
  }
  const scratch = mkdtempSync(join(tmpdir(), 'weave-execution-capability-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const applied = await s.capabilities.applyMcp({
    connectionId: 'conn-execution-cap',
    name: 'mock',
    transport: { type: 'stdio', command: process.execPath, args: [counterFixture] },
    toolLoading: 'on-demand',
    enabled: false,
  });
  const workspace = s.library.current('workspaces', workspaceId);
  s.library.publish(
    'workspaces',
    {
      ...workspace.value,
      mcpBindings: { mock: { connectionId: 'conn-execution-cap', targetDigest: applied.fingerprint } },
      mcpGrants: { mock: { echo: 'allow' } },
    },
    workspace.id,
    workspace.version,
  );
  await s.capabilities.enableMcp('conn-execution-cap', 1);
  return '固定技能正文-不得进入模块角色';
}
function capabilityRole(name: string) {
  return {
    name,
    systemPrompt: '按当前材料与工具完成工作。',
    tools: ['read_file', 'grep', 'glob', 'shell', 'ask_user'],
    maxSteps: 60,
    skills: [
      { id: 'auto-skill', source: 'project-agents', mode: 'auto' as const, required: true },
      { id: 'always-skill', source: 'project-agents', mode: 'always' as const, required: true },
    ],
    mcp: [{ serverId: 'mock', tools: ['echo'], loading: 'on-demand' as const, required: true }],
  };
}
function agentWorkflow(template: string) {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'agent', type: 'agent', config: { template } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['agent', 'task'] },
      { kind: 'data', from: ['agent', 'text'], to: ['end', 'text'] },
    ],
  } as any;
}
const start = async (
  s: Service,
  workspaceId: string,
  design = s.documents.import(workspaceId, '标题', '去空格', ['全空白拒绝']),
) => (await s.start({ workspaceId, workflowId: 'task-execution', inputs: { design } })).id;
const pending = (s: Service, id: string) => {
  const v = s.snapshot(id),
    q = v.interactions.find((q) => q.status === 'Pending');
  assert.ok(q, JSON.stringify([v.status, v.reason, v.graph.slots.map((s) => [s.node, s.reason])]));
  return q;
};
async function repositoryApi(t: TestContext, s: Service) {
  const server = createHttp(s).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/v1/`;
  const session = await fetch(base + 'session');
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { csrf } = await session.json();
  return {
    get: (route: string) => fetch(base + route, { headers: { Cookie: cookie } }),
    post: (route: string, key: string, body: object) => fetch(base + route, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Weave-CSRF': csrf, 'Idempotency-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  };
}

test('初始化需要确定的仓库状态，首次提交只包含已暂存文件', async (t) => {
  const { s, workspaceId, dir } = environment(t, [], {}, false);
  t.after(() => s.close());
  const { get, post } = await repositoryApi(t, s);
  const route = `workspaces/${workspaceId}/git`;
  const missing = await (await get(route)).json();
  assert.equal(missing.status, 'missing');
  const init = { kind: 'init', expectedVersion: missing.version, confirmation: missing.action.confirmation };
  assert.equal((await post(route, 'unconfirmed', { ...init, confirmation: '' })).status, 409);
  const initialized = await (await post(route, 'init', init)).json();
  assert.equal(initialized.status, 'unborn', JSON.stringify(initialized));
  assert.deepEqual(await (await post(route, 'init', init)).json(), initialized);
  const { execFileSync } = await import('node:child_process');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Weave Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(dir, '未暂存'), 'untracked');
  writeFileSync(join(dir, '已暂存'), 'staged');
  git('add', '已暂存');
  const first = { kind: 'initial-commit', expectedVersion: missing.version };
  assert.equal((await post(route, 'stale', { ...first, confirmation: initialized.action.confirmation })).status, 409);
  const staged = await (await get(route)).json();
  assert.deepEqual(staged.staged, ['已暂存']);
  writeFileSync(join(dir, '已暂存'), 'local edit');
  const committed = await (await post(route, 'first', { ...first, confirmation: staged.action.confirmation })).json();
  assert.equal(committed.status, 'ready', JSON.stringify(committed));
  assert.equal(git('show', 'HEAD:已暂存'), 'staged');
  assert.equal(readFileSync(join(dir, '已暂存'), 'utf8'), 'local edit');
  assert.deepEqual(await (await post(route, 'first', { ...first, confirmation: staged.action.confirmation })).json(), committed);
});

test('工作树回收后可访问受审交付，快进须确认版本及分支且保留本地修改', async (t) => {
  const { s, workspaceId, dir } = environment(t, Array(50).fill(executionModel({ one: true }).send));
  t.after(() => s.close());
  const { git } = repositoryFixture(dir);
  writeFileSync(join(dir, '.git', 'info', 'exclude'), '/.weave/\n');
  writeFileSync(join(dir, 'demo.html'), '<h1>交付</h1><script>document.body.remove()</script>');
  git('add', 'demo.html');
  git('commit', '-m', 'demo');
  const base = git('rev-parse', 'HEAD');
  const id = await start(s, workspaceId);
  await s.idle();
  reply(s, pending(s, id), '批准');
  await s.idle();
  const view = s.snapshot(id);
  assert.equal(view.status, 'completed', view.reason);
  assert.match(git('worktree', 'list', '--porcelain'), new RegExp(`^worktree .*\nHEAD ${base}\nbranch refs/heads/main$`));
  const { get, post } = await repositoryApi(t, s);
  const route = `runs/${id}/delivery`;
  const overviewResponse = await get(route);
  assert.equal(overviewResponse.status, 200, await overviewResponse.clone().text());
  const delivery = await overviewResponse.json();
  assert.equal(delivery.sha, view.delivery?.sha);
  assert.equal(delivery.base, base);
  assert.equal(delivery.currentBranch, 'refs/heads/main');
  assert.ok(delivery.changes.some((entry: { path: string }) => entry.path === 'save.ts'));
  const { files } = await (await get(route + '/files')).json();
  assert.ok(files.some((entry: { path: string }) => entry.path === 'save.ts'));
  const file = await (await get(route + '/file?path=save.ts')).json();
  assert.equal(file.text.trim(), git('show', delivery.sha + ':save.ts'));
  const { patch } = await (await get(route + '/diff?path=save.ts')).json();
  assert.match(patch, /\+\+\+ b\/save\.ts/);
  assert.equal((await get(route + '/file?path=..%2Fnote.txt')).status, 400);
  const zip = await get(route + '/download');
  assert.equal(zip.status, 200);
  assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0, 4).toString('hex'), '504b0304');
  const html = await get(route + '/preview?path=demo.html');
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy')!, /^sandbox; default-src 'none'/);
  assert.match(await html.text(), /<h1>交付<\/h1>/);

  const apply = {
    confirmed: true, expectedVersion: delivery.version, expectedBranch: delivery.currentBranch,
    expectedHead: delivery.currentHead, reviewedSha: delivery.sha,
  };
  assert.equal((await post(route + '/apply', 'unconfirmed', { ...apply, confirmed: false })).status, 400);
  writeFileSync(join(dir, 'note.txt'), '未提交');
  const dirty = await post(route + '/apply', 'dirty', apply);
  assert.equal(dirty.status, 409);
  assert.equal((await dirty.json()).code, 'DIRTY_WORKTREE');
  assert.equal(readFileSync(join(dir, 'note.txt'), 'utf8'), '未提交');
  assert.equal(git('rev-parse', 'HEAD'), base);
  git('restore', 'note.txt');
  git('switch', '-c', 'other');
  const moved = await post(route + '/apply', 'moved', apply);
  assert.equal(moved.status, 409);
  assert.equal((await moved.json()).code, 'CURRENT_BRANCH_MOVED');
  assert.equal(git('rev-parse', 'HEAD'), base);
  git('switch', 'main');
  assert.equal(git('status', '--porcelain'), '');
  const applied = await post(route + '/apply', 'apply', apply);
  assert.equal(applied.status, 200, await applied.clone().text());
  const result = await applied.json();
  assert.equal(result.merged, true);
  assert.equal(git('rev-parse', 'HEAD'), delivery.sha);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(await (await post(route + '/apply', 'apply', apply)).json(), result);
});
test('从设计版本显式启动，业务角色统一使用 64K，脏仓库仅使用 HEAD 并固定 SHA 交付', async (t) => {
  const m = executionModel({ stale: true });
  const { s, create, workspaceId, dir, input, root, requests } = environment(t, [
    ...candidate(),
    ...review(),
    ...design(),
    ...Array(50).fill(m.send),
  ], {
    defaults: {
      provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' },
      model: { name: 'fixture', id: model.id, providerId: 'default', window: model.window, maxOutput: 65_536 },
    },
  });
  const { git, base } = repositoryFixture(dir);
  writeFileSync(join(dir, 'note.txt'), '未提交');
  const source = (await s.start(input)).id;
  await s.idle();
  const spec = s.snapshot(source).output!.design as Ref;
  const id = await start(s, workspaceId, spec);
  await s.idle();
  assert.equal(pending(s, id).kind, 'baseline');
  reply(s, pending(s, id), '仅使用已提交的 HEAD');
  await s.idle();
  const plan = pending(s, id);
  assert.equal(plan.kind, 'plan');
  assert.ok(!existsSync(join(root, 'worktrees')));
  const path = s.snapshot(id).artifacts[0].value.path as string;
  writeFileSync(path, '划掉 T2');
  await s.close();
  const second = create();
  second.recover();
  reply(second, plan, '批准');
  await second.idle();
  const view = second.snapshot(id);
  assert.equal(view.status, 'completed', JSON.stringify([view.reason, m.visits, m.failures]));
  const d = view.output!.delivery as any;
  assert.equal(git('rev-parse', d.branch), d.sha);
  assert.equal(d.review.candidate, d.sha);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('show', d.sha + ':note.txt'), '旧标题');
  assert.equal(readFileSync(join(dir, 'note.txt'), 'utf8'), '未提交');
  assert.equal(git('show', d.sha + ':guide.md'), '内容');
  assert.equal(git('show', d.sha + ':test.ts'), '内容');
  assert.equal(readFileSync(path, 'utf8'), '划掉 T2');
  assert.deepEqual(d.retained, []);
  assert.equal(Object.keys(d.results).length, 3);
  assert.equal(d.results.T3.dependencies.length, 2);
  assert.equal(view.operations.filter((o) => o.status === 'unknown').length, 0);
  assert.ok(m.failures.some((s) => s.includes('STALE_CANDIDATE')));
  assert.ok(m.failures.some((s) => s.includes('INVALID_REVIEW')));
  assert.ok(m.failures.some((s) => s.includes('REVIEW_CLOSED')));
  assert.equal(m.failures.length, 3);
  const agents = [source, id].flatMap((run) => Object.values(second.load(run).agents));
  const roles = new Set(agents.flatMap((agent) =>
    agent.invocations.some((inv) => inv.requests.some((step) => step.kind === 'business'))
      ? [agent.definition.name]
      : [],
  ));
  for (const role of ['需求主持人', '测试', '需求审查主持人', '设计编写者', '任务编排器', '执行者', '汇总者', '独立审查者'])
    assert.ok(roles.has(role), `${role}: ${[...roles].join(', ')}`);
  assert.ok(requests.length > roles.size);
  assert.deepEqual([...new Set(requests.map((request) => request.maxOutput))], [65_536]);
  await second.close();
});
test('用户修订与业务返工分开计数，旧授权失效，阻塞与审查未过各换一个编排器', async (t) => {
  const m = executionModel({ one: true, block: 1, reject: 1 });
  const { s, workspaceId, dir } = environment(t, Array(100).fill(m.send));
  repositoryFixture(dir);
  const id = await start(s, workspaceId);
  await s.idle();
  const q = pending(s, id);
  reply(s, q, '提出修改', '修改保存逻辑');
  await s.idle();
  assert.throws(() => reply(s, q, '批准'), /CONFLICT/);
  for (const version of [2, 3, 4]) {
    const q = pending(s, id);
    assert.equal((q.details as any).plan.version, version);
    reply(s, q, '批准');
    await s.idle();
  }
  const v = s.snapshot(id);
  assert.equal(v.status, 'completed', JSON.stringify([v.reason, m.visits, m.failures]));
  assert.equal((v.output!.delivery as any).repairs, 2);
  assert.equal(v.graph.slots.find((s) => s.node === 'execute')?.past?.length, 2);
  assert.equal(
    Object.values(s.load(id).agents).filter((a) => a.definition.name === '任务编排器').length,
    4,
  );
  await s.close();
});

test('冻结等待独立任务，重启后只收集原任务，下一轮按证据复用且不启动旧后继', async (t) => {
  const { material } = await import('../fixtures/execution');
  const { answer, call } = await import('../fixtures/model');
  const { taskData } = await import('../fixtures/business');
  const m = executionModel({ block: 1 });
  let ready!: () => void;
  const waiting = new Promise<void>((done) => (ready = done));
  let asked = false,
    blocked = false;
  const send = async (r: Parameters<typeof m.send>[0]) => {
    const v = material(r);
    if (v.task?.id === 'T1' && !blocked) {
      blocked = true;
      await waiting;
    }
    if (v.task?.id === 'T2' && !asked) {
      asked = true;
      setImmediate(ready);
      return answer(
        '',
        call('ask_user', { questions: [{ type: 'text', question: '文档放在哪里？' }] }),
        call('write_file', { path: 'guide.md', content: '文档' }),
        call('read_file', { path: 'guide.md' }),
        call('list_evidence'),
      );
    }
    if (v.version === 2 && r.messages.at(-1)?.role !== 'tool') {
      const prev = v.reason.results.T2;
      return answer(
        '',
        call('create_task', taskData('save.ts'), 'a'),
        call(
          'create_task',
          {
            ...taskData('guide.md'),
            reuse: {
              planVersion: 1,
              taskId: 'T2',
              commit: prev.commit,
              evidenceRefs: prev.checks[0].evidenceRefs,
            },
          },
          'b',
        ),
        call('finalize_plan'),
      );
    }
    return m.send(r);
  };
  const { s, create, workspaceId, dir } = environment(t, Array(80).fill(send));
  const { git } = repositoryFixture(dir);
  const id = await start(s, workspaceId);
  await s.idle();
  reply(s, pending(s, id), '批准');
  await s.idle();
  assert.equal(pending(s, id).kind, 'freeze');
  reply(s, pending(s, id), '等待独立任务');
  await s.idle();
  const q = pending(s, id);
  assert.equal(q.kind, 'business');
  await s.close();
  const next = create();
  next.recover();
  reply(next, q, 'guide.md');
  await next.idle();
  assert.equal(pending(next, id).kind, 'plan');
  reply(next, pending(next, id), '批准');
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'completed', JSON.stringify([v.reason, m.visits, m.failures]));
  const d = v.output!.delivery as any;
  assert.equal(d.results.T2.reuse.planVersion, 1);
  assert.equal(git('show', d.sha + ':guide.md'), '文档');
  assert.ok(!m.visits.includes('T3'));
  assert.equal(v.graph.slots.find((s) => s.node === 'execute')?.past?.[0].status, 'superseded');
  await next.close();
});
test('耗尽修复次数后，每次用户决定只允许一个新版本', async (t) => {
  const m = executionModel({ one: true, block: 3 });
  const { s, dir, workspaceId } = environment(t, Array(60).fill(m.send));
  repositoryFixture(dir);
  const flow = s.library.current('workflows', 'task-execution').value;
  Object.assign(flow.graph.nodes.find((n) => n.id === 'execute')!.config, { repairs: 1, confirm: false });
  const workflowId = s.library.publish('workflows', flow).id;
  const id = (await s.start({
    workspaceId,
    workflowId,
    inputs: { design: s.documents.import(workspaceId, '保存', '标题', ['拒绝全空白']) },
  })).id;
  await s.idle();
  assert.equal(pending(s, id).kind, 'repair');
  assert.equal(m.visits.filter((v) => v.startsWith('plan-')).length, 2);
  reply(s, pending(s, id), '再编排一次');
  await s.idle();
  assert.equal(pending(s, id).kind, 'repair');
  assert.equal(m.visits.filter((v) => v.startsWith('plan-')).length, 3);
  reply(s, pending(s, id), '取消');
  await s.idle();
  assert.equal(s.snapshot(id).status, 'cancelled');
  await s.close();
});

for (const step of ['commit', 'remove'])
  test('工作树' + step + '后丢失确认记录，重启核对并交付原受审版本', async (t) => {
    const { s, create, dir, workspaceId } = environment(
      t,
      Array(50).fill(executionModel({ one: true }).send),
    );
    const { git } = repositoryFixture(dir);
    const id = await start(s, workspaceId);
    await s.idle();
    let cut = false;
    const save = s.db.save.bind(s.db);
    s.db.save = (w) => {
      if (
        !cut &&
        w.type === 'operation.confirmed' &&
        Object.values((w.snapshot as ReturnType<Service['load']>).operations).some(
          (o) => o.intent.step === step && o.status === 'confirmed',
        )
      ) {
        cut = true;
        throw Error('POWER_LOSS');
      }
      return save(w);
    };
    reply(s, pending(s, id), '批准');
    await s.idle();
    assert.ok(cut);
    const old = s.snapshot(id).operations.find((o) => o.intent.step === step && o.status === 'unknown')!;
    assert.ok(old);
    assert.equal(old.canReconcile, false);
    const tree = old.intent.tree as { path: string; branch: string };
    const original = git('rev-parse', tree.branch);
    assert.equal(existsSync(tree.path), step === 'commit');
    await s.close();
    const next = create();
    t.after(() => next.close());
    next.recover();
    await next.idle();
    const v = next.snapshot(id);
    assert.equal(v.status, 'completed', v.reason);
    assert.equal(v.operations.find((o) => o.id === old.id)?.status, 'confirmed');
    assert.equal(git('rev-parse', tree.branch), original);
    const delivery = v.delivery as any;
    assert.equal(delivery.sha, delivery.review.candidate);
    assert.deepEqual(delivery.retained, []);
  });

test('审查仅剩非阻塞问题、存在阻塞问题或验收失败时都不交付，修复后只交付受审 SHA', async (t) => {
  for (const mode of ['soft', 'reject', 'failCheck', 'pendingCheck'] as const) {
    const m = executionModel({ one: true, [mode]: 1 });
    const { s, workspaceId, dir } = environment(t, Array(60).fill(m.send));
    t.after(() => s.close());
    repositoryFixture(dir);
    const id = await start(s, workspaceId);
    await s.idle();
    reply(s, pending(s, id), '批准');
    await s.idle();
    reply(s, pending(s, id), '批准');
    await s.idle();
    const v = s.snapshot(id);
    assert.equal(v.status, 'completed', mode + ':' + v.reason);
    const d = v.output!.delivery as any;
    assert.equal(d.repairs, 1, mode);
    assert.equal(d.review.passed, true);
    assert.deepEqual(d.review.issues, []);
    assert.ok(d.review.checks.every((c: any) => c.passed));
    assert.equal(d.sha, d.review.candidate);
    const planners = Object.values(s.load(id).agents).filter(
      (a) => a.definition.name === '任务编排器',
    );
    assert.equal(planners.length, 2, mode);
    const reason = JSON.parse(planners[1].invocations[0].input).reason;
    if (mode === 'failCheck' || mode === 'pendingCheck') {
      assert.equal(reason.review.issues.length, 0);
      assert.equal(reason.failedChecks.length, 1);
      if (mode === 'pendingCheck') assert.equal(reason.failedChecks[0].pending, true);
    } else {
      assert.ok(reason.review.issues.length >= 1);
      assert.equal(reason.review.issues[0].blocking, mode === 'reject');
    }
  }
});

test('旧版带问题的通过报告在重启后不会直接交付', async (t) => {
  const m = executionModel({ one: true, reject: 1 });
  const { s, create, workspaceId, dir } = environment(t, Array(80).fill(m.send));
  const { git } = repositoryFixture(dir);
  const id = await start(s, workspaceId);
  await s.idle();
  const original = s.db.save.bind(s.db);
  let mutated = false,
    cut = false;
  s.db.save = (w) => {
    const job = w.snapshot as any;
    const slot = job.run.root.slots.execute;
    const review = slot?.state?.process?.cycles?.at(-1)?.review;
    if (!mutated && w.type === 'execution.reviewed' && review) {
      mutated = true;
      assert.equal(review.passed, false);
      assert.ok(review.issues.length);
      review.passed = true;
      return original(w);
    }
    if (mutated && !cut) {
      cut = true;
      throw Error('SIMULATED_RESTART');
    }
    return original(w);
  };
  reply(s, pending(s, id), '批准');
  await s.idle();
  assert.ok(mutated && cut);
  assert.equal(s.snapshot(id).status, 'running');
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  await next.idle();
  const pendingPlan = next.snapshot(id).interactions.find((q) => q.status === 'Pending');
  assert.equal(pendingPlan?.kind, 'plan');
  reply(next, pendingPlan, '批准');
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  const d = v.output!.delivery as any;
  assert.equal(d.repairs, 1);
  assert.equal(d.review.passed, true);
  assert.deepEqual(d.review.issues, []);
  assert.equal(d.sha, d.review.candidate);
  assert.equal(git('rev-parse', d.branch), d.sha);
  assert.equal(next.load(id).trace.filter((e) => e.type === 'execution.review').length, 2);
});

test('编排器提问的回答在重启和新编排器中沿用', async (t) => {
  const m = executionModel({ one: true, reject: 1, askPlan: true });
  const { s, create, workspaceId, dir } = environment(t, Array(100).fill(m.send));
  repositoryFixture(dir);
  const id = await start(s, workspaceId);
  await s.idle();
  const q = pending(s, id);
  assert.equal(q.kind, 'plan_question');
  await s.close();
  const next = create();
  t.after(() => next.close());
  next.recover();
  reply(next, q, '按拒绝全空白实现', '在任务中体现');
  await next.idle();
  assert.equal(pending(next, id).kind, 'plan');
  reply(next, pending(next, id), '批准');
  await next.idle();
  const planners = Object.values(next.load(id).agents).filter(
    (a) => a.definition.name === '任务编排器',
  );
  assert.equal(planners.length, 2);
  const input = JSON.parse(planners[1].invocations[0].input);
  assert.equal(input.decisions.length, 1);
  assert.equal(input.decisions[0].answerRef, q.id);
  assert.equal(input.decisions[0].version, 1);
  assert.match(input.decisions[0].text, /按拒绝全空白实现/);
  reply(next, pending(next, id), '批准');
  await next.idle();
  const v = next.snapshot(id);
  assert.equal(v.status, 'completed', v.reason);
  assert.equal((v.output!.delivery as any).repairs, 1);
});

test('计划、执行、汇总与审查的默认输入只含规格索引，长章节正文按需读取', async (t) => {
  const small = '设计正文';
  const large = '无关章节正文'.repeat(50000);
  async function measure(text: string) {
    const m = executionModel({ one: true });
    const { s, create, workspaceId, dir, requests } = environment(t, Array(80).fill(m.send));
    repositoryFixture(dir);
    const design = s.documents.import(workspaceId, '标题', text, ['拒绝全部空白']);
    const id = (await s.start({ workspaceId, workflowId: 'task-execution', inputs: { design } })).id;
    await s.idle();
    reply(s, pending(s, id), '批准');
    await s.idle();
    assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
    const byTool = (name: string) => requests.find((r) => r.tools?.some((tool) => tool.name === name))!;
    const roles = {
      planner: byTool('finalize_plan'),
      executor: byTool('submit_task_result'),
      integrator: byTool('submit_integration'),
      reviewer: byTool('submit_review'),
    };
    const result = Object.fromEntries(
      Object.entries(roles).map(([role, request]) => [
        role,
        {
          size: JSON.stringify(request.messages).length,
          tools: request.tools!.map((tool) => tool.name),
          text: JSON.stringify(request.messages),
        },
      ]),
    );
    await s.close();
    void create;
    return result;
  }
  const smallResult = await measure(small);
  const largeResult = await measure(large);
  for (const role of ['planner', 'executor', 'integrator', 'reviewer'] as const) {
    assert.ok(largeResult[role].tools.includes('read_spec'), role);
    assert.ok(largeResult[role].text.includes('拒绝全部空白'), role);
    assert.ok(!largeResult[role].text.includes('无关章节正文'), role);
    assert.ok(
      largeResult[role].size - smallResult[role].size < 2000,
      role + ' 输入随无关章节正文增长',
    );
  }
});

test('模块内独立审查者不继承角色技能/MCP 绑定', async (t) => {
  const m = executionModel({ one: true });
  const { s, workspaceId, dir, requests } = environment(t, Array(60).fill(m.send));
  t.after(() => s.close());
  const marker = await bindCapabilities(t, s, workspaceId, dir);
  const { git } = repositoryFixture(dir);
  git('add', '.agents');
  git('commit', '-m', 'skills');
  s.library.publish('agent-templates', capabilityRole('绑定审查者'), 'bound-role');
  const flow = s.library.current('workflows', 'task-execution').value;
  flow.graph.nodes.find((node: any) => node.id === 'execute')!.config.reviewer = 'bound-role';
  const workflowId = s.library.publish('workflows', flow).id;
  const id = (await s.start({
    workspaceId,
    workflowId,
    inputs: { design: s.documents.import(workspaceId, '标题', '去空格', ['全空白拒绝']) },
  })).id;
  await s.idle();
  reply(s, pending(s, id), '批准');
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const reviewer = requests.find((request) =>
    request.tools?.some((tool) => tool.name === 'submit_review'),
  )!;
  assert.ok(reviewer);
  const names = reviewer.tools?.map((tool) => tool.name) ?? [];
  assert.ok(!names.includes('skill'), JSON.stringify(names));
  assert.ok(!names.includes('read_skill_resource'), JSON.stringify(names));
  assert.ok(!names.some((name) => name.startsWith('mcp__')), JSON.stringify(names));
  assert.ok(!JSON.stringify(reviewer.messages).includes(marker));
  assert.ok(!JSON.stringify(reviewer.messages).includes('可用技能目录'));
});

test('普通 Agent 节点仍按角色绑定加载技能与 MCP 加载器', async (t) => {
  const { s, dir, workspaceId, requests } = environment(t, [answer('完成')]);
  t.after(() => s.close());
  const marker = await bindCapabilities(t, s, workspaceId, dir);
  s.library.publish('agent-templates', capabilityRole('普通绑定角色'), 'bound-role');
  const workflowId = s.library.publish('workflows', {
    name: '普通绑定流程',
    graph: agentWorkflow('bound-role'),
  }).id;
  const id = (await s.start({ workspaceId, workflowId, inputs: { task: '检查绑定' } })).id;
  await s.idle();
  assert.equal(s.snapshot(id).status, 'completed', s.snapshot(id).reason);
  const names = requests[0].tools?.map((tool) => tool.name) ?? [];
  assert.ok(names.includes('skill'), JSON.stringify(names));
  assert.ok(names.includes('mcp__mock__load_tools'), JSON.stringify(names));
  const text = JSON.stringify(requests[0].messages);
  assert.ok(text.includes(marker));
  assert.ok(text.includes('可用技能目录'));
});
