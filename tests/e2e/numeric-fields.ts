import { chromium } from 'playwright';
import type { Browser, Locator } from 'playwright';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { finderDefinition } from '@weave/tool-file';
import { Ajv } from 'ajv';

const tmp = await mkdtemp(join(tmpdir(), 'Weave 数字输入 '));
const proj = join(tmp, 'proj');
const proj2 = join(tmp, 'proj2');
let service;
let server: Server | undefined;
let browser: Browser | undefined;
try {
  await mkdir(proj);
  await mkdir(proj2);
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
  service = new Service({ templates: 'templates', filename: join(tmp, 'app.db'), stateDir: join(tmp, 'state') });
  service.recover();
  const info = service.projects.create({ name: '数字输入验收', path: proj, templateId: 'group-chat' });
  const workflow = info.workflows.find((item) => item.id === 'group-chat');
  assert.ok(workflow);
  const app = createHttp(service, { auth: 'web' });
  app.use(express.static('dist'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.goto(`${url}/#project/${info.id}/workflow/${workflow.id}`);
  await page.locator('.studio-shell').waitFor();
  const selectNode = async (id: string) => {
    await page.locator(`.react-flow__node[data-id="${id}"]`).click();
  };
  await selectNode('chat');
  const labels = ['成员上限', '每题最少发言人数', '每题发言上限', '议题上限'];
  const field = (label: string) => page.getByLabel(label, { exact: true });
  for (const label of labels) {
    assert.equal(await field(label).getAttribute('type'), 'number');
  }

  // 逐项全删：聚焦期间可以为空，转到另一个输入框（失焦）后显示 0。
  for (let index = 0; index < labels.length; index++) {
    const input = field(labels[index]);
    await input.click();
    await input.press('ControlOrMeta+A');
    await input.press('Backspace');
    assert.equal(await input.inputValue(), '', labels[index] + ' 应在编辑时保留空值');
    await field(labels[(index + 1) % labels.length]).click();
    assert.equal(await input.inputValue(), '0', labels[index] + ' 应在失焦后显示 0');
  }
  // 切换节点再回来，0 已写回属性而不是只改显示值。
  await selectNode('topic');
  await selectNode('chat');
  for (const label of labels) assert.equal(await field(label).inputValue(), '0', label + ' 应保存 0');

  await field('成员上限').fill('12');
  await field('每题最少发言人数').fill('34');

  // 从另一个输入框点入时，光标位于现有数字末尾。
  await field('成员上限').click();
  await field('每题最少发言人数').click();
  await page.keyboard.type('9');
  assert.equal(await field('每题最少发言人数').inputValue(), '349');

  // 从另一个输入框点入的目标框左侧，也在末尾输入。
  await field('成员上限').click();
  const box = await field('每题最少发言人数').boundingBox();
  assert.ok(box);
  await page.mouse.click(box.x + 4, box.y + box.height / 2);
  await page.keyboard.type('9');
  assert.equal(await field('每题最少发言人数').inputValue(), '3499');

  // Tab 首次进入数字框同样从末尾开始输入。
  await field('成员上限').click();
  await page.keyboard.press('Tab');
  assert.equal(
    await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value),
    '3499',
  );
  await page.keyboard.type('9');
  assert.equal(await field('每题最少发言人数').inputValue(), '34999');

  // 团队执行沿用字段：清空后失焦显示 0；消息唤醒额度原本就允许 0。
  const supervisor = service.projects.create({
    name: '团队执行数字输入验收',
    path: proj2,
    templateId: 'agent-execution',
  });
  const supervisorWorkflow = supervisor.workflows[0];
  assert.ok(supervisorWorkflow);
  await page.goto(`${url}/#project/${supervisor.id}/workflow/${supervisorWorkflow.id}`);
  await page.locator('.studio-shell').waitFor();
  await page.locator('.react-flow__node[data-id="execution"]').dblclick();
  await selectNode('lead');
  for (const label of ['成员上限', '并发任务上限', '消息唤醒额度']) {
    const input = field(label);
    await input.waitFor();
    await input.click();
    await input.press('ControlOrMeta+A');
    await input.press('Backspace');
    assert.equal(await input.inputValue(), '', label + ' 应在编辑时保留空值');
    await input.blur();
    assert.equal(await input.inputValue(), '0', label + ' 应在失焦后显示 0');
  }

  const toolPath = join(tmp, 'tools');
  await mkdir(toolPath);
  const tools = service.projects.create({ name: '工具数字输入验收', path: toolPath, templateId: 'blank' });
  const blank = tools.workflows[0];
  assert.ok(blank);
  await page.goto(`${url}/#project/${tools.id}/workflow/${blank.id}`);
  await page.getByRole('tab', { name: '节点', exact: true }).click();
  await page.getByLabel('搜索节点').fill('查找文件');
  await page.locator('.studio-node-item').filter({ hasText: '查找文件' }).first().click();
  await page.getByRole('tab', { name: '属性', exact: true }).click();
  const chooseSource = async (scope: Locator, label: string) => {
    await scope.getByRole('combobox', { name: '参数来源', exact: true }).click();
    await page.getByRole('option', { name: label, exact: true }).click();
  };
  const pattern = page.locator('[data-tool-parameter="pattern"]');
  await chooseSource(pattern, '固定值');
  await pattern.locator('textarea').fill('*.md');
  const limit = page.locator('[data-tool-parameter="limit"]');
  await chooseSource(limit, '固定值');
  const input = limit.locator('input[type="number"]');
  assert.equal(await input.inputValue(), '1');
  await input.click();
  await input.fill('5');
  for (const draft of ['', '0', '1001', '1.5']) {
    await input.click();
    await input.fill(draft);
    assert.equal(await input.inputValue(), draft);
    await input.blur();
    assert.equal(await input.inputValue(), '5');
  }
  const saved = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && response.url().includes('/workflows/'),
  );
  await page.getByRole('button', { name: /^\s*保存\*?\s*$/ }).click();
  assert.equal((await saved).status(), 200);
  await page.reload();
  await page.locator('.react-flow__node').filter({ hasText: '查找文件' }).click();
  await page.getByRole('tab', { name: '属性', exact: true }).click();
  assert.equal(await input.inputValue(), '5');
  const validate = new Ajv().compile(finderDefinition('glob').parameters);
  const args = {
    pattern: await pattern.locator('textarea').inputValue(),
    limit: Number(await input.inputValue()),
  };
  assert.ok(validate(args), JSON.stringify(validate.errors));

  assert.deepEqual(errors, []);
  console.log('数字输入框清空、失焦回零与初次进入光标浏览器验收通过');
} finally {
  try {
    await browser?.close();
  } finally {
    let httpClosed: Promise<void> | undefined;
    if (server?.listening) {
      const running = server;
      httpClosed = new Promise<void>((done) => running.close(() => done()));
    }
    try {
      await service?.close();
    } finally {
      await httpClosed;
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
