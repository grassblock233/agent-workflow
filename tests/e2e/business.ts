import { emptyRepository } from '../fixtures/git';
import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { renderSpec, type RequirementSpec } from '@weave/workflow-modules/shared';
import { executionModel } from '../fixtures/execution';
import { design } from '../fixtures/business';
import { answer, model, scripted } from '../fixtures/model';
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
const cardTab = (name: string) => p.locator('.studio-card-tabs').getByRole('tab', { name, exact: true });
const bottomTab = (name: string) => p.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: name });
const pendingRow = (text: string | RegExp) =>
  p.locator('.studio-bottom-body .studio-run-row').filter({ hasText: text }).first();
const tabLabels = async (selector: string) =>
  (await p.locator(selector).getByRole('tab').allInnerTexts()).map((value) => value.split('\n')[0]!.trim());
async function openPending(title: string | RegExp) {
  await bottomTab('待处理').click();
  const row = pendingRow(title);
  await row.waitFor();
  await row.click();
  const dialog = p.locator('dialog.pending-interaction');
  await dialog.waitFor();
  return dialog;
}
try {
  const project = s.projects.create({ name: '测试交付', path: dir, templateId: 'software-development' });
  s.projects.ensureWorkspace(project.id);
  const designRef = s.documents.import(project.id, '标题', '去空格', ['全空白拒绝']);
  const { runId } = await s.startProject(project.id, {
    workflowId: 'task-execution',
    inputs: { design: designRef },
  });
  // 进行中的本机运行通过深链接定位到所属工作流标签，而不是独立运行页。
  await p.goto(url + '/#project/' + project.id + '/run/' + runId);
  await p.locator('.studio-canvas-run').waitFor();
  await p.waitForURL(new RegExp('#project/' + project.id + '/workflow/task-execution'));
  assert.equal(await p.locator('.run-view').count(), 0);
  assert.equal(await p.getByRole('button', { name: '终止', exact: true }).count(), 1);
  assert.equal(await p.getByText('最近运行', { exact: true }).count(), 0);
  assert.equal(await p.getByRole('button', { name: '暂停', exact: true }).count(), 0);
  assert.equal(await p.getByRole('button', { name: '继续', exact: true }).count(), 0);
  assert.equal(await p.getByRole('button', { name: /重跑|试跑/ }).count(), 0);
  assert.deepEqual(await p.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), ['节点', '属性', '运行', 'Git']);
  assert.deepEqual(await tabLabels('.studio-bottom-tabs'), ['待处理', '问题', '输出与交付', '终端']);

  // 基线核对与计划确认不再内嵌在运行页中，而是通过“待处理”打开对应控件。
  let dialog = await openPending('工作区有未提交变化，执行将使用独立工作树');
  assert.equal(await dialog.locator('h2').innerText(), '工作区有未提交变化，执行将使用独立工作树');
  await dialog.getByText('仅使用已提交的 HEAD', { exact: true }).click();
  await dialog.getByRole('button', { name: '提交回答', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });

  await bottomTab('待处理').click();
  dialog = await openPending(/确认执行计划 v1？/);
  await dialog.getByText(/依赖 T1、T2/).waitFor();
  await dialog.getByText('批准', { exact: true }).click();
  await dialog.getByRole('button', { name: '提交回答', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });

  // 运行结束后仍留在当前工作流；受审交付在底部“输出与交付”中展示与操作。
  await bottomTab('输出与交付').click();
  try {
    await p.getByRole('heading', { name: '独立审查通过', exact: true }).waitFor({ timeout: 60_000 });
  } catch (cause) {
    const { status, reason } = s.snapshot(runId);
    throw new Error(`未显示独立审查通过，运行状态 ${status}，原因 ${reason ?? '未提供'}`, { cause });
  }
  const result = s.snapshot(runId).output!.delivery as { branch: string; sha: string };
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

  // 任务编排模块展开真实子帧：双击进入本次只读执行帧，子帧包含准备、编排与核验节点。
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="plan"]').dblclick();
  await p.locator('.studio-canvas-run').waitFor();
  await p.getByText(/只读快照 · 运行/).waitFor();
  await p.locator('.canvas-bar-hint').filter({ hasText: '上次执行子图（只读）' }).waitFor();
  const frameNodes = p.locator('.studio-canvas-run .react-flow__node');
  for (const label of ['准备编排材料', '编排 Agent', '核验正式计划']) {
    await frameNodes.filter({ hasText: label }).waitFor();
  }
  const frameOptions = await p.getByLabel('选择子图帧').locator('option').allInnerTexts();
  assert.ok(frameOptions.length >= 2, '应出现根图与执行子帧');
  assert.ok(frameOptions.some((value) => /子图 \d+ · 已完成/.test(value)));
  // 返回后恢复当前草稿；快照中不显示 Git 与终端页签。
  assert.deepEqual(await p.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), ['节点', '属性', '运行']);
  assert.deepEqual(await p.locator('.studio-bottom-tabs').getByRole('tab').allInnerTexts(), ['待处理', '问题', '输出与交付']);
  await button('返回').click();
  await p.locator('.studio-canvas-run').waitFor({ state: 'detached' });
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="plan"]').waitFor();

  const runHash = '#project/' + project.id + '/run/' + runId;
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
    await p.goto('http://127.0.0.1:' + address.port + '/' + runHash);
    await p.locator('.studio-canvas-run').waitFor();
    await p.getByText(/只读快照 · 运行/).waitFor();
    assert.equal(await p.locator('.run-view').count(), 0);
    // 历史快照只读：没有实时 Git、终端、回答或执行控件，也不提供受审文件的写入操作。
    assert.deepEqual(await p.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), ['节点', '属性', '运行']);
    assert.deepEqual(await p.locator('.studio-bottom-tabs').getByRole('tab').allInnerTexts(), ['待处理', '问题', '输出与交付']);
    assert.equal(await p.getByRole('button', { name: '终止', exact: true }).count(), 0);
    assert.equal(await p.getByRole('button', { name: '运行', exact: true }).count(), 0);
    assert.equal(await button('差异').count(), 0);
    assert.equal(await p.getByRole('link', { name: '下载 ZIP', exact: true }).count(), 0);
    assert.equal(await button('应用到当前分支').count(), 0);
    await bottomTab('输出与交付').click();
    await p.getByRole('heading', { name: '独立审查通过', exact: true }).waitFor();
    assert.equal(await p.locator('.review-file').count(), 0);
  } finally {
    archiveServer.closeAllConnections();
    archiveServer.close();
    await archive.close();
  }
  // 回到当前工程的工作流画布，已结束的本机运行仍可在“输出与交付”中应用受审成果。
  await p.goto(url + '/#project/' + project.id + '/workflow/task-execution');
  await p.locator('.studio-tab').filter({ hasText: '任务编排与执行' }).waitFor();
  await bottomTab('输出与交付').click();
  await p.getByRole('heading', { name: '独立审查通过', exact: true }).waitFor();
  const apply = button('应用到当前分支');
  await apply.waitFor();
  p.once('dialog', (d) => d.dismiss());
  await apply.click();
  assert.equal(git('rev-parse', 'HEAD'), base);
  p.once('dialog', (d) => d.accept());
  await apply.click();
  await p.getByText('当前分支已包含成果', { exact: true }).waitFor();
  assert.equal(git('rev-parse', 'HEAD'), result.sha);
  assert.deepEqual(errors, []);

  // 设计模块同样展开真实子帧：校验获准需求 → 设计编写者 → 校验并交付设计。
  const designDir = join(root, '设计工程');
  mkdirSync(designDir);
  emptyRepository(designDir);
  const designFixture = scripted(...design());
  const ds = new Service({
    templates: resolve('templates'),
    filename: join(root, 'design.db'),
    stateDir: join(root, 'design-state'),
    client: (m) => ({ ...designFixture.client, model: m }),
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
  const designApp = createHttp(ds);
  designApp.use(express.static(resolve('dist')));
  const designServer = designApp.listen(0, '127.0.0.1');
  try {
    await once(designServer, 'listening');
    const designAddress = designServer.address();
    assert.ok(designAddress && typeof designAddress !== 'string');
    const designUrl = 'http://127.0.0.1:' + designAddress.port;
    const designProject = ds.projects.create({
      name: '设计子图工程',
      path: designDir,
      templateId: 'requirement-analysis',
    });
    const spec: RequirementSpec = {
      kind: 'requirement',
      id: 'req-e2e',
      version: 1,
      title: '笔记',
      sections: [{ id: 'S1', order: 1, title: '保存', markdown: '保存前去掉标题首尾空格。' }],
      requirements: [{ id: 'R-1', text: '去空格，拒绝全空白', sectionId: 'S1' }],
      decisions: [],
    };
    const reqRef = { id: spec.id, version: spec.version };
    ds.documents.register({
      workspaceId: designProject.id,
      runId: 'fixture',
      workspace: ds.library.current('workspaces', designProject.id).value,
      document: {
        source: reqRef,
        group: spec.id,
        title: spec.title,
        kind: 'requirement',
        markdown: renderSpec(spec),
        value: spec,
      },
    });
    ds.projects.createWorkflow(designProject.id, {
      id: 'design-flow',
      value: {
        name: '设计子图流程',
        graph: {
          nodes: [
            { id: 'a', type: 'start', config: { outputs: { requirement: 'RequirementSpec' } } },
            { id: 'd', type: 'module', config: { name: 'design-spec', author: 'designer' } },
            { id: 'z', type: 'end', config: { inputs: { design: 'DesignSpec' } } },
          ],
          edges: [
            { kind: 'data', from: ['a', 'requirement'], to: ['d', 'requirement'] },
            { kind: 'data', from: ['d', 'design'], to: ['z', 'design'] },
          ],
        },
      } as never,
    });
    const designRun = await ds.startProject(designProject.id, {
      workflowId: 'design-flow',
      inputs: { requirement: reqRef },
    });
    await ds.idle();
    const designView = ds.snapshot(designRun.runId);
    assert.equal(designView.status, 'completed', designView.reason);
    const parent = designView.graph.slots.find((slot) => slot.node === 'd');
    assert.ok(parent?.child, '设计模块应展开真实执行子帧');
    assert.deepEqual(
      parent!.child!.graph.nodes.map((node) => node.label ?? node.id),
      ['in', '校验获准需求', '设计编写者', '校验并交付设计', 'out'],
    );
    const designErrors: string[] = [];
    const dp = await browser.newPage({
      locale: 'zh-CN',
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 },
    });
    dp.on('pageerror', (error) => designErrors.push(error.message));
    dp.setDefaultTimeout(10000);
    try {
      await dp.goto(designUrl + '/#project/' + designProject.id + '/run/' + designRun.runId);
      await dp.locator('.studio-canvas-run').waitFor();
      await dp.getByText(/只读快照 · 运行/).waitFor();
      const designNode = dp.locator('.studio-canvas-run .react-flow__node[data-id="d"]');
      await designNode.waitFor();
      await designNode.dblclick();
      for (const label of ['校验获准需求', '设计编写者', '校验并交付设计']) {
        await dp.locator('.studio-canvas-run .react-flow__node').filter({ hasText: label }).waitFor();
      }
      const designFrames = await dp.getByLabel('选择子图帧').locator('option').allInnerTexts();
      assert.ok(designFrames.length >= 2, '设计快照应提供根图与执行子帧');
      assert.equal(await dp.locator('.run-view').count(), 0);

      // 模块节点属性只显示当前工程定义，不提供历史实现或版本选择。
      // 从快照深链切到工作流 hash 时重新加载以进入编辑画布。
      await dp.goto(designUrl + '/#project/' + designProject.id + '/workflow/design-flow');
      await dp.reload();
      await dp.locator('.studio-shell').waitFor();
      await dp.locator('.studio-tab').filter({ hasText: '设计子图流程' }).waitFor();
      await dp.locator('.studio-canvas-run').waitFor({ state: 'detached' });
      await dp.locator('.studio-tab-pane:visible .react-flow__node[data-id="d"]').click();
      await dp.locator('.studio-card-tabs').getByRole('tab', { name: '属性', exact: true }).click();
      await dp.locator('.studio-card-body input').first().waitFor();
      const propsText = await dp.locator('.studio-card-body').innerText();
      assert.match(propsText, /设计与验收条件|设计编写者/);
      // 模块节点属性使用当前定义，不再提供实现或历史版本选择。
      assert.doesNotMatch(propsText, /版本|实现|历史定义/);
      const moduleSelects = await dp.locator('.studio-card-body select').evaluateAll((selects) =>
        selects.map((select) => (select.getAttribute('aria-label') ?? '') + ' ' + (select.closest('label')?.textContent ?? '')),
      );
      assert.equal(moduleSelects.some((text) => /实现|版本/.test(text)), false, moduleSelects.join(' | '));
      assert.deepEqual(designErrors, []);
    } finally {
      await dp.close();
    }
  } finally {
    designServer.closeAllConnections();
    designServer.close();
    await ds.close();
  }
  console.log('通过工程审批、受审文件、隔离预览、下载与确认快进；设计/计划模块展开真实子帧');
} catch (e) {
  console.error(errors, (await p.locator('body').innerText()).slice(0, 1500));
  throw e;
} finally {
  await browser.close();
  server.close();
  await s.close();
  rmSync(root, { recursive: true, force: true });
}
