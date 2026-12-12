import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dependencyURL, download} from '../src/server/infrastructure/dependency.ts';
import {Context, Service} from '../src/server/application/run-service.ts';
import {text as replyText} from '../src/server/runs/reply-contract.ts';
import {defaults} from '../src/server/runs/diagram.ts';
import {hostPrompts} from '../src/server/runs/agent-prompts.ts';
import {Records, readSpec} from '../src/server/infrastructure/storage.ts';
import type {LogEntry, RunLogDetails} from '../src/server/runs/log-types.ts';
import {files, git, nativeShell} from '../src/server/infrastructure/worktree.ts';
import {createDeepSeekClient} from '../src/server/infrastructure/deepseek.ts';
import {DiagnosticLog} from '../src/server/infrastructure/diagnostic-log.ts';
import {CompletionError, type Complete, type Completion, type RunSnapshot} from '../src/server/workflow/index.ts';

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'weave-test-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}

const prose = (content: string): Completion => ({kind: 'reply', message: {role: 'assistant', content}});
const reply = (value: unknown): Completion => ({
  kind: 'reply', message: {role: 'assistant', content: JSON.stringify(value)}
});

function assertExecutionPlanning(prompt: string) {
  assert.match(prompt, /可独立产出、可独立验收且修改边界清晰/);
  assert.match(prompt, /只派一个 Agent/);
  assert.match(prompt, /确实需要同轮前置任务的产物/);
  assert.match(prompt, /task 写清.*具体产物.*不在职责内.*完成验证/);
  assert.match(prompt, /prompt 补充.*约束和已知接口.*前置产物.*验证结果和证据/);
  assert.doesNotMatch(prompt, /用短句表达结论/);
}

function analysisStep(context: Parameters<Complete>[0]['diagnosticContext']) {
  const key = String(context?.stepKey);
  const passStep = /^(clarify|draft|verdict)\/\d+$/.exec(key);
  if (passStep) return passStep[1];
  if (/^\d+\/(host|review_host)\/agenda$/.test(key)) return 'agenda';
  const turnStep = /^\d+\/(host|review_host)\/\d+\/\d+\/([^/]+)$/.exec(key);
  if (turnStep) {
    const [, host, step] = turnStep;
    if (step === 'select' || step === 'decide' || step === 'summary') return step;
    if (step === context?.agentId && step !== host) return 'speech';
  }
  return assert.fail(`Unexpected analysis step: ${key}`);
}

const wait = async (service: Service, id: string) => {
  while (service.driving.has(id)) await service.driving.get(id);
  return service.run(id);
};

test('文件型 SQLite 重启复用候选与成功提交，未知修复不重发', async t => {
  for (const point of ['before claim', 'after claim', 'committed', 'old valid', 'old invalid'] as const) await t.test(point, async t => {
    const dbRoot = mkdtempSync(join(tmpdir(), 'weave-test-db-'));
    const path = join(dbRoot, 'records.sqlite');
    let db = new Records(path), originals = 0, repairs = 0;
    t.after(() => { db.db.close(); rmSync(dbRoot, {recursive: true, force: true}); });
    const step = '1/host/0/1/advisor', runId = 'repair-fixture', replyKey = `${runId}/reply/${step}`;
    const graph = {nodes: [], edges: [], maxRoundsPerTopic: 3,
      agents: [{id: 'advisor', role: '顾问', task: '发言', prompt: '按议题发言'}]};
    const contract = (raw: Record<string, unknown>) => ({text: replyText(raw.text, 'text')});
    const model: Complete = async request => {
      if (request.diagnosticContext?.purpose !== 'reply-field-repair') {
        originals++;
        return reply({text: []});
      }
      repairs++;
      assert.deepEqual(request.tools, []);
      assert.equal(request.noTransportRetry, true);
      assert.equal(request.modelOptions?.maxTokens, 32_768);
      assert.deepEqual(JSON.parse(String(request.messages[1].content)).candidate, {text: []});
      assert.notEqual(db.get<{states: Record<string, string>}>('run', runId)?.states.advisor, 'done');
      if (point === 'after claim') db.transaction = () => { throw new Error('模拟修复返回后、业务提交前退出'); };
      return reply({text: '已修复'});
    };
    let service = new Service(db, model);
    const {workspaceId} = service.bind(process.cwd());
    db.put('run', runId, {id: runId, workspaceId, kind: 'analysis', graphVersion: 'analysis-default-2',
      status: 'running', phase: 'discussing', round: 1, revision: 0, graph, states: {}, input: {}});
    db.put('template', runId, graph);
    const call = () => new Context(service, runId).model(step, 'advisor', '返回非空 text', {topic: '范围'}, undefined, undefined, contract);
    if (point === 'before claim') {
      db.claim = () => { throw new Error('模拟宿主完成后、修复占用前退出'); };
      await assert.rejects(call(), /占用前退出/);
      assert.equal(db.get('value', replyKey), undefined);
    } else if (point === 'after claim') {
      await assert.rejects(call(), /提交前退出/);
      assert.equal(db.get('value', replyKey), undefined);
    } else if (point === 'committed') {
      assert.deepEqual(await call(), {text: '已修复'});
      assert.equal(db.get('value', `${runId}/repair/${step}`)?.constructor, Object);
    } else {
      db.put('value', replyKey, point === 'old valid' ? {text: '历史回复'} : {text: []});
    }
    db.db.close();
    db = new Records(path);
    service = new Service(db, model);
    if (point === 'after claim') {
      await assert.rejects(call(), /结果未知，不会重发/);
      assert.equal(db.get('value', replyKey), undefined);
    } else assert.deepEqual(await call(), {text: point === 'old valid' ? '历史回复' : '已修复'});
    const old = point === 'old valid' || point === 'old invalid';
    assert.equal(originals, old ? 0 : 1);
    assert.equal(repairs, point === 'old valid' ? 0 : 1);
    assert.equal(db.logs(runId, 0).entries.filter(log => log.state === 'done' && log.step === step).length,
      point === 'old valid' || point === 'after claim' ? 0 : 1);
  });
});

test('旧版分析运行不恢复、不可续跑，analysis-default-1 不再接受新启动', async t => {
  const db = new Records(':memory:');
  t.after(() => db.db.close());
  const service = new Service(db, async () => reply({}));
  const {workspaceId} = service.bind(folder(t));
  assert.throws(() => service.start({workspaceId, kind: 'analysis', graphVersion: 'analysis-default-1', input: {text: '旧需求'}}),
    {status: 404});
  const id = 'old-analysis-run';
  db.put('run', id, {id, workspaceId, kind: 'analysis', graphVersion: 'analysis-default-1', status: 'running',
    phase: 'discussing', round: 1, revision: 0, graph: {nodes: [], edges: [], agents: [], maxRoundsPerTopic: 3},
    states: {}, input: {text: '旧需求'}});
  service.recover();
  assert.equal(service.run(id).status, 'failed');
  assert.match(service.run(id).error!, /旧版需求分析运行已停止/);
  await assert.rejects(service.resume(id), {status: 409});
});

function gitFixture(t: TestContext, model?: Complete, writeLog?: ConstructorParameters<typeof Records>[1]) {
  const root = realpathSync.native(folder(t));
  const db = new Records(':memory:', writeLog);
  t.after(() => db.db.close());
  const runGit = (...args: string[]) => git(root, args);
  let calls = 0;
  const complete: Complete = request => {
    calls++;
    if (model) return model(request);
    throw new Error('fixture reached planner');
  };
  const service = new Service(db, complete);
  const execution = (id?: string) => {
    const {workspaceId} = service.bind(root);
    const input = service.importSpec(workspaceId, '# 基线测试');
    return service.start({workspaceId, kind: 'execution', input}, id).runId;
  };
  return {root, db, runGit, complete, service, execution, calls: () => calls};
}

test('执行编排器的 ask_user 通过运行问题公开，回答后返回工具结果并推进模型', async t => {
  const toolCallId = 'execution-question';
  let attempts = 0;
  const {service, runGit, execution} = gitFixture(t, async request => {
    assert.equal(request.diagnosticContext?.stepKey, 'exec/1/plan');
    assert.ok(request.tools.some(tool => tool.function.name === 'ask_user'));
    if (++attempts === 1) return {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: [
      {id: toolCallId, type: 'function', function: {name: 'ask_user', arguments: JSON.stringify({question: '导出格式是什么？'})}},
    ]}};
    const answer = request.messages.find(message => message.role === 'tool' && message.tool_call_id === toolCallId);
    assert.match(answer?.content ?? '', /使用 CSV/);
    throw new Error('测试已观察到恢复后的模型调用');
  });
  runGit('init', '-q', '-b', 'main');
  runGit('commit', '--allow-empty', '-m', 'Baseline');
  const runId = execution();
  assert.equal((await wait(service, runId)).status, 'waiting');
  const [question, extra] = service.questions(runId);
  assert.equal(extra, undefined);
  assert.equal(question.kind, 'business');
  assert.equal(question.runId, runId);
  assert.equal(question.question, '导出格式是什么？');
  service.answer(runId, question.id, '使用 CSV');
  assert.equal((await wait(service, runId)).error, '测试已观察到恢复后的模型调用');
  assert.equal(attempts, 2);
  assert.deepEqual(service.questions(runId), []);
});

test('工作区就绪探测只识别真实工作树根目录，不读取基线或写 Git', t => {
  const {root, service, runGit} = gitFixture(t);
  const probe = (path: string, expected: boolean) => {
    const bound = service.bind(path);
    assert.equal(bound.gitReady, expected);
    assert.deepEqual(service.workspace(bound.workspaceId), bound);
  };
  probe(root, false);
  mkdirSync(join(root, '.git'));
  probe(root, false);
  rmSync(join(root, '.git'), {recursive: true});
  runGit('init', '-q', '-b', 'main');
  probe(root, true);
  assert.throws(() => runGit('rev-parse', '--verify', 'HEAD'));
  mkdirSync(join(root, 'nested'));
  probe(join(root, 'nested'), false);
  writeFileSync(join(root, '.git', 'HEAD'), 'invalid\n');
  probe(root, false);
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  runGit('commit', '--allow-empty', '-m', 'Baseline');
  runGit('switch', '--detach');
  runGit('config', 'merge.custom.driver', 'false');
  const head = readFileSync(join(root, '.git', 'HEAD'));
  const index = readFileSync(join(root, '.git', 'index'));
  const refs = runGit('show-ref');
  probe(root, true);
  assert.deepEqual(readFileSync(join(root, '.git', 'HEAD')), head);
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.equal(runGit('show-ref'), refs);
});

test('空仓库在 planning 等待明确授权，重启后提交一次且不纳入规格元数据', async t => {
  const {db, service, execution, complete, runGit, calls} = gitFixture(t);
  runGit('init', '-q', '-b', 'main');
  const id = execution();
  const waiting = await wait(service, id);
  assert.equal(waiting.phase, 'planning');
  assert.equal(waiting.status, 'waiting', waiting.error);
  const q = service.questions(id)[0];
  assert.equal(q.kind, 'business');
  assert.equal(calls(), 0);
  assert.doesNotMatch(runGit('worktree', 'list', '--porcelain'), /\n\nworktree /);
  assert.throws(() => runGit('rev-parse', '--verify', 'HEAD'));
  assert.throws(() => service.answer(id, q.id, '可以考虑'), {status: 422});
  const restarted = new Service(db, complete);
  restarted.recover();
  assert.equal((await wait(restarted, id)).status, 'waiting');
  assert.deepEqual(restarted.questions(id), [q]);
  restarted.answer(id, q.id, '同意');
  const next = await wait(restarted, id);
  assert.equal(next.error, 'fixture reached planner');
  assert.equal(calls(), 1);
  assert.equal(runGit('rev-list', '--count', 'HEAD'), '1');
  assert.equal(runGit('ls-tree', '-r', 'HEAD'), '');
  assert.deepEqual(db.get('baseline', id), {branch: 'refs/heads/main', head: runGit('rev-parse', 'HEAD')});
});

