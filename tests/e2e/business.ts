import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { startAnalysis, secondSelection, closeTopic } from '../fixtures/business';
import { call, answer, model, scripted } from '../fixtures/model';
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
let finishRun!: () => void;
const finishGate = new Promise<void>((resolve) => {
  finishRun = resolve;
});
const fixture = scripted(
  startAnalysis(),
  answer('确认'.repeat(1000) + '\n\n| 需求 | 结果 |\n| --- | --- |\n| 检查 | 通过 |'),
  { status: 'failed', code: 'CONTEXT_LENGTH_EXCEEDED', text: '', blocks: [] },
  answer('历史摘要仅用于模型输入'),
  answer('', secondSelection()),
  answer('可取消'),
  answer('', closeTopic(), call('finish_discussion', { summary: '确认' })),
  answer('删除可取消'),
  answer('点击删除时确认'),
  answer(
    '',
    call('create_agent', { name: 'A', template: 'executor' }),
    call('create_task', {
      id: 'T1',
      tree: 'W1',
      title: '确认删除',
      description: '删除前确认',
      depends: [],
      target: '增加确认行为',
      verification: '检查实现',
      member: 'A',
    }),
    call('finalize_plan'),
  ),
  answer('计划'),
  answer(
    '',
    call('write_file', { path: 'delete.ts', content: 'export const confirmDelete = true;' }),
    call('submit_task_result', { files: ['delete.ts'] }),
  ),
  answer('已实现确认'),
  answer('', call('submit_integration', { files: [] })),
  answer('汇总完成'),
  answer('', call('candidate_diff')),
  (r) => {
    const result = r.messages.at(-1)?.content[0];
    assert.ok(result?.type === 'tool-result');
    return answer(
      '',
      call('submit_review', { verdict: 'failed', evidenceRefs: [JSON.parse(result.content).ref] }),
    );
  },
  answer('需要防止重复提交'),
  answer('{"result":false}'),
  (r) => {
    const block = r.messages.at(-1)!.content[0];
    assert.ok(block.type === 'text' && block.text.includes('需要防止重复提交'));
    const reuse = JSON.parse(block.text.split('\n').at(-1)!.replace('当前草稿与可复用候选 ', '')).candidate
      .sha;
    return answer(
      '',
      call('create_agent', { name: 'B', template: 'executor' }),
      call('create_task', {
        id: 'T2',
        tree: 'W1',
        title: '防止重复提交',
        description: '增加提交保护',
        depends: [],
        target: '保护',
        verification: '检查保护',
        member: 'B',
      }),
      call('finalize_plan', { reuse }),
    );
  },
  answer('修订计划'),
  answer(
    '',
    call('write_file', { path: 'guard.ts', content: 'export const guard = true;' }),
    call('submit_task_result', { files: ['guard.ts'] }),
  ),
  answer('已增加提交保护'),
  answer('', call('submit_integration', { files: [] })),
  answer('修订汇总完成'),
  answer('', call('candidate_diff')),
  (r) => {
    const result = r.messages.at(-1)?.content[0];
    assert.ok(result?.type === 'tool-result');
    return answer(
      '',
      call('submit_review', { verdict: 'passed', evidenceRefs: [JSON.parse(result.content).ref] }),
    );
  },
  answer('审查通过'),
  answer('{"result":true}'),
  async () => {
    await finishGate;
    return answer('已完成删除确认');
  },
);
const s = new Service({
  templates: resolve('templates'),
  filename: join(root, 'db'),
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
let previewProbes = 0;
let zipResponse = '未收到 ZIP 请求';
server.prependListener('request', (request, response) => {
  if (request.url?.includes('/delivery/download')) {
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
const bottomTab = (name: string) =>
  p.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: name });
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
  const { runId } = await s.startProject(project.id, { workflowId: 'software-development' });
  // 进行中的本机运行通过深链接定位到所属工作流标签，而不是独立运行页。
  await p.goto(url + '/#project/' + project.id + '/run/' + runId);
  await p.locator('.studio-canvas-run').waitFor();
  await p.waitForURL(new RegExp('#project/' + project.id + '/workflow/software-development'));
  assert.equal(await p.locator('.run-view').count(), 0);
  assert.equal(await p.getByRole('button', { name: '终止', exact: true }).count(), 1);
  assert.equal(await p.getByText('最近运行', { exact: true }).count(), 0);
  assert.equal(await p.getByRole('button', { name: '暂停', exact: true }).count(), 0);
  assert.equal(await p.getByRole('button', { name: '继续', exact: true }).count(), 0);
  assert.equal(await p.getByRole('button', { name: /重跑|试跑/ }).count(), 0);
  assert.deepEqual(await p.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), [
    '节点',
    '属性',
    '运行',
    'Git',
  ]);
  assert.deepEqual(await tabLabels('.studio-bottom-tabs'), ['待处理', '问题', '输出与交付', '终端']);

  const overview = p.locator('dialog.workflow-overview');
  const enterOverview = async () => {
    await button('工作流全览').click();
    await overview.getByText('全部展开', { exact: true }).click();
    await overview.getByRole('button', { name: '编排器', exact: true }).click();
  };
  await bottomTab('待处理').click();
  await pendingRow(/确认执行计划 v1/).waitFor();
  await enterOverview();
  await overview
    .locator('.team-view')
    .getByText(/计划预览/)
    .waitFor();
  assert.equal(await overview.locator('.team-view details').count(), 0);
  await overview.getByText('返回', { exact: true }).click();
  let dialog = await openPending(/确认执行计划 v1/);
  await dialog.getByText(/1 棵逻辑工作树/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '保存草稿' }).count(), 0);
  const savedDraft = p.waitForResponse((response) =>
    response.request().method() === 'PUT' && /\/interactions\/[^/]+\/draft$/.test(response.url()) &&
    response.ok(),
  );
  const approve = dialog.getByRole('radio', { name: '批准', exact: true });
  await approve.check();
  const { revision } = await (await savedDraft).json();
  await dialog.locator('.todo header small').filter({ hasText: new RegExp('v' + revision + '$') }).waitFor();
  assert.equal(await approve.evaluate((input) => document.activeElement === input), true);
  await p.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  dialog = await openPending(/确认执行计划 v1/);
  assert.equal(await dialog.getByRole('radio', { name: '批准', exact: true }).isChecked(), true);
  await dialog.getByRole('button', { name: '提交回答', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  dialog = await openPending(/确认执行起点/);
  await dialog.getByText('仅使用已提交的 HEAD', { exact: true }).click();
  await dialog.getByRole('button', { name: '提交回答', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });

  // 运行结束后仍留在当前工作流；受审交付在底部“输出与交付”中展示与操作。
  dialog = await openPending(/确认执行计划 v2/);
  await dialog.getByText('批准', { exact: true }).click();
  await dialog.getByRole('button', { name: '提交回答', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await enterOverview();
  await overview.locator('.team-diagram').waitFor();
  finishRun();
  await overview.getByRole('button', { name: '原编排器总结', exact: true }).click();
  await overview
    .locator('aside')
    .getByText(/已完成删除确认/)
    .waitFor();
  await overview.getByText('返回', { exact: true }).click();
  await bottomTab('输出与交付').click();
  try {
    await p.getByRole('heading', { name: '独立审查通过', exact: true }).waitFor({ timeout: 60_000 });
  } catch (cause) {
    const { status, reason } = s.snapshot(runId);
    throw new Error(`未显示独立审查通过，运行状态 ${status}，原因 ${reason ?? '未提供'}`, { cause });
  }
  const result = s.snapshot(runId).deliveries![0];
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
    assert.equal(
      readFileSync(await download.path())
        .subarray(0, 2)
        .toString(),
      'PK',
    );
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

  // 任务编排模块展开真实子帧：从运行页进入只读执行帧，子帧包含编排、汇总、独立审查、判断与总结节点。
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="execution"]').click();
  await cardTab('运行').click();
  await button('查看上次执行子图').click();
  await p.locator('.studio-canvas-run').waitFor();
  await p.getByText(/只读快照 · 运行/).waitFor();
  await p.locator('.success-toast').filter({ hasText: '正在查看上次执行子图（只读）' }).waitFor();
  const bar = p.locator('.studio-canvas-run .canvas-bar');
  await bar.locator('[aria-current="page"]').waitFor();
  assert.doesNotMatch(await bar.innerText(), /节点\s*\d+|边\s*\d+|上次执行子图/);
  assert.equal(await p.locator('.studio-notice').filter({ hasText: '上次执行子图' }).count(), 0);
  const frameNodes = p.locator('.studio-canvas-run .react-flow__node');
  for (const label of ['编排器', '汇总 Agent', '审查 Agent', '判断 Agent', '原编排器总结']) {
    await frameNodes.filter({ hasText: label }).first().waitFor();
  }
  const frameOptions = await p.getByLabel('选择子图帧').locator('option').allInnerTexts();
  assert.ok(frameOptions.length >= 2, '应出现根图与执行子帧');
  assert.ok(frameOptions.some((value) => /子图 \d+ · 已完成/.test(value)));
  const selector = p.getByLabel('选择子图帧');
  const childId = await selector.inputValue();
  await bar.locator('.run-breadcrumb button').first().click();
  await bar.locator('.run-breadcrumb button').waitFor({ state: 'detached' });
  assert.notEqual(await selector.inputValue(), childId);
  await selector.selectOption(childId);
  await frameNodes.filter({ hasText: '编排器' }).first().waitFor();
  // 返回后恢复当前草稿；快照中不显示 Git 与终端页签。
  assert.deepEqual(await p.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), [
    '节点',
    '属性',
    '运行',
  ]);
  assert.deepEqual(await p.locator('.studio-bottom-tabs').getByRole('tab').allInnerTexts(), [
    '待处理',
    '问题',
    '输出与交付',
  ]);
  await button('返回').click();
  await p.locator('.studio-canvas-run').waitFor({ state: 'detached' });
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="execution"]').waitFor();

  const runHash = '#project/' + project.id + '/run/' + runId;
  // The project root is locked while the page holds an editing session; leave it before
  // reopening the same directory with a separate database and no event stream.
  await button('工程菜单').click();
  await button('关闭工程').click();
  await p.locator('.welcome').waitFor();
  // Reopen the same project without the live database or event stream.
  const archive = new Service({ filename: join(root, 'archive.db'), templates: resolve('templates') });
  const archiveServer = createHttp(archive)
    .use(express.static(resolve('dist')))
    .listen(0, '127.0.0.1');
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
    assert.deepEqual(await p.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), [
      '节点',
      '属性',
      '运行',
    ]);
    assert.deepEqual(await p.locator('.studio-bottom-tabs').getByRole('tab').allInnerTexts(), [
      '待处理',
      '问题',
      '输出与交付',
    ]);
    assert.equal(await p.getByRole('button', { name: '终止', exact: true }).count(), 0);
    assert.equal(await p.getByRole('button', { name: '运行', exact: true }).count(), 0);
    assert.equal(await button('差异').count(), 0);
    assert.equal(await p.getByRole('link', { name: '下载 ZIP', exact: true }).count(), 0);
    assert.equal(await button('应用到当前分支').count(), 0);
    await bottomTab('输出与交付').click();
    await p.getByRole('heading', { name: '独立审查通过', exact: true }).waitFor();
    assert.equal(await p.locator('.review-file').count(), 0);
    await enterOverview();
    await overview.locator('.team-view summary').first().waitFor();
    await overview.locator('.overview-ports line').first().waitFor({ state: 'attached' });
    const rounds = overview.locator('aside label').filter({ hasText: '当前轮' }).locator('select');
    const team = overview.locator('.team-view');
    await team.getByText(/B · 已销毁/).waitFor();
    await rounds.selectOption('1');
    await team.getByText(/A · 已销毁/).waitFor();
    assert.equal(await team.getByText(/B · 已销毁/).count(), 0);
    await overview
      .getByText(/回边 0\/3/)
      .first()
      .waitFor({ state: 'attached' });
    const message = overview.locator('.team-diagram g[aria-label]').first();
    await message.locator('circle').click();
    await overview.locator('.team-link[open]').first().waitFor();
    await overview
      .locator('.team-link[open]')
      .getByText(/已实现确认/)
      .waitFor();
    await overview.getByRole('button', { name: '任务编排与执行', exact: true }).click();
    await overview.locator('aside').getByText('本轮尚未发布结果').waitFor();
    assert.doesNotMatch(await overview.locator('aside').innerText(), /已完成删除确认/);
    await rounds.selectOption('2');
    await overview.locator('aside').getByText(/已完成删除确认/).waitFor();
    await overview.getByRole('button', { name: '编排器', exact: true }).click();
    await team.getByText(/B · 已销毁/).waitFor();
    assert.equal(await team.getByText(/已实现确认/).count(), 0);
    await overview.getByLabel('显示消息连线').uncheck();
    assert.equal(await overview.locator('.team-diagram g[aria-label]').count(), 0);
    await overview.getByText('任务清单', { exact: true }).click();
    await overview.getByText(/负责人/).waitFor();
    assert.equal(await overview.getByText('批准', { exact: true }).count(), 0);
    await overview.getByText('返回', { exact: true }).click();
  } finally {
    archiveServer.closeAllConnections();
    archiveServer.close();
    await archive.close();
  }
  // 回到当前工程的工作流画布，已结束的本机运行仍可在“输出与交付”中应用受审成果。
  await p.goto(url + '/#project/' + project.id + '/workflow/software-development');
  await p.locator('.studio-tab').filter({ hasText: '软件开发' }).waitFor();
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

  const editorNodes = p.locator('.studio-tab-pane:visible .react-flow__node');
  await cardTab('节点').click();
  await button('写入文件').click();
  const contentRow = p.locator('[data-tool-parameter="content"]');
  await contentRow.waitFor();
  await button('选择路径').waitFor();
  await button('适应全图').click();
  await editorNodes.locator('[data-handleid="design"].source').dragTo(contentRow);
  await contentRow.getByText(/来自.*需求分析/).waitFor();
  await contentRow.getByRole('combobox').selectOption('literal');
  const affected = p.getByRole('dialog', { name:'确认端口变更' });
  await affected.getByText('取消').click();
  await affected.waitFor({state:'detached'});
  await contentRow.getByText(/来自.*需求分析/).waitFor();
  await button('撤销').click();
  await button('撤销').click();
  await contentRow.waitFor({state:'detached'});
  await editorNodes.and(p.locator('[data-id="execution"]')).dblclick();
  const lead = editorNodes.and(p.locator('[data-id="lead"]'));
  const finish = editorNodes.and(p.locator('[data-id="finish"]'));
  await finish.click();
  p.once('dialog', (d) => d.accept());
  await p.locator('.node-toolbar [title="删除节点"]').click();
  await finish.waitFor({ state: 'detached' });
  for (let i = 0; i < 2; i++) {
    await lead.click();
    await p.locator('.node-toolbar [title="添加总结调用"]').click();
    await cardTab('属性').click();
    assert.equal(await p.getByLabel('原编排器', { exact: true }).inputValue(), 'lead');
  }
  await button('撤销').click();
  await button('撤销').click();
  await finish.waitFor();
  await p.reload();
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="analysis"]').dblclick();
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="designer"]').waitFor();
  assert.equal(await p.locator('.studio-canvas-run').count(), 0);
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="designer"]').click();
  await cardTab('属性').click();
  const label = p.getByLabel('显示名称', { exact: true });
  const properties = p.locator('.studio-card:visible .properties');
  const portSummary = properties.locator('summary').filter({ hasText: '文本端口' });
  const portName = properties.getByLabel('端口名称');
  assert.match(await portSummary.innerText(), /需求规格/);
  assert.equal(await portName.isVisible(), false);
  assert.equal(await properties.getByLabel('本次任务').isVisible(), true);
  const promptSummary = properties.locator('summary').filter({ hasText: '角色提示词' });
  assert.match(await promptSummary.innerText(), /跟随模板/);
  await promptSummary.click();
  await properties.getByLabel('覆盖角色提示词').fill('测试覆盖');
  await promptSummary.click();
  assert.match(await promptSummary.innerText(), /已覆盖/);
  await button('撤销').click();
  assert.match(await promptSummary.innerText(), /跟随模板/);
  await portSummary.click();
  assert.equal(await portName.inputValue(), '需求规格');
  assert.equal(await properties.getByRole('button', { name: '上移' }).count(), 0);
  await portName.fill('规格草稿');
  await portSummary.click();
  assert.match(await portSummary.innerText(), /规格草稿/);
  await portSummary.click();
  assert.equal(await portName.inputValue(), '规格草稿');
  await button('撤销').click();
  assert.equal(await portName.inputValue(), '需求规格');
  await portSummary.click();
  await label.fill('临时设计草稿');
  const viewport = p.locator('.studio-tab-pane:visible .react-flow__viewport');
  const transform = await viewport.getAttribute('style');
  await button('工作流全览').click();
  await overview.getByText('展开一层', { exact: true }).click();
  await overview.getByText('临时设计草稿', { exact: true }).click();
  for (const key of ['Control+z', 'Control+v', 'Delete']) await p.keyboard.press(key);
  await overview.getByText('全部收起', { exact: true }).click();
  assert.equal(await overview.locator('.overview-box').count(), 4);
  await overview.getByText('返回', { exact: true }).click();
  assert.equal(await label.inputValue(), '临时设计草稿');
  assert.equal(await viewport.getAttribute('style'), transform);
  await button('撤销').click();
  assert.equal(await label.inputValue(), '设计规格编写者');
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="chat"]').click();
  const roles = p.locator('.discussion-roles');
  const row = roles.locator('.discussion-role:has(input:not(:checked))').first();
  const roleName = await row.locator('.choice').innerText();
  const role = roles.getByRole('checkbox', { name: roleName, exact: true });
  await role.check();
  const roleModel = roles.getByRole('combobox', { name: roleName + ' 模型', exact: true });
  await roleModel.selectOption('$role');
  await roles.locator('summary').click();
  assert.equal(await role.isVisible(), false);
  await roles.locator('summary').click();
  assert.equal(await role.isChecked(), true);
  assert.equal(await roleModel.inputValue(), '$role');
  await role.uncheck();
  await cardTab('运行').click();
  const topicButton = p.getByLabel('议题列表', { exact: true });
  await topicButton.click({ timeout: 5000 });
  const topicCard = p.locator('.run-topic-card');
  const cardBounds = await topicCard.boundingBox();
  const headerBounds = await p.locator('.run-node .run-inspector-head').boundingBox();
  assert.ok(cardBounds && headerBounds && cardBounds.width <= headerBounds.width + 1);
  assert.ok(Math.abs(cardBounds.x + cardBounds.width - headerBounds.x - headerBounds.width) < 2);
  await topicCard.getByText('标题', { exact: true }).waitFor({ timeout: 5000 });
  assert.match(await topicCard.innerText(), /1 \/ 1 已完成/);
  assert.equal(await topicCard.locator('li small').innerText(), '已完成');
  assert.equal(await p.locator('.run-node .run-inspector-head [aria-label="关闭"]').count(), 0);
  assert.equal(await p.locator('.process-divider').getByText('标题', { exact: true }).count(), 0);
  const narrow = await p.addStyleTag({ content: '.run-node { width: 260px !important; }' });
  for (const label of [topicCard.locator('li > span'), p.locator('.process-speaker strong').first()]) {
    assert.ok(await label.evaluate(el => {
      const original = el.textContent;
      el.textContent = 'LongName'.repeat(20);
      const parent = el.parentElement!;
      const fits = parent.scrollWidth <= parent.clientWidth + 1;
      el.textContent = original;
      return fits;
    }));
  }
  await p.keyboard.press('Escape');
  await topicCard.waitFor({ state: 'hidden', timeout: 3000 });
  await topicButton.click();
  await p.locator('.run-node-title').click();
  await topicCard.waitFor({ state: 'hidden', timeout: 3000 });
  // The process opens at the latest reply. Scroll back to mount the first round.
  await p.locator('.process-body').evaluate(el => { el.scrollTop = 0; });
  const speech = p.locator('.process-text').filter({ hasText: '确认'.repeat(100) }).first();
  await speech.getByRole('button', { name: '展开全文' }).click({ timeout: 5000 });
  assert.equal(await speech.locator('.process-preview').count(), 0);
  await speech.locator('table').waitFor({ timeout: 3000 });
  assert.ok(await speech.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await narrow.evaluate(el => el.parentNode?.removeChild(el));
  await speech.getByRole('button', { name: '收起' }).click();
  assert.equal(await speech.locator('.process-preview').count(), 1);
  const avatar = speech.locator('.process-avatar');
  assert.ok(await avatar.isVisible());
  assert.equal(await avatar.innerText(), Array.from(await speech.locator('.process-speaker strong').innerText())[0]);
  const compression = p.locator('.process-compression');
  await compression.getByText(/上下文已压缩.*2 条历史消息/).click();
  await compression.getByText(/预计输入从/).waitFor();
  assert.doesNotMatch(await p.locator('.process-body').innerText(), /历史摘要仅用于模型输入/);
  assert.deepEqual(errors, []);
  console.log('通过单图软件开发、团队审批、两个组合帧、历史、受审下载与快进确认');
} catch (e) {
  console.error(errors, (await p.locator('body').innerText()).slice(0, 1500));
  throw e;
} finally {
  finishRun();
  await browser.close();
  server.close();
  await s.close();
  rmSync(root, { recursive: true, force: true });
}
