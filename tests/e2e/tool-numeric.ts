import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';

const tmp = await mkdtemp(join(tmpdir(), 'Weave 工具数字输入 '));
const proj = join(tmp, 'proj');
let service;
let server: Server | undefined;
let browser: Browser | undefined;
try {
  await mkdir(proj);
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
  service = new Service({ templates: 'templates', filename: join(tmp, 'app.db'), stateDir: join(tmp, 'state') });
  service.recover();
  const info = service.projects.create({ name: '工具数字输入验收', path: proj, templateId: 'blank' });
  const workflow = info.workflows[0];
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
  const nanWarnings: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'warning' && /The specified value "?NaN"? cannot be parsed/.test(message.text())) {
      nanWarnings.push(message.text());
    }
  });
  page.setDefaultTimeout(10000);
  await page.goto(`${url}/#project/${info.id}/workflow/${workflow.id}`);
  await page.locator('.studio-shell').waitFor();

  await page.getByRole('tab', { name: '节点', exact: true }).click();
  await page.getByLabel('搜索节点').fill('查找文件');
  await page.locator('.studio-node-item').filter({ hasText: '查找文件' }).first().click();
  await page.getByRole('tab', { name: '属性', exact: true }).click();

  // pattern 必填，先用固定值补齐，才能走到 limit 的保存校验。
  const pattern = page.locator('[data-tool-parameter="pattern"]');
  await pattern.locator('select').selectOption('literal');
  await pattern.locator('textarea').fill('*.md');

  const limit = page.locator('[data-tool-parameter="limit"]');
  await limit.locator('select').selectOption('literal');
  const input = limit.locator('input[type="number"]');
  assert.equal(await input.inputValue(), '0');
  await input.fill('5');
  const save = page.getByRole('button', { name: /^\s*保存\*?\s*$/ });
  const saveSuccess = async () => {
    const responsePromise = page.waitForResponse(
      (response) => response.request().method() === 'PUT' && response.url().includes('/workflows/'),
    );
    await save.click();
    const response = await responsePromise;
    const body = await response.text();
    assert.equal(response.status(), 200, body);
    await page.getByRole('button', { name: /^\s*保存\s*$/ }).waitFor();
  };
  await saveSuccess();

  // 清空数字固定值：编辑中可以为空；失焦后显示并写回 0，保存不再发送 NaN。
  await input.fill('');
  assert.equal(await input.inputValue(), '', '编辑中应保留空值');
  await input.blur();
  assert.equal(await input.inputValue(), '0', '失焦后应显示 0');
  assert.deepEqual(nanWarnings, [], '清空数字固定值不应触发 NaN 受控输入警告');
  assert.equal(await page.getByText('画布校验未通过', { exact: false }).count(), 0);
  await saveSuccess();

  // 重新打开工程后读取到的仍是写回的 0，而不是编辑期的临时显示值。
  await page.reload();
  await page.locator('.studio-shell').waitFor();
  await page.locator('.react-flow__node').filter({ hasText: '查找文件' }).click();
  await page.getByRole('tab', { name: '属性', exact: true }).click();
  assert.equal(await input.inputValue(), '0');

  assert.deepEqual(errors, []);
  console.log('工具节点整数固定值清空、失焦回零与保存浏览器验收通过');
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