test('准备拒绝非空、脏或配置未经审核的仓库，不派发 Agent 或改写 Git', async t => {
  const cases = [
    ['未跟踪文件', false, false, false, /自行完成首次提交/],
    ['暂存文件', false, true, false, /自行完成首次提交/],
    ['脏 detached HEAD', true, true, false, /未提交的工作区变更/],
    ['不受支持的 Git 配置', true, false, true, /未审核的 Git 本地配置/],
  ] as const;
  for (const [label, committed, staged, unsafe, error] of cases) await t.test(label, async t => {
    const {root, db, execution, service, runGit, calls} = gitFixture(t);
    runGit('init', '-q', '-b', 'main');
    if (committed) {
      runGit('commit', '--allow-empty', '-m', 'Baseline');
      runGit('switch', '--detach');
    }
    if (!unsafe) writeFileSync(join(root, 'project.txt'), 'user data');
    if (staged) runGit('add', 'project.txt');
    if (unsafe) runGit('config', 'merge.custom.driver', 'false');
    const head = readFileSync(join(root, '.git', 'HEAD'));
    const before = runGit('status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).weave');
    const worktrees = runGit('worktree', 'list');
    const id = execution();
    const run = await wait(service, id);
    assert.equal(run.status, 'failed');
    assert.match(run.error!, error);
    assert.equal(calls(), 0);
    assert.deepEqual(service.questions(id), []);
    assert.equal(db.get('baseline', id), undefined);
    assert.deepEqual(readFileSync(join(root, '.git', 'HEAD')), head);
    assert.equal(runGit('status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).weave'), before);
    assert.equal(runGit('worktree', 'list'), worktrees);
  });
});

test('空提交拒绝、答复前用户写入文件或自行提交都按复查后的实际状态处理', async t => {
  for (const changed of ['reject', 'file', 'commit'] as const) await t.test(changed, async t => {
    const {root, db, service, execution, runGit, calls} = gitFixture(t);
    runGit('init', '-q', '-b', 'main');
    const id = execution();
    assert.equal((await wait(service, id)).status, 'waiting');
    const q = service.questions(id)[0];
    if (changed === 'file') writeFileSync(join(root, 'file.txt'), 'keep');
    if (changed === 'commit') runGit('commit', '--allow-empty', '-m', 'User baseline');
    service.answer(id, q.id, changed === 'reject' ? '拒绝' : '同意');
    const run = await wait(service, id);
    if (changed === 'commit') {
      assert.equal(run.error, 'fixture reached planner');
      assert.equal(runGit('rev-list', '--count', 'HEAD'), '1');
      assert.deepEqual(db.get('baseline', id), {branch: 'refs/heads/main', head: runGit('rev-parse', 'HEAD')});
    } else {
      assert.equal(run.status, 'failed');
      assert.match(run.error!, changed === 'file' ? /自行完成首次提交/ : /已拒绝/);
      assert.throws(() => runGit('rev-parse', '--verify', 'HEAD'));
      if (changed === 'reject') await assert.rejects(service.resume(id), /无法续跑/);
    }
    assert.equal(calls(), changed === 'commit' ? 1 : 0);
    if (changed === 'file') {
      assert.equal(runGit('ls-files'), '');
      assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'keep');
    }
  });
});

test('detached HEAD 使用原提交建立运行分支；同名分支不覆盖，取消不撤销', async t => {
  let cancelPlanner = () => {};
  const {db, service, execution, runGit, calls} = gitFixture(t, async () => {
    cancelPlanner();
    throw new Error('fixture cancelled');
  });
  runGit('init', '-q', '-b', 'main');
  runGit('commit', '--allow-empty', '-m', 'Baseline');
  const head = runGit('rev-parse', 'HEAD');
  runGit('switch', '--detach');
  runGit('branch', 'weave/run-collision');
  const collision = execution('collision');
  assert.match((await wait(service, collision)).error!, /运行分支已存在/);
  assert.equal(calls(), 0);
  assert.throws(() => runGit('symbolic-ref', 'HEAD'));
  assert.equal(runGit('rev-parse', 'weave/run-collision'), head);
  const id = execution('new');
  cancelPlanner = () => service.cancel(id);
  assert.equal((await wait(service, id)).status, 'cancelled');
  const branch = 'refs/heads/weave/run-new';
  assert.equal(runGit('symbolic-ref', 'HEAD'), branch);
  assert.equal(runGit('rev-parse', 'HEAD'), head);
  assert.deepEqual(db.get('baseline', id), {branch, head});
});

test('恢复复用已核对的写入或历史基线，只有意图时不认领当前分支', async t => {
  for (const mode of ['confirmed', 'legacy', 'unknown']) await t.test(mode, async t => {
    const {db, complete, service, execution, runGit, calls} = gitFixture(t);
    runGit('init', '-q', '-b', 'main');
    const id = execution();
    assert.equal((await wait(service, id)).status, 'waiting');
    const key = `${id}/git-baseline/write`;
    runGit('commit', '--allow-empty', '-m', 'First');
    const base = {branch: 'refs/heads/main', head: runGit('rev-parse', 'HEAD')};
    if (mode === 'legacy') db.put('baseline', id, base);
    else {
      db.claim('intent', key, true);
      if (mode === 'confirmed') db.put('value', key, base);
    }
    if (mode !== 'confirmed') runGit('switch', '--detach');
    const restarted = new Service(db, complete);
    restarted.recover();
    const run = await wait(restarted, id);
    assert.equal(runGit('rev-list', '--count', 'HEAD'), '1');
    if (mode === 'unknown') {
      assert.throws(() => runGit('symbolic-ref', 'HEAD'));
      assert.equal(run.status, 'interrupted');
      assert.match(run.error!, /不会自动重放/);
      assert.equal(restarted.runView(id).canResume, undefined);
      await assert.rejects(restarted.resume(id), {status: 409});
      assert.equal(db.get('baseline', id), undefined);
      assert.equal(calls(), 0);
    } else {
      if (mode === 'confirmed') assert.equal(runGit('symbolic-ref', 'HEAD'), 'refs/heads/main');
      else assert.throws(() => runGit('symbolic-ref', 'HEAD'));
      assert.equal(run.error, 'fixture reached planner');
      assert.deepEqual(db.get('baseline', id), base);
      assert.equal(calls(), 1);
    }
  });
});

test('分析自动交接在发布后才触发子运行的空仓库准备', async t => {
  const {root, db, service, runGit} = gitFixture(t, async ({messages, diagnosticContext}) => {
    const input = JSON.parse(messages[1].content!);
    if (/^exec\/\d+\/plan$/.test(String(diagnosticContext?.stepKey))) throw new Error('fixture reached planner');
    assert.throws(() => runGit('rev-parse', '--verify', 'HEAD'));
    switch (analysisStep(diagnosticContext)) {
      case 'clarify': return reply({brief: '清楚'});
      case 'agenda': return reply({topics: ['部署'], agents: ['one', 'two'].map(id => ({id, role: id, prompt: id, task: id}))});
      case 'select': return reply({speakers: input.actors.map((a: {id: string}) => a.id)});
      case 'speech': return prose('同意需求');
      case 'decide': return reply({converged: true, summary: '确认部署'});
      case 'draft': return reply({markdown: '# 测试规格'});
      case 'verdict': return reply({passed: true, issues: []});
      default: return assert.fail(`Unexpected step: ${diagnosticContext?.stepKey}`);
    }
  });
  runGit('init', '-q', '-b', 'main');
  const {workspaceId} = service.bind(root);
  const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '部署应用', autoExecute: true}});
  const analysis = await wait(service, runId);
  assert.equal(analysis.phase, 'published', analysis.error);
  assert.ok(analysis.specRef);
  assert.equal(db.get('baseline', runId), undefined);
  const child = analysis.handoff?.runId;
  assert.ok(child, analysis.handoff?.error);
  const prepared = await wait(service, child);
  assert.equal(prepared.status, 'waiting', prepared.error);
  assert.equal(prepared.phase, 'planning');
  assert.throws(() => runGit('rev-parse', '--verify', 'HEAD'));
  const [q] = service.questions(child);
  assert.match(q.question, /首次空提交/);
  service.answer(child, q.id, '同意');
  assert.equal((await wait(service, child)).error, 'fixture reached planner');
  assert.equal(runGit('rev-list', '--count', 'HEAD'), '1');
  writeFileSync(join(root, '.weave', 'specs', analysis.specRef.specId, '1.md'), 'changed');
  assert.deepEqual(service.publishedSpec(runId), {markdown: '# 测试规格'});
  db.put('text', child, 'changed');
  assert.throws(() => service.publishedSpec(runId), {status: 409});
});

test('主持人批量澄清：保存草稿、取消、重启后原调用收到一次完整答复', async t=>{
  const root=folder(t),db=new Records(':memory:');t.after(()=>db.db.close());
  const items=[{question:'部署方式',options:['本地','云端']},{question:'交付内容',options:['源码','安装包']}];
  const followUp = {question: '目标平台', options: ['Windows', 'Linux']};
  const ask = (id: string, question: string, items: {question: string; options: string[]}[]) => ({
    id, type: 'function' as const, function: {name: 'ask_user', arguments: JSON.stringify({question, items})}
  });
  let calls=0;
  const model:Complete=async({messages})=>{
    if (++calls===1) return {kind:'tools',message:{role:'assistant',content:null,reasoning_content:'PRIVATE-TRACE',tool_calls:[
      ask('batch', '确认范围', items), ask('follow-up', followUp.question, [followUp])
    ]}};
    if(calls===2){
      assert.match(String(messages.at(-2)?.content),/部署方式：本地.*交付内容：容器/s);
      assert.match(String(messages.at(-1)?.content),/目标平台：Windows/);
      return reply({brief:'已确认',scope:'complex'});
    }
    throw new Error('fixture ends after clarification');
  };
  let service=new Service(db,model);const ws=service.bind(root);assert.deepEqual(service.bind(root),ws);
  const {runId}=service.start({workspaceId:ws.workspaceId,kind:'analysis',input:{text:'部署应用'}});
  await wait(service,runId);
  assert.equal(service.questions(runId).length, 1);
  const [q] = service.questions(runId);
  assert.deepEqual(q.items,items);
  assert.ok(!JSON.stringify(db.all('host')).includes('PRIVATE-TRACE'));
  assert.throws(()=>service.draft(runId,q.id,{index:1,answers:[null,null]}));
  const draft={index:1,answers:[{option:0},{custom:'容器'}]};service.draft(runId,q.id,draft);
  service.cancel(runId);service=new Service(db,model);await service.resume(runId);await wait(service,runId);
  assert.equal(calls,1);assert.deepEqual(service.questions(runId)[0].draft,draft);
  assert.throws(()=>service.answer(runId,q.id,[{option:0}]));assert.throws(()=>service.answer(runId,q.id,[{option:0},{custom:' '} ]));
  service.answer(runId,q.id,draft.answers);
  await wait(service,runId);
  assert.equal(calls, 1);
  const next = service.questions(runId);
  assert.deepEqual(next.map(question => question.items), [[followUp]]);
  service.answer(runId, next[0].id, [{option: 0}]);
  await wait(service,runId);
  assert.equal(calls,3);
  assert.throws(()=>service.answer(runId,q.id,draft.answers));
});

