import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { executionModel } from '../fixtures/execution';
import { model } from '../fixtures/model';
import { repositoryFixture } from '../fixtures/git';
const root = mkdtempSync(join(tmpdir(), 'Weave 浏览器 ')),
  dir = join(root, '笔记应用与编辑器');
mkdirSync(dir);
const { git } = repositoryFixture(dir);
writeFileSync(
  join(dir, 'preview.html'),
  `<!doctype html>
<h1>受审 HTML</h1>
<img src="/api/v1/session?delivery-preview-probe">
<script>document.querySelector('h1').textContent = document.cookie || '脚本已执行'</script>`,
);
git('add', 'preview.html');
git('commit', '-m', 'preview fixture');
const base = git('rev-parse', 'HEAD');
const fixture = executionModel();
const s = new Service({
  templates: resolve('templates'),
  filename: join(root, 'db'),
  worktrees: join(root, 'trees'),
  client: (m) => {
    const send = async (request: Parameters<typeof fixture.send>[0]) => fixture.send(request);
    return { model: m, stream: send, complete: send };
  },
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
let previewProbes = 0;
let zipResponse = '未收到 ZIP 请求';
server.prependListener('request', (request, response) => {
  if (request.url?.endsWith('/delivery/download')) {
    zipResponse = '已收到 ZIP 请求，响应尚未完成';
    response.once('close', () => {
      zipResponse = response.headersSent
        ? `HTTP ${response.statusCode}，${response.getHeader('content-type')}，响应${response.writableFinished ? '已完成' : '中断'}`
        : '发送响应头前连接关闭';
    });
  }
  if (request.url === '/api/v1/session?delivery-preview-probe') previewProbes++;
});
await once(server, 'listening');
const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const p = await browser.newPage({
  locale: 'zh-CN',
  timezoneId: 'UTC',
  viewport: { width: 1440, height: 900 },
});
const errors: string[] = [];
p.on('pageerror', (e) => errors.push(e.message));
p.setDefaultTimeout(10000);
const button = (name: string) => p.getByRole('button', { name, exact: true });
const tab = (name: string) => p.getByRole('tab', { name, exact: true });
try {
  const project = s.projects.create({ name: '测试交付', path: dir, templateId: 'software-development' });
  s.projects.ensureWorkspace(project.id);
  const design = s.documents.import(project.id, '标题', '去空格', ['全空白拒绝']);
  const { runId } = s.startProject(project.id, { workflowId: 'task-execution', inputs: { design } });
  await p.goto(url + '/#project/' + project.id + '/run/' + runId);
  await p.getByRole('button', { name: /核对 Git 基线/ }).click();
  await p.getByText('仅使用已提交的 HEAD', { exact: true }).click();
  await button('提交回答').click();
  await p.getByRole('button', { name: /确认执行计划/ }).click();
  await p.getByText(/依赖 T1、T2/).waitFor();
  await p.getByText('批准', { exact: true }).click();
  await button('提交回答').click();
  await tab('交付').click();
  try {
    await p.getByRole('heading', { name: '独立审查通过', exact: true }).waitFor({ timeout: 60_000 });
  } catch (cause) {
    const { status, reason } = s.snapshot(runId);
    throw new Error(`未显示独立审查通过，运行状态 ${status}，原因 ${reason ?? '未提供'}`, { cause });
  }
  const executionId = p.url().split('/').at(-1)!;
  const result = s.snapshot(executionId).output!.delivery as { branch: string; sha: string };
  assert.equal(git('rev-parse', result.branch), result.sha);
  assert.equal(git('rev-parse', 'HEAD'), base);
  await button('差异').click();
  await p.locator('.review-file pre').filter({ hasText: 'diff --git' }).waitFor();
  let filename = '未知文件名';
  try {
    const [download] = await Promise.all([
      p.waitForEvent('download'),
      p.getByRole('link', { name: '下载 ZIP', exact: true }).click(),
    ]);
    filename = download.suggestedFilename();
    const failure = await download.failure();
    if (failure) throw new Error(failure);
    assert.equal(readFileSync(await download.path()).subarray(0, 2).toString(), 'PK');
  } catch (cause) {
    throw new Error(`ZIP 下载或校验失败，${filename}，${zipResponse}`, { cause });
  }
  await button('preview.html').click();
  await button('隔离预览').click();
  const preview = p.frameLocator('iframe[title="隔离预览 · preview.html"]').locator('h1');
  assert.equal(await preview.textContent(), '受审 HTML');
  assert.equal(await preview.evaluate(() => window.origin), 'null');
  assert.equal(previewProbes, 0);
  assert.equal(await p.locator('iframe[title="隔离预览 · preview.html"]').getAttribute('sandbox'), '');

  assert.equal(await button('应用到当前分支').isDisabled(), true);
  writeFileSync(join(dir, '.git/info/exclude'), '/.weave/\n', { flag: 'a' });
  const runHash = new URL(p.url()).hash;
  // The project root is locked while the page holds an editing session; leave it before
  // reopening the same directory with a separate database and no event stream.
  await button('工程菜单').click();
  await button('关闭工程').click();
  await p.locator('.welcome').waitFor();
  // Reopen the same project without the live database or event stream.
  const archive = new Service({ filename: join(root, 'archive.db'), templates: resolve('templates') });
  const archiveServer = createHttp(archive).use(express.static(resolve('dist'))).listen(0, '127.0.0.1');
  try {
    await once(archiveServer, 'listening');
    archive.projects.open({ path: dir });
    const address = archiveServer.address();
    assert.ok(address && typeof address !== 'string');
    await p.goto('http://127.0.0.1:' + address.port + runHash);
    await p.getByText('历史只读', { exact: true }).waitFor();
    await button('差异').click();
    await p.locator('.review-file pre').filter({ hasText: 'diff --git' }).waitFor();
    assert.equal(await button('删除').isEnabled(), false);
  } finally {
    archiveServer.closeAllConnections();
    archiveServer.close();
    await archive.close();
  }
  await p.goto(url + '/#project/' + project.id + '/run/' + runId);
  const apply = button('应用到当前分支');
  p.once('dialog', (d) => d.dismiss());
  await apply.click();
  assert.equal(git('rev-parse', 'HEAD'), base);
  p.once('dialog', (d) => d.accept());
  await apply.click();
  await p.getByText('当前分支已包含成果', { exact: true }).waitFor();
  assert.equal(git('rev-parse', 'HEAD'), result.sha);
  assert.deepEqual(errors, []);
  console.log('通过工程审批、受审文件、隔离预览、下载与确认快进');
} catch (e) {
  console.error(errors, (await p.locator('body').innerText()).slice(0, 1500));
  throw e;
} finally {
  await browser.close();
  server.close();
  await s.close();
  rmSync(root, { recursive: true, force: true });
}
