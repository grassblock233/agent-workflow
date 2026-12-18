import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service, createHttp } from '@weave/core';
import type { AgentDefinition, Graph } from '@weave/core/public';
import { model, scripted, answer, call } from '../fixtures/model';

const root = mkdtempSync(join(tmpdir(), 'Weave Agent 浏览器 '));
mkdirSync(root, { recursive: true });
const projectDir = join(root, 'Agent 工程');
mkdirSync(projectDir);
writeFileSync(join(projectDir, 'sample.txt'), 'one\ntwo\n');
const transport = scripted(
  answer(
    '读取中',
    call('read_file', { path: 'sample.txt' }),
    call('write_file', { path: 'forged.txt', content: '不应写入' }),
  ),
  answer('审查完成', call('finish_task', { outputs: { verdict: { passed: true, issues: [] } } })),
  answer('只有文本'),
  answer('', call('memory_write', { pool: '共享 A', text: '验收记忆正文' })),
  answer('写入完成'),
);
const service = new Service({
  templates: resolve('templates'),
  filename: join(root, 'state.db'),
  stateDir: join(root, 'local'),
  client: (m) => ({ ...transport.client, model: m }),
  defaults: {
    provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' },
    model: {
      name: 'fixture',
      providerId: 'default',
      id: 'fixture',
      window: model.window,
      maxOutput: model.maxOutput,
    },
  },
});
const project = service.projects.create({
  name: 'Agent 验收工程',
  path: projectDir,
  templateId: 'blank',
});
const projectModel = service.library.publish('models', {
  name: '工程默认模型',
  providerId: 'default',
  id: 'fixture-project',
  window: model.window,
  maxOutput: model.maxOutput,
  outputCapability: model.maxOutput,
});
service.projects.update(project.id, { defaultModelId: projectModel.id });
const app = createHttp(service);
app.use(express.static(resolve('dist')));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const p = await browser.newPage({
  locale: 'zh-CN',
  timezoneId: 'UTC',
  viewport: { width: 1440, height: 900 },
});
const errors: unknown[] = [];
p.on('pageerror', (error) => errors.push(error));

function readAgent(id: string): AgentDefinition {
  const file = JSON.parse(
    readFileSync(join(projectDir, '.weave', 'agents', id + '.json'), 'utf8'),
  ) as { versions: { version: number; value: AgentDefinition }[] };
  return file.versions.at(-1)!.value;
}