test('需求讨论保留发言顺序和裁决，恢复后经独立审查发布规格', async t => {
  const root = folder(t);
  const output: LogEntry[] = [];
  const db = new Records(join(root, 'state.db'), (_, entry) => output.push(entry));
  try {
    let clarifications = 0, reviews = 0;
    let sawPriorSpeech = false;
    const model: Complete = async ({messages, modelOptions, diagnosticContext, jsonObject}) => {
      const prompt = String(messages[0].content), input = JSON.parse(messages[1].content!);
      const step = analysisStep(diagnosticContext);
      assert.deepEqual(modelOptions, {maxTokens: 32_768, thinking: false, maxInputCharacters: 64_000});
      assert.ok(prompt.startsWith(jsonObject === false ? hostPrompts.textPrefix : hostPrompts.analysisPrefix));
      if (input.text === '再次运行') {
        assert.equal(step, 'clarify');
        const instructions = prompt.slice(hostPrompts.analysisPrefix.length);
        assert.ok(instructions.includes('版本专用提示词'));
        assert.ok(instructions.includes('编辑后的主持工作'));
        throw new Error('fixture reached custom analysis');
      }
      if (step === 'clarify') {
        clarifications++;
        return reply({brief: '清楚'});
      }
      if (step === 'agenda') return reply({
        topics: ['部署'], agents: ['one', 'two'].map(id => ({id, role: id, prompt: id, task: id}))
      });
      if (step === 'select') return reply({speakers: input.actors.map((a: {id: string}) => a.id)});
      if (step === 'speech') {
        if (input.history.at(-1)?.text === '先前发言') sawPriorSpeech = true;
        return prose('先前发言');
      }
      if (step === 'decide') return reply({
        converged: !input.actors[0].id.startsWith('des1_'), summary: '选择 A 或 B', options:['采用 A','采用 B']
      });
      if (step === 'summary') return prose('采用 A');
      if (step === 'draft') return reply({markdown: '# SPEC'});
      assert.equal(step, 'verdict');
      return reply(reviews++ === 0 ? {passed: false, issues: ['补充部署说明']} : {passed: true, issues: []});
    };

    let service = new Service(db, model, () => { throw new Error('Fixture is not a Git worktree'); });
    const {workspaceId} = service.bind(root);
    const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '详细要求'}});
    const waiting = await wait(service, runId);
    assert.equal(waiting.status, 'waiting', waiting.error);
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
    const beforeLog = output.slice();
    assert.ok(beforeLog.some(e => e.kind === 'question' && e.state === 'waiting'));
    assert.deepEqual(beforeLog.filter(e => e.kind === 'node' && e.state === 'done' && e.title === '就议题发言')
      .slice(0, 2).map(e => [e.agentId, e.topic, e.discussionRound]), [['des1_one', '部署', 1], ['des1_two', '部署', 1]]);
    assert.deepEqual(beforeLog.flatMap(e => e.discussion ? [e.discussion] : []),
      before.discussion.map(({order, ...entry}) => entry));

    service = new Service(db, model);
    service.recover();
    await wait(service, runId);
    assert.deepEqual(service.analysisConversation(service.run(runId)), before);
    assert.deepEqual(output, beforeLog);
    const q=service.questions(runId)[0];
    assert.deepEqual(q.items?.[0].options,['采用 A','采用 B']);
    assert.throws(()=>service.answer(runId,q.id,[{option:2}]));
    service.draft(runId,q.id,{index:0,answers:[{option:0}]});
    service.cancel(runId);
    await service.resume(runId); await wait(service,runId);
    assert.deepEqual(service.questions(runId)[0].draft,{index:0,answers:[{option:0}]});
    assert.equal(service.history()[0].runs[0].id,runId);
    assert.ok(output.some(e => e.title === '运行已取消'));
    assert.ok(output.some(e => e.title === '运行继续'));
    service.answer(runId, q.id, [{option:0}]);
    const run = await wait(service, runId);
    assert.equal(run.status, 'completed', run.error);
    assert.equal(clarifications, 2);
    const after = service.analysisConversation(run);
    assert.equal(after.questions[0].answer, '部署：选择 A 或 B：采用 A');
    assert.deepEqual(after.discussion.slice(0, before.discussion.length), before.discussion);
    assert.ok(after.discussion.some(e => e.kind === 'ruling' && e.text === '采用 A'));
    assert.ok(after.discussion.some(e => e.stage === 'review' && e.kind === 'speech' && e.pass === 2));
    const continued = output.slice(beforeLog.length);
    assert.ok(continued.some(e => e.kind === 'question' && e.detail?.includes('采用 A')));
    assert.ok(continued.every(e => e.id > beforeLog.at(-1)!.id));
    assert.ok(!JSON.stringify(output).includes('不应公开的附加字段'));
    assert.equal(new Set(after.discussion.map(e => e.id)).size, after.discussion.length);
    assert.equal(run.handoff, undefined);

    assert.ok(run.specRef);
    assert.deepEqual(service.publishedSpec(runId), {markdown: '# SPEC'});
    assert.equal(readSpec(db, workspaceId, root, run.specRef), '# SPEC');
    const graph = structuredClone(run.graph);
    graph.agents[0].task = '编辑后的主持工作';
    graph.agents[0].prompt = '版本专用提示词';
    const draft = {...graph, sourceRunId: runId, sourceRevision: run.revision};
    assert.throws(() => service.saveVersion(draft), /2–3 位不同顾问/);
    const laterAdvisors = new Set(draft.nodes.filter(node => /^(?:des|rev)2_/.test(node.id)).map(node => node.id));
    draft.nodes = draft.nodes.filter(node => !laterAdvisors.has(node.id));
    draft.agents = draft.agents.filter(agent => !laterAdvisors.has(agent.id));
    draft.edges = draft.edges.filter(edge => !laterAdvisors.has(edge.from) && !laterAdvisors.has(edge.to));
    assert.throws(() => service.saveVersion({...draft, maxRoundsPerTopic: 4}), /无效议题轮限/);
    draft.maxRoundsPerTopic = 2;
    const {graphVersion} = service.saveVersion(draft);
    assert.notEqual(service.run(runId).graph.agents[0].task, graph.agents[0].task);
    assert.throws(() => service.saveVersion({...draft, sourceRevision: -1}), /修订/);
    assert.throws(() => service.saveVersion({...draft, nodes: draft.nodes.filter(n => n.id !== 'publish')}), /关口/);
    const clone = service.start({workspaceId, kind: 'analysis', graphVersion, input: {text: '再次运行'}});
    assert.equal(service.run(clone.runId).graph.agents[0].task, graph.agents[0].task);
    assert.equal((await wait(service, clone.runId)).error, 'fixture reached custom analysis');
    writeFileSync(join(root, '.weave', 'specs', run.specRef.specId, '1.md'), 'changed');
    assert.throws(() => service.publishedSpec(runId), {status: 409});
    assert.throws(() => readSpec(db, workspaceId, root, run.specRef!), {status: 409});
  } finally {
    db.db.close();
  }
});

type AnalysisInput = {
  text?: string;
  brief?: {draft?: string; issues?: string[]};
  draft?: string;
  actors?: {id: string}[];
  topic?: string;
  topicId?: string;
  history?: {text: string}[];
  summaries?: {topic: string; conclusion: string}[];
  decisions?: {topic: string; conclusion: string}[];
  revision?: {draft: string; issues: string[]; userGuidance?: string};
  answers?: {answer: string}[];
};

function analysisFixture(scope: 'simple' | 'complex', blockerCount = 0, ruling = false) {
  const draft = '# 设计规格\n\n单页展示鹈鹕骑自行车，支持离线打开。' + (ruling
    ? '\n\n采用单文件。\n' + Array.from({length: 40}, (_, i) => `- 验收场景 ${i + 1}：断网打开时须保留对应说明。`).join('\n')
    : '');
  const calls: {step: string; input: AnalysisInput; tools: string[]}[] = [];
  let verdicts = 0;
  const model: Complete = async ({messages, modelOptions, tools, diagnosticContext}) => {
    const step = analysisStep(diagnosticContext);
    const input: AnalysisInput = JSON.parse(String(messages[1].content));
    calls.push({step, input, tools: tools.map(tool => tool.function.name)});
    assert.deepEqual(modelOptions, {thinking: false, maxTokens: 32_768, maxInputCharacters: 64_000});
    assert.ok(JSON.stringify(messages).length <= 64_000);
    if (step === 'clarify') return reply({brief: '需求已明确'});
    if (step === 'agenda') {
      const topics = scope === 'complex' && !input.brief?.draft ? ['插画构图', '离线可用'] : ['综合核对'];
      return reply({topics, agents: ['first', 'second'].map(id => ({id, role: id, prompt: '聚焦交付', task: '验证结果'}))});
    }
    if (step === 'select') return reply({speakers: input.actors!.map(a => a.id)});
    if (step === 'speech') {
      const prompt = String(messages[0].content);
      assert.match(prompt, /判断依据.*可观察影响/);
      assert.doesNotMatch(prompt, /最多三句话|用短句表达结论/);
      return prose(input.history?.length ? '同意并补充' : `RAW_SPEECH:${input.topic}`);
    }
    if (step === 'decide') {
      return ruling && !input.brief?.draft && !input.brief?.issues
        ? reply({converged: false, summary: '交付方式影响离线可用', options: ['单文件', '多个文件']})
        : reply({converged: true, summary: `DECISION:${input.topic}`});
    }
    if (step === 'summary') return prose('使用单文件');
    if (step === 'draft') return reply({markdown: draft});
    assert.equal(step, 'verdict');
    const passed = ++verdicts > blockerCount;
    return reply({passed, issues: passed ? [] : ['BLOCKER: 补充离线打开的验收步骤'], suggestions: ['可换配色']});
  };
  return {calls, model, draft};
}

test('默认、自定义分析图都为两场超限议程单独重生成一次', async t => {
  for (const variant of ['default', 'custom'] as const) for (const failReview of [false, true]) {
    await t.test(`${variant}/${failReview ? 'repeat overflow' : 'success'}`, async t => {
      const root = folder(t), db = new Records(':memory:');
      t.after(() => db.db.close());
      const actors = ['one', 'two', 'three'].map(id => ({id, role: id, task: '验证结果', prompt: '给出判断依据和具体建议'}));
      const over = {topics: ['一', '二', '三', '四', '五'], agents: actors};
      const regenerated: string[] = [];
      const service = new Service(db, async request => {
        const input = JSON.parse(String(request.messages[1].content));
        const key = String(request.diagnosticContext?.stepKey);
        assert.equal(request.modelOptions?.maxTokens, 17_123);
        if (request.diagnosticContext?.purpose === 'agenda-regenerate') {
          regenerated.push(key);
          assert.deepEqual(request.tools, []);
          assert.equal(request.finalReplyOnly, true);
          assert.equal(request.noTransportRetry, true);
          assert.deepEqual(input.candidate, over);
          return reply(failReview && key.includes('review_host') ? over : {...over, topics: ['合并后议题']});
        }
        const step = analysisStep(request.diagnosticContext);
        if (step === 'clarify') return reply({brief: '简报'});
        if (step === 'agenda') return reply(over);
        if (step === 'select') {
          assert.equal(input.topic, '合并后议题');
          return reply({speakers: input.actors.map((a: {id: string}) => a.id)});
        }
        if (step === 'decide') return reply({converged: true, summary: '已确认'});
        if (step === 'draft') return reply({markdown: '# 完整规格'});
        if (step === 'verdict') return reply({passed: true, issues: []});
        assert.equal(step, 'speech');
        return prose('公开建议');
      }, undefined, undefined, 17_123);
      const {workspaceId} = service.bind(root);
      const graphVersion = variant === 'custom' ? 'fixture-custom' : undefined;
      if (graphVersion) db.put('version', graphVersion, {ws: workspaceId, kind: 'analysis',
        graph: {...defaults('analysis'), maxRoundsPerTopic: 2}});
      const {runId} = service.start({workspaceId, kind: 'analysis', graphVersion, input: {text: '需求'}});
      assert.equal(service.run(runId).currentAnalysisFlow, graphVersion ? true : undefined);
      const done = await wait(service, runId);
      assert.deepEqual(regenerated, ['1/host/agenda', '1/review_host/agenda']);
      assert.deepEqual(db.get('value', `${runId}/reply/1/host/agenda`), {...over, topics: ['合并后议题']});
      if (failReview) {
        assert.equal(done.status, 'failed');
        assert.equal(done.phase, 'reviewing');
        assert.match(done.error!, /review_host\/agenda.*topics/);
        assert.equal(db.get('value', `${runId}/reply/1/review_host/agenda`), undefined);
      } else assert.equal(done.phase, 'published', done.error);
    });
  }
});

