import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import type { Graph } from '@weave/core/public';
import { call, answer, model, scripted } from '../fixtures/model';
import { repositoryFixture } from '../fixtures/git';
import type { Request } from '@weave/llm-api';

const root = mkdtempSync(join(tmpdir(), 'Weave 团队浏览器 ')),
  dir = join(root, '团队工程');
mkdirSync(dir);
repositoryFixture(dir);
const report = Array.from({ length: 12 }, (_, i) => '**任务 ' + (i + 1) + '**').join('\n\n');
const design = Array.from({ length: 12 }, (_, i) => '**设计 ' + (i + 1) + '**').join('\n\n');
function graph(): Graph {
  return {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: [{ id: 'design', label: '设计', default: design }] } },
      { id: 'input', type: 'input', config: { value: design } },
      {
        id: 'lead',
        type: 'agent',
        config: {
          mode: 'supervisor',
          template: 'super-agent',
          inputs: [{ id: 'design', label: '设计材料' }],
          confirm: false,
        },
      },
      { id: 'end', type: 'end', config: { inputs: [
        { id: '9', label: '执行结果' }, { id: '1', label: '报告副本' }, { id: 'extra', label: '备注', required: false },
      ] } },
    ],
    edges: [
      { id: 'start-lead', kind: 'control', from: 'start', to: 'lead' },
      { id: 'i', kind: 'data', from: ['input', 'value'], to: ['lead', 'design'] },
      { id: 'f', kind: 'data', from: ['lead', 'text'], to: ['end', '1'] },
      { id: 'second', kind: 'data', from: ['lead', 'text'], to: ['end', '9'] },
    ],
  };
}
function notifyConsult(name: string) {
  return (r: Request) => {
    const block = r.messages.at(-1)?.content[0];
    assert.ok(block?.type === 'text' && /团队已激活/.test(block.text));
    const data = JSON.parse(block.text.split('\n').at(-1)!) as {
      members: { name: string; id: string }[];
    };
    const target = data.members.find((member) => member.name === name);
    assert.ok(target);
    return answer('', call('send_message', { to: target.id, body: '@' + name + ' 请认领任务' }, 'notify-' + name));
  };
}
const fixture = scripted(
  answer(
    '',
    call('create_agent', { name: 'A', template: 'executor' }),
    call('create_task', {
      id: 'T1',
      tree: 'W1',
      title: '实现功能',
      description: design,
      depends: [],
      target: '实现',
      verification: '检查',
      member: 'A',
    }),
    call('finalize_plan'),
  ),
  answer('计划'),
  notifyConsult('A'),
  answer('已通知'),
  answer('', call('claim_task', { task: 'T1', revision: 1 }, 'claim-T1')),
  answer('已认领'),
  answer(
    '',
    call('write_file', { path: 'note.txt', content: '实现' }),
    call('submit_task_result', { files: ['note.txt'] }),
  ),
  answer('已完成'),
  answer(report),
);
const s = new Service({
  templates: resolve('templates'),
  filename: join(root, 'db'),
  stateDir: join(root, 'local'),
  worktrees: join(root, 'trees'),
  client: (m) => ({ ...fixture.client, model: m }),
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
const app = createHttp(s);
app.use(express.static(resolve('dist')));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const p = await browser.newPage({
  locale: 'zh-CN',
  timezoneId: 'UTC',
  viewport: { width: 1280, height: 720 },
});
const errors: string[] = [];
p.on('pageerror', (error) => errors.push(error.stack ?? error.message));
p.setDefaultTimeout(10000);
const button = (name: string) => p.getByRole('button', { name, exact: true });
const cardTab = (name: string) => p.locator('.studio-card-tabs').getByRole('tab', { name, exact: true });
try {
  const project = s.projects.create({ name: '团队验收', path: dir, templateId: 'blank' });
  writeFileSync(join(dir, '.git/info/exclude'), '/.weave/\n', { flag: 'a' });
  const workflow = s.projects.createWorkflow(project.id, {
    id: 'team-flow',
    value: { name: '团队验收', graph: graph() },
  });
  const original = structuredClone(s.projects.workflow(project.id, workflow.id).value);
  await p.goto(url + '/#project/' + project.id + '/workflow/' + workflow.id);
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="lead"]').waitFor();
  assert.equal(s.projects.runs(project.id).length, 0);

  // V01：首次运行前双击编排器进入空团队，不创建运行或成员。
  let lead = p.locator('.studio-tab-pane:visible .react-flow__node[data-id="lead"]');
  await lead.getByText('superagent', { exact: true }).waitFor();
  await lead.getByText('编排并执行', { exact: true }).waitFor();
  await lead.locator('.data-port').first().waitFor();
  await lead.dblclick();
  const card = p.locator('.studio-card');
  const visiblePanel = () => card.locator('[role="tabpanel"]:not([hidden])');
  const output = card.locator('.run-node .process-body');
  const team = p.locator('.team-workspace:not([hidden])');
  await team.waitFor();
  await button('展开右侧卡片').waitFor();
  await team.locator('.canvas-bar.run-breadcrumb').getByText('编排并执行').waitFor();
  assert.equal(await team.locator('.team-graph-empty, .team-bar, .team-selectors').count(), 0);
  assert.equal(s.projects.runs(project.id).length, 0);
  assert.equal(await team.locator('.team-graph').getByRole('group', { name: 'A', exact: true }).count(), 0);

  // V07：团队视图只读，拖动、删除与粘贴不改结构、草稿或撤销栈。
  const orchestrator = team.locator('.team-graph').getByRole('group', { name: '编排并执行', exact: true });
  const beforeTransform = await orchestrator.evaluate((el) => (el as HTMLElement).style.transform);
  const beforeBox = await orchestrator.boundingBox();
  assert.ok(beforeBox);
  await p.mouse.move(beforeBox.x + beforeBox.width / 2, beforeBox.y + beforeBox.height / 2);
  await p.mouse.down();
  await p.mouse.move(beforeBox.x + beforeBox.width / 2 + 80, beforeBox.y + beforeBox.height / 2 + 60, { steps: 5 });
  await p.mouse.up();
  // 拖拽只允许平移画布，不能移动只读节点或修改布局。
  assert.equal(await orchestrator.evaluate((el) => (el as HTMLElement).style.transform), beforeTransform);
  await orchestrator.click();
  await button('展开右侧卡片').click();
  await card.getByText('运行工作流后，在画布上选择节点即可查看执行过程。').waitFor();
  await cardTab('团队').click();
  await visiblePanel().getByText(/尚未生成团队/).waitFor();
  await button('收起卡片').click();
  await orchestrator.click();
  await button('展开右侧卡片').waitFor();
  await p.keyboard.press('Delete');
  await p.keyboard.press('Control+v');
  assert.equal(await team.locator('.team-graph').getByRole('group', { name: '编排并执行', exact: true }).count(), 1);
  await team.locator('.team-breadcrumb').getByRole('button').first().click();
  await p.locator('.team-workspace').waitFor({ state: 'hidden' });
  lead = p.locator('.studio-tab-pane:visible .react-flow__node[data-id="lead"]');
  await lead.waitFor();
  assert.equal(await button('撤销').isDisabled(), true);
  assert.deepEqual(s.projects.workflow(project.id, workflow.id).value, original);

  // 完成一次真实团队运行，回到编辑态查看上次运行团队。
  const { runId } = await s.startProject(project.id, { workflowId: workflow.id });
  await s.idle();
  assert.equal(s.snapshot(runId).status, 'completed', s.snapshot(runId).reason);
  await p.reload();
  lead = p.locator('.studio-tab-pane:visible .react-flow__node[data-id="lead"]');
  await lead.waitFor();
  await lead.dblclick();
  await team.waitFor();
  await orchestrator.click();
  await button('展开右侧卡片').click();
  await output.getByText('已通知', { exact: true }).waitFor();
  const message = output.locator('.process-message');
  await message.filter({ hasText: '发送消息' }).waitFor();
  assert.equal(await message.count(), 1);
  await message.getByRole('button').first().click();
  await message.locator('p').getByText('@A 请认领任务', { exact: true }).waitFor();
  await message.getByRole('button').first().click();
  const mergeActivity = output.getByRole('button', { name: /合并代码 · 分支 codex\/integration-/ });
  await mergeActivity.click();
  await output.getByText(/来源分支 codex\/weave-/).first().waitFor();
  await mergeActivity.click();
  await output.getByRole('button', { name: '删除工作树 · W1' }).waitFor();
  // A click on the read-only node must not pin the viewport like a manual pan.
  await p.waitForFunction(() => {
    const graph = document.querySelector('.team-graph')?.getBoundingClientRect();
    const node = document.querySelector('.team-graph .react-flow__node.selected')?.getBoundingClientRect();
    const card = document.querySelector('.studio-card')?.getBoundingClientRect();
    return graph && node && card && graph.right <= card.left + 1 &&
      Math.abs(node.x + node.width / 2 - (graph.x + graph.width / 2)) < 4;
  });
  assert.doesNotMatch(await output.innerText(), /已认领/);
  const member = team.locator('.team-graph').getByRole('group', { name: 'A', exact: true });
  await member.click();
  await team.locator('.team-entry polygon').waitFor({ state: 'visible' });
  assert.equal(await team.locator('.team-entry .react-flow__edge-path').evaluate(
    path => getComputedStyle(path).strokeDasharray), 'none');
  assert.equal(await team.locator('.port-grid, .port, .react-flow__handle:visible').count(), 0);
  await cardTab('团队').click();
  await card.locator('.team-roster button').filter({ hasText: 'executor' }).click();
  await output.getByText('已认领', { exact: true }).waitFor();
  await message.filter({ hasText: '收到消息' }).waitFor();
  await team.locator('.react-flow__node.selected').filter({ hasText: 'A' }).waitFor();
  assert.doesNotMatch(await output.innerText(), /已通知|发送消息/);
  assert.equal(await card.locator('.team-send, .team-inspector').count(), 0);
  await cardTab('团队').click();
  await visiblePanel().getByText(/来自上次运行/).first().waitFor();
  await team.locator('.team-graph').getByRole('group', { name: 'A', exact: true }).waitFor();
  await cardTab('任务').click();
  const tasks = card.locator('.team-task-list');
  await tasks.locator('.team-task-title').filter({ hasText: '实现功能' }).first().waitFor();
  await tasks.locator('.team-task-heading').filter({ hasText: '实现功能' }).click();
  await tasks.getByText(/已核验 · 提交/).waitFor();
  const fold = tasks.locator('.team-task-fold');
  assert.equal(await fold.evaluate(el => getComputedStyle(el).transitionDuration), '0.2s');
  await tasks.getByRole('button', { name: '展开全文' }).click();
  await tasks.getByRole('button', { name: '收起', exact: true }).click();
  await p.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await fold.evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  await tasks.locator('.team-task-heading').click();
  assert.equal(await fold.evaluate(el => el.clientHeight), 0);
  assert.equal(await team.getByRole('button', { name: '批准', exact: true }).count(), 0);
  await cardTab('消息').click();
  await card.locator('.team-messages').getByText(/@A 请认领任务/).waitFor();
  await team.locator('.team-breadcrumb').getByRole('button').first().click();
  await p.locator('.team-workspace').waitFor({ state: 'hidden' });

  // M06：修改草稿后仍使用上次运行快照并明确标注。
  lead = p.locator('.studio-tab-pane:visible .react-flow__node[data-id="lead"]');
  await lead.click();
  await cardTab('属性').click();
  await p.getByLabel('显示名称', { exact: true }).fill('编排器改');
  await lead.dblclick();
  await team.waitFor();
  await team.locator('.team-breadcrumb').getByText('编排器改').waitFor();
  await button('展开右侧卡片').click();
  await cardTab('团队').click();
  await card.getByText(/来自上次运行 · 草稿已修改/).first().waitFor();
  await team.locator('.team-graph').getByRole('group', { name: 'A', exact: true }).waitFor();
  await team.locator('.team-breadcrumb').getByRole('button').first().click();
  await p.locator('.team-workspace').waitFor({ state: 'hidden' });
  await button('撤销').click();

  // M05：只读历史快照保留团队、任务、消息与工作树记录，不提供发送或审批。
  await p.route('**/runs/' + runId, async route => {
    const response = await route.fetch();
    const json = await response.json();
    const generation = json.boards[0].teams[0];
    generation.messages[0].body += '\n' + report;
    // A → QA → A across three tasks gives two opposite member dependencies.
    generation.members.push({ ...generation.members[0], id: 'qa', instance: 'qa-instance', name: 'QA' });
    const originalTask = generation.tasks[0];
    generation.tasks.push(
      { ...originalTask, id: 'review', title: '检查', member: 'QA', owner: 'qa', depends: ['T1'] },
      { ...originalTask, id: 'fix', title: '修订', depends: ['review'] },
    );
    await route.fulfill({ response, json });
  });
  await p.goto(url + '/#project/' + project.id + '/run/' + runId);
  await p.locator('.studio-snapshot-pane').waitFor();
  await p.getByText(/只读快照 ·/).waitFor();
  await p.locator('.studio-snapshot-pane .react-flow__node[data-id="lead"]').dblclick();
  await team.waitFor();
  const dependencies = team.locator('.team-dependency');
  await dependencies.nth(1).locator('polygon').waitFor({ state: 'visible' });
  assert.equal(await team.locator('.team-entry polygon').count(), 1);
  assert.match(await dependencies.first().locator('.react-flow__edge-path').getAttribute('d') ?? '', /^M [^V]+ V [^ ]+$/);
  assert.match(await dependencies.nth(1).locator('polygon').getAttribute('transform') ?? '', /rotate\(90\)/);
  await p.waitForFunction(() => {
    const graph = document.querySelector('.team-workspace:not([hidden]) .team-graph');
    if (!graph) return false;
    const bounds = graph.getBoundingClientRect();
    return [...graph.querySelectorAll('.react-flow__node')].every(node => {
      const box = node.getBoundingClientRect();
      return box.top >= bounds.top && box.bottom <= bounds.bottom;
    });
  });
  await button('展开右侧卡片').click();
  await cardTab('团队').click();
  await card.locator('.team-badge.is-readonly').filter({ hasText: '只读记录' }).waitFor();
  await cardTab('任务').click();
  const first = tasks.locator('[data-task-id="T1"]');
  await first.locator('.team-task-heading').click();
  const resize = p.getByRole('separator', { name: '调整卡片宽度' });
  await p.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await resize.press('Home');
  assert.equal(await first.getByText('在团队图中查看负责人').count(), 0);
  assert.equal(await first.getByText('依赖关系').count(), 0);
  assert.ok(await tasks.evaluate(el => el.scrollWidth <= el.clientWidth));

  await cardTab('消息').click();
  await card.locator('.team-messages').getByText(/@A 请认领任务/).waitFor();
  await card.getByRole('combobox', { name: '按发送者筛选' }).click();
  await p.getByRole('option', { name: '编排器', exact: true }).click();
  await card.getByRole('combobox', { name: '按接收者筛选' }).click();
  await p.getByRole('option', { name: 'A', exact: true }).click();
  await card.getByText('1 / 1 条').waitFor();
  await visiblePanel().getByRole('button', { name: '展开全文', exact: true }).click();
  await card.locator('.team-message .process-expand').click();
  assert.ok(await card.locator('.team-messages').evaluate(el => el.scrollWidth <= el.clientWidth));
  await resize.press('End');
  await member.click();
  const inspector = card.locator('.run-node');
  await inspector.waitFor();
  await inspector.getByText('只读快照', { exact: true }).first().waitFor();
  await output.getByText('已认领', { exact: true }).waitFor();
  await cardTab('消息').click();
  assert.equal(await card.locator('.team-send, textarea').count(), 0);
  assert.equal(await p.getByRole('button', { name: '批准', exact: true }).count(), 0);
  await team.locator('.team-breadcrumb').getByRole('button').first().click();
  await p.locator('.team-workspace').waitFor({ state: 'hidden' });
  await p.locator('.studio-snapshot-pane .react-flow__node[data-id="lead"]').waitFor();
  await p.locator('.studio-snapshot-pane .react-flow__node[data-id="lead"]').click();
  if (await button('展开右侧卡片').isVisible()) await button('展开右侧卡片').click();
  await cardTab('运行').click();
  await card.getByRole('button', {name: '删除工作树 · W1'}).waitFor();
  await output.evaluate(el => { el.scrollTop = 0; });
  await message.filter({ hasText: '发送消息' }).waitFor();
  assert.equal(await message.count(), 1);
  await output.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const historyMerge = card.locator('.process-tools').filter({ hasText: '合并代码' });
  await historyMerge.locator('.process-speaker').getByText('编排器', {exact: true}).waitFor();
  await card.getByRole('button', {name: '删除工作树 · W1'}).waitFor();
  for (const nodeId of ['start', 'input']) {
    await p.locator(`.studio-snapshot-pane .react-flow__node[data-id="${nodeId}"]`).click();
    const result = card.locator('.workflow-result');
    await result.getByText('设计 12', { exact: true }).scrollIntoViewIfNeeded();
    assert.equal(await result.locator('.process-preview, .process-expand').count(), 0);
  }
  await p.locator('.studio-snapshot-pane .react-flow__node[data-id="end"]').click();
  if (await button('展开右侧卡片').isVisible()) await button('展开右侧卡片').click();
  await cardTab('运行').click();
  const ports = card.locator('.workflow-exit-port');
  await ports.first().waitFor();
  assert.deepEqual(await ports.locator('.workflow-result-actions strong').allTextContents(), ['执行结果', '报告副本']);
  for (const port of [ports.first(), ports.last()]) {
    await port.getByText('任务 12', { exact: true }).scrollIntoViewIfNeeded();
    assert.equal(await port.locator('.process-preview, .process-expand').count(), 0);
  }
  await p.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
  await ports.first().getByRole('button', { name: '复制原文' }).click();
  await ports.first().getByText('已复制').waitFor();
  const copied = await p.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied.replaceAll('\r\n', '\n'), report);
  assert.deepEqual(errors, []);
  console.log('通过团队空态、只读限制、上次运行与只读历史团队视图');
} catch (error) {
  console.error(errors, (await p.locator('body').innerText()).slice(0, 1800));
  throw error;
} finally {
  await browser.close();
  server.close();
  await s.close();
  rmSync(root, { recursive: true, force: true });
}
