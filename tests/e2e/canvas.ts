import { chromium, _electron as electron } from 'playwright';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { repositoryFixture } from '../fixtures/git';
import type { Graph } from '@weave/contracts';

const root = mkdtempSync(join(tmpdir(), 'canvas-'));
const path = join(root, 'project');
mkdirSync(path);
repositoryFixture(path);
const service = new Service({
  templates: resolve('templates'),
  filename: join(root, 'db'),
  stateDir: join(root, 'state'),
  worktrees: join(root, 'worktrees'),
});
const app = createHttp(service);
app.use(express.static(resolve('dist')));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
// Optional renderer check on systems where the Linux desktop host cannot be built.
async function launch() {
  if (process.argv.includes('--electron')) {
    const main = join(root, 'main.cjs');
    writeFileSync(
      main,
      `
      const {app,BrowserWindow}=require('electron');
      app.setPath('userData',__dirname);
      app.whenReady().then(()=>{
        global.win=new BrowserWindow({show:false,width:1440,height:900,webPreferences:{backgroundThrottling:false}});
      });
    `,
    );
    const browser = await electron.launch({ args: [main] });
    return { browser, page: await browser.firstWindow() };
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  return { browser, page: await browser.newPage({ viewport: { width: 1440, height: 900 } }) };
}
const { browser, page } = await launch().catch(async (error) => {
  server.close();
  await service.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  throw error;
});
page.setDefaultTimeout(10000);
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
try {
  const project = service.projects.create({ name: '画布验收', path, templateId: 'blank' });
  service.projects.ensureWorkspace(project.id);
  const child: Graph = {
    nodes: [
      { id: 'start', type: 'start', config: { outputs: [] } },
      {
        id: 'ask',
        type: 'tool',
        label: '询问平台',
        config: {
          name: 'ask_user',
          params: {
            questions: {
              source: 'literal',
              value: [
                { type: 'text', question: '目标平台？' },
                { type: 'text', question: '目标目录？' },
              ],
            },
          },
        },
      },
      { id: 'out', type: 'end', config: { inputs: [{ id: 'text', label: '正文' }] } },
    ],
    edges: [
      { id: 'go', kind: 'control', from: 'start', to: 'ask' },
      { id: 'body', kind: 'data', from: ['ask', 'text'], to: ['out', 'text'] },
    ],
  };
  const flow = service.projects.createWorkflow(project.id, {
    value: {
      name: '提问模块验收',
      graph: {
        nodes: [
          { id: 'module', type: 'module', label: '平台要求', config: { kind: 'composite', graph: child } },
          { id: 'out', type: 'end', config: { inputs: [{ id: 'text', label: '结果' }] } },
        ],
        edges: [{ id: 'result', kind: 'data', from: ['module', 'text'], to: ['out', 'text'] }],
      },
    },
  });
  await page.goto('http://127.0.0.1:' + address.port + '/#project/' + project.id + '/workflow/' + flow.id);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const toggle = button('工作流全览');
  const canvas = page.locator('.studio-tab-pane:visible .react-flow');
  const original = await canvas.elementHandle();
  const nodes = canvas.locator('.react-flow__node');
  const positions = () => nodes.evaluateAll(items => items.map(item => (item as HTMLElement).style.transform));
  const line = canvas.locator('.react-flow__edge');
  await line.waitFor({ state: 'attached' });
  const initialPositions = await positions();
  await line.dispatchEvent('click');
  await button('断开').click();
  await line.waitFor({ state: 'detached' });
  assert.deepEqual(await positions(), initialPositions);

  const output = nodes.filter({ hasText: '出口' });
  const box = await output.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + 40, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 70, box.y + 120, { steps: 10 });
  await page.mouse.up();
  const moved = await positions();
  assert.equal(moved[0], initialPositions[0]);
  assert.notEqual(moved[1], initialPositions[1]);
  await canvas.locator('.source[data-handleid="text"]').dragTo(output.locator('.target[data-handleid="text"]'));
  await line.waitFor({ state: 'attached' });
  assert.deepEqual(await positions(), moved);
  for (let i = 0; i < 3; i++) await button('撤销').click();
  assert.deepEqual(await positions(), initialPositions);
  assert.ok(await button('撤销').isDisabled());
  const geometry = () =>
    canvas.evaluate(async (el) => {
      await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
      return [
        el.clientWidth,
        el.clientHeight,
        el.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform,
      ];
    });
  const card = page.locator('.question-card');
  const run = page.locator('.studio-run-btn');
  for (const expand of [false, true]) {
    await button('缩小').click();
    const before = await geometry();
    if (expand) {
      const position = await toggle.boundingBox();
      await toggle.click();
      assert.deepEqual(await toggle.boundingBox(), position);
      for (const action of [button('撤销'), button('重做'), button('保存'), run]) {
        assert.ok(await action.isVisible());
        assert.ok(await action.isDisabled());
      }
      assert.equal(await page.locator('.studio-card, .studio-card-restore').count(), 0);
      await toggle.click();
      assert.deepEqual(await toggle.boundingBox(), position);
    }
    await run.click();
    await card.waitFor();
    if (expand) await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), String(expand));
    const current = await geometry();
    assert.equal(current[2], before[2]);
    if (expand) assert.ok(Number(current[0]) >= Number(before[0]));
    assert.ok(await original!.evaluate((el) => el.isConnected && !!el.getClientRects().length));
    if (expand) {
      const edge = canvas.locator('.react-flow__edge[data-id="0"]');
      await edge.dispatchEvent('click');
      assert.equal(await page.locator('.studio-card, .studio-card-restore, .question-card').count(), 0);
      assert.ok(await button('终止').isDisabled());
      await button('平台要求').dblclick();
      await button('返回全览').click();
      assert.deepEqual(await geometry(), current);
      await toggle.click();
      assert.equal(await canvas.locator('.react-flow__node.draggable').count(), 0);
      await card.waitFor();
    }
    await card.getByLabel('目标平台？').fill('Windows');
    await card.getByRole('button', { name: '下一步' }).click();
    assert.deepEqual(await geometry(), before);
    await card.getByLabel('目标目录？').fill('docs');
    await card.getByRole('button', { name: '提交', exact: true }).click();
    await run.waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.ok(await button('保存').isEnabled());
    assert.deepEqual(await geometry(), before);
  }
  await run.click();
  await card.waitFor();
  await toggle.click();
  assert.ok(await button('终止').isDisabled());
  await toggle.click();
  const moduleNode = canvas.getByText('平台要求', { exact: true });
  const restore = button('展开右侧卡片');
  await button('收起卡片').click();
  await moduleNode.click();
  await geometry();
  assert.ok(await restore.isVisible());
  await restore.click();
  await button('收起卡片').click();
  await moduleNode.dblclick();
  await canvas.getByText('询问平台', { exact: true }).waitFor();
  assert.ok(await restore.isVisible());
  await button('终止').click();
  await button('终止').waitFor({ state: 'hidden' });
  await button('终止中').waitFor({ state: 'hidden' });
  assert.equal(await button('返回编辑').count(), 0);
  await run.waitFor();
  await canvas.getByText('平台要求', { exact: true }).waitFor();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.ok(await button('保存').isEnabled());
  // 用真实等待中的运行固定后端状态，只替换浏览器读取的快照。
  await run.click();
  await card.waitFor();
  const diagnostic = page.locator('.run-diagnostic');
  let failed = false;
  await page.route(/\/projects\/[^/]+\/runs\/[^/?]+$/, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.status = failed ? 'failed' : 'running';
    data.pending = 0;
    data.interactions = [];
    data.version += failed ? 2 : 1;
    if (failed) data.reason = 'CONTEXT_LENGTH_EXCEEDED';
    await route.fulfill({ response, json: data });
  });
  await card.waitFor({ state: 'hidden' });
  assert.equal(await diagnostic.count(), 0);
  await page.clock.setFixedTime(new Date(Date.now() + 65_000));
  await diagnostic.getByText(/60 秒没有新进度/).waitFor();
  assert.ok(await button('终止').isEnabled());
  failed = true;
  await button('刷新状态').click();
  await diagnostic.getByText(/上下文容量不足/).waitFor();
  await button('查看问题').click();
  await page.locator('.bottom-issue-row').filter({ hasText: 'CONTEXT_LENGTH_EXCEEDED' })
    .getByText(/缩短输入/).waitFor();
  assert.deepEqual(errors, []);
  console.log('画布运行、全览、连线、进入子图、分页答题、终止与返回编辑通过');
} catch (error) {
  console.error(errors, await page.locator('body').innerText());
  throw error;
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  await service.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