test('新默认简单需求在调用预算内完成两场讨论并发布规格', async t => {
  const root = folder(t), db = new Records(':memory:');
  t.after(() => db.db.close());
  const {model, calls, draft} = analysisFixture('simple');
  const service = new Service(db, model);
  const {workspaceId} = service.bind(root);
  const {runId, graphVersion} = service.start({workspaceId, kind: 'analysis', input: {text: '我需要写一个鹈鹕骑自行车的网页'}});
  const done = await wait(service, runId);
  assert.equal(graphVersion, 'analysis-default-2');
  assert.equal(done.phase, 'published', done.error);
  assert.ok(calls.length <= 13, `预期最多 13 次模型调用，实际 ${calls.length} 次`);
  assert.ok(calls.some(call => call.step === 'clarify'));
  assert.deepEqual(service.analysisConversation(done).questions, []);
  for (const call of calls) assert.deepEqual(call.tools, call.step === 'clarify' ? ['ask_user'] : []);
  assert.equal(readSpec(db, workspaceId, root, done.specRef!), draft);
  const followUps = calls.filter(call => call.step === 'speech' && call.input.history?.length);
  for (const room of ['host', 'review_host']) {
    assert.ok(followUps.some(call => call.input.topicId?.split('/')[1] === room
      && call.input.history?.some(line => line.text === `RAW_SPEECH:${call.input.topic}`)));
  }
  const conversation = service.analysisConversation(done);
  for (const stage of ['design', 'review']) {
    assert.ok(conversation.discussion.some(event => event.stage === stage && event.kind === 'selection'));
  }
  assert.ok(conversation.discussion.some(event => event.kind === 'verdict' && event.text?.includes('可换配色')));
  assert.equal(conversation.draft, undefined);
});

test('需求简报误把 ask_user 参数当作普通 JSON 时向用户澄清并继续', async t => {
  const root = folder(t), db = new Records(':memory:');
  t.after(() => db.db.close());
  const {model, draft} = analysisFixture('simple');
  const question = '这个杭州介绍网页的读者是谁，内容侧重哪一类？';
  const items = [{question, options: ['中文游客向：景点、美食、交通攻略', '中文文化向：历史、诗词、人文风物']}];
  let normalized = false;
  const service = new Service(db, async request => {
    const key = request.diagnosticContext?.stepKey;
    if (key === 'clarify/1') return reply({question, items});
    if (key === 'clarify/1/after-question') {
      normalized = true;
      const input = JSON.parse(String(request.messages[1].content));
      assert.equal(input.clarification.question, question);
      assert.match(String(input.clarification.answer), /中文游客向/);
      return reply({brief: '面向中文游客，介绍杭州景点与交通。'});
    }
    return model(request);
  });
  const {workspaceId} = service.bind(root);
  const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '写一个介绍杭州的 HTML 网页'}});
  const waiting = await wait(service, runId);
  assert.equal(waiting.status, 'waiting', waiting.error);
  const [pending] = service.questions(runId);
  assert.equal(pending.question, question);
  assert.deepEqual(pending.items, items);
  service.answer(runId, pending.id, [{option: 0}]);

  const done = await wait(service, runId);
  assert.equal(done.phase, 'published', done.error);
  assert.equal(normalized, true);
  assert.equal(readSpec(db, workspaceId, root, done.specRef!), draft);
});

test('关键缺口先批量澄清，议题在上限前收敛不再向用户提问', async t => {
  const root = folder(t), db = new Records(':memory:');
  t.after(() => db.db.close());
  const {model} = analysisFixture('simple');
  const items = [{question: '交付形态', options: ['静态演示', '可实际操作']},
    {question: '使用场景', options: ['本地', '网页']}];
  let clarifyCalls = 0;
  const keys: string[] = [];
  const service = new Service(db, async request => {
    const key = String(request.diagnosticContext?.stepKey);
    keys.push(key);
    if (key === 'clarify/1') {
      const prompt = String(request.messages[0].content);
      assert.match(prompt, /交付物.*验收结果.*必须先用 ask_user/);
      assert.match(prompt, /不询问已确认事项/);
      assert.match(prompt, /question 是批次标题，items 是实际题目/);
      assert.doesNotMatch(prompt, /items 只填一个问题/);
      const [tool] = request.tools;
      assert.equal(tool.function.name, 'ask_user');
      const {parameters} = tool.function;
      assert.ok('required' in parameters);
      assert.deepEqual(parameters.required, ['question', 'items']);
      const ask = (id: string, args: unknown) => ({id, type: 'function' as const,
        function: {name: 'ask_user', arguments: JSON.stringify(args)}});
      if (++clarifyCalls === 1) return {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: [
        ask('missing-items', {question: '缺少题目'}),
        ask('invalid-options', {question: '重复选项', items: [{question: '重复', options: ['重复', ' 重复 ']}]}),
        ask('too-many-items', {question: '超限', items: Array.from({length: 25}, () => items[0])}),
        ask('scope', {question: '确认交付范围', items})
      ]}};
      assert.equal(clarifyCalls, 2);
      const toolReplies = request.messages.filter(message => message.role === 'tool');
      assert.deepEqual(toolReplies.map(message => message.tool_call_id), ['missing-items', 'invalid-options', 'too-many-items', 'scope']);
      assert.match(toolReplies.at(-1)!.content, /交付形态：可实际操作.*使用场景：移动端/s);
      return reply({brief: '确认交付可实际操作的移动端应用'});
    }
    if (key === '1/host/0/1/decide') return reply({converged: false, summary: '是否离线', options: ['支持离线', '仅在线']});
    if (key === '1/host/0/2/decide') {
      assert.deepEqual(JSON.parse(String(request.messages[1].content)).openIssue,
        {summary: '是否离线', options: ['支持离线', '仅在线']});
    }
    return model(request);
  });
  const {workspaceId} = service.bind(root);
  const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '做一个应用'}});
  const waiting = await wait(service, runId);
  assert.equal(waiting.status, 'waiting', waiting.error);
  assert.equal(waiting.phase, 'clarifying');
  assert.deepEqual(keys, ['clarify/1']);
  const [batch, extra] = service.questions(runId);
  assert.equal(extra, undefined);
  assert.equal(batch.question, '确认交付范围');
  assert.deepEqual(batch.items, items);
  service.answer(runId, batch.id, [{option: 1}, {custom: '移动端'}]);
  const done = await wait(service, runId);
  assert.equal(done.phase, 'published', done.error);
  assert.equal(clarifyCalls, 2);
  assert.ok(keys.includes('1/host/0/2/decide'));
  assert.deepEqual(service.questions(runId), []);
  assert.deepEqual(service.analysisConversation(done).questions.map(q => q.id), [batch.id]);
});

test('复杂需求保留议题结论，完整发言留在会话中', async t => {
  const root = folder(t), db = new Records(':memory:');
  t.after(() => db.db.close());
  const {model, calls} = analysisFixture('complex');
  const service = new Service(db, model);
  const {workspaceId} = service.bind(root);
  const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '需要插画，同时支持离线打开'}});
  const done = await wait(service, runId);
  assert.equal(done.phase, 'published', done.error);
  const secondTopicCalls = calls.filter(call => call.input.topic === '离线可用');
  assert.ok(secondTopicCalls.some(call => call.step === 'speech'));
  assert.ok(secondTopicCalls.every(call => call.input.summaries?.[0].conclusion === 'DECISION:插画构图'));
  assert.ok(secondTopicCalls.every(call => !JSON.stringify(call.input).includes('RAW_SPEECH:插画构图')));
  const downstream = calls.filter(call => call.input.draft || call.input.brief?.draft && !call.input.topic || call.step === 'draft');
  assert.ok(downstream.some(call => call.step === 'draft') && downstream.some(call => call.step === 'verdict'));
  assert.ok(downstream.every(call => !JSON.stringify(call.input).includes('RAW_SPEECH:')));
  assert.ok(service.analysisConversation(done).discussion.some(event => event.text === 'RAW_SPEECH:插画构图'));
});

test('默认群聊的真实分歧在三轮后进入用户裁决', async t => {
  const root = folder(t), db = new Records(':memory:');
  t.after(() => db.db.close());
  const {model, calls, draft} = analysisFixture('simple', 0, true);
  const candidates = new Map<string, {result: Completion; path: string}>();
  const repaired = new Set<string>();
  const service = new Service(db, async request => {
    const key = String(request.diagnosticContext?.stepKey);
    const step = key.split('/').at(-1)!;
    if (request.diagnosticContext?.purpose === 'reply-field-repair') {
      const expected = candidates.get(key)!;
      assert.equal(request.modelOptions?.maxTokens, 32_768);
      assert.deepEqual(request.tools, []);
      assert.ok(!repaired.has(key));
      repaired.add(key);
      const context = JSON.parse(String(request.messages[1].content));
      assert.equal(context.error.path, expected.path);
      if (step === 'summary') assert.match(context.input.decision, /单文件/);
      return expected.result;
    }
    if (step === 'decide') assert.match(String(request.messages[0].content), /主持人推荐.*不得写成共识/);
    const result = await model(request);
    assert.equal(result.kind, 'reply');
    if (request.jsonObject === false) return result;
    const value = JSON.parse(result.message.content!);
    let path: string;
    if (key.startsWith('clarify/')) {path = 'brief'; delete value.brief;}
    else if (step === 'agenda') {path = 'agents[0].task'; delete value.agents[0].task;}
    else if (step === 'select') {path = 'speakers[0]'; value.speakers[0] = '';}
    else if (step === 'decide') {path = 'converged'; value.converged = 'false';}
    else if (step === 'summary') {path = 'summary'; value.summary = [];}
    else if (key.startsWith('draft/')) {path = 'markdown'; value.markdown = ' ';}
    else if (key.startsWith('verdict/')) {path = 'passed'; value.passed = 'yes';}
    else {path = 'text'; delete value.text;}
    candidates.set(key, {result, path});
    return reply(value);
  });
  const {workspaceId} = service.bind(root);
  const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '设计离线插画网页'}});
  assert.equal((await wait(service, runId)).status, 'waiting');
  const [question] = service.questions(runId);
  assert.deepEqual(question.items?.[0].options, ['单文件', '多个文件']);
  service.answer(runId, question.id, [{option: 0}]);
  const done = await wait(service, runId);
  assert.equal(done.phase, 'published', done.error);
  assert.equal(repaired.size, candidates.size);
  assert.ok(!repaired.has('1/host/0/3/summary'));
  const drafting = calls.find(call => call.step === 'draft')!;
  assert.match(JSON.stringify(drafting.input.answers), /单文件/);
  assert.equal(readSpec(db, workspaceId, root, done.specRef!), draft);
  assert.ok(service.analysisConversation(done).discussion.some(event => event.kind === 'ruling'));
});

test('一次定向修订后仍有阻塞时保留草案，重启后只按用户选择继续', async t => {
  const root = folder(t), db = new Records(':memory:');
  t.after(() => db.db.close());
  const guidance = '合并为一个可离线打开的 HTML 文件';
  for (const response of [{option: 0}, {option: 1}, {custom: guidance}]) {
    const continues = response.option !== 1;
    const {model, calls, draft} = analysisFixture('simple', 2);
    let service = new Service(db, model);
    const {workspaceId} = service.bind(root);
    const {runId} = service.start({workspaceId, kind: 'analysis', input: {text: '提供可离线打开的网页'}});
    const waiting = await wait(service, runId);
    assert.equal(waiting.status, 'waiting', waiting.error);
    assert.equal(waiting.round, 2);
    assert.equal(waiting.specRef, undefined);
    assert.equal(waiting.handoff, undefined);
    assert.equal(calls.length, 26);
    assert.equal(service.analysisConversation(waiting).draft, draft);
    const revisions = calls.filter(call => call.input.revision);
    assert.ok(revisions.every(call => call.input.revision?.draft === draft && call.input.revision.issues[0].startsWith('BLOCKER:')));
    assert.ok(revisions.every(call => !JSON.stringify(call.input).includes('RAW_SPEECH:')));
    const [question] = service.questions(runId);
    assert.equal(question.purpose, 'analysis-revision');
    assert.throws(() => service.answer(runId, question.id, [{custom: ' '}]));
    service = new Service(db, model);
    service.recover();
    assert.equal((await wait(service, runId)).status, 'waiting');
    assert.equal(calls.length, 26);
    assert.equal(service.questions(runId)[0].id, question.id);
    service.answer(runId, question.id, [response]);
    const done = await wait(service, runId);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(calls.length, continues ? 39 : 26);
    assert.equal(Boolean(done.specRef), continues);
    assert.equal(service.analysisConversation(done).draft, continues ? undefined : draft);
    if (response.custom) {
      assert.ok(calls.some(call => call.input.revision?.userGuidance === guidance));
    }
    assert.ok(calls.every(call => !JSON.stringify(call.input.answers ?? []).includes('再修订一轮')));
  }
});

