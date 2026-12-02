import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dependencyURL, download} from '../src/server/runs/dependency.ts';
import {Service} from '../src/server/runs/service.ts';
import {Records, readSpec} from '../src/server/runs/storage.ts';
import {files, git} from '../src/server/runs/worktree.ts';
import type {Complete, Completion} from '../src/server/workflow/index.ts';

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave-test-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}

const reply = (value: unknown): Completion => ({
  kind: 'reply', message: {role: 'assistant', content: JSON.stringify(value)}
});

const wait = async (service: Service, id: string) => {
  while (service.driving.has(id)) await service.driving.get(id);
  return service.run(id);
};

test('需求讨论保留发言顺序和裁决，恢复后经独立审查发布规格', async t => {
  const root = folder(t);
  const db = new Records(join(root, 'state.db'));
  try {
    let clarifications = 0, reviews = 0;
    let sawPriorSpeech = false;
    const model: Complete = async ({messages}) => {
      const prompt = String(messages[0].content), input = JSON.parse(messages[1].content!);
      if (prompt.includes('整理需求')) {
        clarifications++;
        return reply({brief: '清楚'});
      }
      if (prompt.includes('列出待决议题')) return reply({
        topics: ['部署'], agents: ['one', 'two'].map(id => ({id, role: id, prompt: id, task: id}))
      });
      if (prompt.includes('按发言先后')) return reply({speakers: input.actors.map((a: {id: string}) => a.id)});
      if (prompt.includes('回应此议题')) {
        if (input.history.at(-1)?.text === '先前发言') sawPriorSpeech = true;
        return reply({text: '先前发言', internal: '不应公开的附加字段'});
      }
      if (prompt.includes('判断分歧')) return reply({
        converged: !input.actors[0].id.startsWith('des1_'), summary: '选择 A 或 B'
      });
      if (prompt.includes('记录用户裁决')) return reply({summary: '采用 A'});
      if (prompt.includes('撰写含目标')) return reply({markdown: '# SPEC'});
      return reply(reviews++ === 0 ? {passed: false, issues: ['补充部署说明']} : {passed: true, issues: []});
    };

    let service = new Service(db, model);
    const {workspaceId} = service.bind(root);
    const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '详细要求'}});
    assert.equal((await wait(service, runId)).status, 'waiting');
    const before = service.analysisConversation(service.run(runId));
    assert.ok(sawPriorSpeech);
    assert.equal(before.request, '详细要求');
    assert.equal(before.questions.length, 1);
    assert.equal(before.questions[0].question, '部署：选择 A 或 B');
    assert.equal(before.questions[0].answer, undefined);
    assert.deepEqual(before.discussion.slice(0, 5).map(e => [e.kind, e.speakerId]), [
      ['agenda', 'host'], ['selection', 'host'], ['speech', 'des1_one'], ['speech', 'des1_two'], ['disagreement', 'host']
    ]);
    assert.deepEqual(before.discussion[1].speakerIds, ['des1_one', 'des1_two']);
    assert.ok(!JSON.stringify(before).includes('不应公开的附加字段'));
    const beforeLog = service.logs(runId, undefined);
    assert.equal(beforeLog.status, 'waiting');
    assert.ok(beforeLog.entries.some(e => e.kind === 'question' && e.state === 'waiting'));
    assert.deepEqual(beforeLog.entries.filter(e => e.kind === 'node' && e.state === 'done' && e.title === '就议题发言')
      .slice(0, 2).map(e => [e.agentId, e.topic, e.discussionRound]), [['des1_one', '部署', 1], ['des1_two', '部署', 1]]);

    service = new Service(db, model);
    service.recover();
    await wait(service, runId);
    assert.deepEqual(service.analysisConversation(service.run(runId)), before);
    assert.deepEqual(service.logs(runId, undefined), beforeLog);
    service.answer(runId, service.questions(runId)[0].id, '采用 A');
    const run = await wait(service, runId);
    assert.equal(run.status, 'completed', run.error);
    assert.equal(clarifications, 2);
    const after = service.analysisConversation(run);
    assert.equal(after.questions[0].answer, '采用 A');
    assert.deepEqual(after.discussion.slice(0, before.discussion.length), before.discussion);
    assert.ok(after.discussion.some(e => e.kind === 'ruling' && e.text === '采用 A'));
    assert.ok(after.discussion.some(e => e.stage === 'review' && e.kind === 'speech' && e.pass === 2));
    const continued = service.logs(runId, String(beforeLog.entries.at(-1)!.id));
    assert.equal(continued.status, 'completed');
    assert.ok(continued.entries.some(e => e.kind === 'question' && e.detail === '采用 A'));
    assert.ok(continued.entries.every(e => e.id > beforeLog.entries.at(-1)!.id));
    assert.ok(!JSON.stringify(continued).includes('不应公开的附加字段'));
    assert.equal(new Set(after.discussion.map(e => e.id)).size, after.discussion.length);
    assert.equal(run.handoff, undefined);

    assert.ok(run.specRef);
    assert.equal(readSpec(db, workspaceId, root, run.specRef), '# SPEC');
    const graph = structuredClone(run.graph);
    graph.agents[0].task = '编辑后的主持工作';
    const draft = {...graph, sourceRunId: runId, sourceRevision: run.revision};
    const {graphVersion} = service.saveVersion(draft);
    assert.notEqual(service.run(runId).graph.agents[0].task, graph.agents[0].task);
    assert.throws(() => service.saveVersion({...draft, sourceRevision: -1}), /修订/);
    assert.throws(() => service.saveVersion({...draft, nodes: graph.nodes.filter(n => n.id !== 'publish')}), /关口/);
    const clone = service.start({workspaceId, kind: 'analysis', graphVersion, input: {text: '再次运行'}});
    assert.equal(service.run(clone.runId).graph.agents[0].task, graph.agents[0].task);
    service.cancel(clone.runId);
    await wait(service, clone.runId);
    writeFileSync(join(root, '.weave', 'specs', run.specRef.specId, '1.md'), 'changed');
    assert.throws(() => readSpec(db, workspaceId, root, run.specRef!), /修改/);
  } finally {
    db.db.close();
  }
});

