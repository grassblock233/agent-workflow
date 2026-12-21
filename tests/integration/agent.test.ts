import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askUser } from '@weave/tool-ask-user';
import { createShellTools } from '@weave/tool-shell';
import { createFileTools } from '@weave/tool-file';
import { Registry, choose, ok } from '@weave/tool';
import { advance, createInstance, invoke, waits, dispose } from '@weave/agent-node';
import { answer, call, model, scripted } from '../fixtures/model';

test('保存笔记时去掉标题首尾空格，两个实例独立，等待与审批后续跑', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'weave agent '));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = '笔记.txt';
  await writeFile(join(cwd, path), '  保存目标  ');
  const shell = createShellTools({ cwd, stream: () => ({ write: (s) => s, end: () => '' }) });
  const tools = new Registry([...createFileTools({ cwd }), askUser(), ...shell.tools]);
  const def = {
    name: '笔记编辑',
    systemPrompt: '编辑标题',
    tools: ['read_file', 'ask_user', 'write_file', 'shell'],
    maxSteps: 2,
  };
  const a = createInstance('one', def, model);
  const b = createInstance('two', def, model);
  assert.equal(Object.hasOwn(a.definition, 'maxSteps'), false);
  def.name = '新模板';
  assert.equal(a.definition.name, '笔记编辑');
  const { client, requests } = scripted(
    answer(
      '读写',
      call('read_file', { path }),
      call('ask_user', { questions: [{ type: 'text', question: '空标题如何处理？' }] }),
      call('write_file', { path, content: '保存目标' }),
    ),
    answer('运行测试', call('shell', { command: 'node -e "console.log(1+1)"' })),
    answer('标题已保存', call('finish_task')),
  );
  const i = invoke(a, '保存笔记时去掉标题首尾空格');
  const j = invoke(b, '仅审查展示');
  const other = scripted(answer('无需修改'));
  await Promise.all([
    advance(a, i.id, { client, tools }),
    advance(b, j.id, { client: other.client, tools }),
  ]);
  assert.equal(j.completion, 'natural');
  assert.doesNotMatch(JSON.stringify(other.requests), /空标题/);
  assert.throws(() => invoke(a, '并发任务'), /BUSY/);
  assert.equal(i.status, 'waiting');
  assert.equal(waits(i).length, 1);
  assert.equal(await readFile(join(cwd, path), 'utf8'), '  保存目标  ');
  const restored = JSON.parse(JSON.stringify(a));
  restored.invocations[0].limit = 2;
  const ii = await advance(restored, i.id, { client, tools, host: { settle: () => ok('拒绝保存') } });
  assert.equal(ii.steps, 2);
  assert.equal(ii.status, 'waiting');
  assert.equal(await readFile(join(cwd, path), 'utf8'), '保存目标');
  await advance(restored, i.id, { client, tools, host: { settle: () => ({ approved: true }) } });
  assert.equal(requests.length, 3);
  assert.match(ii.requests[1].batch!.entries[0].modelContent!, /stdout/);
  assert.equal(ii.completion, 'explicit');
  assert.equal(ii.output?.text, '标题已保存');
  assert.equal(ii.steps, 3);
  assert.equal(ii.requests[0].batch!.entries.length, 3);
  assert.equal((await advance(restored, i.id, { client, tools })).steps, 3);
  await assert.rejects(dispose(restored, 'two'), /FOREIGN/);
  await dispose(restored, 'one', shell.close);
});

test('旧检查点的步骤上限待办可以继续运行', async () => {
  const agent = createInstance('legacy', { name: '审查者', systemPrompt: '检查正文' }, model);
  const invocation = invoke(agent, '写出结论');
  invocation.status = 'waiting';
  invocation.steps = 1;
  invocation.reason = 'step_limit';
  invocation.control = {
    id: 'legacy-step-limit',
    prompt: choose('step_limit', '本次调用已到步骤上限', ['增加 10 步', '解除本次限制', '结束调用']),
  };
  const { client } = scripted(answer('核对完成'));
  await advance(agent, invocation.id, { client, tools: new Registry(), decide: () => 'retry' });
  assert.equal(invocation.status, 'completed');
  assert.equal(invocation.output?.text, '核对完成');
  assert.equal(invocation.steps, 2);
});