test('新默认输入超预算时在请求模型前停止，并保留完整原始需求', async t => {
  const root = folder(t), db = new Records(':memory:');
  t.after(() => db.db.close());
  let modelCalls = 0;
  const service = new Service(db, async () => {
    modelCalls++;
    return assert.fail('超预算不能发往模型');
  });
  const {workspaceId} = service.bind(root);
  const text = '需求'.repeat(32_000);
  const {runId} = service.start({workspaceId, kind: 'analysis', input: {text}});
  const failed = await wait(service, runId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /预算/);
  assert.equal(modelCalls, 0);
  assert.equal(service.analysisConversation(failed).request, text);
});

test('Windows Shell 超时或取消时，后台进程占用管道也能结束调用', {
  skip: process.platform !== 'win32', timeout: 5000
}, async t => {
  const waitForShellExit = () => new Promise<void>(resolve => setTimeout(resolve, 350));
  const command = 'start /b "" cmd /c "ping -n 7 127.0.0.1 >nul 2>&1" & echo captured';
  for (const timedOut of [true, false]) {
    const shellExited = waitForShellExit();
    const control = new AbortController();
    if (timedOut) t.mock.timers.enable({apis: ['setTimeout']});
    try {
      let finished = false;
      const result = nativeShell(command, process.cwd(), control.signal).then(value => {
        finished = true;
        return value;
      });
      await shellExited;
      assert.equal(finished, false, '后台进程应仍持有输出管道');
      if (timedOut) t.mock.timers.tick(120_000);
      else control.abort();
      assert.deepEqual(await result, {code: null, output: 'captured\r\n', truncated: false});
    } finally {
      if (timedOut) t.mock.timers.reset();
    }
  }
});

test('执行日志关联节点任务、Shell 审批与工具结果', async t => {
  const root = realpathSync.native(folder(t));
  const output: {runId: string; entry: LogEntry; details?: RunLogDetails}[] = [];
  const terminal: Buffer[] = [];
  const diagnostics = new DiagnosticLog(join(folder(t), 'weave.sqlite'), [], bytes => terminal.push(bytes));
  const db = new Records(':memory:', (runId, entry, details) => {
    output.push({runId, entry, details});
    diagnostics.runEvent(runId, entry, details);
  });
  const command = 'echo weave-log && echo weave-error 1>&2';
  t.after(() => db.db.close());
  git(root, ['init', '-q']);
  git(root, ['commit', '--allow-empty', '-m', 'Baseline']);
  const service = new Service(db, async ({messages, diagnosticContext}) => {
    const step = String(diagnosticContext?.stepKey).split('/').at(-1);
    if (step === 'plan') return reply({checks: ['验证目标'], tasks: [
      {id: 'verify', role: '测试执行者', prompt: '仅供模型的指令', task: '验证项目', deps: []}
    ]});
    assert.equal(step, 'r1_verify');
    if (messages.at(-1)?.role === 'tool') throw new Error('测试中的节点失败');
    return {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: ['allowed', 'denied'].map(id => ({
      id, type: 'function', function: {name: 'shell', arguments: JSON.stringify({command, reason: id})}
    }))}};
  }, undefined, diagnostics);
  const {workspaceId} = service.bind(root);
  const {specRef} = service.importSpec(workspaceId, '# 测试规格');
  const {runId} = service.start({workspaceId, kind: 'execution', input: {specRef}});
  const waiting = await wait(service, runId);
  assert.equal(waiting.status, 'waiting', waiting.error);
  const questions = service.questions(runId);
  assert.equal(questions.length, 2);
  t.after(() => rmSync(questions[0].cwd!, {recursive: true, force: true}));
  const first = output.map(({entry}) => entry);
  assert.equal(first.filter(e => e.kind === 'tool' && e.state === 'started').length, 2);
  assert.ok(first.some(e => e.kind === 'node' && e.task === '验证项目' && e.state === 'started'));
  assert.ok(first.some(e => e.kind === 'approval' && e.command === command && e.reason === 'allowed' && e.state === 'waiting'));
  assert.ok(!JSON.stringify(first).includes('仅供模型的指令'));
  assert.ok(output.every(({details}) => !details?.shell));
  for (const q of questions) service.answer(runId, q.id, {allow: q.callId === 'allowed'});
  assert.equal((await wait(service, runId)).status, 'failed');
  assert.ok(output.every(log => log.runId === runId));
  const second = output.slice(first.length).map(({entry}) => entry);
  assert.ok(second.some(e => e.kind === 'approval' && e.callId === 'allowed' && e.state === 'approved'));
  assert.ok(second.some(e => e.kind === 'approval' && e.callId === 'denied' && e.state === 'denied'));
  assert.ok(second.some(e => e.kind === 'tool' && e.callId === 'allowed' && e.state === 'done' && e.exitCode === 0));
  assert.ok(second.some(e => e.kind === 'tool' && e.callId === 'denied' && e.state === 'failed'));
  assert.ok(second.some(e => e.kind === 'node' && e.state === 'failed' && e.detail === '测试中的节点失败'));
  const shellResults = output.filter(({details}) => details?.shell);
  assert.deepEqual(shellResults.map(({entry}) => entry.callId), ['allowed']);
  assert.equal(shellResults[0].details?.shell?.stdout.trim(), 'weave-log');
  assert.equal(shellResults[0].details?.shell?.stderr.trim(), 'weave-error');
  const log = Buffer.concat(terminal).toString('utf8');
  assert.match(log, /\[DEBUG\][^\n]*callId=allowed\b/);
  assert.match(log, /\[WARN\][^\n]*callId=denied\b/);
  assert.match(log, /weave-log/);
  assert.match(log, /weave-error/);
  assert.match(log, /\[ERROR\]/);
  assert.match(log, /测试中的节点失败/);
  assert.equal(readdirSync(diagnostics.root).map(file => readFileSync(join(diagnostics.root, file), 'utf8')).join(''), log);
});

test('只读任务只在已有检查证据时补齐无变更说明，且不重跑工具', async t => {
  for (const scenario of ['repaired', 'invalid', 'no evidence', 'tools', 'transport', 'truncated', 'cancelled'] as const) {
    await t.test(scenario, async t => {
      const check = '核对工作区';
      const summary = '已静态核对，未修改文件';
      const reason = 'echo verify 已成功运行，任务只需核对。';
      let repairCalls = 0;
      const commitResults: unknown[] = [];
      const {db, runGit, service, execution} = gitFixture(t, async request => {
        const {messages, diagnosticContext} = request;
        if (diagnosticContext?.purpose === 'reply-field-repair') {
          repairCalls++;
          assert.deepEqual(request.tools, []);
          assert.equal(request.finalReplyOnly, true);
          assert.equal(request.noTransportRetry, true);
          assert.equal(request.modelOptions?.maxTokens, 32_768);
          const input = JSON.parse(messages[1].content!);
          assert.equal(input.error.path, 'noChangeReason');
          assert.equal(input.candidate.summary, summary);
          assert.deepEqual(input.candidate.checks, [check]);
          assert.ok(Object.values<{ok: boolean; command: string}>(input.evidence).some(value => value.ok && value.command === 'echo verify'));
          if (scenario === 'tools') return {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: [
            {id: 'must-not-run', type: 'function', function: {name: 'shell', arguments: '{"command":"echo ignored","reason":"不应执行"}'}}
          ]}};
          if (scenario === 'transport' || scenario === 'truncated') throw new CompletionError(scenario, '模型修复失败');
          if (scenario === 'cancelled') service.cancel(String(diagnosticContext.runId));
          return reply({...input.candidate, noChangeReason: scenario === 'invalid' ? ' ' : reason});
        }
        const step = String(diagnosticContext?.stepKey).split('/').at(-1);
        if (step === 'plan') return reply({checks: [check], tasks: [{id: 'verify', role: '核查者', prompt: '核对', task: check, deps: []}]});
        if (step === 'summary') return reply({summary});
        if (step === 'inspection') {
          const input = JSON.parse(messages[1].content!);
          return reply({items: input.checks.map((check: string) => ({check, passed: true, evidence: summary})),
            issues: [], noTestsReason: '空仓库无适用测试'});
        }
        assert.equal(step, 'r1_verify');
        if (scenario === 'no evidence' || messages.at(-1)?.role === 'tool') return reply({summary, checks: [check]});
        return {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: [
          {id: 'verify', type: 'function', function: {name: 'shell', arguments: JSON.stringify({command: 'echo verify', reason: check})}}
        ]}};
      }, (_, entry, details) => {
        if (entry.step === 'exec/1/r1_verify/commit' && details?.result !== undefined) commitResults.push(details.result);
      });
      runGit('init', '-q');
      runGit('commit', '--allow-empty', '-m', 'Baseline');
      const runId = execution();
      const first = await wait(service, runId);
      if (scenario !== 'no evidence') {
        assert.equal(first.status, 'waiting', first.error);
        const [question] = service.questions(runId);
        assert.equal(question.command, 'echo verify');
        service.answer(runId, question.id, {allow: true});
      }
      const run = await wait(service, runId);
      const dirs = db.prefix<string>('value', runId + '/').filter(value => typeof value === 'string' && /[\\/]weave-task-[^\\/]+$/.test(value));
      t.after(() => { for (const dir of new Set(dirs)) rmSync(dir, {recursive: true, force: true}); });
      assert.equal(run.status, scenario === 'repaired' ? 'completed' : scenario === 'cancelled' ? 'cancelled' : 'failed', run.error);
      assert.equal(repairCalls, scenario === 'no evidence' ? 0 : 1);
      const key = `${runId}/exec/1/r1_verify`;
      assert.equal(db.get('value', `${key}/commit`), scenario === 'repaired' ? db.get('value', `${key}/base`) : undefined);
      assert.deepEqual(commitResults, scenario === 'repaired' ? [{commit: db.get('value', `${key}/base`), summary, checks: [check]}] : []);
      assert.equal(db.get<{noChangeReason: string}>('value', `${runId}/reply/exec/1/r1_verify`)?.noChangeReason,
        scenario === 'repaired' ? reason : undefined);
      assert.equal(Object.keys(db.get('value', `${key}/evidence`) ?? {}).length, scenario === 'no evidence' ? 0 : 1);
      assert.ok(!service.questions(runId).some(question => question.callId === 'must-not-run'));
      if (scenario === 'no evidence') assert.match(run.error!, /没有变更或可验证/);
      if (scenario === 'invalid') assert.match(run.error!, /noChangeReason/);
    });
  }
});

