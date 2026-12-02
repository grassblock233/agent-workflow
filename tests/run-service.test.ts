import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, readdirSync, symlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { Service } from '../src/server/runs/service.ts';
import { Records, readSpec } from '../src/server/runs/storage.ts';
import { git, head, files } from '../src/server/runs/worktree.ts';
import { dependencyURL, download } from '../src/server/runs/dependency.ts';
import { createApp } from '../src/server/app.ts';
import type { Complete, Completion } from '../src/server/workflow/index.ts';
const reply = (v: unknown): Completion => ({
  kind: 'reply',
  message: {
    role: 'assistant',
    content: JSON.stringify(v)
  }
});
const tool = (id: string, name: string, args: unknown): Completion => ({
  kind: 'tools',
  message: {
    role: 'assistant',
    content: null,
    tool_calls: [{
      id,
      type: 'function',
      function: {
        name,
        arguments: JSON.stringify(args)
      }
    }]
  }
});
const agent = (id: string) => ({
  id,
  role: id,
  prompt: id,
  task: id
});
const wait = async (s: Service, id: string) => {
  while (s.driving.has(id)) await s.driving.get(id);
  return s.run(id);
};

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave-test-'));
  t.after(() => {
    if (existsSync(join(root, '.git'))) {
      const paths = git(root, ['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9));
      for (const dir of paths) if (dir.startsWith(join(tmpdir(), 'weave-task-'))) rmSync(dir, {
        recursive: true,
        force: true
      });
    }
    rmSync(root, {
      recursive: true,
      force: true
    });
  });
  return root;
}

function repo(root: string) {
  git(root, ['init', '-b', 'main']);
  writeFileSync(join(root, 'base'), 'baseline');
  git(root, ['add', 'base']);
  git(root, ['commit', '-m', 'initial']);
}

test('顺序群聊、用户裁决与恢复；独立审查，规格版本与图编辑', async t => {
  const root = folder(t),
    db = new Records(join(folder(t), 'state.db'));
  let clarification = 0,
    rejections = 0;
  let sawPrior = false;
  const model: Complete = async ({
    messages
  }) => {
    const prompt = String(messages[0].content),
      v = JSON.parse(messages[1].content!);
    if (prompt.includes('整理需求')) {
      clarification++;
      return reply({
        brief: '清楚'
      });
    }
    if (prompt.includes('列出待决议题')) return reply({
      topics: ['部署'],
      agents: [agent('one'), agent('two')]
    });
    if (prompt.includes('按发言先后')) return reply({
      speakers: v.actors.map((a: {
        id: string;
      }) => a.id)
    });
    if (prompt.includes('回应此议题')) {
      if (v.history.at(-1)?.text === '先前发言') sawPrior = true;
      return reply({
        text: '先前发言',
        internal: '不应公开的附加字段'
      });
    }
    if (prompt.includes('判断分歧')) return reply({
      converged: !v.actors[0].id.startsWith('des1_'),
      summary: '选择 A 或 B'
    });
    if (prompt.includes('记录用户裁决')) return reply({
      summary: '采用 A'
    });
    if (prompt.includes('撰写含目标')) return reply({
      markdown: '# SPEC'
    });
    return reply(rejections++ === 0 ? {
      passed: false,
      issues: ['补充部署说明']
    } : {
      passed: true,
      issues: []
    });
  };
  let s = new Service(db, model);
  const {
      workspaceId
    } = s.bind(root),
    {
      runId
    } = s.start({
      workspaceId,
      kind: 'analysis',
      input: {
        text: '详细要求'
      }
    });
  assert.equal((await wait(s, runId)).status, 'waiting');
  assert.equal(s.questions(runId).length, 1);
  assert.ok(sawPrior);
  const before = s.analysisConversation(s.run(runId));
  assert.equal(before.request, '详细要求');
  assert.equal(before.questions[0].question, '部署：选择 A 或 B');
  assert.equal(before.questions[0].answer, undefined);
  assert.deepEqual(before.discussion.slice(0, 5).map(e => [e.kind, e.speakerId]), [
    ['agenda', 'host'], ['selection', 'host'], ['speech', 'des1_one'], ['speech', 'des1_two'], ['disagreement', 'host']
  ]);
  assert.deepEqual(before.discussion[1].speakerIds, ['des1_one', 'des1_two']);
  assert.ok(!JSON.stringify(before).includes('不应公开的附加字段'));
  s = new Service(db, model);
  s.recover();
  await wait(s, runId);
  assert.deepEqual(s.analysisConversation(s.run(runId)), before);
  const q = s.questions(runId)[0];
  s.answer(runId, q.id, '采用 A');
  const r = await wait(s, runId);
  assert.equal(r.status, 'completed', r.error);
  assert.equal(clarification, 2);
  const after = s.analysisConversation(r);
  assert.equal(after.questions[0].answer, '采用 A');
  assert.deepEqual(after.discussion.slice(0, before.discussion.length), before.discussion);
  assert.ok(after.discussion.some(e => e.kind === 'ruling' && e.text === '采用 A'));
  assert.ok(after.discussion.some(e => e.stage === 'review' && e.kind === 'speech' && e.pass === 2));
  assert.equal(after.discussion.at(-1)?.text, '规格审查通过。');
  assert.equal(new Set(after.discussion.map(e => e.id)).size, after.discussion.length);
  assert.equal(r.handoff, undefined);
  assert.equal(readSpec(db, workspaceId, root, r.specRef!), '# SPEC');
  const graph = structuredClone(r.graph);
  graph.agents[0].task = '编辑后的主持工作';
  const {
    graphVersion
  } = s.saveVersion({
    ...graph,
    sourceRunId: runId,
    sourceRevision: r.revision
  });
  assert.notEqual(s.run(runId).graph.agents[0].task, graph.agents[0].task);
  assert.throws(() => s.saveVersion({
    ...graph,
    sourceRunId: runId,
    sourceRevision: -1
  }), /修订/);
  assert.throws(() => s.saveVersion({
    ...graph,
    nodes: graph.nodes.filter(n => n.id !== 'publish'),
    sourceRunId: runId,
    sourceRevision: r.revision
  }), /关口/);
  const clone = s.start({
    workspaceId,
    kind: 'analysis',
    graphVersion,
    input: {
      text: '再次运行'
    }
  });
  assert.equal(s.run(clone.runId).graph.agents[0].task, graph.agents[0].task);
  s.cancel(clone.runId);
  await wait(s, clone.runId);
  writeFileSync(join(root, '.weave', 'specs', r.specRef!.specId, '1.md'), 'changed');
  assert.throws(() => readSpec(db, workspaceId, root, r.specRef!), /修改/);
  db.db.close();
});

test('真实工作树并行和依赖；合入后可见、逐条批准、拒绝及审查漂移', async t => {
  const root = folder(t);
  repo(root);
  const db = new Records(':memory:');
  let expected: string[] = [];
  const model: Complete = async ({
    messages
  }) => {
    const prompt = String(messages[0].content),
      v = JSON.parse(messages[1].content!),
      last = messages.at(-1)!;
    if (prompt.includes('结合规格')) return reply({
      checks: ['文件齐全'],
      tasks: ['one', 'two', 'three'].map(id => ({
        ...agent(id),
        deps: id === 'three' ? ['one', 'two'] : []
      }))
    });
    if (prompt.includes('在分配工作树')) {
      const name = v.task;
      if (name === 'three' && messages.length === 2) return tool('list', 'list_files', {
        path: '.'
      });
      if (name === 'three' && last.role === 'tool' && last.tool_call_id === 'list') {
        const entries = JSON.parse(last.content).value;
        assert.ok(entries.includes('one') && entries.includes('two'));
      }
      if (last.role !== 'tool' || last.tool_call_id !== 'write') return tool('write', 'write_file', {
        path: name,
        content: name
      });
      return reply({
        summary: name,
        checks: ['存在 ' + name]
      });
    }
    if (prompt.includes('汇总提交')) return reply({
      summary: '整合三份文件'
    });
    expected = v.checks;
    if (messages.length === 2) return tool('test', 'shell', {
      command: 'test -f one && test -f two && test -f three',
      reason: '检查产物'
    });
    if (last.role === 'tool' && !JSON.parse(last.content).ok) return tool('retry', 'shell', {
      command: 'test -f three',
      reason: '再次验证'
    });
    return reply({
      items: expected.map(check => ({
        check,
        passed: true,
        evidence: '文件验证'
      })),
      issues: []
    });
  };
  let s = new Service(db, model);
  const {
      workspaceId
    } = s.bind(root),
    {
      specRef
    } = s.importSpec(workspaceId, '# SPEC');
  const {
    runId
  } = s.start({
    kind: 'execution',
    workspaceId,
    input: {
      specRef
    }
  });
  let r = await wait(s, runId);
  assert.equal(r.status, 'waiting', r.error);
  assert.equal(r.phase, 'merged_pending_review');
  assert.deepEqual(readFileSync(join(root, 'three'), 'utf8'), 'three');
  assert.equal(r.mergedCommit, head(root));
  let q = s.questions(runId)[0];
  assert.equal(q.kind, 'tool_approval');
  s.answer(runId, q.id, {
    allow: false
  });
  r = await wait(s, runId);
  assert.equal(r.status, 'waiting', r.error);
  assert.throws(() => s.answer(runId, q.id, {
    allow: true
  }), /关闭/);
  q = s.questions(runId)[0];
  assert.equal(q.callId, 'retry');
  s = new Service(db, model);
  s.recover();
  await wait(s, runId);
  writeFileSync(join(root, 'one'), 'user changes');
  s.answer(runId, q.id, {
    allow: true
  });
  r = await wait(s, runId);
  assert.equal(r.status, 'waiting', r.error);
  assert.notEqual(r.phase, 'delivered');
  writeFileSync(join(root, 'one'), 'one');
  s.answer(runId, s.questions(runId)[0].id, '已对齐');
  r = await wait(s, runId);
  assert.equal(r.status, 'completed', r.error);
  assert.equal(r.phase, 'delivered');
  assert.equal(expected.length, 4);
  const graph = structuredClone(r.graph);
  graph.nodes = graph.nodes.filter(n=>n.kind!=='executor'||n.id==='r1_one');
  graph.edges = graph.edges.filter(e=>graph.nodes.some(n=>n.id===e.from)&&graph.nodes.some(n=>n.id===e.to));
  graph.agents = graph.agents.filter(a=>graph.nodes.some(n=>n.agentId===a.id));
  graph.agents.find(a=>a.id==='r1_one')!.task='edited';
  const {graphVersion}=s.saveVersion({...graph,sourceRunId:runId,sourceRevision:r.revision});
  const newer=s.start({workspaceId,kind:'execution',graphVersion,input:{specRef}});
  const edited=await wait(s,newer.runId);
  assert.equal(edited.phase,'merged_pending_review',edited.error);
  assert.equal(readFileSync(join(root,'edited'),'utf8'),'edited');
  assert.deepEqual(edited.graph.nodes.filter(n=>n.kind==='executor').map(n=>n.id),['r1_one']);
  s.cancel(newer.runId);
});

test('本地 HTTP 文件夹选择、导入及旧接口下线', async t => {
  const root = folder(t);
  const s = new Service(new Records(':memory:'), async ({messages}) => messages.length===2?tool('clarify','ask_user',{question:'业务问题'}):reply({brief:'ok'}));
  let pickerCalls = 0;
  let release!: (path: string) => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  let markOpened!: () => void;
  const opened = new Promise<void>(resolve => { markOpened = resolve; });
  const server = createApp(s, async () => {
    pickerCalls++;
    if (pickerCalls === 1) return undefined;
    markOpened();
    return pending;
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}/api`,
    post = (p: string, body: unknown, headers: Record<string, string> = {}) => fetch(api + p, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers
      },
      body: JSON.stringify(body)
    });
  assert.equal((await post('/workspaces', {}, {origin: 'http://not-local'})).status, 403);
  assert.equal((await post('/workspaces', {path: root})).status, 422);
  assert.equal(pickerCalls, 0);
  assert.equal((await post('/workspaces', {})).status, 204);
  assert.deepEqual(s.db.all('workspace'), []);
  const selected = post('/workspaces', {});
  await opened;
  try {
    assert.equal((await post('/workspaces', {})).status, 409);
    assert.equal(pickerCalls, 2);
  } finally {
    release(root);
  }
  const response = await selected;
  assert.equal(response.status, 201);
  const ws = await response.json();
  assert.equal(ws.path, realpathSync(root));
  assert.equal(ws.gitReady, false);
  assert.equal((await post(`/workspaces/${ws.workspaceId}/specs`, {
    markdown: '# import'
  })).status, 201);
  assert.equal((await fetch(api + '/workflows')).status, 404);
  assert.equal((await post('/runs', {
    kind: 'analysis',
    workspaceId: ws.workspaceId,
    input: {
      text: 'test',
      autoExecute: true
    }
  })).status, 409);
  const started=await (await post('/runs',{kind:'analysis',workspaceId:ws.workspaceId,input:{text:'需求'}})).json();
  await wait(s,started.runId);
  const graph=await (await fetch(`${api}/runs/${started.runId}/graph`)).json();
  const version={...graph,sourceRunId:started.runId,sourceRevision:graph.revision};
  assert.equal((await post('/graph-versions',{...version,sourceRevision:-1})).status,409);
  assert.equal((await post('/graph-versions',{...version,edges:[]})).status,422);
  assert.equal((await post('/graph-versions',version)).status,201);
  const [question]=await (await fetch(`${api}/runs/${started.runId}/questions`)).json();
  const runUrl = `${api}/runs/${started.runId}`;
  const {conversation} = await (await fetch(runUrl)).json();
  assert.equal(conversation.request, '需求');
  assert.deepEqual(conversation.discussion, []);
  assert.deepEqual(conversation.questions, [{id: question.id, agentId: 'host', question: '业务问题'}]);
  assert.equal((await post(`/runs/${started.runId}/questions/${encodeURIComponent(question.id)}/answer`,{answer:'确认'})).status,204);
  await wait(s,started.runId);
  const finished = await (await fetch(runUrl)).json();
  assert.equal(finished.conversation.questions[0].answer, '确认');
});

test('文件适配器拒绝符号链接与特殊路径', t => {
  const root = folder(t);
  symlinkSync(tmpdir(), join(root, 'escape'));
  for (const path of ['escape/temp', '../outside', '.git/config', '.weave/secret']) assert.throws(() => files(root, 'write_file', {
    path,
    content: 'no'
  }));
  assert.deepEqual(readdirSync(root), ['escape']);
  assert.ok(!existsSync(join(root, '.git')));
});

test('审查失败保留代码；新编排上下文继承证据，修复后审查同一提交', async t => {
  const root = folder(t);
  repo(root);
  let calls = 0,
    seenFix = false;
  const model: Complete = async ({
    messages
  }) => {
    const prompt = String(messages[0].content),
      v = JSON.parse(messages[1].content!),
      last = messages.at(-1)!;
    if (prompt.includes('结合规格')) {
      calls++;
      if (v.round === 2) {
        assert.equal(messages.length, 2);
        assert.match(JSON.stringify(v.feedback), /不符合规范/);
        assert.equal(readFileSync(join(root, 'code'), 'utf8'), 'bad');
        seenFix = true;
      }
      return reply({
        tasks: [{
          ...agent('work'),
          deps: []
        }],
        checks: ['符合规范']
      });
    }
    if (prompt.includes('在分配工作树')) return last.role === 'tool' ? reply({
      summary: '修改 code',
      checks: ['有 code']
    }) : tool('write', 'write_file', {
      path: 'code',
      content: v.round === 1 ? 'bad' : 'good'
    });
    if (prompt.includes('汇总提交')) return reply({
      summary: 'code'
    });
    return reply({
      items: v.checks.map((check: string) => ({
        check,
        passed: v.round !== 1,
        evidence: '静态比较'
      })),
      issues: v.round === 1 ? ['不符合规范'] : [],
      noTestsReason: '仅文本项目，无测试套件；逐项比较内容'
    });
  };
  const s = new Service(new Records(':memory:'), model);
  const {
      workspaceId
    } = s.bind(root),
    {
      specRef
    } = s.importSpec(workspaceId, '生成文本 good');
  const {
    runId
  } = s.start({
    workspaceId,
    kind: 'execution',
    input: {
      specRef
    }
  });
  const r = await wait(s, runId);
  assert.equal(r.phase, 'delivered', r.error);
  assert.equal(calls, 2);
  assert.ok(seenFix);
  assert.equal(r.mergedCommit, head(root));
  assert.equal(readFileSync(join(root, 'code'), 'utf8'), 'good');
});

test('联动失败保留正式规格，修复工作区后重试且只创建一个子运行', async t => {
  const root = folder(t);
  repo(root);
  const model: Complete = async ({
    messages
  }) => {
    const p = String(messages[0].content),
      v = JSON.parse(messages[1].content!);
    if (p.includes('整理需求')) return reply({
      brief: 'OK'
    });
    if (p.includes('列出待决议题')) return reply({
      topics: ['目标'],
      agents: [agent('a'), agent('b')]
    });
    if (p.includes('按发言先后')) return reply({
      speakers: [v.actors[0].id]
    });
    if (p.includes('回应此议题')) return reply({
      text: 'OK'
    });
    if (p.includes('判断分歧')) return reply({
      converged: true,
      summary: 'OK'
    });
    if (p.includes('撰写含目标')) return reply({
      markdown: '# spec'
    });
    if (p.includes('独立审查规格')) {
      writeFileSync(join(root, 'mine'), 'do not merge');
      return reply({
        passed: true,
        issues: []
      });
    }
    return tool('blocked', 'ask_user', {
      question: '确认任务范围'
    });
  };
  const s = new Service(new Records(':memory:'), model);
  const {
      workspaceId
    } = s.bind(root),
    {
      runId
    } = s.start({
      kind: 'analysis',
      workspaceId,
      input: {
        text: 'spec',
        autoExecute: true
      }
    });
  const r = await wait(s, runId);
  assert.equal(r.phase, 'published');
  assert.equal(r.handoff?.status, 'failed');
  assert.ok(r.specRef);
  rmSync(join(root, 'mine'));
  const first = s.handoff(runId),
    second = s.handoff(runId);
  assert.equal(first?.status, 'started');
  assert.deepEqual(first, second);
  assert.equal((await wait(s, first!.runId!)).status, 'waiting');
  assert.deepEqual(s.run(first!.runId!).specRef, r.specRef);
});

test('写入命令开始后若无结果，恢复时不重放', async t => {
  const root = folder(t);
  repo(root);
  const model: Complete = async ({
    messages
  }) => String(messages[0].content).includes('结合规格') ? reply({
    checks: ['ok'],
    tasks: [{
      ...agent('x'),
      deps: []
    }]
  }) : tool('one', 'shell', {
    command: 'echo ran > marker',
    reason: '测试恢复'
  });
  const db = new Records(':memory:');
  let s = new Service(db, model);
  const {
      workspaceId
    } = s.bind(root),
    {
      specRef
    } = s.importSpec(workspaceId, 'test');
  const {
    runId
  } = s.start({
    kind: 'execution',
    workspaceId,
    input: {
      specRef
    }
  });
  await wait(s, runId);
  const q = s.questions(runId)[0];
  assert.ok(q.cwd && !existsSync(join(q.cwd, 'marker')));
  db.put('question', q.id, {
    ...q,
    answer: {
      allow: true
    }
  });
  db.put('intent', q.id + '/shell', true);
  s = new Service(db, model);
  s.recover();
  const r = await wait(s, runId);
  assert.equal(r.status, 'interrupted', r.error);
  assert.ok(!existsSync(join(q.cwd, 'marker')));
});

test('依赖工具默认拒绝网络，请求只到已配置 HTTPS 源且不跟随重定向', async t => {
  const root = folder(t);
  assert.throws(() => dependencyURL('https://example.invalid/file', ''), /未获授权/);
  assert.throws(() => dependencyURL('https://token@example.invalid/file', 'https://example.invalid'), /未获授权/);
  const old = process.env.WEAVE_DEPENDENCY_ORIGINS;
  try {
    process.env.WEAVE_DEPENDENCY_ORIGINS = 'https://example.invalid';
    const verified = await download(root, 'dep', 'https://example.invalid/file', new AbortController().signal, async (url, opts) => {
      assert.equal(url, 'https://example.invalid/file');
      assert.equal(opts?.redirect, 'error');
      return new Response('abc');
    });
    assert.equal(verified.size, 3);
    assert.equal(readFileSync(join(root, 'dep'), 'utf8'), 'abc');
  } finally {
    if (old === undefined) delete process.env.WEAVE_DEPENDENCY_ORIGINS;else process.env.WEAVE_DEPENDENCY_ORIGINS = old;
  }
});

test('汇总者仅解决冲突文件；项目声明的必要测试不能由自述代替', async t => {
  const root = folder(t);
  repo(root);
  writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
  git(root, ['add', 'package.json']);
  git(root, ['commit', '-m', 'suite']);
  let merged = false;
  const model: Complete = async ({
    messages
  }) => {
    const prompt = String(messages[0].content),
      v = JSON.parse(messages[1].content!),
      last = messages.at(-1)!;
    if (prompt.includes('结合规格')) {
      if (v.round === 2) {
        assert.match(JSON.stringify(v.feedback), /必要测试未成功运行：npm test/);
        return tool('ask', 'ask_user', {
          question: '确认测试环境'
        });
      }
      return reply({
        checks: ['both'],
        tasks: ['left', 'right'].map(id => ({
          ...agent(id),
          deps: []
        }))
      });
    }
    if (prompt.includes('在分配工作树')) return last.role === 'tool' ? reply({
      summary: v.task,
      checks: ['base 已变更']
    }) : tool('edit', 'write_file', {
      path: 'base',
      content: v.task + '\n'
    });
    if (prompt.includes('冲突文件并去除')) {
      assert.deepEqual(v.conflicts, ['base']);
      if (last.role !== 'tool') return tool('resolve', 'write_file', {
        path: 'base',
        content: 'left and right\n'
      });
      merged = true;
      return reply({
        resolved: true,
        reason: '双方兼容'
      });
    }
    if (prompt.includes('汇总提交')) return reply({
      summary: '合并'
    });
    assert.deepEqual(v.requiredTestCommands, ['npm test']);
    return reply({
      items: v.checks.map((check: string) => ({
        check,
        passed: true,
        evidence: '自述'
      })),
      issues: [],
      noTestsReason: '没有测试'
    });
  };
  const s = new Service(new Records(':memory:'), model),
    {
      workspaceId
    } = s.bind(root),
    {
      specRef
    } = s.importSpec(workspaceId, '保留双方');
  const {
    runId
  } = s.start({
    kind: 'execution',
    workspaceId,
    input: {
      specRef
    }
  });
  const r = await wait(s, runId);
  assert.ok(merged, r.error);
  assert.equal(r.status, 'waiting', r.error);
  assert.equal(r.phase, 'repairing');
  assert.equal(readFileSync(join(root, 'base'), 'utf8'), 'left and right\n');
  s.cancel(runId);
  assert.equal(s.run(runId).status, 'cancelled');
});
