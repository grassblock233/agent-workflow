import { chromium } from 'playwright';
import { once } from 'node:events';
import { mkdtemp, rm, mkdir, access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const tmp = await mkdtemp(join(tmpdir(), 'Weave 资源库 '));
const src = join(tmp, 'proj-src');
const second = join(tmp, 'proj-b');
await mkdir(src, { recursive: true });
await mkdir(second, { recursive: true });
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const url = 'http://127.0.0.1:' + port;
const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/index.ts', '--production'], {
  env: {
    ...process.env,
    HOME: tmp,
    USERPROFILE: tmp,
    WEAVE_DB: join(tmp, 'app.db'),
    WEAVE_STATE_DIR: join(tmp, 'state'),
    DEEPSEEK_API_KEY: '',
    PORT: String(port),
  },
  stdio: 'inherit',
});
let browser;
try {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await sleep(100);
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const nav = (name) => page.locator('.studio-nav-item').filter({ hasText: name }).first();
  const chooseDirectory = async (dialog, confirm, name) => {
    const openChooser = dialog.getByRole('button', { name: '选择目录', exact: true });
    await openChooser.click();
    const chooser = page.getByRole('dialog', { name: '选择工程目录' });
    await chooser.waitFor();
    await chooser.getByRole('button', { name, exact: true }).click();
    await chooser.getByRole('button', { name: confirm, exact: true }).click();
    await page.locator('dialog.proj-dir-dialog').waitFor({ state: 'detached' });
    assert.equal(await openChooser.evaluate((button) => button === document.activeElement), true);
    await dialog.locator('.proj-path').filter({ hasText: name }).waitFor();
  };
  const createProject = async (name, dir, template) => {
    await button('新建工程').click();
    const create = page.getByRole('dialog', { name: '新建工程' });
    await create.waitFor();
    await create.locator('#proj-create-name').fill(name);
    await chooseDirectory(create, '选择此目录', dir);
    await create.locator('input[name="proj-template"][value="' + template + '"]').check();
    await create.getByRole('button', { name: '创建工程', exact: true }).click();
    await create.waitFor({ state: 'detached' });
    await page.locator('.studio-shell').waitFor();
  };

  const { graph, layout } = JSON.parse(await readFile('templates/workflows/requirement-analysis/text.json', 'utf8'));
  const { csrf } = await (await context.request.get(url + '/api/v1/session')).json();
  const seed = await context.request.post(url + '/api/v1/workflows', {
    headers: { Origin: url, 'X-Weave-CSRF': csrf, 'Idempotency-Key': crypto.randomUUID() },
    data: { value: { name: '可复用主流程', graph, layout }, expectedVersion: 0 },
  });
  assert.ok(seed.ok(), await seed.text());
  await page.goto(url);
  await page.locator('.welcome').waitFor();
  await createProject('资源验收工程', 'proj-src', 'requirement-analysis');
  await page.waitForURL(/#project\/[^/]+\/workflow\/requirement-analysis/);

  // 问题和工程设置都应定位同一供应商，既不需要输入密钥，也不会提交任何配置。
  const checkRepair = async (scope) => {
    const issue = scope.filter({ hasText: '缺少 API 密钥' }).first();
    await issue.getByRole('button', { name: '设置凭据' }).click();
    const key = page.locator('#lib-provider-key');
    await key.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'lib-provider-key');
    assert.equal(await key.inputValue(), '');
    await page.keyboard.press('Escape');
    await key.waitFor({ state: 'detached' });
  };
  await page.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: '问题' }).click();
  await checkRepair(page.locator('.dependency-issue'));
  await page.locator('.studio-missing').click();
  await checkRepair(page.locator('.lib-missing-list li'));

  // 模型库：缺凭据时测试直接报告且不发送请求。
  await nav('模型库').click();
  await page.getByRole('heading', { name: '模型库' }).waitFor();
  const modelRow = page.locator('.lib-row').filter({ hasText: '最大输出' }).first();
  for (const [before, after, label] of [['default', 'max', '最大'], ['max', 'default', '跟随供应商']]) {
    await modelRow.getByRole('button', { name: '编辑', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '编辑模型' });
    const effort = dialog.getByLabel('默认思考强度');
    assert.equal(await effort.inputValue(), before);
    await effort.selectOption(after);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await modelRow.getByText('思考 ' + label).waitFor();
  }
  const provider = page.locator('.lib-row').filter({ hasText: 'DeepSeek' }).first();
  await provider.waitFor();
  assert.doesNotMatch(await page.locator('.lib-page').innerText(), /· v\d+\b/);
  await provider.getByRole('button', { name: '测试连接', exact: true }).click();
  const testDialog = page.getByRole('dialog', { name: '测试连接' });
  await testDialog.waitFor();
  await testDialog.getByRole('button', { name: '发送测试请求', exact: true }).click();
  await testDialog.locator('.lib-test-result').waitFor();
  const testText = await testDialog.locator('.lib-test-result').innerText();
  assert.match(testText, /缺少凭据/);
  assert.match(testText, /未向供应商发送模型请求/);
  await testDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await testDialog.waitFor({ state: 'detached' });

  await nav('能力库').click();
  await page.getByRole('heading', { name: '能力库', exact: true }).waitFor();
  const search = page.getByRole('searchbox', { name: '搜索工具' });
  const groups = page.getByRole('combobox', { name: '工具分组' });
  await button('查看详情 read_file').waitFor();
  assert.equal(await page.getByText('基础提示词', { exact: true }).count(), 0);
  await groups.selectOption('memory');
  assert.equal(await button('查看详情 read_file').count(), 0);
  await search.fill('MEMORY_');
  for (const name of ['memory_read', 'memory_write']) {
    const opener = button('查看详情 ' + name);
    await opener.click();
    const details = page.getByRole('dialog', { name, exact: true });
    await details.getByRole('heading', { name: '参数', exact: true }).waitFor();
    await details.getByRole('heading', { name: '单工具指导示例' }).waitFor();
    assert.deepEqual(await details.getByRole('button').allTextContents(), ['关闭']);
    if (name === 'memory_read') {
      await details.getByText('画布连线授予只读或读写权限。', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
    } else {
      await details.getByRole('button', { name: '关闭' }).click();
    }
    await details.waitFor({ state: 'detached' });
    assert.ok(await opener.evaluate((el) => el === document.activeElement));
  }
  await search.fill('xyznotfound');
  await page.getByText('没有匹配的工具').waitFor();
  assert.equal(await button('查看详情 memory_write').count(), 0);
  await button('清除筛选').click();
  await button('查看详情 read_file').waitFor();
  assert.equal(await search.inputValue(), '');

  // Agent 节点库：把工程角色发布为全局，再从另一个工程复制到工程。
  await nav('Agent 节点库').click();
  await page.getByRole('heading', { name: 'Agent 节点库' }).waitFor();
  const projectGroup = page.locator('.lib-section').filter({ hasText: '工程专属' });
  const analyst = projectGroup.locator('.lib-agent-card').filter({ hasText: '需求主持人' }).first();
  await analyst.waitFor();
  await analyst.getByRole('button', { name: '发布为全局', exact: true }).click();
  const publish = page.getByRole('dialog', { name: '发布为全局角色' });
  await publish.waitFor();
  await publish.locator('#agent-publish-id').fill('studio-global-agent');
  await publish.locator('#agent-publish-name').fill('全局验收角色');
  await publish.getByRole('button', { name: '发布到全局', exact: true }).click();
  await publish.waitFor({ state: 'detached' });
  await page.locator('.lib-section').filter({ hasText: '用户全局' }).locator('.lib-agent-card').filter({ hasText: '全局验收角色' }).waitFor();
  // 角色卡不再显示版本徽标或可用版本行。
  const agentCardsText = await page.locator('.lib-agent-card').allInnerTexts();
  assert.ok(agentCardsText.length > 0);
  for (const text of agentCardsText) {
    assert.doesNotMatch(text, /可用版本|版本徽标|版本 \d+|\bv\d+\b/);
  }

  await button('工程菜单').click();
  await button('关闭工程').click();
  await page.locator('.welcome').waitFor();
  await createProject('第二工程', 'proj-b', 'blank');
  await page.waitForURL(/#project\/[^/]+\/workflow\/main/);
  await nav('Agent 节点库').click();
  await page.getByRole('heading', { name: 'Agent 节点库' }).waitFor();
  const globalGroup = page.locator('.lib-section').filter({ hasText: '用户全局' });
  const globalCard = globalGroup.locator('.lib-agent-card').filter({ hasText: '全局验收角色' }).first();
  await globalCard.getByRole('button', { name: '复制到工程', exact: true }).click();
  const importer = page.getByRole('dialog', { name: '复制角色到工程' });
  await importer.waitFor();
  assert.equal(await importer.locator('#agent-import-id').inputValue(), 'studio-global-agent');
  await importer.getByRole('button', { name: '复制到工程', exact: true }).click();
  await importer.waitFor({ state: 'detached' });
  await page.locator('.lib-section').filter({ hasText: '工程专属' }).locator('.lib-agent-card').filter({ hasText: '全局验收角色' }).waitFor();

  await button('新建工作流').click();
  const createFlow = page.getByRole('dialog', { name: '新建工作流' });
  const chooser = createFlow.getByRole('combobox', { name: '工作流模板' });
  assert.equal(await chooser.inputValue(), '');
  await chooser.selectOption('requirement-analysis');
  await createFlow.getByRole('textbox').fill('分析副本');
  await createFlow.getByRole('button', { name: '创建工作流' }).click();
  await page.locator('.studio-tab-pane:visible .react-flow__node[data-id="analysis"]').waitFor();
  await nav('工作流模板库').click();
  const builtin = page.getByRole('article', { name: '软件开发', exact: true });
  await builtin.getByRole('button', { name: '只读预览' }).click();
  const previewFlow = page.getByRole('region', { name: '预览工作流模板' });
  await previewFlow.locator('.react-flow__node[data-id="analysis"]').waitFor();
  await previewFlow.getByRole('button', { name: '工作流模板库' }).click();
  await builtin.waitFor();
  assert.doesNotMatch(await page.locator('.lib-page').innerText(), /从工程保存模板|来源工作流|模板名称|保存为模板/);
  const personal = page.getByRole('article', { name: '可复用主流程', exact: true });
  await personal.getByRole('button', { name: '使用模板' }).click();
  assert.equal(await chooser.locator('option:checked').innerText(), '可复用主流程');
  await createFlow.getByRole('textbox').fill('独立主流程');
  await createFlow.getByRole('button', { name: '创建工作流' }).click();
  await page.locator('.studio-tab').filter({ hasText: '独立主流程' }).waitFor();
  await nav('工作流模板库').click();
  page.once('dialog', dialog => dialog.accept());
  await personal.getByRole('button', { name: '删除' }).click();
  await personal.waitFor({ state: 'detached' });

  // 模块库：展示内置模块。
  await nav('模块库').click();
  await page.getByRole('heading', { name: '模块库' }).waitFor();
  await page.locator('.lib-agent-card').first().waitFor();
  const modules = await page.locator('.lib-page').innerText();
  assert.match(modules, /内置/);
  assert.match(modules, /任务编排与执行/);
  // 模块卡去掉标题旁版本徽标、独立版本行和引用里的固定版本。
  assert.doesNotMatch(modules, /版本|固定版本|可用版本/);

  assert.doesNotMatch(modules, /查看引用/);
  for (const id of ['requirement-analysis', 'group-chat', 'review-panel', 'task-execution']) {
    const card = page.locator('.lib-agent-card').filter({ has: page.getByText(id, { exact: true }) });
    await card.getByRole('button', { name: '只读预览' }).click();
    const preview = page.getByRole('region', { name: '只读预览模块' });
    const nodeId = id === 'requirement-analysis' ? 'designer' : id === 'task-execution' ? 'lead' : id;
    await preview.locator('.react-flow__node[data-id="' + nodeId + '"]').click();
    assert.equal(await preview.getByLabel('模块名称').isDisabled(), true);
    assert.equal(await preview.getByRole('button', { name: '保存', exact: true }).count(), 0);
    if (nodeId === 'designer') {
      const task = preview.getByLabel('本次任务');
      assert.equal(await task.isDisabled(), true);
      assert.match(await task.inputValue(), /需求规格转化为.*设计规格/);
    }
    await preview.getByRole('button', { name: '模块库', exact: true }).click();
  }

  // 新建模块弹窗的进入与退场、窄屏留白和减少动态效果。
  const openModule = button('新建模块').first();
  const moduleDialog = page.locator('dialog:has(#module-meta-name)');
  await page.evaluate(() => {
    document.addEventListener('transitionend', (event) => {
      if (event.pseudoElement || event.propertyName !== 'opacity' ||
          !event.target.matches('dialog:has(#module-meta-name)')) return;
      const state = event.target.hasAttribute('data-closing') ? 'exit' : 'enter';
      document.body.dataset.moduleTransition = state;
    });
  });
  await openModule.click();
  await page.waitForFunction(() => document.body.dataset.moduleTransition === 'enter');
  assert.equal((await moduleDialog.boundingBox())?.width, 460);
  assert.equal(await moduleDialog.locator('.proj-dialog-body').evaluate((body) =>
    getComputedStyle(body).paddingInlineStart,
  ), '28px');
  await page.keyboard.press('Escape');
  await moduleDialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('body').getAttribute('data-module-transition'), 'exit');
  assert.equal(await openModule.evaluate((button) => button === document.activeElement), true);

  await page.setViewportSize({ width: 390, height: 844 });
  await openModule.click();
  await page.waitForFunction(() => document.body.dataset.moduleTransition === 'enter');
  const moduleBounds = await moduleDialog.boundingBox();
  assert.ok(
    moduleBounds && moduleBounds.x >= 15.5 && moduleBounds.x + moduleBounds.width <= 374.5,
    JSON.stringify(moduleBounds),
  );
  await moduleDialog.getByRole('button', { name: '取消', exact: true }).click();
  await moduleDialog.waitFor({ state: 'detached' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await openModule.click();
  await page.waitForFunction(() => document.body.dataset.moduleTransition === 'enter');
  await moduleDialog.locator('#module-meta-name').fill('弹窗验收模块');
  await moduleDialog.getByRole('button', { name: '创建模块', exact: true }).click();
  await moduleDialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('body').getAttribute('data-module-transition'), 'exit');
  const card = page.locator('.lib-agent-card').filter({ hasText: '弹窗验收模块' });
  await card.waitFor();
  const created = page.getByText('已新建模块“弹窗验收模块”。', { exact: true });
  await created.waitFor();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.locator('.studio-content > .module-editor');
  await editor.waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.ok(await nav('模块库').isVisible());
  await editor.getByLabel('模块说明').fill('编辑后保存');
  await sleep(800);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  const saved = page.getByText('已保存模块“弹窗验收模块”的当前定义。', { exact: true });
  await saved.waitFor();
  assert.equal(await page.getByText('画布已保存', { exact: true }).count(), 0);
  assert.ok(await created.isVisible());
  await created.waitFor({ state: 'detached', timeout: 5000 });
  const box = await saved.boundingBox();
  assert.ok(box && box.y >= 0 && box.y <= 16 && Math.abs(box.x + box.width / 2 - page.viewportSize().width / 2) < 1);
  await saved.waitFor({ state: 'detached', timeout: 5000 });

  await card.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await editor.getByLabel('模块说明').inputValue(), '编辑后保存');
  await editor.getByRole('button', { name: '校验', exact: true }).click();
  await page.getByText('定义校验通过', { exact: true }).waitFor();
  const panel = editor.locator('.studio-card');
  assert.deepEqual(await panel.getByRole('tab').allTextContents(), ['节点', '属性']);
  assert.equal(await panel.getByRole('tabpanel').evaluate((body) => getComputedStyle(body).overflowY), 'auto');
  await panel.locator('.studio-node-item').filter({ hasText: '常量' }).first().click();
  await panel.getByRole('textbox', { name: '常量值', exact: true }).fill('固定 {{文本}}');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await editor.locator('.react-flow__node[data-id^="constant-"]').click();
  assert.equal(await panel.getByRole('textbox', { name: '常量值', exact: true }).inputValue(), '固定 {{文本}}');
  await panel.getByRole('tab', { name: '节点' }).click();
  await panel.locator('.studio-node-item').filter({ hasText: '入口' }).first().click();
  const canvas = editor.locator('.studio-canvas-area');
  const beforeError = await canvas.boundingBox();
  const warning = page.locator('.success-toasts [role="alert"]');
  for (const action of ['校验', '保存']) {
    await editor.getByRole('button', { name: action, exact: true }).click();
    await warning.filter({ hasText: '模块中有 2 个入口' }).waitFor();
    assert.equal(await warning.count(), 1);
    assert.equal(await editor.locator('.notice').count(), 0);
    assert.deepEqual(await canvas.boundingBox(), beforeError);
    const bounds = await warning.boundingBox();
    assert.ok(bounds && bounds.y <= 16 && Math.abs(bounds.x + bounds.width / 2 - 720) < 1);
    await warning.getByRole('button', { name: '关闭错误提示' }).click();
    await warning.waitFor({ state: 'detached' });
  }
  await editor.getByRole('button', { name: '撤销' }).click();
  await panel.getByRole('tab', { name: '节点' }).click();
  await panel.getByRole('button', { name: /^基础/ }).click();
  await panel.getByLabel('搜索节点').fill('数据处理');
  assert.equal(await panel.locator('.studio-node-group').count(), 1);
  await panel.locator('.studio-node-item').first().click();
  await panel.getByRole('tab', { name: '属性', selected: true }).waitFor();
  await editor.getByRole('button', { name: '撤销' }).click();
  await panel.getByRole('button', { name: '收起卡片' }).click();
  await editor.getByRole('button', { name: '展开右侧卡片' }).click();
  await editor.getByLabel('模块名称').fill('未保存模块');
  await nav('模型库').click();
  await editor.waitFor({ state: 'hidden' });
  await nav('模块库').click();
  assert.equal(await editor.getByLabel('模块名称').inputValue(), '未保存模块');
  page.once('dialog', (dialog) => dialog.accept());
  await editor.getByRole('button', { name: '模块库', exact: true }).click();
  await editor.waitFor({ state: 'detached' });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openModule.click();
  assert.equal(await moduleDialog.evaluate((dialog) => dialog.getAnimations().length), 0);
  await page.keyboard.press('Escape');
  await moduleDialog.waitFor({ state: 'detached' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // 缺失依赖入口直达工程设置。
  await page.locator('.studio-missing').click();
  await page.getByRole('heading', { name: '工程设置' }).waitFor();
  const settingsText = await page.locator('.project-settings').innerText();
  assert.match(settingsText, /缺失|依赖/);
  assert.match(settingsText, /凭据/);
  await page.getByRole('button', { name: /重新检查/ }).click();
  await page.locator('.success-toast').filter({ hasText: '重新检查完成' }).waitFor();
  assert.equal(await page.locator('.project-settings').getByText(/重新检查完成/).count(), 0);
  assert.match(settingsText, /迁移工程目录/);
  await page.getByRole('heading', { name: '工具与授权' }).waitFor();
  await access(join(second, '.weave', 'project.json'));

  assert.deepEqual(errors, []);
  console.log('模型库、Agent 节点库、能力库、模块库与工程设置浏览器验收通过');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  await once(child, 'exit').catch(() => {});
  await rm(tmp, { recursive: true, force: true });
}