for (const shutdown of [false, true]) test(shutdown
  ? '执行重启后须明确续跑丢失结果的模型请求，并兼容旧版中断检查点'
  : '执行在旧 HTTP 524 和审查 HTTP 400 后从检查点继续，保留工具结果与合入提交', {timeout: 10_000}, async t => {
  const root = realpathSync.native(folder(t));
  const logs: LogEntry[] = [];
  const commitResults: unknown[] = [];
  const dbPath = shutdown ? join(folder(t), 'run.sqlite') : ':memory:';
  const open = () => new Records(dbPath, (_, entry, details) => {
    logs.push(entry);
    if (entry.step === 'exec/1/r1_page/commit' && details?.result) commitResults.push(details.result);
  });
  let db = open();
  git(root, ['init', '-q']);
  git(root, ['commit', '--allow-empty', '-m', 'Baseline']);
  let planning = 0, requestsAfterTool = 0, inspections = 0;
  let markLaunched!: () => void;
  const launched = new Promise<void>(resolve => { markLaunched = resolve; });
  const model: Complete = async ({messages, diagnosticContext}) => {
    const step = String(diagnosticContext?.stepKey).split('/').at(-1);
    if (step === 'plan') {
      planning++;
      return reply({checks: ['页面存在'], tasks: [
        {id: 'page', role: '执行者', prompt: '执行', task: '写入页面', deps: []}
      ]});
    }
    if (step === 'summary') return prose('页面已合入');
    if (step === 'inspection') {
      if (++inspections === 1) throw new CompletionError('transport', 'DeepSeek HTTP 400：Invalid request', undefined, 400);
      const {checks} = JSON.parse(String(messages[1].content));
      return reply({items: checks.map((check: string) => ({check, passed: true, evidence: '已核对文件'})), issues: [], noTestsReason: '静态页面'});
    }
    assert.equal(step, 'r1_page');
    if (messages.at(-1)?.role !== 'tool') return {kind: 'tools', message: {
      role: 'assistant', content: null, tool_calls: [
        {id: 'write', type: 'function', function: {name: 'write_file', arguments: JSON.stringify({path: 'hello.html', content: 'hello world'})}},
        {id: 'check', type: 'function', function: {name: 'shell', arguments: JSON.stringify({command: 'echo verify', reason: '检查现场'})}}
      ]
    }};
    assert.match(String(messages.at(-1)?.content), /verify/);
    if (++requestsAfterTool === 1) {
      if (shutdown) {
        markLaunched();
        return new Promise<Completion>(() => {});
      }
      throw new CompletionError('transport', 'DeepSeek HTTP 524');
    }
    return reply({summary: '页面已写入', checks: ['文件存在']});
  };
  let service = new Service(db, model);
  const {workspaceId} = service.bind(root);
  const {specRef} = service.importSpec(workspaceId, '# 页面');
  const {runId} = service.start({workspaceId, kind: 'execution', input: {specRef}});
  t.after(() => {
    const dirs = db.prefix<string>('value', runId + '/').filter(value => typeof value === 'string' && /[\\/]weave-task-[^\\/]+$/.test(value));
    db.db.close();
    for (const dir of new Set(dirs)) rmSync(dir, {recursive: true, force: true});
  });
  assert.equal((await wait(service, runId)).status, 'waiting');
  const [approval] = service.questions(runId);
  service.answer(runId, approval.id, {allow: true});
  if (shutdown) {
    await launched;
    const key = `${runId}/exec/1/r1_page`;
    const before = db.get<RunSnapshot>('host', key)!;
    assert.equal(before.tasks[0].state, 'model');
    assert.equal(before.toolResults.length, 2);
    db.db.close();
    db = open();
    service = new Service(db, model);
    service.recover();
    const interrupted = await wait(service, runId);
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.round, 1);
    assert.equal(requestsAfterTool, 1);
    assert.equal(service.runView(runId).canResume, true);
    assert.equal(service.runView(runId).resumeRequiresConfirmation, true);
    const {interruptionReason, ...legacy} = db.get<RunSnapshot>('host', key)!;
    assert.equal(interruptionReason, 'model-result-missing');
    assert.equal(legacy.error, '未找到已持久化的模型结果。不自动重发；重新请求可能重复计费。');
    assert.deepEqual(legacy.toolResults, before.toolResults);
    db.put('host', key, legacy);
    service = new Service(db, model);
    service.recover();
    assert.equal(service.runView(runId).resumeRequiresConfirmation, true);
    assert.equal(requestsAfterTool, 1);
    const resumed = await Promise.allSettled([service.resume(runId), service.resume(runId)]);
    assert.equal(resumed[0].status, 'fulfilled');
    assert.equal(resumed[1].status, 'rejected');
    if (resumed[1].status === 'rejected') assert.equal(resumed[1].reason.status, 409);
  } else {
    const failed = await wait(service, runId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'DeepSeek HTTP 524');
    assert.equal(service.canResumeExecution(failed), true);
    assert.equal(service.runView(runId).resumeRequiresConfirmation, undefined);
    assert.equal(failed.mergedCommit, undefined);
    service = new Service(db, model);
    await service.resume(runId);
  }
  const failedReview = await wait(service, runId);
  assert.equal(failedReview.phase, 'merged_pending_review');
  assert.ok(failedReview.mergedCommit);
  assert.equal(failedReview.error, 'DeepSeek HTTP 400：Invalid request');
  assert.equal(service.canResumeExecution(failedReview), true);
  service = new Service(db, model);
  await service.resume(runId);
  const done = await wait(service, runId);
  const trees = db.prefix<RunSnapshot>('host', runId + '/');
  assert.ok(trees.some(snapshot => snapshot.toolResults.length === 2));
  assert.equal(done.phase, 'delivered', done.error);
  assert.equal(done.error, undefined);
  assert.equal(planning, 1);
  assert.equal(requestsAfterTool, 2);
  assert.equal(inspections, 2);
  assert.equal(done.mergedCommit, failedReview.mergedCommit);
  assert.equal(readFileSync(join(root, 'hello.html'), 'utf8'), 'hello world');
  assert.equal(logs.filter(entry => entry.kind === 'tool' && entry.tool === 'shell' && entry.state === 'done').length, 1);
  assert.equal(service.canResumeExecution(done), false);
  assert.deepEqual(commitResults, [{commit: db.get('value', `${runId}/exec/1/r1_page/commit`), summary: '页面已写入', checks: ['文件存在']}]);
});

test('历史返工任务从 prompt 补齐职责并续跑，非阻塞建议不触发下一轮', async t => {
  const root = realpathSync.native(folder(t)), db = new Records(':memory:');
  git(root, ['init', '-q']);
  git(root, ['commit', '--allow-empty', '-m', 'Baseline']);
  let plans = 0, inspections = 0, writes = 0;
  const model: Complete = async ({messages, diagnosticContext}) => {
    const step = String(diagnosticContext?.stepKey).split('/').at(-1);
    const input = JSON.parse(messages[1].content!);
    if (step === 'plan') {
      plans++;
      if (input.round === 2) assert.deepEqual(input.feedback.issues, ['正文还有额外字符']);
      return input.round === 1
        ? reply({checks: ['内容正确'], tasks: [{id: 'page', role: '执行者', prompt: '执行', task: '写入页面', deps: []}]})
        : reply({checks: ['内容正确'], tasks: [{id: 'fix', role: '执行者', prompt: '', deps: []}]});
    }
    if (step === 'summary') return prose('页面已合入');
    if (step === 'inspection') {
      inspections++;
      assert.match(input.diff, /new file mode/);
      return reply({
        items: input.checks.map((check: string) => ({check, passed: true, evidence: '已核对页面'})),
        issues: input.round === 1 ? ['正文还有额外字符'] : [],
        suggestions: ['可以补充渲染截图'],
        noTestsReason: '静态页面'
      });
    }
    assert.equal(step, input.round === 2 ? 'r2_fix' : 'r1_page');
    if (input.round === 2) assert.equal(input.task, '修复正文');
    if (messages.at(-1)?.role !== 'tool') {
      writes++;
      return {kind: 'tools', message: {role: 'assistant', content: null, tool_calls: [
        {id: 'write', type: 'function', function: {name: 'write_file',
          arguments: JSON.stringify({path: 'hello.html', content: input.round === 1 ? 'hello world!' : 'hello world'})}}
      ]}};
    }
    return reply({summary: '页面已写入', checks: ['文件存在']});
  };
  let service = new Service(db, model);
  const {workspaceId} = service.bind(root);
  const {specRef} = service.importSpec(workspaceId, '# 页面');
  const {runId} = service.start({workspaceId, kind: 'execution', input: {specRef}});
  t.after(() => {
    const dirs = db.prefix<string>('value', runId + '/').filter(value => typeof value === 'string' && /[\\/]weave-task-[^\\/]+$/.test(value));
    db.db.close();
    for (const dir of new Set(dirs)) rmSync(dir, {recursive: true, force: true});
  });
  const stopped = await wait(service, runId);
  assert.match(stopped.error!, /exec\/2\/plan.*tasks\[0\]\.prompt/);
  assert.equal(stopped.phase, 'repairing');
  assert.equal(service.canResumeExecution(stopped), false);
  assert.equal(readFileSync(join(root, 'hello.html'), 'utf8'), 'hello world!');

  // Historical checkpoint: the planner saved the full task in prompt, without task.
  db.put('value', runId + '/reply/exec/2/plan', {
    checks: ['内容正确'], tasks: [{id: 'fix', role: '执行者', prompt: '修复正文', deps: []}]
  });
  db.put('run', runId, {...stopped, error: '需要非空文本'});
  service = new Service(db, model);
  assert.equal(service.canResumeExecution(service.run(runId)), true);
  await service.resume(runId);
  const done = await wait(service, runId);
  assert.equal(done.phase, 'delivered', done.error);
  assert.equal(done.round, 2);
  assert.deepEqual(done.review && (done.review as {suggestions: string[]}).suggestions, ['可以补充渲染截图']);
  assert.equal(plans, 3);
  assert.equal(inspections, 2);
  assert.equal(writes, 2);
  assert.equal(readFileSync(join(root, 'hello.html'), 'utf8'), 'hello world');
});

