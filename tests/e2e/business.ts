import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { startAnalysis, secondSelection, closeTopic } from '../fixtures/business';
import { call, answer, model, scripted } from '../fixtures/model';
import type { Request } from '@weave/llm-api';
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
/** 计划批准后的首次协调调用：按名称解析成员地址并通知认领。 */
function notifyConsult(name: string) {
  return (r: Request) => {
    const block = r.messages.at(-1)?.content[0];
    assert.ok(block?.type === 'text' && /团队已激活|存在就绪任务待认领|收到成员或用户请求/.test(block.text));
    const data = JSON.parse(block.text.split('\n').at(-1)!) as {
      members: { name: string; id: string }[];
    };
    const target = data.members.find((member) => member.name === name);
    assert.ok(target, 'notify member ' + name);
    return answer('', call('send_message', { to: target.id, body: '@' + name + ' 请认领任务' }, 'notify-' + name));
  };
}
const claimTask = (id: string, revision: number) =>
  answer('', call('claim_task', { task: id, revision }, 'claim-' + id));
let resumeDiscussion!: () => void;
const discussionGate = new Promise<void>((resolve) => { resumeDiscussion = resolve; });
const fixture = scripted(
  startAnalysis(),
  answer('确认'.repeat(1000) + '\n\n| 需求 | 结果 |\n| --- | --- |\n| 检查 | 通过 |'),
  { status: 'failed', code: 'CONTEXT_LENGTH_EXCEEDED', text: '', blocks: [] },
  answer('历史摘要仅用于模型输入'),
  async () => {
    await discussionGate;
    return answer('', secondSelection());
  },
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
  notifyConsult('A'),
  answer('已通知'),
  claimTask('T1', 1),
  answer('已认领'),
  answer(
    '',
    call('write_file', { path: 'delete.ts', content: 'export const confirmDelete = true;' }),
    call('submit_task_result', { files: ['delete.ts'] }),
  ),
  answer('已实现确认'),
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
  notifyConsult('B'),
  answer('已通知'),
  claimTask('T2', 1),
  answer('已认领'),
  answer(
    '',
    call('write_file', { path: 'guard.ts', content: 'export const guard = true;' }),
    call('submit_task_result', { files: ['guard.ts'] }),
  ),
  answer('已增加提交保护'),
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
  async () => {
    await finishGate;
    return answer('{"result":true}');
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
const app = express();
let staleProject: ReturnType<typeof s.projects.create> | undefined;
app.get('/api/v1/projects/:id', (req, res, next) => {
  if (staleProject?.id === req.params.id) res.json(staleProject);
  else next();
});
app.get('/api/v1/projects/:id/runs', (req, res, next) => {
  if (staleProject?.id === req.params.id) res.json([]);
  else next();
});
app.use(createHttp(s));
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
const errors: string[] = [];
p.on('pageerror', (e) => errors.push(e.message));
p.setDefaultTimeout(10000);
const button = (name: string) => p.getByRole('button', { name, exact: true });
const cardTab = (name: string) => p.locator('.studio-card-tabs').getByRole('tab', { name, exact: true });
const bottomTab = (name: string) =>
  p.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: name });
const chooseOption = async (trigger: ReturnType<typeof p.getByRole>, name: string) => {
  await trigger.click();
  await p.getByRole('option', { name, exact: true }).click();
};
const chooseOptionAt = async (trigger: ReturnType<typeof p.getByRole>, index: number) => {
  await trigger.click();
  await p.getByRole('listbox').getByRole('option').nth(index).click();
};
const pendingRow = (text: string | RegExp) =>
  p.locator('.studio-bottom-body .studio-run-row').filter({ hasText: text }).first();
const tabLabels = async (selector: string) =>
  (await p.locator(selector).getByRole('tab').allInnerTexts()).map((value) => value.split('\n')[0]!.trim());
