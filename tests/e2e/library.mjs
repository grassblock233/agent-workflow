import { chromium } from 'playwright';
import { createServer as createHttpServer } from 'node:http';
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
    const chooser = page.getByRole('dialog', { name: '选择工程目录', exact: true });
    await chooser.waitFor();
    await chooser.getByRole('button', { name, exact: true }).click();
    await chooser.getByRole('button', { name: confirm, exact: true }).click();
    await chooser.waitFor({ state: 'detached' });
    assert.equal(await openChooser.evaluate((button) => button === document.activeElement), true);
    await page.waitForFunction((target) => {
      const input = document.getElementById('proj-create-dir');
      return !!input && input.value.split(/[\\/]/).at(-1) === target;
    }, name);
  };
  const templateNames = {
    blank: /空白工程/,
    'requirement-analysis': /需求分析/,
  };
  const createProject = async (name, dir, template) => {
    await button('新建工程').click();
    const create = page.getByRole('dialog', { name: '新建工程', exact: true });
    await create.waitFor();
    await create.locator('#proj-create-name').fill(name);
    await chooseDirectory(create, '选择此目录', dir);
    await create.getByRole('radio', { name: templateNames[template] ?? template }).click();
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
  await page.getByRole('heading', { level: 1, name: /织序/ }).waitFor();
  await createProject('资源验收工程', 'proj-src', 'requirement-analysis');
  await page.locator('.studio-workflow-link').filter({ hasText: '需求分析' }).click();
  await page.waitForURL(/#project\/[^/]+\/workflow\/requirement-analysis/);

  await page.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: '问题' }).click();
  const issue = page.locator('.dependency-issue').filter({ hasText: '缺少 API 密钥' }).first();
  await issue.getByRole('button', { name: '设置凭据' }).click();
  const keyInput = page.locator('.model-provider input[type=password]');
  await keyInput.waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('.model-provider input[type=password]'));
  assert.equal(await keyInput.inputValue(), '');
  await page.keyboard.press('Escape');
  await keyInput.waitFor({ state: 'detached' });

  assert.equal(await nav('模型库').count(), 0);
  await button('工程菜单').click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '模型配置', exact: true }).click();
  const panelModels = page.locator('.model-settings');
  const provider = page.locator('.model-provider').filter({ hasText: 'DeepSeek' }).first();
  const defaults = panelModels.getByLabel('工程默认模型');
  const deletion = page.getByRole('alertdialog', { name: '是否删除模型提供商？', exact: true });
  const confirmDeletion = deletion.getByRole('button', { name: '确认删除' });
  assert.match(await defaults.innerText(), /DeepSeek/);
  const effortLabels = { default: '跟随供应商', max: '最大' };
  for (const [before, after] of [['default', 'max'], ['max', 'default']]) {
    await provider.getByRole('button', { name: '编辑', exact: true }).click();
    await button('模型参数 1').click();
    const effort = provider.getByLabel('默认思考强度');
    assert.ok((await effort.innerText()).includes(effortLabels[before]));
    await effort.click();
    await page.getByRole('option', { name: effortLabels[after], exact: true }).click();
    await provider.getByRole('button', { name: '保存', exact: true }).click();
    await provider.locator('form').waitFor({ state: 'detached' });
    await defaults.waitFor();
  }
  await provider.getByRole('button', { name: '测试连接', exact: true }).click();
  const testDialog = page.getByRole('dialog', { name: '测试连接', exact: true });
  await testDialog.waitFor();
  await testDialog.getByRole('button', { name: '发送测试请求', exact: true }).click();
  const testResult = testDialog.getByRole('status').filter({ hasText: '缺少凭据' });
  await testResult.waitFor();
  const testText = await testResult.innerText();
  assert.match(testText, /缺少凭据/);
  assert.match(testText, /未向供应商发送模型请求/);
  await testDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await testDialog.waitFor({ state: 'detached' });
  const mock = createHttpServer((req, res) => {
    if (req.url !== '/v1/models' || req.headers.authorization !== 'Bearer test-local-key') res.writeHead(401);
    res.end(JSON.stringify({ data: [{id:'sample-alpha'}, {id:'sample-beta'}] }));
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  try {
    await button('添加模型提供商').click();
    const form = panelModels.locator('form');
    for (const label of ['Provider ID', '显示名称', 'API 地址', 'API 密钥', '模型 ID', '模型显示名称'])
      await form.getByLabel(label, { exact: true }).fill('test');
    await button('获取可用模型').click();
    await form.getByRole('alert').filter({hasText:'请填写完整'}).waitFor();
    await button('创建提供商').click();
    assert.match(await form.getByRole('alert').innerText(), /请填写完整/);
    await form.getByLabel('API 地址').fill('https://gateway.example/v1');
    await button('创建提供商').click();
    await form.getByText(/API 密钥不能出现在/).waitFor();
    await form.getByRole('button', { name: '取消' }).click();
    await button('添加模型提供商').click();
    await form.getByLabel('Provider ID').fill('sample-api');
    await form.getByLabel('API 地址').fill('http://127.0.0.1:' + mock.address().port + '/v1');
    await form.getByLabel('API 密钥', {exact:true}).fill('test-local-key');
    await button('获取可用模型').click();
    await button('sample-alpha').click();
    await button('sample-beta').click();
    await button('模型参数 1').click();
    await form.getByLabel('上下文窗口').fill('1M');
    await form.getByRole('checkbox', { name: '图片', exact: true }).check();
    await page.setViewportSize({ width: 375, height: 680 });
    assert.ok(await panelModels.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.setViewportSize({ width: 1440, height: 900 });
    await button('创建提供商').click();
    const custom = page.locator('.model-provider').filter({hasText:'sample-api'});
    await custom.getByText('已配置 API 密钥').waitFor();
    async function createSameId() {
      await button('添加模型提供商').click();
      await form.getByLabel('Provider ID').fill('sample-api');
      await form.getByLabel('API 地址').fill('https://gateway.example/v1');
      await form.getByLabel('模型 ID', { exact: true }).fill('replacement');
      await button('创建提供商').click();
    }
    await createSameId();
    await form.getByRole('alert').filter({ hasText: '提供商 ID 已存在' }).waitFor();
    assert.equal(await form.getByLabel('模型 ID', { exact: true }).inputValue(), 'replacement');
    await form.getByRole('button', { name: '取消' }).click();
    await defaults.click();
    await page.getByRole('option', { name: 'sample-api · sample-alpha', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('model-default')?.textContent?.includes('sample-api'));
    await defaults.click();
    await page.getByRole('option', { name: /DeepSeek/ }).click();
    await page.waitForFunction(() => !document.getElementById('model-default')?.textContent?.includes('sample-api'));
    await custom.getByRole('button',{name:'编辑'}).click();
    assert.equal(await form.getByLabel('API 密钥',{exact:true}).inputValue(), '');
    await button('模型参数 1').click();
    await button('模型参数 2').click();
    assert.equal(
      await form
        .getByRole('checkbox', { name: '图片', exact: true })
        .evaluateAll((els) => els.filter((el) => el.getAttribute('aria-checked') === 'true').length),
      1,
    );
    assert.ok((await form.getByLabel('上下文窗口').evaluateAll(els=>els.map(el=>el.value))).includes('1048576'));
    await button('获取可用模型').click();
    await button('sample-beta').waitFor();
    await form.getByRole('checkbox', { name: '清除已保存的密钥', exact: true }).check();
    await form.getByRole('button', { name: '保存' }).click();
    await custom.getByText('未配置 API 密钥').waitFor();
    await custom.getByRole('button',{name:'编辑'}).click();
    await button('移除模型 2').click();
    await button('移除模型 1').click();
    await form.getByRole('button', { name: '保存' }).click();
    const removal = page.getByRole('alertdialog', { name: '是否移除模型？', exact: true });
    assert.match(await removal.innerText(), /sample-alpha/);
    await removal.getByRole('button', { name: '移除并保存' }).click();
    await custom.getByText('尚未添加模型').waitFor();
    await custom.getByRole('button', {name:'删除'}).click();
    assert.match(await deletion.innerText(), /sample-api/);
    await deletion.getByRole('button', { name: '取消' }).click();
    await deletion.waitFor({ state: 'detached' });
    await custom.getByRole('button', {name:'删除'}).click();
    await confirmDeletion.click();
    await custom.waitFor({state:'detached'});
    await createSameId();
    await custom.getByText('replacement').waitFor();
    await custom.getByRole('button', {name:'删除'}).click();
    assert.match(await deletion.innerText(), /1 个模型/);
    await confirmDeletion.click();
    await custom.waitFor({state:'detached'});
  } finally { mock.close(); }
  await button('关闭设置').click();
  await nav('能力库').click();
  await page.getByRole('heading', { name: '能力库', exact: true }).waitFor();
  const search = page.getByRole('searchbox', { name: '搜索工具' });
  const groups = page.getByRole('combobox', { name: '工具分组' });
  await button('查看详情 read_file').waitFor();
  assert.equal(await page.getByText('基础提示词', { exact: true }).count(), 0);
  await groups.click();
  await page.getByRole('option', { name: '记忆', exact: true }).click();
  assert.equal(await button('查看详情 read_file').count(), 0);
  await search.fill('MEMORY_');
  for (const name of ['memory_read', 'memory_write']) {
    const opener = button('查看详情 ' + name);
    await opener.click();
    const details = page.getByRole('dialog', { name, exact: true });
    await details.getByRole('heading', { name: '参数', exact: true }).waitFor();
    await details.getByRole('heading', { name: '单工具指导示例' }).waitFor();
    assert.equal(await details.getByRole('button', { name: '关闭', exact: true }).count(), 1);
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
  const publish = page.getByRole('dialog', { name: '发布为全局角色', exact: true });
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
  await page.getByRole('menuitem', { name: '关闭工程', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: /织序/ }).waitFor();
  await createProject('第二工程', 'proj-b', 'blank');
  await page.locator('.studio-tabs-empty').waitFor();
  await page.locator('.studio-workflow-link').filter({ hasText: '主流程' }).click();
  await page.waitForURL(/#project\/[^/]+\/workflow\/main/);
  await nav('Agent 节点库').click();
  await page.getByRole('heading', { name: 'Agent 节点库' }).waitFor();
  const globalGroup = page.locator('.lib-section').filter({ hasText: '用户全局' });
  const globalCard = globalGroup.locator('.lib-agent-card').filter({ hasText: '全局验收角色' }).first();
  await globalCard.getByRole('button', { name: '复制到工程', exact: true }).click();
  const importer = page.getByRole('dialog', { name: '复制角色到工程', exact: true });
  await importer.waitFor();
  assert.equal(await importer.locator('#agent-import-id').inputValue(), 'studio-global-agent');
  await importer.getByRole('button', { name: '复制到工程', exact: true }).click();
  await importer.waitFor({ state: 'detached' });
  await page.locator('.lib-section').filter({ hasText: '工程专属' }).locator('.lib-agent-card').filter({ hasText: '全局验收角色' }).waitFor();

  await button('新建工作流').click();
  const createFlow = page.getByRole('dialog', { name: '新建工作流', exact: true });
  const chooser = createFlow.getByRole('combobox', { name: '工作流模板' });
  assert.equal((await chooser.innerText()).trim(), '空白工作流');
  await chooser.click();
  await page.getByRole('option', { name: /需求分析/ }).first().click();
  await createFlow.getByRole('textbox').fill('分析副本');
  await createFlow.getByRole('button', { name: '创建工作流' }).click();
  await page.locator('.studio-tab-pane:visible .react-flow__node[data-id="analysis"]').waitFor();
  await nav('工作流模板库').click();
  const builtin = page.getByRole('article', { name: '软件开发', exact: true });
  await builtin.getByRole('button', { name: '只读预览' }).click();
  const previewFlow = page.getByRole('region', { name: '预览工作流模板' });
  const showCard = previewFlow.getByRole('button', { name: '展开右侧卡片' });
  await previewFlow.locator('.react-flow__node[data-id="analysis"]').click();
  await previewFlow.locator('.react-flow__node.selected[data-id="analysis"]').waitFor();
  await showCard.click();
  await previewFlow.getByRole('tab', { name: '属性', selected: true }).waitFor();
  await previewFlow.getByRole('button', { name: '收起卡片' }).click();
  await previewFlow.locator('.react-flow__node').filter({ hasText: '用户需求' }).first().click();
  await showCard.waitFor();
  await previewFlow.getByRole('button', { name: '工作流模板库' }).click();
  await builtin.waitFor();
  assert.doesNotMatch(await page.locator('.lib-page').innerText(), /从工程保存模板|来源工作流|模板名称|保存为模板/);
  const personal = page.getByRole('article', { name: '可复用主流程', exact: true });
  await personal.getByRole('button', { name: '使用模板' }).click();
  await chooser.waitFor();
  assert.equal((await chooser.innerText()).trim(), '可复用主流程');
  await createFlow.getByRole('textbox').fill('独立主流程');
  await createFlow.getByRole('button', { name: '创建工作流' }).click();
  await page.locator('.studio-tab').filter({ hasText: '独立主流程' }).waitFor();
  await nav('工作流模板库').click();
  await personal.getByRole('button', { name: '删除' }).click();
  const deleteTemplateDialog = page.getByRole('alertdialog', {
    name: /删除本机模板“可复用主流程”/,
  });
  await deleteTemplateDialog.waitFor();
  await deleteTemplateDialog.getByRole('button', { name: '删除', exact: true }).click();
  await deleteTemplateDialog.waitFor({ state: 'detached' });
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
    await preview.getByRole('button', { name: '展开右侧卡片' }).click();
    await preview.getByRole('tab', { name: '属性', selected: true }).waitFor();
    assert.equal(await preview.getByLabel('模块名称').isDisabled(), true);
    assert.equal(await preview.getByRole('button', { name: '保存', exact: true }).count(), 0);
    if (nodeId === 'designer') {
      const task = preview.getByLabel('本次任务');
      assert.equal(await task.isDisabled(), true);
      assert.match(await task.inputValue(), /需求规格转化为.*设计规格/);
    }
    await preview.getByRole('button', { name: '模块库', exact: true }).click();
  }

  // 新建模块弹窗的开关、退场动画、窄屏留白与减少动态效果。
  const openModule = button('新建模块').first();
  const moduleDialog = page.getByRole('dialog', { name: '新建模块', exact: true });
  await openModule.click();
  await moduleDialog.waitFor();
  // 等 Dialog 的进入缩放动画结束再量宽高；动画期间 boundingBox 会包含 transform。
  await moduleDialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)).catch(() => []));
  assert.equal((await moduleDialog.boundingBox())?.width, 460);
  assert.equal(await moduleDialog.locator('#module-meta-name').inputValue(), '新模块');
  await page.keyboard.press('Escape');
  // 关闭请求先进入退场动画，动画结束（或立即完成）后才卸载。
  await page.waitForFunction(() => {
    const content = document.querySelector('[data-slot="dialog-content"]');
    return !content || content.hasAttribute('data-closed');
  });
  await moduleDialog.waitFor({ state: 'detached' });
  assert.equal(await openModule.evaluate((button) => button === document.activeElement), true);

  await page.setViewportSize({ width: 390, height: 844 });
  await openModule.click();
  await moduleDialog.waitFor();
  await moduleDialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)).catch(() => []));
  const moduleBounds = await moduleDialog.boundingBox();
  assert.ok(
    moduleBounds && moduleBounds.x >= 15.5 && moduleBounds.x + moduleBounds.width <= 374.5,
    JSON.stringify(moduleBounds),
  );
  await moduleDialog.getByRole('button', { name: '取消', exact: true }).click();
  await moduleDialog.waitFor({ state: 'detached' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await openModule.click();
  await moduleDialog.waitFor();
  await moduleDialog.locator('#module-meta-name').fill('弹窗验收模块');
  await moduleDialog.getByRole('button', { name: '创建模块', exact: true }).click();
  await moduleDialog.waitFor({ state: 'detached' });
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
  const saved = page.getByRole('dialog', { name: '已保存模块“弹窗验收模块”的当前定义。', exact: true });
  await saved.waitFor();
  assert.equal(await page.getByText('画布已保存', { exact: true }).count(), 0);
  assert.ok(await created.isVisible());
  await created.waitFor({ state: 'detached', timeout: 5000 });
  await saved.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)).catch(() => []));
  const box = await saved.boundingBox();
  assert.ok(box && box.y >= 0 && box.y <= 16 && Math.abs(box.x + box.width / 2 - page.viewportSize().width / 2) < 1);
  await saved.waitFor({ state: 'detached', timeout: 5000 });

  await card.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await editor.getByLabel('模块说明').inputValue(), '编辑后保存');
  await editor.getByRole('button', { name: '校验', exact: true }).click();
  await page.getByText('定义校验通过', { exact: true }).waitFor();
  const panel = editor.locator('.studio-card');
  const expandModuleCard = editor.getByRole('button', { name: '展开右侧卡片' });
  await expandModuleCard.click();
  await panel.getByRole('tab', { name: '节点', selected: true }).waitFor();
  assert.deepEqual(await panel.getByRole('tab').allTextContents(), ['节点', '属性']);
  assert.equal(await panel.getByRole('tabpanel').evaluate((body) => getComputedStyle(body).overflowY), 'auto');
  await panel.locator('.studio-node-item').filter({ hasText: '常量' }).first().click();
  await panel.getByRole('textbox', { name: '常量值', exact: true }).fill('固定 {{文本}}');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await editor.locator('.react-flow__node[data-id^="constant-"]').click();
  await expandModuleCard.click();
  assert.equal(await panel.getByRole('textbox', { name: '常量值', exact: true }).inputValue(), '固定 {{文本}}');
  await panel.getByRole('tab', { name: '节点' }).click();
  await panel.locator('.studio-node-item').filter({ hasText: '入口' }).first().click();
  const canvas = editor.locator('.studio-canvas-area');
  const beforeError = await canvas.boundingBox();
  const warning = page.locator('[role="alertdialog"]').filter({ hasText: '模块中有 2 个入口' });
  for (const action of ['校验', '保存']) {
    await editor.getByRole('button', { name: action, exact: true }).click();
    await warning.waitFor();
    assert.equal(await warning.count(), 1);
    assert.equal(await editor.locator('.notice').count(), 0);
    assert.deepEqual(await canvas.boundingBox(), beforeError);
    await warning.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)).catch(() => []));
    const bounds = await warning.boundingBox();
    assert.ok(bounds && bounds.y <= 16 && Math.abs(bounds.x + bounds.width / 2 - 720) < 1);
    await warning.getByRole('button', { name: '关闭通知', includeHidden: true }).click();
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
  await editor.locator('.react-flow__node[data-id^="constant-"]').click();
  await expandModuleCard.click();
  await panel.getByRole('tab', { name: '属性', selected: true }).waitFor();
  await editor.getByLabel('模块名称').fill('未保存模块');
  await nav('能力库').click();
  await editor.waitFor({ state: 'hidden' });
  await nav('模块库').click();
  assert.equal(await editor.getByLabel('模块名称').inputValue(), '未保存模块');
  await editor.getByRole('button', { name: '模块库', exact: true }).click();
  const leaveModuleDialog = page.getByRole('alertdialog', {
    name: '放弃未保存的模块更改并离开？',
    exact: true,
  });
  await leaveModuleDialog.waitFor();
  await leaveModuleDialog.getByRole('button', { name: '放弃并离开', exact: true }).click();
  await leaveModuleDialog.waitFor({ state: 'detached' });
  await editor.waitFor({ state: 'detached' });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openModule.click();
  await moduleDialog.waitFor();
  await page.keyboard.press('Escape');
  await moduleDialog.waitFor({ state: 'detached' });
  assert.equal(await openModule.evaluate((button) => button === document.activeElement), true);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  await page.locator('.studio-missing').click();
  await page.getByRole('heading', { name: '模型配置' }).waitFor();
  if (await provider.locator('form').count())
    await provider.getByRole('button', { name: '取消' }).click();
  await provider.getByRole('button', { name: '删除', exact: true }).click();
  await deletion.waitFor();
  // AlertDialog 的初始焦点（取消）在打开后的布局/动画回调里写入，等待其落定再断言。
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="alertdialog"]');
    const cancel = dialog && Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent?.trim() === '取消');
    return !!cancel && document.activeElement === cancel;
  });
  assert.ok(await deletion.getByRole('button', { name: '取消' }).evaluate(el => document.activeElement === el));
  await page.keyboard.press('Escape');
  await deletion.waitFor({ state: 'detached' });
  assert.ok(await provider.getByRole('button', { name: '删除', exact: true }).evaluate(el => document.activeElement === el));
  await provider.getByRole('button', { name: '删除', exact: true }).click();
  await confirmDeletion.click();
  await provider.waitFor({ state: 'detached' });
  assert.ok(await defaults.isDisabled());
  assert.match(await defaults.innerText(), /暂无可用模型/);
  await page.getByRole('tab', { name: '工程设置', exact: true }).click();
  const settingsText = await page.locator('.project-settings').innerText();
  assert.doesNotMatch(settingsText, /默认模型|依赖完整|缺失依赖|重新检查/);
  assert.match(settingsText, /迁移工程目录/);
  await page.getByRole('heading', { name: '工具与授权' }).waitFor();
  await access(join(second, '.weave', 'project.json'));

  assert.deepEqual(errors, []);
  console.log('模型配置、Agent 节点库、能力库、模块库与工程设置浏览器验收通过');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  await once(child, 'exit').catch(() => {});
  await rm(tmp, { recursive: true, force: true });
}