test('执行各阶段保留完整规格、任务依赖、验收来源及审查证据，并在工具往返和修复中传递预算', {timeout: 10_000}, async t => {
  const root = realpathSync.native(folder(t));
  const dbRoot = mkdtempSync(join(tmpdir(), 'weave-test-db-')), dbPath = join(dbRoot, 'run.sqlite');
  const diagnostics: {entry: LogEntry; result: unknown}[] = [];
  const db = new Records(dbPath, (_, entry, details) => {
    if (entry.kind === 'effect' && details?.result !== undefined) diagnostics.push({entry, result: details.result});
  });
  git(root, ['init', '-q', '-b', 'main']);
  writeFileSync(join(root, 'page.txt'), '原始内容\n');
  git(root, ['add', 'page.txt']);
  git(root, ['commit', '-m', 'Baseline']);
  const checks = Array.from({length: 40}, (_, i) => `离线验收场景 ${i + 1}：逐项保留页面说明`);
  const spec = '# 页面规格\n\n' + checks.map(check => `- ${check}`).join('\n') + '\n';
  const task = (id: string, deps: string[] = []) => ({id, deps, role: '执行者',
    prompt: `负责 ${id} 的交付，遵循已确认的页面顺序。${deps.length ? `读取 ${deps.join('、')} 的交付结果再修改。` : '不依赖其他任务。'}回报已核查的场景和实际结果。`,
    task: `完成 ${id} 对应的页面内容，保留原有说明，不更改验收范围。核对改动段落是否完整并能离线读取。`});
  const calls: string[] = [];
  const independent = new Set<string>();
  let releaseIndependent!: () => void;
  const bothStarted = new Promise<void>(resolve => { releaseIndependent = resolve; });
  const evidence = (check: string) => `核对 page.txt 和 details.txt：${check}`;
  const write = (path: string, content: string): Completion => ({kind: 'tools', message: {role: 'assistant', content: null,
    tool_calls: [{id: 'write', type: 'function', function: {name: 'write_file', arguments: JSON.stringify({path, content})}}]}});
  const doneWriting = (key: string) => reply({summary: `完成 ${key}`, checks: [`验收 ${key}`, `复核 ${key}`], privateField: "不得公开"});
  const normal: Complete = async ({messages, modelOptions, diagnosticContext}) => {
    const key = diagnosticContext?.stepKey;
    assert.ok(typeof key === 'string');
    const step = key.split('/').at(-1)!;
    const fromTool = messages.at(-1)?.role === 'tool';
    calls.push(key + (fromTool ? ':tool' : ''));
    assert.deepEqual(modelOptions, {maxTokens: 32_768});
    const input = JSON.parse(String(messages[1].content));
    assert.equal(input.spec, spec);
    if (step === 'plan') {
      const system = String(messages[0].content);
      assertExecutionPlanning(system);
      if (input.round === 1) return reply({checks, tasks: [task('left'), task('right'), task('details', ['left'])]});
      assert.match(system, /只分派解决审查阻塞项所需的工作.*不重做无关交付/);
      assert.deepEqual(input.feedback.issues, ['正文缺少结尾', '未通过或未验证：' + checks[0]]);
      assert.deepEqual(input.required.slice(0, checks.length), checks);
      return reply({checks: [checks[0]], tasks: [task('repair')]});
    }
    if (step === 'resolve') {
      assert.deepEqual(input.conflicts, ['page.txt']);
      return fromTool ? reply({resolved: true, reason: '已合并两项内容'}) : write('page.txt', '左右正文\n');
    }
    if (step === 'summary') {
      assert.deepEqual(input.checks.slice(0, checks.length), checks);
      assert.equal(input.entries.length, input.round === 1 ? 3 : 1);
      for (const entry of input.entries) for (const check of entry.checks) assert.ok(input.checks.includes(`${entry.id}: ${check}`));
      return prose(['已合入。', ...input.checks].join('\n'));
    }
    if (step === 'inspection') {
      assert.deepEqual(input.checks.slice(0, checks.length), checks);
      for (const check of input.checks) assert.ok(input.summary.includes(check));
      return reply({items: input.checks.map((check: string) => ({check, passed: input.round !== 1 || check !== checks[0], evidence: evidence(check), privateField: '私有验收字段'})),
        issues: input.round === 1 ? ['正文缺少结尾'] : [], suggestions: ['可改进格式'], noTestsReason: '静态文本，无测试命令；已核对两个文件差异。', privateField: '私有审查字段'});
    }
    assert.ok(['r1_left', 'r1_right', 'r1_details', 'r2_repair'].includes(step), `Unexpected execution step: ${key}`);
    const id = step.replace(/^r\d+_/, '');
    const details = id === 'details';
    const expectedTask = task(id, details ? ['left'] : []);
    assert.equal(input.task, expectedTask.task);
    const system = String(messages[0].content);
    assert.ok(system.includes(`${expectedTask.prompt}\n职责：${expectedTask.task}`));
    assert.match(system, /用短句表达结论/);
    assert.deepEqual(input.dependencies.map((dep: {summary: string}) => dep.summary), details ? ['完成 exec/1/r1_left'] : []);
    if (fromTool) return doneWriting(key);
    if (id === 'left' || id === 'right') {
      independent.add(id);
      if (independent.size === 2) releaseIndependent();
      await bothStarted;
    }
    if (details) {
      const content = Array.from({length: 300}, (_, i) => `说明 ${i + 1}：完整验收内容，不从写文件工具参数中截断。`).join('\n');
      return write('details.txt', content);
    }
    return write('page.txt', input.round === 2 ? '左右正文，带结尾\n' : `${step}\n`);
  };
  const expectedRepair = new Map<string, {result: Completion; path: string}>();
  const repaired = new Set<string>();
  const service = new Service(db, async request => {
    const key = String(request.diagnosticContext?.stepKey);
    if (request.diagnosticContext?.purpose === 'reply-field-repair') {
      const expected = expectedRepair.get(key)!;
      const context = JSON.parse(String(request.messages[1].content));
      assert.equal(context.input.spec, spec);
      assert.equal(context.error.path, expected.path);
      assert.equal(request.modelOptions?.maxTokens, 32_768);
      assert.equal(request.finalReplyOnly, true);
      assert.deepEqual(request.tools, []);
      assert.ok(!repaired.has(key));
      repaired.add(key);
      if (/\/(?:resolve|r1_left)$/.test(key)) assert.ok(context.facts.some((entry: {tool: string}) => entry.tool === 'write_file'));
      return expected.result;
    }
    const result = await normal(request);
    if (result.kind !== 'reply' || request.jsonObject === false || !key.startsWith('exec/1/')) return result;
    const value = JSON.parse(result.message.content);
    let path: string;
    if (key.endsWith('/plan')) { path = 'tasks[0].deps'; delete value.tasks[0].deps; }
    else if (key.endsWith('/resolve')) { path = 'resolved'; value.resolved = 'true'; }
    else if (key.endsWith('/summary') || key.endsWith('/r1_left')) { path = 'summary'; value.summary = ' '; }
    else if (key.endsWith('/inspection')) { path = 'items[0].evidence'; delete value.items[0].evidence; }
    else return result;
    expectedRepair.set(key, {result, path});
    return reply(value);
  });
  const {workspaceId} = service.bind(root);
  const {specRef} = service.importSpec(workspaceId, spec);
  const {runId} = service.start({workspaceId, kind: 'execution', input: {specRef}});
  t.after(() => {
    const dirs = db.prefix<string>('value', runId + '/').filter(value => typeof value === 'string' && /[\\/]weave-task-[^\\/]+$/.test(value));
    db.db.close();
    rmSync(dbRoot, {recursive: true, force: true});
    for (const dir of new Set(dirs)) rmSync(dir, {recursive: true, force: true});
  });
  const confirmed = new Map<string, string>();
  const mergedRounds = new Set<number>();
  const pendingReviews = new Set<number>();
  const put = db.put.bind(db);
  t.mock.method(db, 'put', (bucket: string, id: string, value: unknown) => {
    const merge = bucket === 'value' && /^exec\/(\d+)\/merged$/.exec(id.slice(runId.length + 1));
    if (merge) {
      const round = Number(merge[1]);
      const {summary} = db.get<{summary: string}>('value', `${runId}/reply/exec/${round}/summary`)!;
      const before = service.graphView(runId);
      assert.equal(before.mergeResults?.[round], undefined);
      put(bucket, id, value);
      const after = service.graphView(runId);
      assert.equal(after.revision, before.revision);
      assert.deepEqual(after.mergeResults?.[round], {commit: value, summary});
      mergedRounds.add(round);
      return;
    }
    const inspection = bucket === 'value' && /^reply\/exec\/(\d+)\/inspection$/.exec(id.slice(runId.length + 1));
    if (inspection) {
      put(bucket, id, value);
      const round = Number(inspection[1]);
      assert.ok(service.graphView(runId).mergeResults?.[round]);
      assert.equal(service.graphView(runId).reviewResults?.[round], undefined);
      pendingReviews.add(round);
      return;
    }
    const match = bucket === 'value' && /^exec\/(\d+)\/(r\d+_\w+)\/commit$/.exec(id.slice(runId.length + 1));
    if (!match) return put(bucket, id, value);
    const [, round, taskId] = match;
    const key = `exec/${round}/${taskId}`;
    assert.ok(db.get('value', `${runId}/reply/${key}`));
    assert.ok(!diagnostics.some(log => log.entry.step === `${key}/commit`));
    const before = service.graphView(runId);
    assert.equal(before.nodes.find(node => node.id === taskId)?.state, 'done');
    assert.equal(before.taskResults?.[Number(round)]?.[taskId], undefined);
    put(bucket, id, value);
    assert.equal(typeof value, 'string');
    confirmed.set(key, String(value));
    const after = service.graphView(runId);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.taskResults?.[Number(round)]?.[taskId], {
      commit: value, summary: `完成 ${key}`, checks: [`验收 ${key}`, `复核 ${key}`]
    });
  });
  const done = await wait(service, runId);
  assert.equal(done.phase, 'delivered', done.error);
  assert.equal(done.round, 2);
  const expected = (round: number, taskIds: string[]) => Object.fromEntries(taskIds.map(taskId => {
    const key = `exec/${round}/${taskId}`;
    const commit = confirmed.get(key);
    assert.match(commit ?? '', /^[a-f0-9]{40,64}$/);
    return [taskId, {commit, summary: `完成 ${key}`, checks: [`验收 ${key}`, `复核 ${key}`]}];
  }));
  const expectedResults = {1: expected(1, ['r1_left', 'r1_right', 'r1_details']), 2: expected(2, ['r2_repair'])};
  assert.equal(diagnostics.length, confirmed.size);
  for (const [key, commit] of confirmed) {
    const matches = diagnostics.filter(log => log.entry.step === `${key}/commit`);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].entry.round, Number(key.split('/')[1]));
    assert.equal(matches[0].entry.state, 'done');
    assert.deepEqual(matches[0].result, {commit, summary: `完成 ${key}`, checks: [`验收 ${key}`, `复核 ${key}`]});
  }
  const commitLogs: LogEntry[] = [];
  for (let after = 0;;) {
    const page = service.logs(runId, String(after));
    commitLogs.push(...page.entries.filter(entry => entry.step?.endsWith('/commit') && confirmed.has(entry.step.slice(0, -'/commit'.length)) &&
      entry.kind === 'effect' && entry.state === 'done'));
    if (!page.more) break;
    after = page.entries.at(-1)!.id;
  }
  assert.equal(commitLogs.length, confirmed.size);
  assert.doesNotMatch(JSON.stringify(commitLogs), /"result"|"commit"|"summary"|"checks"/);
  const reloaded = new Records(dbPath);
  try {
    const history = new Service(reloaded, async () => { throw new Error('读取历史不调用模型'); });
    const readResults = () => JSON.parse(JSON.stringify(history.graphView(runId).taskResults));
    assert.deepEqual(readResults(), expectedResults);
    assert.deepEqual([...mergedRounds], [1, 2]);
    assert.deepEqual([...pendingReviews], [1, 2]);
    const {mergeResults, reviewResults} = history.graphView(runId);
    assert.deepEqual(Object.keys(reviewResults ?? {}), ['1', '2']);
    assert.ok(!Object.hasOwn(history.runView(runId), 'reviewResults'));
    assert.notEqual(mergeResults?.[1].commit, mergeResults?.[2].commit);
    for (const round of [1, 2]) {
      const saved = reviewResults![round];
      const expectedCommit = db.get('value', `${runId}/exec/${round}/merged`);
      const expectedChecks = mergeResults![round].summary.split('\n').slice(1);
      assert.deepEqual(saved, {
        reviewedCommit: expectedCommit, verdict: round === 1 ? 'failed' : 'passed',
        items: expectedChecks.map(check => ({check, passed: round !== 1 || check !== checks[0], evidence: evidence(check)})),
        issues: round === 1 ? ['正文缺少结尾', '未通过或未验证：' + checks[0]] : [],
        suggestions: ['可改进格式'], noTestsReason: '静态文本，无测试命令；已核对两个文件差异。'
      });
    }

    reloaded.db.prepare("DELETE FROM run_records WHERE bucket = 'value' AND id = ?").run(`${runId}/exec/1/r1_left/commit`);
    reloaded.put('value', `${runId}/reply/exec/1/r1_right`, {summary: '', checks: ['无效历史回复']});
    assert.deepEqual(readResults(), {1: {r1_details: expectedResults[1].r1_details}, 2: expectedResults[2]});
  } finally {
    reloaded.db.close();
  }

  assert.deepEqual(calls.filter(key => /\/(plan|summary|inspection)$/.test(key)), [
    'exec/1/plan', 'exec/1/summary', 'exec/1/inspection',
    'exec/2/plan', 'exec/2/summary', 'exec/2/inspection'
  ]);
  const conflicts = calls.filter(key => key.endsWith('/resolve'));
  assert.ok(conflicts.length >= 1);
  assert.deepEqual([...repaired].sort(), ['exec/1/plan', 'exec/1/r1_left', ...conflicts, 'exec/1/inspection'].sort());
  for (const key of conflicts) {
    assert.equal(calls[calls.indexOf(key) + 1], `${key}:tool`);
    assert.ok(calls.indexOf(`${key}:tool`) < calls.indexOf('exec/1/summary'));
  }
  assert.ok(calls.indexOf('exec/1/r1_left:tool') >= 0);
  const firstToolReply = Math.min(calls.indexOf('exec/1/r1_left:tool'), calls.indexOf('exec/1/r1_right:tool'));
  assert.ok(calls.indexOf('exec/1/r1_left') < firstToolReply && calls.indexOf('exec/1/r1_right') < firstToolReply);
  assert.ok(calls.indexOf('exec/1/r1_details') > calls.indexOf('exec/1/r1_left:tool'));
  assert.equal(calls.filter(key => key.endsWith(':tool')).length, 4 + conflicts.length);
  const review = done.review as {items: {check: string; evidence: string}[]};
  assert.ok(review.items.length > checks.length);
  assert.deepEqual(review.items.slice(0, checks.length).map(item => item.check), checks);
  for (const item of review.items) assert.equal(item.evidence, evidence(item.check));
  assert.equal(readFileSync(join(root, 'page.txt'), 'utf8'), '左右正文，带结尾\n');
  assert.match(readFileSync(join(root, 'details.txt'), 'utf8'), /说明 300：/);
});