async function openPending(title: string | RegExp) {
  await bottomTab('待处理').click();
  const row = pendingRow(title);
  await row.waitFor({timeout:45000});
  await row.click();
  const dialog = p.locator('[role="dialog"].pending-interaction');
  await dialog.waitFor();
  return dialog;
}
try {
  const project = s.projects.create({ name: '测试交付', path: dir, templateId: 'software-development' });
  s.projects.ensureWorkspace(project.id);
  await p.goto(url + '/#project/' + project.id + '/workflow/software-development');
  await button('收起卡片').click();
  // 保存触发的旧工程响应可能在启动成功之后才返回，运行列表随后才赶上。
  staleProject = project;
  const [started] = await Promise.all([
    p.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/runs')),
    button('运行').click(),
  ]);
  const { runId } = await started.json();
  await p.locator('.run-breadcrumb [aria-current="page"]').filter({ hasText: '需求分析' }).waitFor();
  staleProject = undefined;
  await p.locator('.run-node-title h3').filter({ hasText: '群聊讨论' }).waitFor();
  await p.locator('.studio-tab-pane:visible .react-flow__node.selected[data-id="chat"]').waitFor();
  await p.locator('.process-body').getByText(/确认确认/).first().waitFor();
  await cardTab('属性').click();
  resumeDiscussion();
  await bottomTab('待处理').click();
  await pendingRow(/确认执行计划 v1/).waitFor();
  assert.equal(await cardTab('属性').getAttribute('aria-selected'), 'true');
  await p.goto('about:blank');
  // 进行中的本机运行通过深链接定位到所属工作流标签，而不是独立运行页。
  await p.goto(url + '/#project/' + project.id + '/run/' + runId);
  await p.locator('.studio-tab-pane:visible .react-flow').waitFor();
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
  assert.deepEqual(await tabLabels('.studio-bottom-tabs'), ['待处理', '问题']);

  const overview = p.locator('.studio-canvas-area');
  const enterOverview = async () => {
    await button('工作流全览').click();
    assert.equal(await button('工作流全览').getAttribute('aria-pressed'),'true');
    await button('适应全图').click();
    await overview.getByRole('button', { name: '编排并执行', exact: true }).click();
    assert.equal(await overview.locator('.studio-card, .studio-card-restore').count(), 0);
  };
  const inspectTeam = async () => {
    await overview.locator('.react-flow__node[data-id="execution"]:visible').dblclick();
    await overview.locator('.react-flow__node[data-id="lead"]:visible').dblclick();
    await p.locator('.team-workspace:not([hidden])').waitFor();
    await button('展开右侧卡片').click();
    await cardTab('团队').click();
  };
  await bottomTab('待处理').click();
  await pendingRow(/确认执行计划 v1/).waitFor();
  await inspectTeam();
  const teamView = p.locator('.studio-card');
  await teamView.locator('.team-badge.is-preview').first().waitFor();
  assert.match(await teamView.locator('.team-summary-line').innerText(), /计划预览/);
  assert.equal(await p.getByLabel('选择子图帧').count(), 0);
  // 返回根图后再审批。
  await p.locator('.team-breadcrumb').getByRole('button').first().click();
  await p.locator('.team-workspace').waitFor({ state: 'hidden' });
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

  // 运行结束后仍留在当前工作流，通过接口核对受审成果。
  dialog = await openPending(/确认执行计划 v2/);
  await dialog.getByText('批准', { exact: true }).click();
  await dialog.getByRole('button', { name: '提交回答', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await enterOverview();
  finishRun();
  await p.locator('.studio-tab-status').waitFor({ state: 'hidden', timeout: 45000 });
  assert.equal(await button('工作流全览').getAttribute('aria-pressed'), 'true');
  assert.ok(await p.locator('.studio-run-btn').isDisabled());
  await button('工作流全览').click();
  const completed = s.snapshot(runId);
  assert.equal(completed.status, 'completed', completed.reason);
  const result = completed.deliveries?.[0];
  assert.ok(result?.review.passed);
  assert.equal(git('rev-parse', result.branch), result.sha);
  assert.equal(git('rev-parse', 'HEAD'), base);
  const deliveryUrl = url + '/api/v1/runs/' + runId + '/delivery';
  const deliveryQuery = '?deliveryId=' + encodeURIComponent(result.deliveryId);
  const diff = await p.request.get(deliveryUrl + '/diff' + deliveryQuery + '&path=guard.ts');
  assert.ok(diff.ok(), await diff.text());
  assert.match((await diff.json()).patch, /diff --git/);
  const download = await p.request.get(deliveryUrl + '/download' + deliveryQuery);
  assert.ok(download.ok(), await download.text());
  assert.equal((await download.body()).subarray(0, 2).toString(), 'PK');
  const preview = await p.request.get(deliveryUrl + '/preview' + deliveryQuery + '&path=preview.html');
  assert.ok(preview.ok(), await preview.text());
  assert.match(preview.headers()['content-security-policy'] ?? '', /sandbox/);
  assert.match(await preview.text(), /<h1>受审 HTML<\/h1>/);
  const beforeApply = await p.request.get(deliveryUrl + deliveryQuery);
  assert.ok(beforeApply.ok(), await beforeApply.text());
  assert.ok((await beforeApply.json()).applyError);
  writeFileSync(join(dir, '.git/info/exclude'), '/.weave/\n', { flag: 'a' });

  // 上轮过程留在侧卡，选中组合不会切换到快照。
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="execution"]').click();
  await cardTab('运行').click();
  await p.locator('.run-inspector-head .node-status').waitFor();
  assert.equal(await p.locator('.run-inspector [role="note"]').count(), 0);
  assert.equal(await button('查看上次执行子图').count(), 0);
  assert.equal(await p.locator('.studio-snapshot-pane').count(), 0);

  const runHash = '#project/' + project.id + '/run/' + runId;
  await p.goto(url + '/#project/' + project.id + '/run/missing-run');
  const missingRun = p.locator('[role="alertdialog"]').filter({ hasText: '找不到该运行记录' });
  await missingRun.waitFor();
  assert.equal(await p.locator('.proj-inline-alert').filter({ hasText: '找不到该运行记录' }).count(), 0);
  await missingRun.getByRole('button', { name: '关闭通知', includeHidden: true }).click();
  await missingRun.waitFor({ state: 'detached' });
  // The project root is locked while the page holds an editing session; leave it before
  // reopening the same directory with a separate database and no event stream.
  await button('工程菜单').click();
  await p.getByRole('menuitem', { name: '关闭工程', exact: true }).click();
  await p.getByRole('heading', { level: 1, name: /织序/ }).waitFor();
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
    await p.locator('.studio-snapshot-pane').waitFor();
    await p.getByText(/只读快照 ·/).waitFor();
    assert.equal(await p.locator('.run-view').count(), 0);
    // 历史快照只读：没有实时 Git、回答或执行控件。
    assert.deepEqual(await p.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), [
      '节点',
      '属性',
      '运行',
    ]);
    assert.deepEqual(await p.locator('.studio-bottom-tabs').getByRole('tab').allInnerTexts(), [
      '待处理',
      '问题',
    ]);
    assert.equal(await p.getByRole('button', { name: '终止', exact: true }).count(), 0);
    assert.equal(await p.getByRole('button', { name: '运行', exact: true }).count(), 0);
    assert.equal(await button('差异').count(), 0);
    assert.equal(await p.getByRole('link', { name: '下载 ZIP', exact: true }).count(), 0);
    assert.equal(await button('应用到当前分支').count(), 0);
    await enterOverview();
    await overview.locator('.overview-link').first().waitFor({ state: 'attached' });
    await button('工作流全览').click();
    await inspectTeam();
    const team = p.locator('.studio-card');
    const generations = team.getByRole('combobox', { name: '团队代次', exact: true });
    const teamRounds = team.getByRole('combobox', { name: '轮次', exact: true });
    assert.match(await generations.innerText(), /第 2 代 · 已关闭/);
    await p.locator('.team-graph').getByRole('group', { name: 'B', exact: true }).waitFor();
    assert.equal(await team.getByRole('button', { name: '跟随最新' }).count(), 0);
    for (const [index, name, other] of [[0, 'A', 'B'], [1, 'B', 'A']] as const) {
      await chooseOptionAt(generations, index);
      await team.locator('.team-roster button').filter({ hasText: 'executor' }).first().click();
      await team.locator('.process-message').filter({ hasText: '@' + name + ' 请认领任务' }).waitFor();
      assert.equal(await team.locator('.process-message').filter({ hasText: '@' + other }).count(), 0);
      await cardTab('团队').click();
    }
    // 旧轮次保留原计划、成员和消息；手动查看旧版本不自动跳回最新。
    await chooseOption(teamRounds, '第 1 轮');
    assert.match(await generations.innerText(), /第 1 代 · 已关闭/);
    await p.locator('.team-graph').getByRole('group', { name: 'A', exact: true }).waitFor();
    assert.equal(await p.locator('.team-graph').getByRole('group', { name: 'B', exact: true }).count(), 0);
    await team.getByRole('tab', { name: '消息' }).click();
    await team.locator('.team-messages').getByText(/@A 请认领任务/).waitFor();
    assert.equal(await team.locator('.team-messages').getByText(/@B 请认领任务/).count(), 0);
    await team.getByRole('tab', { name: '任务' }).click();
    await team.locator('.team-task-list').getByText(/负责人：/).first().waitFor();
    await team.locator('.team-task-list').getByText('确认删除', { exact: true }).waitFor();
    assert.equal(await team.getByRole('button', { name: '批准', exact: true }).count(), 0);
    // 切回最新轮次查看 v2 的任务与消息。
    await cardTab('团队').click();
    await chooseOption(teamRounds, '第 2 轮');
    await team.getByRole('tab', { name: '消息' }).click();
    await team.locator('.team-messages').getByText(/@B 请认领任务/).waitFor();
    assert.equal(await team.locator('.team-messages').getByText(/@A 请认领任务/).count(), 0);
    await team.getByRole('tab', { name: '任务' }).click();
    await team.locator('.team-task-list').getByText('防止重复提交', { exact: true }).waitFor();
    assert.equal(await p.getByRole('button', { name: '批准', exact: true }).count(), 0);
    // 只读历史不提供发送入口。
    assert.equal(await team.locator('.team-send').count(), 0);
  } finally {
    archiveServer.closeAllConnections();
    archiveServer.close();
    await archive.close();
  }
  // 服务端仍可将本机受审提交快进至当前工作区。
  await p.goto(url + '/#project/' + project.id + '/workflow/software-development');
  await p.locator('.studio-tab').filter({ hasText: '软件开发' }).waitFor();
  const repoResponse = await p.request.get(deliveryUrl + deliveryQuery);
  assert.ok(repoResponse.ok(), await repoResponse.text());
  const repo = await repoResponse.json();
  assert.equal(repo.currentHead, base);
  assert.equal(repo.applyError, undefined);
  const session = await p.request.get(url + '/api/v1/session');
  assert.ok(session.ok());
  const { csrf } = await session.json();
  const apply = await p.request.post(deliveryUrl + '/apply', {
    headers: { Origin: url, 'X-Weave-CSRF': csrf, 'Idempotency-Key': 'business-apply' },
    data: {
      expectedBranch: repo.currentBranch,
      expectedHead: repo.currentHead,
      expectedVersion: repo.version,
      reviewedSha: result.sha,
      deliveryId: result.deliveryId,
      confirmed: true,
    },
  });
  assert.ok(apply.ok(), await apply.text());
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
  await contentRow.getByRole('combobox').click();
  await p.getByRole('option', { name: '固定值', exact: true }).click();
  const affected = p.getByRole('dialog', { name:'确认端口变更', exact: true });
  await affected.getByText('取消').click();
  await affected.waitFor({state:'detached'});
  await contentRow.getByText(/来自.*需求分析/).waitFor();
  await button('撤销').click();
  await button('撤销').click();
  await contentRow.waitFor({state:'detached'});
  await editorNodes.and(p.locator('[data-id="execution"]')).dblclick();
  const lead = editorNodes.and(p.locator('[data-id="lead"]'));
  await lead.click();
  await cardTab('属性').click();
  assert.equal(await button('添加总结调用').count(), 0);
  await editorNodes.and(p.locator('[data-id="concat"]')).click();
  await cardTab('属性').click();
  assert.deepEqual(await p.locator('.studio-card:visible .port-editor').getByLabel('端口名称').evaluateAll(
    nodes => nodes.map(node => (node as HTMLInputElement).value)), ['编排器总结', '审查结论']);
  await editorNodes.and(p.locator('[data-id="out"]')).click();
  await cardTab('属性').click();
  const exitPorts = p.locator('.studio-card:visible .port-editor');
  assert.equal(await exitPorts.getByLabel('端口名称').inputValue(), '执行结果');
  await button('添加端口').click();
  await exitPorts.nth(1).getByLabel('端口名称').fill('代码说明');
  await exitPorts.nth(1).getByRole('button', { name: '上移' }).click();
  assert.equal(await exitPorts.first().getByLabel('端口名称').inputValue(), '代码说明');
  assert.equal(await exitPorts.last().getByLabel('端口名称').inputValue(), '执行结果');
  await exitPorts.first().getByRole('button', { name: '删除端口' }).click();
  await exitPorts.nth(1).waitFor({ state: 'detached' });
  assert.equal(await exitPorts.getByLabel('端口名称').inputValue(), '执行结果');
  await p.reload();
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="analysis"]').dblclick();
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="designer"]').waitFor();
  assert.equal(await p.locator('.studio-snapshot-pane').count(), 0);
  await p.locator('.studio-tab-pane:visible .react-flow__node[data-id="designer"]').click();
  await cardTab('属性').click();
  const label = p.getByLabel('显示名称', { exact: true });
  const properties = p.locator('.studio-card:visible .properties');
  const portSummary = properties.locator('button').filter({ hasText: '文本端口' });
  const portName = properties.getByLabel('端口名称');
  assert.match(await portSummary.innerText(), /需求规格/);
  assert.equal(await portName.isVisible(), false);
  assert.equal(await properties.getByLabel('本次任务').isVisible(), true);
  const promptSummary = properties.locator('button').filter({ hasText: '角色提示词' });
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
  await button('适应全图').click();
  await overview.getByText('临时设计草稿', { exact: true }).click();
  for (const key of ['Control+z', 'Control+v', 'Delete']) await p.keyboard.press(key);
  assert.ok(await button('撤销').isDisabled());
  assert.ok(await p.locator('.studio-run-btn').isDisabled());
  assert.equal(await p.locator('.studio-card, .studio-card-restore').count(), 0);
  assert.ok(await overview.locator('.overview-box').count()>4);
  await button('工作流全览').click();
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
  await roleModel.click();
  await p.getByRole('option', { name: '跟随角色', exact: true }).click();
  await roles.locator('button').first().click();
  assert.equal(await role.isVisible(), false);
  await roles.locator('button').first().click();
  assert.equal(await role.isChecked(), true);
  assert.match(await roleModel.innerText(), /跟随角色/);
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
  await speech.getByRole('button', { name: '收起', exact: true }).waitFor({ timeout: 5000 });
  await speech.locator('table').waitFor({ timeout: 3000 });
  assert.ok(await speech.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await narrow.evaluate(el => el.parentNode?.removeChild(el));
  await speech.getByRole('button', { name: '收起' }).click();
  await speech.getByRole('button', { name: '展开全文' }).waitFor();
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
  resumeDiscussion();
  finishRun();
  await browser.close();
  server.close();
  await s.close();
  rmSync(root, { recursive: true, force: true });
}
