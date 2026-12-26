import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import type { Graph } from '@weave/contracts';
import { answer, model, scripted } from '../fixtures/model';
import { repositoryFixture } from '../fixtures/git';

let releaseRound2!: () => void;
const round2Gate = new Promise<void>((resolve) => {
  releaseRound2 = resolve;
});
let releaseRound3!: () => void;
const round3Gate = new Promise<void>((resolve) => {
  releaseRound3 = resolve;
});
// 作者三轮依次产出初稿、修订稿和终稿；条件节点只在终稿时通过，前两轮退回。
const fixture = scripted(
  answer('初稿'),
  async () => {
    await round2Gate;
    return answer('修订稿');
  },
  async () => {
    await round3Gate;
    return answer('终稿');
  },
);

const root = mkdtempSync(join(tmpdir(), 'Weave 轮次浏览器 '));
const dir = join(root, '轮次工程');
mkdirSync(dir);
repositoryFixture(dir);
const s = new Service({
  templates: resolve('templates'),
  filename: join(root, 'db'),
  stateDir: join(root, 'state'),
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
const p = await browser.newPage({ locale: 'zh-CN', timezoneId: 'UTC', viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
p.on('pageerror', (e) => errors.push(e.message));
p.setDefaultTimeout(15000);
const button = (name: string) => p.getByRole('button', { name, exact: true });
const cardTab = (name: string) => p.locator('.studio-card-tabs').getByRole('tab', { name, exact: true });
const canvasNode = (id: string) => p.locator(`.studio-tab-pane:visible .react-flow__node[data-id="${id}"]`);

try {
  const project = s.projects.create({ name: '轮次验收', path: dir, templateId: 'blank' });
  s.projects.ensureWorkspace(project.id);
  const graph = {
    nodes: [
      {
        id: 'author',
        type: 'agent',
        label: '作者',
        config: {
          mode: 'normal',
          definition: { name: '作者', systemPrompt: '起草正文' },
          inputs: [{ id: 'feedback', label: '退回意见', required: false }],
        },
      },
      {
        id: 'gate',
        type: 'condition',
        label: '验收',
        config: {
          inputs: [{ id: 'text', label: '正文' }],
          predicate: { input: 'text', op: 'eq', value: '终稿' },
        },
      },
      { id: 'out', type: 'end', label: '出口', config: { inputs: [{ id: 'text', label: '结果' }] } },
    ],
    edges: [
      { id: 'draft', kind: 'data', from: ['author', 'text'], to: ['gate', 'text'] },
      { id: 'retry', kind: 'feedback', from: ['gate', 'no'], to: ['author', 'feedback'], limit: 2 },
      { id: 'result', kind: 'data', from: ['gate', 'yes'], to: ['out', 'text'] },
    ],
  } as unknown as Graph;
  const flow = s.projects.createWorkflow(project.id, { value: { name: '轮次流程', graph } });
  const { runId } = await s.startProject(project.id, { workflowId: flow.id });
  // 等第 1 轮完成并进入第 2 轮；第 2 轮模型回复被门闩挂起，运行保持在进行中。
  for (let tries = 0; ; tries++) {
    const frame = s.snapshot(runId).graph;
    const current = frame.slots.find((slot) => slot.node === 'author');
    const first = frame.history.find((slot) => slot.node === 'author' && slot.round === 1);
    if (current?.round === 2 && current.status === 'running' && first?.status === 'completed') break;
    assert.ok(tries < 200, '等待作者进入第 2 轮超时');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  await p.goto(url + '/#project/' + project.id + '/run/' + runId);
  await p.waitForURL(new RegExp('#project/' + project.id + '/workflow/' + flow.id));
  await canvasNode('author').waitFor();
  await canvasNode('author').click();
  await cardTab('运行').click();
  const card = p.locator('.studio-card');
  const panel = card.locator('.run-node');
  const status = panel.locator('.run-inspector-head .node-status');
  const body = panel.locator('.process-body');
  const rounds = panel.getByRole('combobox', { name: '切换轮次' });
  const selected = rounds.locator('[data-slot="select-value"]');
  const list = p.getByRole('listbox');
  const choose = async (name: string) => {
    await rounds.click();
    await list.waitFor();
    await list.getByRole('option', { name, exact: true }).click();
    await list.waitFor({ state: 'hidden' });
  };
  await rounds.waitFor();
  await rounds.click();
  await list.waitFor();
  assert.deepEqual(
    (await list.locator('[role="option"]').allInnerTexts()).map((text) => text.trim()),
    ['第 1 轮', '第 2 轮（最新）'],
  );
  assert.equal(await selected.textContent(), '第 2 轮（最新）');
  assert.equal(await status.innerText(), '执行中');

  const center = async (locator: typeof rounds) => {
    const box = (await locator.boundingBox())!;
    return box.x + box.width / 2;
  };
  const middle = await center(rounds);
  assert.ok(Math.abs(await center(list) - middle) <= 1);
  assert.equal(await selected.evaluate((el) => getComputedStyle(el).textAlign), 'center');
  for (const option of await list.locator('[role="option"]').all()) {
    assert.equal(await option.evaluate((el) => getComputedStyle(el).textAlign), 'center');
  }
  await p.keyboard.press('Home');
  await p.keyboard.press('Enter');
  await list.waitFor({ state: 'hidden' });
  await body.getByText('初稿', { exact: true }).waitFor();
  assert.equal(await status.innerText(), '已完成');
  assert.match(await canvasNode('author').innerText(), /执行中[\s\S]*第 2 轮/);

  // 重新打开运行页恢复跟随，再固定第一轮跨过下一次更新。
  await cardTab('属性').click();
  await cardTab('运行').click();
  assert.equal(await selected.textContent(), '第 2 轮（最新）');
  await choose('第 1 轮');
  releaseRound2();
  await canvasNode('author').filter({ hasText: /第 3 轮/ }).waitFor();
  await rounds.click();
  await list.waitFor();
  await list.locator('[role="option"]', { hasText: '第 3 轮（最新）' }).waitFor();
  await p.keyboard.press('Escape');
  await list.waitFor({ state: 'hidden' });
  assert.equal(await selected.textContent(), '第 1 轮');
  assert.equal(await status.innerText(), '已完成');
  await body.getByText('初稿', { exact: true }).waitFor();
  assert.equal(await body.getByText('修订稿', { exact: true }).count(), 0);
  assert.match(await canvasNode('author').innerText(), /执行中[\s\S]*第 3 轮/);

  await choose('第 2 轮');
  await body.getByText('修订稿', { exact: true }).waitFor();
  assert.equal(await body.getByText('初稿', { exact: true }).count(), 0);
  await choose('第 3 轮（最新）');
  assert.equal(await selected.textContent(), '第 3 轮（最新）');
  assert.equal(await status.innerText(), '执行中');
  releaseRound3();
  // 运行结束后进入编辑态并保留上一轮记录；重新选中节点进入「运行」查看最新轮结果。
  await canvasNode('author').filter({ hasText: /已完成/ }).waitFor();
  await canvasNode('author').click();
  await cardTab('运行').click();
  await panel.locator('.process-body').getByText('终稿', { exact: true }).waitFor();
  assert.equal(await status.innerText(), '已完成');
  assert.equal(await selected.textContent(), '第 3 轮（最新）');
  assert.equal(await p.getByRole('button', { name: '终止', exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('通过节点轮次筛选、固定旧轮、回到最新与画布状态隔离');
} catch (e) {
  console.error(errors, (await p.locator('body').innerText()).slice(0, 1500));
  throw e;
} finally {
  releaseRound2();
  releaseRound3();
  await browser.close();
  server.close();
  await s.close();
  rmSync(root, { recursive: true, force: true });
}