try {
  await p.goto(url + '/#project/' + project.id + '/agents');
  await p.getByRole('heading', { name: 'Agent 节点库', exact: true }).waitFor();

  // 从内置只读模板复制到工程。
  const builtin = p
    .locator('.lib-agent-card')
    .filter({ hasText: '内置只读' })
    .filter({ hasText: '只读审查者' })
    .first();
  await builtin.getByRole('button', { name: /复制到工程/ }).click();
  const importDialog = p.getByRole('dialog', { name: '复制角色到工程' });
  await importDialog.waitFor();
  await importDialog.locator('#agent-import-id').fill('reviewer-a');
  await importDialog.locator('#agent-import-name').fill('只读审查者 A');
  await importDialog.getByRole('button', { name: /^复制到工程$/ }).click();
  await importDialog.waitFor({ state: 'detached' });
  const cardA = p.locator('.lib-agent-card').filter({ hasText: '只读审查者 A' });
  await cardA.waitFor();
  assert.equal(readAgent('reviewer-a').name, '只读审查者 A');

  // 用同一模板创建第二个角色，修改提示词并保存；第一个角色不变。
  await cardA.getByRole('button', { name: /^复制$/ }).click();
  const copyDialog = p.getByRole('dialog', { name: /复制 Agent/ });
  await copyDialog.waitFor();
  await copyDialog.locator('#agent-editor-id').fill('reviewer-b');
  await copyDialog.locator('#agent-editor-name').fill('只读审查者 B');
  const prompt = copyDialog.locator('#agent-editor-prompt');
  const originalPrompt = readAgent('reviewer-a').systemPrompt;
  const variantPrompt = originalPrompt + '\n这是 B 角色的独立补充。';
  await prompt.fill(variantPrompt);
  await copyDialog.getByText('完整提示词预览', { exact: true }).click();
  await copyDialog.getByRole('button', { name: '生成预览', exact: true }).click();
  await copyDialog.getByText('可见工具 read_file、glob、grep、finish_task', { exact: true }).waitFor();
  await copyDialog.locator('pre').filter({ hasText: '这是 B 角色的独立补充。' }).waitFor();

  await copyDialog.getByRole('button', { name: '保存副本', exact: true }).click();
  await copyDialog.waitFor({ state: 'detached' });
  const cardB = p.locator('.lib-agent-card').filter({ hasText: '只读审查者 B' });
  await cardB.waitFor();

  const a = readAgent('reviewer-a');
  const b = readAgent('reviewer-b');
  assert.equal(a.systemPrompt, originalPrompt);
  assert.equal(b.systemPrompt, variantPrompt);
  assert.deepEqual(b.tools, ['read_file', 'glob', 'grep']);
  assert.deepEqual(
    b.outputs?.map((output) => [output.name, output.type, output.required]),
    [['verdict', 'JSON', true]],
  );

  // 重开工程：角色提示词、工具范围与输出端口与保存前一致。
  await p.reload();
  await p.getByRole('heading', { name: 'Agent 节点库', exact: true }).waitFor();
  const reopened = p.locator('.lib-agent-card').filter({ hasText: '只读审查者 B' });
  await reopened.getByRole('button', { name: /^编辑$/ }).click();
  const editDialog = p.getByRole('dialog', { name: /编辑 Agent/ });
  await editDialog.waitFor();
  assert.equal(await editDialog.locator('#agent-editor-prompt').inputValue(), variantPrompt);
  assert.equal(await editDialog.getByRole('checkbox', { name: /读取文件/ }).isChecked(), true);
  assert.equal(await editDialog.getByRole('checkbox', { name: /搜索文件/ }).isChecked(), true);
  assert.equal(await editDialog.getByRole('checkbox', { name: /创建文件/ }).isChecked(), false);
  assert.equal(await editDialog.getByRole('checkbox', { name: /修改文件/ }).isChecked(), false);
  assert.equal(await editDialog.getByLabel('输出 1 名称').inputValue(), 'verdict');
  await editDialog.getByRole('button', { name: '取消', exact: true }).click();
  await editDialog.waitFor({ state: 'detached' });

  // 卡片试运行：读文件成功、伪造写入被拒绝、提交命名输出。
  await reopened.getByRole('button', { name: /^试运行$/ }).click();
  const testDialog = p.getByRole('dialog', { name: '试运行 Agent' });
  await testDialog.waitFor();
  await testDialog.getByLabel('task', { exact: true }).fill('审查 sample.txt');
  await testDialog.getByRole('button', { name: '开始试运行', exact: true }).click();
  await testDialog.getByText('试运行通过', { exact: true }).waitFor();
  const resultText = await testDialog.locator('.agent-test-result').innerText();
  assert.match(resultText, /审查完成/);
  assert.match(resultText, /verdict/);
  assert.match(resultText, /TOOL_UNAVAILABLE/);
  assert.match(resultText, /模型 fixture-project/);
  assert.match(await testDialog.innerText(), /审查 sample\.txt/);
  assert.equal(existsSync(join(projectDir, 'forged.txt')), false);
  await testDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await testDialog.waitFor({ state: 'detached' });

  // 缺必填输出：内置角色只返回文本，试运行显示缺项。
  await builtin.getByRole('button', { name: /^试运行$/ }).click();
  const missingDialog = p.getByRole('dialog', { name: '试运行 Agent' });
  await missingDialog.waitFor();
  await missingDialog.getByLabel('task', { exact: true }).fill('只检查不提交成果');
  await missingDialog.getByRole('button', { name: '开始试运行', exact: true }).click();
  await missingDialog.getByText('试运行未通过', { exact: true }).waitFor();
  const missingText = await missingDialog.locator('.agent-test-result').innerText();
  assert.match(missingText, /verdict/);
  assert.match(missingText, /只有文本/);
  await missingDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await missingDialog.waitFor({ state: 'detached' });

  // 工作流中的 Agent 节点使用角色的自定义端口：最终回复与命名成果分别连到不同结果节点。
  await p.goto(url + '/#project/' + project.id + '/workflow/main');
  await p.locator('.studio-shell').waitFor();
  await p.locator('.studio-tab').filter({ hasText: '主流程' }).waitFor();
  await p.getByRole('button', { name: '锁定当前页', exact: true }).click();
  await p.locator('.studio-node-item').filter({ hasText: 'Agent' }).first().click();
  await p.locator('.react-flow__node').filter({ hasText: 'Agent' }).first().waitFor();
  await p.getByRole('button', { name: '取消锁定当前页', exact: true }).click();
  const agentNode = p.locator('.react-flow__node').filter({ hasText: 'Agent' }).first();
  const agentId = await agentNode.getAttribute('data-id');
  assert.ok(agentId);
  await agentNode.click();
  await p.locator('.studio-card-tabs').getByRole('tab', { name: '属性', exact: true }).click();
  await p.getByLabel('角色模板').selectOption('reviewer-b');
  await p.locator('.agent-port-list').filter({ hasText: 'verdict' }).waitFor();
  const portText = (await p.locator('.agent-port-list').allInnerTexts()).join('\n');
  assert.match(portText, /task/);
  assert.match(portText, /text/);
  assert.match(portText, /verdict/);

  await p.locator('.studio-card-tabs').getByRole('tab', { name: '节点', exact: true }).click();
  await p.getByRole('button', { name: '锁定当前页', exact: true }).click();
  for (let index = 0; index < 2; index++) {
    await p.locator('.studio-node-item').filter({ hasText: '结果展示' }).first().click();
    await p.locator('.react-flow__node').filter({ hasText: '结果展示' }).nth(index).waitFor();
  }
  const resultIds = await p
    .locator('.react-flow__node')
    .filter({ hasText: '结果展示' })
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-id')));
  assert.equal(resultIds.length, 2);
  const link = p.locator('.studio-card');
  await link.locator('select[aria-label="连线起点"]').selectOption({ value: agentId + '/text' });
  await link.locator('select[aria-label="连线终点"]').selectOption({ value: resultIds[0] + '/text' });
  await link.getByRole('button', { name: '连接', exact: true }).click();
  await link.locator('select[aria-label="连线起点"]').selectOption({ value: agentId + '/verdict' });
  await link.locator('select[aria-label="连线终点"]').selectOption({ value: resultIds[1] + '/data' });
  await link.getByRole('button', { name: '连接', exact: true }).click();
  await p.waitForFunction(() => document.querySelectorAll('.react-flow__edge').length === 3);
  await p.locator('button[title="保存当前工作流"]').click();
  await p.getByText(/^画布已保存$/).waitFor({ timeout: 10000 });
  const flowFile = JSON.parse(
    readFileSync(join(projectDir, '.weave', 'workflows', 'main.json'), 'utf8'),
  ) as { versions: { value: { graph: { edges: { from: string[]; to: string[] }[] } } }[] };
  const edges = flowFile.versions.at(-1)!.value.graph.edges;
  assert.ok(edges.some((edge) => edge.from[0] === agentId && edge.from[1] === 'text'));
  assert.ok(edges.some((edge) => edge.from[0] === agentId && edge.from[1] === 'verdict'));

  // 试运行不写入项目运行记录。
  assert.deepEqual(readdirSync(join(projectDir, '.weave', 'runs')), []);
  assert.deepEqual(service.projects.runs(project.id), []);
  const graph: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: { task: 'String' } } },
      { id: 'a', type: 'memory', config: { name: '共享 A' } },
      { id: 'b', type: 'memory', config: { name: '共享 B' } },
      { id: 'c', type: 'memory', config: { name: '共享 C' } },
      { id: 'worker', type: 'agent', config: { definition: { name: '验收角色', systemPrompt: '检查记忆', tools: [] } } },
      { id: 'end', type: 'end', config: { inputs: { text: 'String' } } },
    ],
    edges: [
      { kind: 'data', from: ['start', 'task'], to: ['worker', 'task'] },
      { kind: 'data', from: ['worker', 'text'], to: ['end', 'text'] },
      { kind: 'control', from: 'start', to: 'end' },
      { kind: 'memory', from: ['a', 'write'], to: ['worker', 'memory'] },
      { kind: 'memory', from: ['b', 'readwrite'], to: ['worker', 'memory'] },
      { kind: 'memory', from: ['c', 'read'], to: ['worker', 'memory'] },
    ],
  };
  service.projects.createWorkflow(project.id, {
    id: 'memory-review',
    value: { name: '记忆验收', graph },
  });
  const run = service.startProject(project.id, { workflowId: 'memory-review', inputs: { task: '写入记忆' } });
  await service.idle();
  assert.equal(service.snapshot(run.runId).status, 'completed');
  const runUrl = url + '/#project/' + project.id + '/run/' + run.runId;
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
    await p.setViewportSize(viewport);
    await p.goto(runUrl);
    await p.evaluate(() => {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith('weave.canvas.')) sessionStorage.removeItem(key);
      }
    });
    await p.reload();
    await p.getByRole('tab', { name: '执行画布', exact: true }).click();
    await p.locator('.run-view .memory-edge').first().waitFor({ state: 'attached' });
    await p.waitForFunction(() => {
      const title = document.querySelector('.run-view [data-id="start"] .node-card > strong');
      const canvas = title?.closest('.react-flow');
      if (!title || !canvas) return false;
      const bounds = canvas.getBoundingClientRect();
      const { height, left, right, top, bottom } = title.getBoundingClientRect();
      return height >= 11 && left >= bounds.left && right <= bounds.right &&
        top >= bounds.top && bottom <= bounds.bottom;
    });
    const grants = p.locator('.run-view .memory-edge');
    assert.equal(await grants.count(), 3);
    assert.deepEqual(await grants.allTextContents(), ['只写', '读写', '只读']);
    assert.equal(await grants.first().locator('.react-flow__edge-path')
      .evaluate((edge) => getComputedStyle(edge).strokeDasharray), '2px, 5px');
    assert.equal(await p.locator('.run-view .react-flow__edge[data-id="2"] .react-flow__edge-path')
      .evaluate((edge) => getComputedStyle(edge).strokeDasharray), '6px, 4px');
    await p.getByRole('button', { name: '适应全图', exact: true }).click();
    await grants.first().dispatchEvent('click');
    await p.getByRole('heading', { name: '记忆授权', exact: true }).waitFor();
    await p.getByText('访问权限：只写。执行顺序由业务连线决定。', { exact: true }).waitFor();
    await p.locator('.run-view [data-id="a"]').dblclick();
    const memory = p.getByRole('dialog', { name: '共享 A' });
    await memory.locator('summary').click();
    await memory.getByText('验收记忆正文', { exact: true }).waitFor({ state: 'visible' });
    await memory.getByRole('button', { name: '关闭', exact: true }).click();
  }
  assert.deepEqual(errors, []);
  console.log('通过：Agent 角色编辑与试运行、双视口记忆授权线与非空历史弹窗');
} catch (error) {
  console.error(errors, (await p.locator('body').innerText()).slice(0, 2000));
  throw error;
} finally {
  await browser.close();
  server.close();
  await service.close();
  rmSync(root, { recursive: true, force: true });
}