test('执行预算受全局上限约束；合法 JSON 的 length 响应不缓存、不重试、不派发任务', async t => {
  const requests: number[] = [];
  const model = createDeepSeekClient({endpoint: 'https://example.invalid', model: 'fake', apiKey: 'fake', maxTokens: 4096,
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).max_tokens);
      const content = JSON.stringify({checks: ['文件存在'], tasks: [{id: 'page', role: '执行者', prompt: '执行', task: '写文件', deps: []}]});
      const chunk = {choices: [{index: 0, delta: {content}, finish_reason: 'length'}]};
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    }});
  const {db, service, runGit, execution} = gitFixture(t, model);
  runGit('init', '-q', '-b', 'main');
  runGit('commit', '--allow-empty', '-m', 'Baseline');
  const runId = execution();
  const stopped = await wait(service, runId);
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.phase, 'planning');
  assert.match(stopped.error!, /截断.*MODEL_MAX_TOKENS/);
  assert.equal(db.get('value', `${runId}/reply/exec/1/plan`), undefined);
  assert.equal(service.canResumeExecution(stopped), false);
  assert.deepEqual(requests, [4096]);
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
    assertExecutionPlanning(String(messages[0].content));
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
  assert.equal(generated.diagram.nodes[0].kind, 'planner');
  assert.deepEqual(generated.diagram.edges.filter(e => e.from === 'planner'), [{from: 'planner', to: 'task_source'}]);
  assert.ok(generated.diagram.edges.some(e => e.from === 'review' && e.to === 'planner' && e.outcome === 'changes_requested'));
  assert.ok(generated.diagram.edges.some(e => e.from === 'task_source' && e.to === 'task_export'));
  assert.deepEqual(Object.keys(generated.paths).sort(), ['deliver', 'merge', 'review', 'task_export', 'task_source']);
  const file = join(root, generated.paths.task_export);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, original.replace('实现导出', '实现 CSV 导出'));
  const request = {...generated.diagram, workspaceId, sourceVersion: generated.graphVersion, sourceRevision: generated.revision,
    positions: {task_export: {x: 120, y: 43}}};
  assert.throws(() => service.saveVersion(request), {status: 409});
  const reloaded = service.version(workspaceId, generated.graphVersion);
  assert.equal(service.version(workspaceId, generated.graphVersion, specRef).revision, reloaded.revision);
  assert.throws(() => service.version(workspaceId, generated.graphVersion,
    service.importSpec(workspaceId, '# 不匹配的规格').specRef), {status: 409});
  assert.equal(reloaded.diagram.agents.find(a => a.id === 'task_export')?.task, '实现 CSV 导出');
  const saved = service.saveVersion({...request, ...reloaded.diagram, sourceRevision: reloaded.revision});
  assert.notEqual(saved.graphVersion, generated.graphVersion);
  assert.deepEqual(service.version(workspaceId, saved.graphVersion).positions, {task_export: {x: 120, y: 43}});
  assert.deepEqual(saved.checks, ['能导出']);
  const disconnected = service.saveVersion({...saved.diagram, workspaceId, sourceVersion: saved.graphVersion,
    sourceRevision: saved.revision, edges: [],
    nodes: [...saved.diagram.nodes, {id: 'manual', kind: 'executor', agentId: 'manual'}],
    agents: [...saved.diagram.agents, {id: 'manual', role: '新增任务', task: '执行独立任务', prompt: '遵循规格。'}]});
  const disconnectedLayout = service.version(workspaceId, disconnected.graphVersion, specRef);
  assert.deepEqual(disconnectedLayout.diagram.edges, []);
  const legacyShortcut = {from: 'planner', to: 'merge', outcome: 'all_tasks_finished'};
  const legacy = service.saveVersion({...saved.diagram, workspaceId, sourceVersion: saved.graphVersion,
    sourceRevision: saved.revision, edges: [...saved.diagram.edges, legacyShortcut]});
  assert.ok(service.version(workspaceId, legacy.graphVersion).diagram.edges.some(e => e.outcome === legacyShortcut.outcome));
  assert.deepEqual(disconnectedLayout.diagram.nodes.filter(node => node.kind === 'executor').map(node => node.id),
    ['task_source', 'task_export', 'manual']);
  assert.deepEqual(disconnectedLayout.diagram.nodes.filter(node => node.kind !== 'executor').map(node => node.id),
    ['planner', 'merge', 'review', 'deliver']);
  assert.throws(() => service.start({workspaceId, kind: 'execution', graphVersion: generated.graphVersion,
    graphRevision: generated.revision, input: {specRef}}), {status: 409});
  assert.throws(() => service.start({workspaceId, kind: 'execution', graphVersion: saved.graphVersion,
    input: service.importSpec(workspaceId, '# 另一份规格')}), {status: 409});
});

test('单任务执行图保留已保存的交接，首轮只在缺少预生成检查项时调用编排器', async t => {
  for (const prepared of [true, false]) await t.test(prepared ? '有预生成检查项' : '无预生成检查项', async t => {
    const handoff = {id: 'export', role: '导出实现者',
      task: '交付 CSV 导出；只改导出行为，不改列表。用两行样例核对输出。',
      prompt: '沿用已有数据源和排序，按规格处理转义；回报导出样例与核对结果。', deps: []};
    const checks = ['能导出含转义字符的两行数据'];
    const steps: string[] = [];
    const {db, service, root, runGit} = gitFixture(t, async ({messages, diagnosticContext}) => {
      const key = String(diagnosticContext?.stepKey ?? 'generate');
      steps.push(key);
      const system = String(messages[0].content);
      if (key === 'generate') return reply({checks, tasks: [handoff]});
      const input = JSON.parse(String(messages[1].content));
      if (key === 'exec/1/plan') {
        assertExecutionPlanning(system);
        assert.match(system, /保留其角色、任务和依赖.*返回 tasks:\[\]/);
        assert.deepEqual(input.preset, [{id: 'task_export', role: handoff.role, task: handoff.task, prompt: handoff.prompt}]);
        return reply({checks, tasks: []});
      }
      assert.equal(key, 'exec/1/task_export');
      assert.equal(input.task, handoff.task);
      assert.deepEqual(input.required, checks);
      assert.ok(system.includes(`${handoff.role}\n${handoff.prompt}\n职责：${handoff.task}`));
      throw new Error('已验证首轮交接');
    });
    runGit('init', '-q', '-b', 'main');
    runGit('commit', '--allow-empty', '-m', 'Baseline');
    const {workspaceId} = service.bind(root);
    const {specRef} = service.importSpec(workspaceId, '# 导出规格');
    const graph = await service.generate(workspaceId, specRef, new AbortController().signal);
    if (!prepared) {
      const {checks: _checks, ...record} = db.get<Record<string, unknown>>('version', graph.graphVersion)!;
      db.put('version', graph.graphVersion, record);
    }
    const {runId} = service.start({workspaceId, kind: 'execution', graphVersion: graph.graphVersion,
      graphRevision: graph.revision, input: {specRef}});
    const result = await wait(service, runId);
    const dirs = db.prefix<string>('value', runId + '/').filter(value => typeof value === 'string' && /[\\/]weave-task-[^\\/]+$/.test(value));
    t.after(() => { for (const dir of new Set(dirs)) rmSync(dir, {recursive: true, force: true}); });
    assert.equal(result.error, '已验证首轮交接');
    assert.deepEqual(steps, prepared ? ['generate', 'exec/1/task_export'] : ['generate', 'exec/1/plan', 'exec/1/task_export']);
  });
});

test('手动交接使用指定图版本，任务列表折叠子运行并保留独立执行', async t => {
  const {root, db, service, runGit} = gitFixture(t, async () => reply({checks: ['能导出'], tasks: [
    {id: 'export', role: '导出', prompt: '实现导出', task: '提供导出结果', deps: []},
  ]}));
  runGit('init', '-q', '-b', 'main');
  const {workspaceId} = service.bind(root);
  const {specRef} = service.importSpec(workspaceId, '# 导出规格');
  const source = {id: 'analysis', workspaceId, kind: 'analysis', input: {text: '讨论导出', autoExecute: false},
    specRef, phase: 'reviewing', status: 'completed', revision: 1};
  db.put('run', source.id, source);
  assert.throws(() => service.handoff(source.id), {status: 409});
  db.put('run', source.id, {...source, phase: 'published'});
  const graph = await service.generate(workspaceId, specRef, new AbortController().signal);
  assert.equal(service.handoff(source.id, {graphVersion: graph.graphVersion, graphRevision: 'stale'})?.status, 'failed');
  assert.equal(db.get('run', 'analysis-exec'), undefined);
  const handoff = service.handoff(source.id, {graphVersion: graph.graphVersion, graphRevision: graph.revision});
  assert.deepEqual(handoff, {status: 'started', runId: 'analysis-exec'});
  assert.deepEqual(service.handoff(source.id), handoff);
  const result = await wait(service, 'analysis-exec');
  assert.ok(result);
  assert.equal(result.graphVersion, graph.graphVersion);
  const child = db.get<Record<string, unknown>>('run', 'analysis-exec')!;
  db.put('run', 'analysis-exec', {...child, status: 'completed', phase: 'delivered'});
  db.put('run', 'standalone', {...child, id: 'standalone', status: 'waiting'});
  db.put('text', 'standalone', '# 独立执行规格');
  assert.deepEqual(service.tasks().map(({runId, title, done}) => ({runId, title, done})), [
    {runId: 'standalone', title: '独立执行规格', done: false},
    {runId: 'analysis', title: '讨论导出', done: true},
  ]);
  assert.throws(() => service.deleteTask('analysis-exec'), {status: 409});
  service.deleteTask(source.id);
  service.deleteTask(source.id);
  const restarted = new Service(db, async () => { throw new Error('Unexpected model call'); });
  assert.deepEqual(restarted.tasks().map(row => row.runId), ['standalone']);
  assert.deepEqual(restarted.history(), []);
  assert.throws(() => restarted.runView('analysis-exec'), {status: 404});
  assert.ok(restarted.logs('analysis', undefined).entries.some(entry => entry.title === '删除任务'));
  assert.equal(restarted.runView('standalone').status, 'waiting');

  service.deleteTask('standalone');
  assert.deepEqual(restarted.tasks(), []);
  assert.equal(restarted.run('standalone').status, 'cancelled');
  await assert.rejects(restarted.resume('standalone'), /任务已删除/);
});

test('提交操作失败或结果写入失败时不生成成功诊断', async t => {
  const diagnostics: {entry: LogEntry; details?: RunLogDetails}[] = [];
  const db = new Records(':memory:', (_, entry, details) => diagnostics.push({entry, details}));
  t.after(() => db.db.close());
  const service = new Service(db, async () => assert.fail('不应调用模型'));
  const {workspaceId} = service.bind(folder(t));
  const id = 'commit-diagnostics', graph = defaults('execution');
  db.put('run', id, {id, workspaceId, kind: 'execution', graphVersion: 'execution-default',
    status: 'running', phase: 'executing', round: 1, revision: 1, graph, states: {}, input: {}});
  db.put('template', id, graph);
  const context = new Context(service, id);
  const commit = 'a'.repeat(40);
  const doneDetails = () => assert.fail('失败时不应构造成功诊断');
  await assert.rejects(context.effect('exec/1/git-error/commit', () => { throw new Error('Git 提交失败'); }, doneDetails), /Git 提交失败/);
  const key = 'exec/1/save-error/commit';
  const put = db.put.bind(db);
  t.mock.method(db, 'put', (bucket: string, recordId: string, value: unknown) => {
    if (bucket === 'value' && recordId === `${id}/${key}`) throw new Error('模拟提交记录写入失败');
    put(bucket, recordId, value);
  });
  await assert.rejects(context.effect(key, () => commit, doneDetails), /已启动的操作无法保存结果/);
  assert.equal(context.value(key), undefined);
  assert.deepEqual(diagnostics.map(({entry}) => entry.state), ['started', 'failed', 'started']);
  assert.ok(diagnostics.every(({details}) => details === undefined));
});