test('执行日志关联节点任务、Shell 审批与工具结果', async t => {
  const root = realpathSync.native(folder(t));
  const db = new Records(':memory:');
  t.after(() => db.db.close());
  git(root, ['init', '-q']);
  git(root, ['commit', '--allow-empty', '-m', 'Baseline']);
  const service = new Service(db, async ({messages}) => {
    const prompt = String(messages[0].content);
    if (prompt.includes('编排；阻塞')) return reply({checks: ['验证目标'], tasks: [
      {id: 'verify', role: '测试执行者', prompt: '仅供模型的指令', task: '验证项目', deps: []}
    ]});
    if (messages.at(-1)?.role === 'tool') throw new Error('测试中的节点失败');
    return {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: ['allowed', 'denied'].map(id => ({
      id, type: 'function', function: {name: 'shell', arguments: JSON.stringify({command: 'echo weave-log', reason: id})}
    }))}};
  });
  const {workspaceId} = service.bind(root);
  const {specRef} = service.importSpec(workspaceId, '# 测试规格');
  const {runId} = service.start({workspaceId, kind: 'execution', input: {specRef}});
  const waiting = await wait(service, runId);
  assert.equal(waiting.status, 'waiting', waiting.error);
  const questions = service.questions(runId);
  assert.equal(questions.length, 2);
  t.after(() => rmSync(questions[0].cwd!, {recursive: true, force: true}));
  const first = service.logs(runId, undefined);
  assert.equal(first.entries.filter(e => e.kind === 'tool' && e.state === 'started').length, 2);
  assert.ok(first.entries.some(e => e.kind === 'node' && e.task === '验证项目' && e.state === 'started'));
  assert.ok(first.entries.some(e => e.kind === 'approval' && e.command === 'echo weave-log' && e.reason === 'allowed' && e.state === 'waiting'));
  assert.ok(!JSON.stringify(first).includes('仅供模型的指令'));
  for (const q of questions) service.answer(runId, q.id, {allow: q.callId === 'allowed'});
  assert.equal((await wait(service, runId)).status, 'failed');
  const second = service.logs(runId, String(first.entries.at(-1)!.id)).entries;
  assert.ok(second.some(e => e.kind === 'approval' && e.callId === 'allowed' && e.state === 'approved'));
  assert.ok(second.some(e => e.kind === 'approval' && e.callId === 'denied' && e.state === 'denied'));
  assert.ok(second.some(e => e.kind === 'tool' && e.callId === 'allowed' && e.state === 'done' && e.exitCode === 0));
  assert.ok(second.some(e => e.kind === 'tool' && e.callId === 'denied' && e.state === 'failed'));
  assert.ok(second.some(e => e.kind === 'node' && e.state === 'failed' && e.detail === '测试中的节点失败'));
});

test('文件适配器拒绝符号链接、越界路径和保留目录', t => {
  const root = folder(t);
  symlinkSync(folder(t), join(root, 'escape'), 'junction');
  for (const path of ['escape/temp', '../outside', '.git/config', '.weave/secret']) {
    assert.throws(() => files(root, 'write_file', {path, content: 'no'}), path);
  }
  assert.deepEqual(readdirSync(root), ['escape']);
});

test('依赖下载默认拒绝，只允许已配置的 HTTPS 源且不跟随重定向', async t => {
  const root = folder(t);
  assert.throws(() => dependencyURL('https://example.invalid/file', ''), /未获授权/);
  assert.throws(() => dependencyURL('https://token@example.invalid/file', 'https://example.invalid'), /未获授权/);
  const old = process.env.WEAVE_DEPENDENCY_ORIGINS;
  try {
    process.env.WEAVE_DEPENDENCY_ORIGINS = 'https://example.invalid';
    const verified = await download(root, 'dep', 'https://example.invalid/file', new AbortController().signal, async (url, options) => {
      assert.equal(url, 'https://example.invalid/file');
      assert.equal(options?.redirect, 'error');
      return new Response('abc');
    });
    assert.equal(verified.size, 3);
    assert.equal(readFileSync(join(root, 'dep'), 'utf8'), 'abc');
  } finally {
    if (old === undefined) delete process.env.WEAVE_DEPENDENCY_ORIGINS;
    else process.env.WEAVE_DEPENDENCY_ORIGINS = old;
  }
});

test('正式 Markdown 先生成可编辑工作流，节点与布局可落盘并重新读取', async t => {
  const root = folder(t);
  const db = new Records(':memory:');
  t.after(() => db.db.close());
  const markdown = '# 设计规格\r\n\r\n实现导出与验收。';
  let calls = 0;
  const service = new Service(db, async ({messages, tools}) => {
    calls++;
    assert.deepEqual(tools, []);
    assert.equal(JSON.parse(messages[1].content!).spec, markdown);
    return reply({checks: ['能导出'], tasks: [
      {id: 'source', role: '数据准备', prompt: '根据规格', task: '准备数据', deps: []},
      {id: 'export', role: '导出实现', prompt: '根据规格', task: '实现导出', deps: ['source']},
    ]});
  });
  const {workspaceId, gitReady} = service.bind(root);
  assert.equal(gitReady, false);
  const {specRef} = service.importSpec(workspaceId, '\uFEFF' + markdown);
  assert.equal(readSpec(db, workspaceId, root, specRef), markdown);
  const generated = await service.generate(workspaceId, specRef, new AbortController().signal);
  assert.equal(calls, 1);
  assert.equal(db.all('run').length, 0);
  assert.ok(generated.diagram.edges.some(e => e.from === 'task_source' && e.to === 'task_export'));
  assert.deepEqual(Object.keys(generated.paths).sort(), ['deliver', 'merge', 'review', 'task_export', 'task_source']);
  const file = join(root, generated.paths.task_export);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, original.replace('实现导出', '实现 CSV 导出'));
  const request = {...generated.diagram, workspaceId, sourceVersion: generated.graphVersion, sourceRevision: generated.revision,
    positions: {task_export: {x: 120, y: 43}}};
  assert.throws(() => service.saveVersion(request), /节点文件已改变/);
  const reloaded = service.version(workspaceId, generated.graphVersion);
  assert.equal(reloaded.diagram.agents.find(a => a.id === 'task_export')?.task, '实现 CSV 导出');
  const saved = service.saveVersion({...request, ...reloaded.diagram, sourceRevision: reloaded.revision});
  assert.notEqual(saved.graphVersion, generated.graphVersion);
  assert.deepEqual(service.version(workspaceId, saved.graphVersion).positions, {task_export: {x: 120, y: 43}});
  assert.deepEqual(saved.checks, ['能导出']);
  assert.throws(() => service.start({workspaceId, kind: 'execution', graphVersion: generated.graphVersion,
    graphRevision: generated.revision, input: {specRef}}), /节点文件已改变/);
  assert.throws(() => service.start({workspaceId, kind: 'execution', graphVersion: saved.graphVersion,
    input: service.importSpec(workspaceId, '# 另一份规格')}), /不对应此规格/);
});
