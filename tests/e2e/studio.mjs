import { chromium } from 'playwright';
import { once } from 'node:events';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';

const tmp = await mkdtemp(join(tmpdir(), 'Weave 工作台 '));
const proj = join(tmp, 'proj');
let service;
let server;
let browser;
try {
  await mkdir(proj);
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  // 同进程的目录选择器和技能扫描从临时 HOME 开始。
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
  service = new Service({
    templates: resolve('templates'),
    filename: join(tmp, 'app.db'),
    stateDir: join(tmp, 'state'),
  });
  service.recover();
  const app = createHttp(service, { auth: 'web' });
  app.use(express.static(resolve('dist')));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const nav = (name) => page.locator('.studio-nav-item').filter({ hasText: name }).first();
  const chooseDirectory = async (dialog, confirm, name) => {
    await dialog.getByRole('button', { name: '选择目录', exact: true }).click();
    const chooser = page.getByRole('dialog', { name: '选择工程目录', exact: true });
    await chooser.waitFor();
    await chooser.getByRole('button', { name, exact: true }).click();
    await chooser.getByRole('button', { name: confirm, exact: true }).click();
    await chooser.waitFor({ state: 'detached' });
    await page.waitForFunction((target) => {
      const input = document.getElementById('proj-create-dir');
      return !!input && input.value.split(/[\\/]/).at(-1) === target;
    }, name);
  };

  await page.addInitScript(() => {
    localStorage.setItem('weave.theme', 'light');
    localStorage.setItem('weave.studio.bottomTab', 'terminal');
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  const themeSnapshot = () => page.evaluate(() => ({
    scheme: getComputedStyle(document.documentElement).colorScheme,
    dark: document.documentElement.classList.contains('dark'),
    background: getComputedStyle(document.body).backgroundColor,
    brand: getComputedStyle(document.querySelector('h1 span')).color,
  }));
  const scheme = () => page.locator('html').evaluate((el) => getComputedStyle(el).colorScheme);
  const waitScheme = (value) => page.waitForFunction(
    (expected) => getComputedStyle(document.documentElement).colorScheme === expected,
    value,
  );
  const brandColors = () => page.locator('.proj-brand-mark').evaluate((mark) => {
    const style = getComputedStyle(mark);
    return [style.backgroundColor, style.color];
  });
  const darkBrand = ['rgb(38, 38, 38)', 'rgb(229, 229, 229)'];
  await page.goto(url);
  await page.getByRole('heading', { level: 1, name: /织序/ }).waitFor();
  assert.deepEqual(await themeSnapshot(), {
    scheme: 'dark',
    dark: true,
    background: 'rgb(10, 10, 10)',
    brand: 'rgb(229, 229, 229)',
  });
  assert.equal(await page.getByLabel('外观主题').count(), 0);
  await button('新建工程').click();
  const create = page.getByRole('dialog', { name: '新建工程', exact: true });
  await create.waitFor();
  await create.locator('#proj-create-name').fill('工作台验收工程');
  await chooseDirectory(create, '选择此目录', 'proj');
  await create.getByRole('radio', { name: /空白工程/ }).click();
  await create.getByRole('button', { name: '创建工程', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  await page.locator('.studio-tabs-empty').waitFor();
  await page.locator('.studio-workflow-link').filter({ hasText: '主流程' }).click();
  await page.waitForURL(/#project\/[^/]+\/workflow\/main/);
  await page.locator('.studio-shell').waitFor();
  {
    const nodeSearch = page.getByRole('searchbox', { name: '搜索节点' });
    await nodeSearch.fill('提问');
    await page.locator('.studio-node-item').filter({ hasText: '提问' }).first().click();
    const answerType = page.getByLabel('回答类型');
    const answers = page.getByRole('listbox');
    await answerType.click();
    await answers.waitFor();
    await answers.getByRole('option', { name: '多选', exact: true }).click();
    await answers.waitFor({ state: 'hidden' });
    assert.match(await answerType.innerText(), /多选/);
    const optionInput = (i) => page.getByLabel('选项 ' + i, { exact: true });
    const recommend = (i) => page.getByRole('checkbox', { name: '推荐选项 ' + i });
    await optionInput(1).fill('继续');
    await optionInput(1).press('Enter');
    assert.ok(await optionInput(2).evaluate((el) => el === document.activeElement));
    await optionInput(2).fill('暂停');
    await recommend(1).check();
    await recommend(2).check();
    await answerType.click();
    await answers.getByRole('option', { name: '单选', exact: true }).click();
    await answers.waitFor({ state: 'hidden' });
    assert.match(await answerType.innerText(), /单选/);
    assert.ok(await recommend(1).isChecked());
    assert.ok(!(await recommend(2).isChecked()));
    await recommend(2).check();
    assert.ok(!(await recommend(1).isChecked()));
    for (let i = 3; i <= 6; i++) {
      await page.getByRole('button', { name: '添加选项' }).click();
      await optionInput(i).fill('备用' + i);
    }
    assert.equal(await page.locator('.question-option').count(), 6);
    await button('删除选项 1').click();
    assert.equal(await optionInput(1).inputValue(), '暂停');
    assert.ok(await recommend(1).isChecked());
    const questionNode = page.locator('.react-flow__node[data-id^="question-"]');
    await questionNode.click();
    await page.keyboard.press('Delete');
    await questionNode.waitFor({ state: 'detached' });
    await page.getByRole('tab', { name: '节点', exact: true }).click();
    await nodeSearch.clear();
  }
  // 初始化与首次提交分别确认，创建工程时不自动修改仓库。
  await button('Git 待处理').click();
  const gitPending = page.getByRole('region', { name: '工程 Git 待处理' });
  await gitPending.getByText('当前工程尚未初始化 Git 仓库').waitFor();
  assert.ok(await page.locator('.studio-run-btn').isDisabled());
  assert.ok(await page.locator('.studio-actions').getByRole('button', { name: /^保存\*?$/ }).isEnabled());
  await button('初始化 Git 仓库').click();
  await button('确认初始化 Git 仓库').click();
  await button('创建首次空提交').waitFor();
  assert.ok(await page.locator('.studio-run-btn').isDisabled());
  execFileSync('git', ['config', 'user.name', 'Weave Fixture'], { cwd: proj, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: proj, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgSign', 'false'], { cwd: proj, stdio: 'ignore' });
  await writeFile(join(proj, '.gitignore'), '.weave/\n');
  await writeFile(join(proj, 'note.txt'), '旧标题\n');
  execFileSync('git', ['add', '.gitignore', 'note.txt'], { cwd: proj, stdio: 'ignore' });
  await gitPending.getByRole('button', { name: '重新检查' }).click();
  await gitPending.getByText('note.txt').waitFor();
  await button('创建首次提交').click();
  await button('确认创建首次提交').click();
  await gitPending.waitFor({ state: 'detached' });
  assert.equal(execFileSync('git', ['ls-tree', '--name-only', 'HEAD'], {cwd:proj,encoding:'utf8'}).trim(), '.gitignore\nnote.txt');
  assert.equal(await nav('全局设置').count(), 0);
  assert.equal(await page.locator('.studio-side-foot').count(), 0);
  assert.equal(await scheme(), 'dark');
  assert.deepEqual(await brandColors(), darkBrand);
  await page.emulateMedia({ colorScheme: 'light' });
  await waitScheme('light');
  assert.equal(await scheme(), 'light');
  assert.deepEqual(await brandColors(), ['rgb(245, 245, 245)', 'rgb(23, 23, 23)']);
  await page.locator('.studio-tab').filter({ hasText: '主流程' }).waitFor();
  assert.equal(await button('菜单').locator('svg').count(), 1);
  assert.equal(await button('菜单').innerText(), '');
  const openProjectMenu = async () => {
    await button('工程菜单').click();
    const menu = page.getByRole('menu');
    await menu.waitFor();
    return menu;
  };
  const projectMenuItem = (name) => page.getByRole('menuitem', { name, exact: true });
  const projectMenu = await openProjectMenu();
  assert.ok((await projectMenu.innerText()).includes(proj));
  assert.ok((await projectMenu.innerText()).includes('工作台验收工程'));
  await page.evaluate(() => {
    window.open = (url) => { window.__helpUrl = String(url); return null; };
  });
  await projectMenuItem('帮助').click();
  assert.equal(await page.evaluate(() => window.__helpUrl), 'https://github.com/grassblock233/agent-workflow');
  await openProjectMenu();
  await projectMenuItem('设置').click();
  const appearance = page.getByRole('dialog', { name: '设置', exact: true });
  const theme = name => appearance.getByRole('button', { name, exact: true });
  const themeSelected = async name => (await theme(name).getAttribute('aria-pressed')) === 'true';
  assert.equal(await themeSelected('跟随系统'), true);
  assert.equal(await themeSelected('黑白灰'), true);
  await theme('绿色').click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.proj-brand-mark')).color === 'rgb(15, 118, 110)');
  assert.deepEqual(await brandColors(), ['rgb(234, 244, 242)', 'rgb(15, 118, 110)']);
  await theme('蓝色').click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.proj-brand-mark')).color === 'rgb(29, 86, 197)');
  assert.deepEqual(await brandColors(), ['rgb(234, 242, 255)', 'rgb(29, 86, 197)']);
  await theme('紫色').click();
  await theme('深色').click();
  await waitScheme('dark');
  assert.equal(await scheme(), 'dark');
  await page.reload();
  await page.locator('.studio-shell').waitFor();
  assert.equal(await scheme(), 'dark');
  await openProjectMenu();
  await projectMenuItem('设置').click();
  assert.equal(await themeSelected('紫色'), true);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.proj-brand-mark')).color === 'rgb(198, 165, 255)');
  assert.deepEqual(await brandColors(), ['rgb(53, 37, 78)', 'rgb(198, 165, 255)']);
  await theme('黑白灰').click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.proj-brand-mark')).color === 'rgb(229, 229, 229)');
  assert.deepEqual(await brandColors(), darkBrand);
  await theme('浅色').click();
  await waitScheme('light');
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await scheme(), 'light');
  await theme('跟随系统').click();
  await waitScheme('dark');
  assert.equal(await scheme(), 'dark');
  await page.keyboard.press('Escape');
  await appearance.waitFor({ state: 'detached' });
  await page.emulateMedia({ colorScheme: 'light' });
  const projectId = page.url().match(/#project\/([^/]+)\//)[1];
  service.projects.createModule(projectId, {
    value: {
      name: '组合模块样例',
      graph: {
        nodes: [
          { id: 'start', type: 'start', config: { outputs: [{ id: 'body', label: '正文' }] } },
          { id: 'end', type: 'end', config: { inputs: [{ id: 'body', label: '正文' }] } },
        ],
        edges: [{ id: 'body', kind: 'data', from: ['start', 'body'], to: ['end', 'body'] }],
      },
    },
  });

  await page.goto(url + '#project/' + projectId + '/settings');
  await appearance.getByRole('heading', { name: '工程设置' }).waitFor();
  await button('关闭设置').click();
  await page.waitForURL(/workflow\/main/);
  await page.setViewportSize({ width: 375, height: 680 });
  await button('打开导航').click();
  await page.getByRole('dialog', { name: '工作区导航', exact: true }).waitFor();
  await button('工程菜单').click();
  await projectMenuItem('设置').click();
  await appearance.getByRole('tab', { name: '工程设置', exact: true }).click();
  await appearance.getByRole('heading', { name: '工程设置' }).waitFor();
  assert.ok(await appearance.evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.keyboard.press('Escape');
  await appearance.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 导航抽屉只在窄屏出现，Esc 和切回宽屏都会恢复主区交互。
  const navToggle = button('打开导航');
  const main = page.locator('.studio-main');
  const navDrawer = page.getByRole('dialog', { name: '工作区导航', exact: true });
  await navToggle.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1100, height: 900 });
  await navToggle.waitFor();
  assert.equal(await navToggle.getAttribute('aria-expanded'), 'false');
  await navToggle.click();
  await navDrawer.waitFor();
  assert.equal(await main.getAttribute('inert'), '');
  await page.keyboard.press('Escape');
  await navDrawer.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开导航');
  assert.equal(await main.getAttribute('inert'), null);
  await navToggle.click();
  await navDrawer.waitFor();
  await page.setViewportSize({ width: 1101, height: 900 });
  await navToggle.waitFor({ state: 'detached' });
  await navDrawer.waitFor({ state: 'detached' });
  assert.equal(await main.getAttribute('inert'), null);
  await page.setViewportSize({ width: 1100, height: 900 });
  await navToggle.waitFor();
  assert.equal(await navToggle.getAttribute('aria-expanded'), 'false');
  await page.setViewportSize({ width: 1440, height: 900 });
  await navToggle.waitFor({ state: 'detached' });

  assert.equal(await page.locator('.studio-card-tools button').count(), 1);
  // 切换底部页签时，所有按钮的位置和尺寸应保持不变。
  const panelTabs = page.getByRole('tablist', { name: '底部面板页签' }).getByRole('tab');
  const bottomTab = (name) => panelTabs.filter({ hasText: name });
  assert.deepEqual(await panelTabs.allInnerTexts(), ['待处理', '问题']);
  await page.evaluate(() => document.fonts.ready);
  await panelTabs.first().click({ trial: true });
  const tabBounds = () => panelTabs.evaluateAll((tabs) => tabs.map((tab) => {
    const { x, y, width, height } = tab.getBoundingClientRect();
    return [x, y, width, height];
  }));
  const initialBounds = await tabBounds();
  assert.equal(await bottomTab('待处理').getAttribute('aria-selected'), 'true');
  for (const name of ['待处理', '问题']) {
    await bottomTab(name).click();
    assert.deepEqual(await tabBounds(), initialBounds, name);
  }
  await bottomTab('待处理').click();
  // 拖入可见范围内时，入口的屏幕位置和画布坐标都保持稳定。
  const startNode = page.locator('.react-flow__node[data-id="start"]');
  const surface = page.locator('.flow');
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished)));
  await surface.hover({ position: { x: 10, y: 10 } });
  const area = await surface.boundingBox();
  const startBox = await startNode.boundingBox();
  await page.locator('.studio-node-item').filter({ hasText: '记忆池' }).first().dragTo(surface, {
    targetPosition: { x: area.width * 0.45, y: area.height * 0.58 },
  });
  await page.locator('.react-flow__node[data-id^="memory-"]').waitFor();
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  ));
  assert.deepEqual(await startNode.boundingBox(), startBox);
  await page.locator('button[aria-label="撤销"]').click();
  await page.locator('.react-flow__node[data-id^="memory-"]').waitFor({ state: 'detached' });
  const cardTab = (name) => page.locator('.studio-card-tabs').getByRole('tab', { name, exact: true });
  await cardTab('节点').click();
  // 桌面视口中缩窄侧卡，页签文字收起，仍可按名称定位并用键盘激活。
  const cardResize = page.getByRole('separator', { name: '调整卡片宽度' });
  const nodeTabLabel = cardTab('节点').locator('span');
  await nodeTabLabel.waitFor({ state: 'visible' });
  const assertEmptyVisible = async (tab, pattern) => {
    await cardTab(tab).click();
    await page.locator('#studio-card-body .studio-empty').filter({ hasText: pattern }).waitFor();
  };
  await assertEmptyVisible('运行', /执行过程/);
  await assertEmptyVisible('属性', /属性与端口/);
  await cardTab('节点').click();
  // Selecting the run tab uses a larger default width until the separator is adjusted.
  for (let step = 0; step < 4; step++) await cardResize.press('ArrowRight');
  for (const name of ['节点', '属性', '运行', 'Git']) {
    const tab = cardTab(name);
    await tab.locator('span').waitFor({ state: 'hidden' });
    await tab.locator('svg').waitFor({ state: 'visible' });
  }
  await cardTab('属性').press('Enter');
  assert.equal(await cardTab('属性').getAttribute('aria-selected'), 'true');
  await assertEmptyVisible('运行', /执行过程/);
  await assertEmptyVisible('属性', /属性与端口/);
  await cardTab('节点').press('Enter');
  for (let step = 0; step < 4; step++) await cardResize.press('ArrowLeft');
  await nodeTabLabel.waitFor({ state: 'visible' });
  const groupButtons = page.locator('.studio-node-group h4 button');
  const groupStates = () => groupButtons.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute('aria-expanded')),
  );
  const basic = groupButtons.filter({ hasText: '基础' });
  await basic.click();
  await groupButtons.filter({ hasText: 'Agent' }).click();
  const foldedGroups = await groupStates();
  assert.equal(foldedGroups.filter((value) => value === 'false').length, 2);
  await button('收起卡片').click();
  await button('展开右侧卡片').click();
  assert.deepEqual(await groupStates(), foldedGroups);
  await cardTab('属性').click();
  await cardTab('节点').click();
  assert.deepEqual(await groupStates(), foldedGroups);
  const nodeSearch = page.getByRole('searchbox', { name: '搜索节点' });
  await nodeSearch.fill('基础');
  assert.equal(await basic.getAttribute('aria-expanded'), 'true');
  await nodeSearch.clear();
  assert.deepEqual(await groupStates(), foldedGroups);

  for (const name of ['用户输入', '文本模板']) {
    await cardTab('节点').click();
    await page.locator('.studio-node-item').filter({ hasText: name }).first().click();
    await page.locator('.react-flow__node').filter({ hasText: name }).first().waitFor();
  }
  assert.equal(await page.locator('.react-flow__node').count(), 4);

  await cardTab('节点').click();
  const memoryItem = page.locator('.studio-node-item').filter({ hasText: '记忆池' }).first();
  const nodePositions = () => page.locator('.react-flow__node').evaluateAll((nodes) =>
    Object.fromEntries(nodes.map((node) => [node.dataset.id, node.style.transform])),
  );
  const beforeMemory = await nodePositions();
  await memoryItem.click();
  const memoryNode = page.locator('.react-flow__node[data-id^="memory-"]');
  await memoryNode.getByText('记忆池 1', { exact: true }).waitFor();
  const afterMemory = await nodePositions();
  for (const [id, position] of Object.entries(beforeMemory))
    assert.equal(afterMemory[id], position, '添加记忆池后节点坐标变化 ' + id);
  await memoryNode.dblclick();
  const memoryDialog = page.getByRole('dialog', { name: '设置记忆池', exact: true });
  await memoryDialog.getByLabel('名称').fill('验收记忆池');
  await memoryDialog.getByLabel('条数上限').fill('3');
  await memoryDialog.getByLabel('字符上限').fill('10');
  await memoryDialog.getByRole('button', { name: '保存', exact: true }).click();
  await memoryDialog.waitFor({ state: 'detached' });
  await memoryNode.getByText('验收记忆池', { exact: true }).waitFor();
  await memoryNode.getByText('上限 3 条 · 10 字', { exact: true }).waitFor();
  await memoryNode.focus();
  await page.keyboard.press('Enter');
  await memoryDialog.getByLabel('名称').fill('取消修改');
  await memoryDialog.getByRole('button', { name: '取消', exact: true }).click();
  await memoryDialog.waitFor({ state: 'detached' });
  await memoryNode.getByText('验收记忆池', { exact: true }).waitFor();

  const sidebarDot = page.locator('.studio-workflow-link.is-active .studio-dirty-dot');
  const tabDot = page.locator('.studio-tab.is-active .studio-dirty-dot');
  for (const dot of [sidebarDot, tabDot]) {
    await dot.waitFor();
    const { width, height } = await dot.boundingBox();
    assert.equal(width, height);
  }

  // 使用新添加的输入，经文本模板接到现有出口。
  await page.locator('.react-flow__node[data-id="start"]').click();
  await page.keyboard.press('Delete');
  const deleteConfirm = page.getByRole('alertdialog', { name: '确认操作', exact: true });
  await deleteConfirm.waitFor();
  await deleteConfirm.getByRole('button', { name: '确认', exact: true }).click();
  await page.locator('.react-flow__node[data-id="start"]').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.react-flow__node').count(), 4);

  // 编辑输入名称与模板正文。
  await page.locator('.react-flow__node').filter({ hasText: '用户输入' }).first().click();
  await page.getByRole('textbox',{name:'输入正文',exact:true}).fill('甲');
  await page.locator('.react-flow__node').filter({ hasText: '文本模板' }).first().click();
  await page.getByLabel('模板文本').fill('你好，{{称呼}}！');
  await page.getByText('当前输入：称呼 · String').waitFor();

  await cardTab('节点').click();
  assert.doesNotMatch(await page.locator('.studio-card').innerText(), /连接端口|连线 ·/);
  await button('适应全图').click();
  const nodePort = (name, id) => page.locator('.react-flow__node').filter({ hasText: name })
    .locator(`.react-flow__handle[data-handleid="${id}"]`);
  await nodePort('用户输入', 'value').dragTo(nodePort('文本模板', '称呼'));
  await nodePort('文本模板', 'text').dragTo(nodePort('出口', 'task'));
  await page.locator('.react-flow__edge').nth(1).waitFor();
  assert.equal(await page.locator('.react-flow__edge').count(), 2);

  // 修改已连线的占位符必须连同线路一次提交，取消不改变草稿。
  await page.locator('.react-flow__node').filter({ hasText: '用户输入' }).first().click();
  await page.locator('.react-flow__node').filter({ hasText: '文本模板' }).first().click();
  await cardTab('属性').click();
  const changePorts = page.getByRole('dialog', { name: '确认端口变更', exact: true });
  await page.getByLabel('模板文本').fill('{{姓名}}');
  await changePorts.getByText('取消').click();
  await changePorts.waitFor({state:'detached'});
  assert.equal(await page.getByLabel('模板文本').inputValue(), '你好，{{称呼}}！');
  await page.getByLabel('模板文本').fill('{{姓名}}');
  await changePorts.getByRole('combobox', { name: '改接 称呼', exact: true }).click();
  await page.getByRole('option', { name: '改接到 姓名', exact: true }).click();
  await changePorts.getByText('确认变更').click();
  await nodePort('文本模板', '姓名').waitFor();
  await page.locator('.react-flow__edge').nth(1).waitFor();
  assert.equal(await page.locator('.react-flow__edge').count(), 2);
  await button('撤销').click();
  await nodePort('文本模板', '称呼').waitFor();
  await page.locator('.react-flow__edge').nth(1).waitFor();
  assert.equal(await page.locator('.react-flow__edge').count(), 2);
  await cardTab('节点').click();

  // 保存后撤销和重做仍可跨过保存点。
  await button('保存并运行').waitFor();
  const canvas = page.locator('.flow:visible');
  const beforeSave = await canvas.boundingBox();
  assert.ok(beforeSave);
  const checkCanvasToast = async (message) => {
    const toast = page.getByRole('dialog', { name: message, exact: true });
    await toast.waitFor();
    await toast.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)).catch(() => []));
    assert.deepEqual(await canvas.boundingBox(), beforeSave);
    const toastBox = await toast.boundingBox();
    assert.ok(toastBox && toastBox.y >= 0 && toastBox.y <= 16, JSON.stringify(toastBox));
    assert.ok(
      Math.abs(toastBox.x + toastBox.width / 2 - page.viewportSize().width / 2) < 1,
      JSON.stringify(toastBox),
    );
    await toast.waitFor({ state: 'detached', timeout: 5000 });
    assert.deepEqual(await canvas.boundingBox(), beforeSave);
  };
  await button('菜单').click();
  const workflowMenu = page.getByRole('menu', { name: '菜单' });
  await workflowMenu.waitFor();
  assert.deepEqual(await workflowMenu.getByRole('menuitem').allInnerTexts(), [
    '重命名当前工作流',
    '另存当前工作流为副本',
    '保存为模板',
    '校验当前工作流',
    '关闭当前标签',
    '删除当前工作流',
  ]);
  await page.getByRole('menuitem', { name: '保存为模板' }).click();
  const templateDialog = page.getByRole('dialog', { name: '保存为模板', exact: true });
  const templateName = templateDialog.getByRole('textbox', { name: /模板名称/ });
  const saveTemplate = templateDialog.getByRole('button', { name: '保存模板' });
  await templateName.fill('  ');
  await saveTemplate.click();
  await templateDialog.getByText('请输入模板名称。').waitFor();
  await templateName.fill('问候模板');
  const createdTemplate = page.waitForResponse(response =>
    response.request().method() === 'POST' && response.url().endsWith('/workflows'));
  await saveTemplate.click();
  const template = await (await createdTemplate).json();
  await templateDialog.waitFor({ state: 'detached' });
  await checkCanvasToast('已保存模板“问候模板”。');
  await tabDot.waitFor();
  await button('保存并运行').waitFor();
  await button('新建工作流').click();
  const fromTemplate = page.getByRole('dialog', { name: '新建工作流', exact: true });
  const picker = fromTemplate.getByLabel('工作流模板');
  await picker.click();
  const templates = page.getByRole('listbox');
  await templates.getByText('我的模板', { exact: true }).waitFor();
  assert.equal(await templates.getByRole('option', { name: '问候模板', exact: true }).count(), 1);
  await templates.getByRole('option', { name: '问候模板', exact: true }).click();
  await templates.waitFor({ state: 'hidden' });
  assert.match(await picker.innerText(), /问候模板/);
  await fromTemplate.getByRole('button', { name: '取消' }).click();
  await tabDot.waitFor();
  await page.locator('.studio-actions').getByRole('button', { name: /^保存\*?$/ }).click();
  await checkCanvasToast('画布已保存');
  await button('菜单').click();
  await page.getByRole('menuitem', { name: '保存为模板' }).click();
  await templateName.fill('问候模板');
  await saveTemplate.click();
  await templateDialog.getByText('已有同名模板，请更换模板名称。').waitFor();
  await templateDialog.getByRole('button', { name: '取消' }).click();
  await button('菜单').click();
  await page.getByRole('menuitem', { name: '校验当前工作流' }).click();
  await checkCanvasToast('定义校验通过');
  assert.equal(await page.locator('.studio-tab').filter({ hasText: /\bv\d+\b/ }).count(), 0);
  await sidebarDot.waitFor({ state: 'detached' });
  await tabDot.waitFor({ state: 'detached' });
  await button('撤销').click();
  await button('保存并运行').waitFor();
  await tabDot.waitFor();
  await button('重做').click();
  await button('运行').waitFor();
  await tabDot.waitFor({ state: 'detached' });
  const stored = JSON.parse(await readFile(join(proj, '.weave', 'workflows', 'main.json'), 'utf8'));
  assert.deepEqual(template.value.graph, stored.value.graph);
  assert.deepEqual(template.value.layout, stored.value.layout);
  assert.equal(stored.format, 'weave.resource/3');
  assert.equal('versions' in stored, false);
  assert.equal(stored.value.graph.nodes.some((n) => n.type === 'start'), false);

  // 第一次运行：甲。运行留在当前工作流画布中，不打开独立运行页。
  const waitForCompletedRun = async (previous) => {
    const summary = page.locator('.studio-bottom-title small');
    await summary.filter({ hasText: /运行 [0-9a-f]{8} · 已完成/ })
      .filter({ hasNotText: previous?.match(/运行 [0-9a-f]{8}/)?.[0] ?? '__no_previous_run__' }).waitFor();
  };
  const startRun = async (value) => {
    await page.locator('.react-flow__node').filter({hasText:'用户输入'}).first().click();
    await cardTab('属性').click();
    await page.getByRole('textbox',{name:'输入正文',exact:true}).fill(value);
    await bottomTab('问题').click();
    const previous = await page.locator('.studio-bottom-title small').allTextContents();
    await page.locator('.studio-actions .studio-run-btn').click();
    await waitForCompletedRun(previous[0]);
    const resultNode = page.locator('.studio-tab-pane:visible .react-flow__node[aria-label="出口"]');
    await resultNode.click();
    await cardTab('运行').click();
    await page.locator('.studio-card-body .workflow-result-body').getByText('你好，' + value + '！').waitFor();
    await page.getByRole('button', { name: '终止', exact: true }).waitFor({ state: 'hidden' });
    assert.match(page.url(), /#project\/[^/]+\/workflow\/main$/);
    assert.equal(await page.locator('.run-view').count(), 0);
    await page.locator('.studio-card-body .run-inspector-head .node-status').waitFor();
    assert.equal(await page.locator('.run-diagnostics').count(), 0);
  };
  await startRun('甲');
  // 同一次运行后仍停留在同一工作流画布，可直接开始下一轮。
  await page.locator('.studio-tab').filter({ hasText: '主流程' }).waitFor();
  await page.locator('.studio-tab-pane:visible .react-flow__node').first().waitFor();
  await startRun('乙');

  // 运行历史只列已结束记录，并能打开某一次的只读快照。
  await nav('运行历史').click();
  await page.locator('.lib-page').waitFor();
  await page.locator('.lib-run-list .lib-row').first().waitFor();
  assert.equal(await page.locator('.lib-run-list .lib-row').count(), 2);
  assert.equal(await page.locator('.lib-run-list .lib-row').filter({ hasText: '主流程' }).count(), 2);
  await page.locator('.lib-run-list .lib-row').first().locator('.lib-run-open').click();
  await page.waitForURL(/#project\/[^/]+\/run\/[^/]+/);
  assert.equal(await page.locator('.run-view').count(), 0);
  await page.locator('.studio-snapshot-pane').waitFor();
  await page.getByText(/只读快照 ·/).waitFor();
  assert.equal(await nav('运行历史').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('.studio-workflow-link.is-active').count(), 0);
  const historyTabs = page.locator('.studio-tabs');
  assert.equal(await historyTabs.getByRole('tab').count(), 1);
  assert.match(await historyTabs.getByRole('tab', { selected: true }).innerText(), /主流程/);
  assert.equal(await historyTabs.locator('.studio-tab-close, .studio-dirty-dot').count(), 0);
  assert.equal(await page.locator('.studio-snapshot-pane .react-flow__node.draggable').count(), 0);
  const snapshotActions = page.locator('.studio-snapshot-actions');
  const status = snapshotActions.getByRole('status');
  const back = snapshotActions.getByRole('button', { name: '返回' });
  assert.equal((await status.boundingBox()).height, (await back.boundingBox()).height);
  assert.deepEqual(await page.locator('.studio-card-tabs').getByRole('tab').allInnerTexts(), ['节点', '属性', '运行']);
  assert.deepEqual(await page.locator('.studio-bottom-tabs').getByRole('tab').allInnerTexts(), ['待处理', '问题']);
  assert.equal(await page.getByRole('button', { name: '终止', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '运行', exact: true }).count(), 0);
  // 快照使用快照自己的图：当时存在的记忆池可查看，但不能写入或回答。
  const historicalPool = page.locator('.studio-snapshot-pane .react-flow__node[data-id^="memory-"]');
  await historicalPool.dblclick();
  const historicalMemory = page.getByRole('dialog', { name: '验收记忆池', exact: true });
  await historicalMemory.getByText('本次运行暂无记忆').waitFor();
  assert.equal(await historicalMemory.getByRole('textbox').count(), 0);
  await historicalMemory.getByRole('button', { name: '关闭', exact: true }).click();
  await historicalMemory.waitFor({ state: 'detached' });
  await back.click();
  await page.locator('.lib-run-list .lib-row').first().locator('.lib-run-open').click();
  await page.locator('.studio-snapshot-pane').waitFor();
  // 退出快照回到当前工作流草稿。
  await page.locator('.studio-workflow-link').filter({ hasText: '主流程' }).click();
  await page.locator('.studio-snapshot-badge').waitFor({ state: 'detached' });
  await page.locator('.studio-tab-pane:visible .react-flow__node[data-id^="memory-"]').waitFor();

  // 右侧 Git 页签：只列当前工程目录的未提交变更；不提供暂存、提交或内容查看。
  await cardTab('Git').click();
  const gitPanel = page.locator('.weave-git-changes');
  await gitPanel.waitFor();
  await gitPanel.getByText('当前目录没有文件变更').waitFor();
  await writeFile(join(proj, 'note.txt'), '修改后\n');
  await writeFile(join(proj, 'untracked.txt'), '新文件\n');
  await page.getByRole('button', { name: '刷新 Git 变更' }).click();
  await page.locator('.weave-git-row').filter({ hasText: 'note.txt' }).waitFor();
  await page.locator('.weave-git-row').filter({ hasText: 'untracked.txt' }).waitFor();
  assert.equal(await page.locator('.weave-git-row').count(), 2);
  assert.match(await page.locator('.weave-git-row').filter({ hasText: 'note.txt' }).innerText(), /已修改/);
  assert.match(await page.locator('.weave-git-row').filter({ hasText: 'untracked.txt' }).innerText(), /未跟踪/);
  assert.doesNotMatch(await gitPanel.innerText(), /修改后|新文件/);
  assert.equal(await gitPanel.getByRole('button', { name: /暂存|提交|还原|初始化/ }).count(), 0);

  await cardTab('节点').click();

  // 节点浮栏只留复制和删除，选中连线时在点击位置旁断开。
  await page.locator('.studio-workflow-link').filter({ hasText: '主流程' }).click();
  await page.locator('.studio-tab').filter({ hasText: '主流程' }).waitFor();
  await memoryNode.click();
  await page.keyboard.press('Delete');
  await memoryNode.waitFor({ state: 'detached' });
  const savedToast = page.getByText('画布已保存', { exact: true });
  await savedToast.first().waitFor({ state: 'hidden' });
  await page.locator('.studio-actions').getByRole('button', { name: /^保存\*?$/ }).click();
  await savedToast.waitFor();
  assert.equal(await page.locator('.react-flow__node').count(), 3);
  assert.equal(await page.locator('.react-flow__edge').count(), 2);
  await page.locator('.react-flow__node').filter({ hasText: '用户输入' }).first().click();
  await page.locator('.react-flow__node-toolbar').waitFor();
  assert.deepEqual(await page.locator('.react-flow__node-toolbar button').allTextContents(), ['复制', '删除']);
  await page.locator('.react-flow__node-toolbar').getByRole('button', { name: '复制', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length === 4);
  await page.locator('button[aria-label="撤销"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length === 3);
  await page.locator('.react-flow__node').filter({ hasText: '用户输入' }).first().click();
  assert.equal(await button('禁用').count(),0);
  await page.locator('.react-flow__edge-path').first().click({ force: true });
  await page.locator('.edge-disconnect').waitFor();
  const highlighted = page.locator('.react-flow__node .node-card.selected');
  assert.equal(await highlighted.count(), 2);
  assert.equal(await page.locator('.react-flow__node-toolbar').count(), 0);
  await highlighted.first().click();
  await page.locator('.react-flow__node-toolbar').waitFor();
  assert.equal(await highlighted.count(), 1);
  assert.equal(await page.locator('.edge-disconnect').count(), 0);
  await page.locator('.react-flow__edge-path').first().click({ force: true });
  await page.locator('.edge-disconnect').waitFor();
  assert.equal(await page.locator('.react-flow__node-toolbar').count(), 0);
  const disconnect = page.locator('.edge-disconnect');
  assert.deepEqual(await disconnect.locator('button').allTextContents(), ['断开']);
  const edgeBox = await page.locator('.react-flow__edge-path').first().boundingBox();
  const popup = await disconnect.boundingBox();
  assert.ok(edgeBox && popup);
  const offsetX = Math.abs(popup.x + popup.width / 2 - edgeBox.x - edgeBox.width / 2);
  const offsetY = Math.abs(popup.y + popup.height / 2 - edgeBox.y - edgeBox.height / 2);
  assert.ok(offsetX < 70 && offsetY < 70 && (offsetX > popup.width / 2 || offsetY > popup.height / 2));
  const disconnectButton = disconnect.getByRole('button', { name: '断开' });
  await disconnectButton.click({ trial: true });
  await button('收起卡片').click();
  const restoreCard = button('展开右侧卡片');
  await restoreCard.waitFor();
  const restoreBounds = await restoreCard.boundingBox();
  const collapsedBounds = await disconnect.boundingBox();
  assert.ok(restoreBounds && collapsedBounds && (collapsedBounds.y >= restoreBounds.y + restoreBounds.height ||
    collapsedBounds.x + collapsedBounds.width <= restoreBounds.x));
  await disconnectButton.click();
  await disconnect.waitFor({ state: 'detached' });
  await restoreCard.click();
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__edge').length === 1);
  await page.locator('button[aria-label="撤销"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__edge').length === 2);

  // 取消改接不创建节点，改接源端保留原边，撤销恢复模板输出。
  await button('适应全图').click();
  const endpoint = page.locator('.react-flow__edge[data-id="1"] .react-flow__edgeupdater-source');
  const inputPort = page.locator('.react-flow__node').filter({ hasText: '用户输入' })
    .locator('.react-flow__handle[data-handleid="value"]');
  const original = await endpoint.boundingBox();
  assert.ok(original);
  async function dragEndpoint(x, y) {
    await endpoint.hover();
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 12 });
    await page.mouse.up();
  }
  await dragEndpoint(original.x, original.y + 130);
  assert.equal(await page.locator('.react-flow__node').count(), 3);
  await endpoint.hover();
  const inputBox = await inputPort.boundingBox();
  await dragEndpoint(inputBox.x + inputBox.width / 2, inputBox.y + inputBox.height / 2);
  await page.locator('.react-flow__edge[data-id="1"][aria-label^="Edge from input-"]').waitFor();
  assert.equal(await page.locator('.react-flow__edge').count(), 2);
  await page.locator('button[aria-label="撤销"]').click();
  await page.locator('.react-flow__edge[data-id="1"][aria-label^="Edge from template-"]').waitFor();

  // 从输出端口拖到空白处松手，取消连线。
  const templateNode = page.locator('.react-flow__node').filter({ hasText: '文本模板' }).first();
  const handle = templateNode.locator('.react-flow__handle[data-handleid="text"]').first();
  const blank = await canvas.evaluate((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    for (const y of [0.75, 0.25, 0.5]) {
      for (const x of [0.5, 0.3, 0.7]) {
        const point = { x: left + width * x, y: top + height * y };
        if (document.elementFromPoint(point.x, point.y)?.matches('.react-flow__pane')) return point;
      }
    }
  });
  assert.ok(blank, '画布中应有可拖入连线的空白处');
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(blank.x, blank.y, { steps: 10 });
  await page.mouse.up();
  assert.equal(await page.getByRole('menu', { name: '连接到空白处' }).count(), 0);
  assert.equal(await page.locator('.react-flow__node').count(), 3);
  assert.equal(await page.locator('.react-flow__edge').count(), 2);

  // 节点移到画布边缘后，工具栏仍可点击。
  const flowBox = await page.locator('.flow').boundingBox();
  const nodeBox = await page.locator('.react-flow__node').filter({ hasText: '用户输入' }).first().boundingBox();
  assert.ok(flowBox && nodeBox);
  await page.mouse.move(nodeBox.x + nodeBox.width / 2, nodeBox.y + nodeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(flowBox.x + 80, flowBox.y + 50, { steps: 8 });
  await page.mouse.up();
  await page.locator('.react-flow__node-toolbar').waitFor();
  await page.locator('.react-flow__node-toolbar').getByRole('button', { name: '复制', exact: true }).click({ trial: true });
  await page.locator('button[aria-label="撤销"]').click();

  // 多标签：新建第二个工作流，草稿在标签切换后保留，可撤销/重做；放弃更改后关闭标签保留文件。
  assert.equal(await page.locator('.studio-tabbar button[title="新建工作流"]').count(), 0);
  await button('新建工作流').click();
  const newWorkflow = page.getByRole('dialog', { name: '新建工作流', exact: true });
  await newWorkflow.waitFor();
  await newWorkflow.locator('#proj-new-workflow-name').fill('旁路流程');
  await newWorkflow.getByRole('button', { name: '创建工作流', exact: true }).click();
  await newWorkflow.waitFor({ state: 'detached' });
  await page.locator('.studio-tab').filter({ hasText: '旁路流程' }).waitFor();
  await button('菜单').click();
  await page.getByRole('menuitem', { name: '重命名当前工作流' }).click();
  const rename = page.getByRole('dialog', { name: '重命名工作流', exact: true });
  await rename.getByRole('textbox').fill('旁路流程草稿');
  await rename.getByRole('button', { name: '确认重命名' }).click();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程草稿' }).waitFor();
  const sidebarNames = page.locator('.studio-workflow-row .studio-workflow-name');
  assert.deepEqual(await sidebarNames.allTextContents(), ['主流程', '旁路流程草稿']);
  await nav('运行历史').click();
  const historyFilter = page.getByRole('combobox', { name: '工作流' });
  await historyFilter.waitFor();
  await historyFilter.click();
  const filterList = page.getByRole('listbox');
  await filterList.waitFor();
  assert.deepEqual(await filterList.getByRole('option').allInnerTexts(), ['全部工作流', '主流程', '旁路流程草稿']);
  await filterList.getByRole('option', { name: '旁路流程草稿', exact: true }).click();
  await page.getByText('当前过滤条件下没有运行').waitFor();
  await historyFilter.click();
  await page.getByRole('listbox').getByRole('option', { name: '主流程', exact: true }).click();
  assert.deepEqual(await page.locator('.lib-run-open strong').allTextContents(), ['主流程', '主流程']);
  await sidebarNames.filter({ hasText: '旁路流程草稿' }).click();
  const sortMain = button('排序工作流：主流程');
  const sortDraft = button('排序工作流：旁路流程草稿');
  await sortMain.locator('..').hover();
  await sortMain.dragTo(sortDraft.locator('..'));
  assert.deepEqual(await sidebarNames.allTextContents(), ['旁路流程草稿', '主流程']);
  await sortDraft.press('ArrowDown');
  assert.deepEqual(await sidebarNames.allTextContents(), ['主流程', '旁路流程草稿']);
  await sortDraft.press('ArrowUp');
  assert.deepEqual(await sidebarNames.allTextContents(), ['旁路流程草稿', '主流程']);
  const tabNames = page.locator('.studio-tab-name');
  const mainTab = page.locator('.studio-tab-main').filter({ hasText: '主流程' });
  const draftTab = page.locator('.studio-tab-main').filter({ hasText: '旁路流程草稿' });
  async function assertCanvasDots() {
    const background = page.locator('.studio-tab-pane:not([hidden]) .react-flow__background');
    assert.ok(await background.evaluate((svg) => {
      const pattern = svg.querySelector('pattern');
      return pattern?.querySelector('circle') && document.getElementById(pattern.id) === pattern &&
        svg.querySelector('rect')?.getAttribute('fill') === `url(#${pattern.id})`;
    }), '当前画布应引用自己的点阵背景');
  }
  await assertCanvasDots();
  await mainTab.dragTo(draftTab, { targetPosition: { x: 90, y: 15 } });
  await assertCanvasDots();
  assert.deepEqual(await tabNames.allTextContents(), ['旁路流程草稿', '主流程']);
  assert.equal(await draftTab.getAttribute('aria-selected'), 'true');
  await mainTab.dragTo(draftTab, { targetPosition: { x: 8, y: 15 } });
  assert.deepEqual(await tabNames.allTextContents(), ['主流程', '旁路流程草稿']);
  assert.equal(await draftTab.locator('.studio-dirty-dot').count(), 1);
  await page.locator('.studio-tab').filter({ hasText: '主流程' }).locator('.studio-tab-main').click();
  await assertCanvasDots();
  await page.locator('.studio-tab').filter({ hasText: '主流程' }).waitFor();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程草稿' }).locator('.studio-tab-main').click();
  await assertCanvasDots();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程草稿' }).waitFor();
  await page.locator('button[aria-label="撤销"]').click();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程' }).waitFor();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程草稿' }).waitFor({ state: 'detached' });
  await page.locator('button[aria-label="重做"]').click();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程草稿' }).waitFor();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程草稿' }).locator('.studio-tab-close').click();
  const guard = page.getByRole('dialog', { name: '保存未保存的更改？', exact: true });
  await guard.waitFor();
  await guard.getByRole('button', { name: '放弃更改', exact: true }).click();
  await guard.waitFor({ state: 'detached' });
  await page.locator('.studio-tab').filter({ hasText: '旁路流程草稿' }).waitFor({ state: 'detached' });
  const workflowsAfterClose = await readFile(join(proj, '.weave', 'workflows', 'main.json'), 'utf8');
  assert.match(workflowsAfterClose, /主流程/);
  assert.equal(await page.locator('.studio-workflow-link').count(), 3); // 主流程 + 旁路流程 + 新建链接

  // 侧栏、右侧卡片与底部面板可收起并恢复。
  const sidebarIcons = () =>
    page.locator('.studio-sidebar .proj-brand-mark, .studio-sidebar .studio-nav-item > svg')
      .evaluateAll((icons) => icons.map((icon) => {
        const { x, y, width, height } = icon.getBoundingClientRect();
        return [x + width / 2, y + height / 2];
      }));
  const workflowGroup = button('工作流分组');
  const workflowList = page.locator('#studio-workflows');
  const waitForWorkflowList = () => workflowList.evaluate(async (element) => {
    const transitions = element.getAnimations();
    await Promise.all(transitions.map((transition) => transition.finished));
    return transitions.some((transition) => transition.transitionProperty === 'grid-template-rows');
  });
  assert.equal(await workflowGroup.locator('svg').count(), 2);
  assert.equal(await page.locator('.studio-workflow-link svg').count(), 1);
  assert.equal(await page.locator('.studio-workflow-list > :first-child').innerText(), '新建工作流');
  const firstRow = page.locator('.studio-workflow-row').first();
  const trashOpacity = () => firstRow.locator('.studio-workflow-delete').evaluate(el => getComputedStyle(el).opacity);
  await workflowGroup.hover();
  assert.equal(await trashOpacity(), '0');
  await firstRow.hover();
  assert.equal(await trashOpacity(), '1');
  const originalUrl = page.url();
  const openIcons = await sidebarIcons();
  assert.equal(await workflowGroup.getAttribute('aria-expanded'), 'true');
  const newLink = await page.locator('.studio-workflow-link.is-new').boundingBox();
  assert.equal(await nav('模型库').count(), 0);
  assert.ok((await nav('工作流模板库').boundingBox()).y >= newLink.y + newLink.height);
  await workflowGroup.click();
  assert.equal(await workflowGroup.getAttribute('aria-expanded'), 'false');
  assert.equal(await workflowList.getAttribute('inert'), '');
  assert.equal(await workflowList.locator('.is-new').evaluate((link) => {
    link.focus();
    return document.activeElement === link;
  }), false);
  assert.equal(await waitForWorkflowList(), true);
  assert.equal((await workflowList.boundingBox()).height, 0);
  assert.equal(page.url(), originalUrl);
  const expandedIcons = await sidebarIcons();
  assert.deepEqual(expandedIcons.slice(0, 2), openIcons.slice(0, 2));
  assert.ok(expandedIcons[2][1] < openIcons[2][1]);
  assert.equal(expandedIcons.length, 7);
  const logo = page.locator('.studio-side-head .proj-brand-mark');
  const toggle = page.locator('.studio-side-head .studio-collapse');
  const resourceGroup = page.locator('.studio-sidebar [data-slot="sidebar-group-label"]');
  assert.equal(await resourceGroup.innerText(), '资源');
  assert.equal(await resourceGroup.isVisible(), true);
  const workflowRail = await page.locator('.studio-workflow-group').evaluate((element) => {
    return getComputedStyle(element).borderLeftWidth;
  });
  assert.equal(workflowRail, '1px');
  const projectMenuButton = button('工程菜单');
  assert.ok((await projectMenuButton.innerText()).includes('工作台验收工程'));
  assert.ok((await projectMenuButton.innerText()).includes(proj));
  assert.equal(await toggle.innerText(), '');
  const toggleBox = await toggle.boundingBox();
  const logoBox = await logo.boundingBox();
  assert.equal(toggleBox.y + toggleBox.height / 2, logoBox.y + logoBox.height / 2);
  await button('收起侧栏').click();
  await page.locator('.studio-sidebar[data-collapsed="true"]').waitFor();
  const collapsedProjectMenu = await projectMenuButton.innerText();
  assert.ok(!collapsedProjectMenu.includes('工作台验收工程'));
  assert.ok(!collapsedProjectMenu.includes(proj));
  assert.ok(collapsedProjectMenu.trim().length <= 1);
  assert.deepEqual(await sidebarIcons(), expandedIcons);
  assert.deepEqual(await toggle.boundingBox(), await logo.boundingBox());
  await toggle.hover();
  assert.equal(await logo.isVisible(), false);
  assert.equal(await toggle.evaluate((el) => getComputedStyle(el).opacity), '1');
  await workflowGroup.hover();
  assert.equal(await logo.isVisible(), true);
  await button('展开侧栏').click();
  await page.locator('.studio-sidebar[data-collapsed="false"]').waitFor();
  assert.deepEqual(await sidebarIcons(), expandedIcons);
  await button('收起侧栏').click();
  await workflowGroup.click();
  await waitForWorkflowList();
  assert.deepEqual(await sidebarIcons(), openIcons);
  await workflowGroup.click();
  await waitForWorkflowList();
  await workflowGroup.click();
  assert.equal(await waitForWorkflowList(), true);
  await workflowGroup.evaluate(async (button) => {
    button.click();
    await new Promise(requestAnimationFrame);
    button.click();
  });
  await waitForWorkflowList();
  assert.equal(await workflowGroup.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await sidebarIcons(), openIcons);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await workflowGroup.click();
  assert.equal(await waitForWorkflowList(), false);
  assert.equal((await workflowList.boundingBox()).height, 0);
  await workflowGroup.click();
  assert.equal(await waitForWorkflowList(), false);
  assert.deepEqual(await sidebarIcons(), openIcons);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert.equal(page.url(), originalUrl);

  // 从默认宽度连续拖过最小宽度，越过阈值立即切换。
  const sidebarWidth = () =>
    page.locator('.studio-sidebar').evaluate((element) => element.getBoundingClientRect().width);
  const dragHandle = page.locator('.studio-side-resize');
  const dragSidebar = async (distance) => {
    const box = await dragHandle.boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + distance, y, { steps: 8 });
    return { x, y };
  };
  await page.waitForFunction(() => {
    const sidebar = document.querySelector('.studio-sidebar');
    return sidebar?.dataset.collapsed === 'false' &&
      Math.abs(sidebar.getBoundingClientRect().width - 228) < 0.5;
  });
  await dragHandle.evaluate((handle) => {
    handle.addEventListener('pointermove', function interrupt(event) {
      if (handle.closest('.studio-sidebar').dataset.collapsed !== 'true') return;
      handle.removeEventListener('pointermove', interrupt);
      handle.releasePointerCapture(event.pointerId);
    });
  });
  await dragSidebar(-160);
  await page.mouse.up();
  await page.waitForFunction(() => {
    const sidebar = document.querySelector('.studio-sidebar');
    return sidebar?.getBoundingClientRect().width === 228 && !sidebar.getAnimations().length;
  });
  assert.equal(await dragHandle.getAttribute('aria-valuetext'), null);

  await dragHandle.focus();
  await page.keyboard.press('Home');
  await page.waitForFunction(() => document.querySelector('.studio-sidebar')?.offsetWidth === 180);
  assert.equal(await dragHandle.evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
  await page.keyboard.press('End');
  await page.waitForFunction(() => document.querySelector('.studio-sidebar')?.getBoundingClientRect().width === 360);
  await dragSidebar(-132);
  await page.mouse.up();
  const start = await dragSidebar(-48);
  assert.equal(await sidebarWidth(), 180);
  assert.equal(await dragHandle.getAttribute('data-collapse-ready'), null);
  await page.mouse.move(start.x - 115, start.y);
  assert.equal(await sidebarWidth(), 180);
  await page.mouse.move(start.x - 116, start.y);
  await page.locator('.studio-sidebar[data-collapsed="true"]').waitFor();
  assert.equal(await dragHandle.getAttribute('aria-valuetext'), null);
  await page.mouse.up();
  await page.locator('.studio-sidebar[data-collapsed="true"]').waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '展开侧栏');
  assert.equal(await page.evaluate(() => localStorage.getItem('--studio-side-width')), '180');

  const waitWidth = (width) => page.waitForFunction(
    (expected) => document.querySelector('.studio-sidebar')?.getBoundingClientRect().width === expected,
    width,
  );
  await waitWidth(56);
  const edge = await dragSidebar(43);
  assert.equal(await sidebarWidth(), 56);
  await page.mouse.move(edge.x + 44, edge.y);
  await waitWidth(180);
  await page.mouse.move(edge.x + 154, edge.y);
  assert.equal(await sidebarWidth(), 210);
  await page.mouse.up();
  assert.equal(await page.evaluate(() => localStorage.getItem('--studio-side-width')), '210');

  await button('收起侧栏').click();
  await waitWidth(56);
  const undo = await dragSidebar(48);
  await waitWidth(180);
  await page.mouse.move(undo.x, undo.y);
  await page.mouse.up();
  await waitWidth(56);
  await button('展开侧栏').click();
  await waitWidth(210);

  const dragBack = await dragSidebar(-100);
  await waitWidth(56);
  await page.mouse.move(dragBack.x - 56, dragBack.y);
  await waitWidth(180);
  await page.mouse.up();
  await dragSidebar(48);
  await page.mouse.up();
  await page.waitForFunction(() => {
    const sidebar = document.querySelector('.studio-sidebar');
    return sidebar?.dataset.collapsed === 'false' &&
      Math.abs(sidebar.getBoundingClientRect().width - 228) < 0.5;
  });

  // 并排和覆盖布局中，收放动画与展开按钮共用同一条上沿。
  const originalViewport = page.viewportSize();
  for (const width of [originalViewport.width, 768, 390]) {
    await page.setViewportSize({ ...originalViewport, width });
    const card = page.locator('.studio-canvas-area > .studio-card');
    const restore = button('展开右侧卡片');
    await button('收起卡片').click({ trial: true });
    const { y } = await card.boundingBox();
    const sampleTop = () => card.evaluate(async (element) => {
      const tops = new Set();
      do {
        await new Promise(requestAnimationFrame);
        tops.add(element.getBoundingClientRect().top);
      } while (element.getAnimations().some((animation) => animation.playState === 'running'));
      return [...tops];
    });
    await button('收起卡片').click();
    assert.deepEqual(await sampleTop(), [y], `收起卡片时上沿移动，窗口宽度 ${width}`);
    assert.equal((await restore.boundingBox()).y, y);
    assert.equal(await page.locator('.graph-bar, .node-list').count(), 0);
    await page.locator('.studio-tab-pane:visible .react-flow__pane').waitFor();
    await button('适应全图').click({ trial: true });
    await restore.click();
    assert.deepEqual(await sampleTop(), [y]);
  }
  await page.setViewportSize(originalViewport);
  const collapsePanel = button('收起底部面板');
  const expandPanel = button('展开底部面板');
  await collapsePanel.click({ trial: true });
  const collapseBox = await collapsePanel.boundingBox();
  const lastTab = await panelTabs.last().boundingBox();
  assert.ok(collapseBox.x >= lastTab.x + lastTab.width);
  assert.equal(await collapsePanel.locator('svg').count(), 1);
  const grip = page.getByRole('separator', { name: '调整底部面板高度' });
  await grip.press('ArrowUp');
  const slot = page.locator('.studio-bottom-slot');
  const panelHeight = (await slot.boundingBox()).height;
  const waitForSlide = () => slot.evaluate(async (element) => {
    const transitions = element.getAnimations();
    await Promise.all(transitions.map((transition) => transition.finished));
    return transitions.length;
  });
  await collapsePanel.click();
  assert.ok(await waitForSlide());
  // 收起后内容保持挂载但不可见。
  await page.locator('.studio-bottom').waitFor({ state: 'hidden' });
  const workspace = page.locator('.studio-workspace');
  const bounds = await workspace.boundingBox();
  assert.equal(await workspace.locator('.studio-bottom-strip, .studio-bottom:visible').count(), 0);
  assert.equal((await workspace.locator('.studio-workarea').boundingBox()).height, bounds.height);
  const sideCard = workspace.locator('.studio-card');
  const waitForCardTransition = () => sideCard.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)));
  async function assertBottomButtonCentered(besideCard) {
    await waitForCardTransition();
    const [canvas, toggle, card] = await Promise.all([
      workspace.locator('.studio-editor-pane:visible').boundingBox(),
      expandPanel.boundingBox(),
      sideCard.boundingBox(),
    ]);
    assert.ok(Math.abs(toggle.x + toggle.width / 2 - canvas.x - canvas.width / 2) < 1);
    if (besideCard) assert.ok(Math.abs(canvas.x + canvas.width - card.x) < 1);
    await expandPanel.click({ trial: true });
  }
  await assertBottomButtonCentered(true);
  const originalCardGrip = await cardResize.boundingBox();
  await cardResize.press('End');
  await assertBottomButtonCentered(true);
  const wideCardGrip = await cardResize.boundingBox();
  await page.mouse.move(wideCardGrip.x + wideCardGrip.width / 2, wideCardGrip.y + 50);
  await page.mouse.down();
  await page.mouse.move(originalCardGrip.x + originalCardGrip.width / 2, wideCardGrip.y + 50);
  await page.mouse.up();
  await button('收起卡片').click();
  await assertBottomButtonCentered(false);
  await button('展开右侧卡片').click();
  await page.setViewportSize({ ...originalViewport, width: 390 });
  await assertBottomButtonCentered(false);
  await page.setViewportSize(originalViewport);
  await assertBottomButtonCentered(true);
  await expandPanel.click();
  assert.ok(await waitForSlide());
  assert.equal((await slot.boundingBox()).height, panelHeight);
  await collapsePanel.click();
  await expandPanel.click();
  await waitForSlide();
  assert.equal((await slot.boundingBox()).height, panelHeight);
  await grip.press('ArrowDown');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await collapsePanel.click();
  assert.equal(await waitForSlide(), 0);
  await expandPanel.click();
  assert.equal(await waitForSlide(), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  assert.deepEqual(await page.locator('.studio-card-tabs').getByRole('tab').allTextContents(), ['节点', '属性', '运行', 'Git']);

  // 窄窗口中的卡片应给画布按钮留出实际点击空间。
  await cardTab('节点').click();
  for (const width of [1024, 768]) {
    await page.setViewportSize({ width, height: 700 });
    const operations = button('菜单');
    await operations.click();
    const menu = page.getByRole('menu', { name: '菜单' });
    const bounds = await menu.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
    assert.ok((await operations.boundingBox()).x < (await page.locator('.studio-tabs').boundingBox()).x);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await button('适应全图').click();
  }
  await page.setViewportSize({ width: 1463, height: 743 });
  await page.locator('.studio-workflow-link').filter({ hasText: '旁路流程' }).click();
  await page.locator('.studio-tab').filter({ hasText: '旁路流程' }).waitFor();
  await bottomTab('问题').click();
  await page.locator('.studio-bottom-body').getByText('暂无运行或工程依赖问题').waitFor();
  assert.doesNotMatch(await page.locator('.studio-bottom-body').innerText(), /你好，[甲乙]！/);
  assert.equal(await page.getByText(/工程最近运行/).count(), 0);

  // 保存冲突时可先取消再另存，两页修改分别进入原工作流和独立副本。
  const peer = await context.newPage();
  await peer.goto(page.url());
  await peer.getByRole('tab', { name: '旁路流程' }).waitFor();
  const peerTabs = peer.getByRole('tablist', { name: '打开的工作流' }).getByRole('tab');
  const peerTabNames = peer.locator('.studio-tab-name');
  const initialTabOrder = await peerTabNames.allTextContents();
  assert.equal(initialTabOrder.length, 2);
  const reorderedTabs = initialTabOrder.slice().reverse();
  await peerTabs.first().dragTo(peerTabs.last());
  assert.deepEqual(await peerTabNames.allTextContents(), reorderedTabs);
  await peer.reload();
  await peer.getByRole('tab', { name: '旁路流程', selected: true }).waitFor();
  assert.deepEqual(await peerTabNames.allTextContents(), reorderedTabs);
  assert.deepEqual(
    await peer.locator('.studio-workflow-row .studio-workflow-name').allTextContents(),
    ['旁路流程', '主流程'],
  );
  async function renameDraft(target, name) {
    await target.getByRole('button', { name: '菜单', exact: true }).click();
    await target.getByRole('menuitem', { name: '重命名当前工作流' }).click();
    await target.getByRole('dialog', { name: '重命名工作流', exact: true }).getByRole('textbox').fill(name);
    await target.getByRole('button', { name: '确认重命名' }).click();
  }
  await renameDraft(page, '待另存草稿');
  await renameDraft(peer, '已保存旁路');
  await peer.locator('.studio-actions').getByRole('button', { name: /^保存\*?$/ }).click();
  await peer.getByText(/^画布已保存$/).waitFor();
  const deletion = page.getByRole('alertdialog', { name: '是否删除工作流', exact: true });
  async function requestDeletion() {
    await button('菜单').click();
    await page.getByRole('menuitem', { name: '删除当前工作流' }).click();
    await deletion.waitFor();
  }
  await requestDeletion();
  assert.match(await deletion.innerText(), /未保存的更改/);
  await deletion.getByText('确认删除').click();
  await deletion.getByRole('alert').getByText(/版本已发生变化/).waitFor();
  await deletion.getByText('取消').click();
  await deletion.waitFor({ state: 'detached' });
  await button('保存并运行').click();
  await page.getByText(/工作流已在其他窗口修改/).waitFor();
  assert.equal(await page.getByRole('dialog', { name: '运行工作流', exact: true }).count(), 0);
  await button('另存为副本').click();
  const copyDialog = page.getByRole('dialog', { name: '另存为副本', exact: true });
  await copyDialog.getByRole('button', { name: '取消' }).click();
  await page.getByText(/工作流已在其他窗口修改/).waitFor();
  await button('另存为副本').click();
  assert.equal(await copyDialog.getByRole('textbox').inputValue(), '待另存草稿 副本');
  await copyDialog.getByRole('button', { name: '保存副本' }).click();
  await page.getByRole('tab', { name: '待另存草稿 副本' }).waitFor();
  await peer.getByRole('tab', { name: '已保存旁路' }).waitFor();
  await peer.close();

  // 文本图的断线阻止启动，编辑保存的输入直接进入工作流。
  const localInput = page.locator('.studio-tab-pane:visible .react-flow__node[data-id="in"]');
  await localInput.click();
  await cardTab('属性').click();
  await cardTab('节点').click();
  await page.getByLabel('搜索节点').fill('判断 Agent');
  await page.locator('.studio-node-item').filter({hasText:'判断 Agent'}).click();
  await cardTab('属性').click();
  await page.getByLabel('判断问题').fill('是否通过复核？');
  await page.getByLabel('格式重试次数').click();
  await page.getByRole('option', { name: '0', exact: true }).click();
  await button('添加连线').click();
  const connection=page.getByRole('dialog', { name: '添加连线', exact: true });
  await connection.getByLabel('连线类型').click();
  await page.getByRole('option', { name: '回边', exact: true }).click();
  await connection.getByLabel('分支').click();
  await page.getByRole('option', { name: '否', exact: true }).click();
  await connection.getByLabel('自动退回次数').fill('0');
  await connection.getByRole('button',{name:'取消'}).click();
  await connection.waitFor({state:'detached'});
  for (let i=0;i<3;i++) await button('撤销').click();
  await localInput.click();
  const localOutput = page.locator('.studio-tab-pane:visible .react-flow__node[data-id="out"]');
  await localOutput.click({ modifiers: ['Control'] });
  await page.getByRole('heading', { name: '已选 2 个节点' }).waitFor();
  assert.equal(await button('封装为组合模块').count(), 0);
  await cardTab('节点').click();
  await page.getByLabel('搜索节点').fill('组合模块样例');
  await page.locator('.studio-node-item').filter({ hasText: '组合模块样例' }).click();
  await cardTab('属性').click();
  await button('进入编辑').waitFor();
  assert.equal(await button('另存到模块库').count(), 0);
  await button('撤销').click();
  await localInput.waitFor();
  const copiedEdge = page.locator('.studio-tab-pane:visible .react-flow__edge[aria-label="Edge from in to out"]');
  await copiedEdge.waitFor({ state: 'attached' }).catch(async error=>{
    const pane=page.locator('.studio-tab-pane:visible');
    console.error(await pane.locator('.react-flow__node,.react-flow__edge').evaluateAll(nodes=>nodes.map(n=>[n.getAttribute('data-id'),n.getAttribute('aria-label'),n.textContent])));
    throw error;
  });
  await copiedEdge.dispatchEvent('click');
  await page.locator('.edge-disconnect').getByRole('button', { name: '断开', exact: true }).click();
  await button('菜单').click();
  await page.getByRole('menuitem', { name: '校验当前工作流' }).click();
  await page.getByRole('tab', { name: '问题', exact: true }).click();
  await page.locator('.studio-bottom').getByText(/草稿校验.*出口.*task/).waitFor();
  const runForm = page.getByRole('dialog', { name: '运行工作流', exact: true });
  await button('保存并运行').click();
  await page.getByText(/MISSING_REQUIRED_INPUT/).first().waitFor();
  assert.equal(await runForm.count(), 0);
  await button('撤销').click();
  const multiline = '甲行\n\n  乙行\n丙行';
  await page.locator('.studio-tab-pane:visible .react-flow__node[data-id="in"]').click();
  await button('放大编辑').click();
  const expanded = page.getByRole('dialog', { name: '放大编辑输入正文', exact: true });
  await expanded.getByLabel('完整输入正文').fill(multiline);
  await expanded.getByRole('button', {name:'完成'}).click();
  assert.equal(await page.getByRole('textbox',{name:'输入正文',exact:true}).inputValue(),multiline);
  const previous = await page.locator('.studio-bottom-title small').allTextContents();
  await button('保存并运行').click();
  assert.equal(await runForm.count(), 0);
  await waitForCompletedRun(previous[0]);
  await page.locator('.studio-tab-pane:visible .react-flow__node[aria-label="出口"]').click();
  await cardTab('运行').click();
  const result = page.locator('.studio-card-body .workflow-result-body');
  await result.getByText('甲行', { exact: true }).waitFor();
  assert.match(await result.innerText(), /乙行\s+丙行/);
  await page.getByRole('button', { name: '终止', exact: true }).waitFor({ state: 'hidden' });

  // 工程设置不占用工作区，切换分类保留未提交的表单。
  const beforeSettings = page.url();
  assert.equal(await nav('工程设置').count(), 0);
  await openProjectMenu();
  await projectMenuItem('设置').click();
  await appearance.getByRole('tab', { name: '工程设置', exact: true }).click();
  const projectName = appearance.getByLabel('工程名称', { exact: true });
  assert.equal(await projectName.inputValue(), '工作台验收工程');
  assert.ok((await appearance.innerText()).includes(proj));
  await projectName.fill('暂存名称');
  await appearance.getByRole('tab', { name: '通用设置', exact: true }).click();
  await appearance.getByRole('tab', { name: '工程设置', exact: true }).click();
  assert.equal(await projectName.inputValue(), '暂存名称');
  assert.doesNotMatch(await appearance.innerText(), /依赖完整|缺失依赖|重新检查|默认模型/);
  await appearance.getByRole('tab', { name: '模型配置', exact: true }).click();
  await appearance.getByLabel('工程默认模型').waitFor();
  await appearance.getByRole('tab', { name: '工程设置', exact: true }).click();
  assert.equal(await projectName.inputValue(), '暂存名称');
  await button('关闭设置').click();
  await appearance.waitFor({ state: 'detached' });
  assert.equal(page.url(), beforeSettings);

  // 在临时工程中验证取消、删除文件、切换相邻标签和最后一个工作流的空状态。
  await page.locator('.studio-workflow-link').filter({ hasText: '主流程' }).click();
  await requestDeletion();
  await page.keyboard.press('Escape');
  await deletion.waitFor({ state: 'detached' });
  await readFile(join(proj, '.weave', 'workflows', 'main.json'));
  const currentUrl = page.url();
  const deleteOther = button('删除工作流：待另存草稿 副本');
  await deleteOther.locator('..').hover();
  await deleteOther.click();
  await deletion.getByText(/将永久删除“待另存草稿 副本”.*当前定义，无法撤销。运行历史会保留。其他工作流中对它的引用可能失效。/).waitFor();
  await deletion.getByText('取消').click();
  await deletion.waitFor({ state: 'detached' });
  assert.equal(await deleteOther.evaluate((el) => el === document.activeElement), true);
  const expectedOrder = (await sidebarNames.allTextContents()).filter((name) => name !== '待另存草稿 副本');
  assert.equal(expectedOrder.length, 2);
  assert.equal(expectedOrder[1], '主流程');
  await deleteOther.locator('..').hover();
  await deleteOther.click();
  await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/v1/projects/' + projectId && response.ok()),
    deletion.getByText('确认删除').click(),
  ]);
  await deleteOther.waitFor({ state: 'detached' });
  assert.deepEqual(await sidebarNames.allTextContents(), expectedOrder);
  assert.equal(page.url(), currentUrl);
  assert.equal(await mainTab.getAttribute('aria-selected'), 'true');
  for (let count = 2; count > 0; count--) {
    await requestDeletion();
    await deletion.getByText('确认删除').click();
    await deletion.waitFor({ state: 'detached' });
    assert.equal(await tabNames.count(), count - 1);
  }
  await assert.rejects(readFile(join(proj, '.weave', 'workflows', 'main.json')), { code: 'ENOENT' });
  await page.getByRole('heading', { name: '这个工程还没有工作流' }).waitFor();
  await page.locator('.studio-state').getByRole('button', { name: '新建工作流' }).click();
  await newWorkflow.waitFor();
  await page.keyboard.press('Escape');

  // 提问节点的交互 ID 含冒号，经两个 HTTP 路由保存和提交后仍关联同一次调用。
  const questionFlow = service.projects.createWorkflow(projectId, {
    id: 'question-flow',
    value: {
      name: '提问节点验收',
      graph: {
        nodes: [
          { id: 'in', type: 'start', config: { outputs: [] } },
          { id: 'q', type: 'question', config: { title: '需要你的回答', question: '请输入回答' } },
          { id: 'out', type: 'end', config: { inputs: [{ id: 'p-result', label: '回答正文' }] } },
        ],
        edges: [
          { id: 'ask', kind: 'control', from: 'in', to: 'q' },
          { id: 'deliver', kind: 'data', from: ['q', 'answer'], to: ['out', 'p-result'] },
        ],
      },
    },
  });
  const { runId: questionRun } = await service.startProject(projectId, { workflowId: questionFlow.id });
  await service.idle();
  assert.equal(service.snapshot(questionRun).status, 'waiting');
  await page.goto(url + '#project/' + projectId + '/run/' + questionRun);
  await page.reload();
  await page.locator('.studio-tab-pane:visible').waitFor();
  const runOutput = page.locator('.studio-tab-pane:visible .react-flow__node[data-id="out"]');
  await runOutput.getByText('回答正文', { exact: true }).waitFor();
  assert.equal(await runOutput.getByText('p-result', { exact: true }).count(), 0);
  await bottomTab('待处理').click();
  const questionRow = page.locator('.studio-bottom-body .studio-run-row').filter({ hasText: '需要你的回答' });
  await questionRow.click();
  const questionDialog = page.getByRole('dialog', { name: '需要你的回答', exact: true });
  const input = questionDialog.getByRole('textbox');
  const responseFor = (method, action) => page.waitForResponse((response) =>
    response.request().method() === method &&
    new RegExp('/interactions/question%3A[^/]+/' + action + '$', 'i').test(response.url()),
  );
  const draftResponse = responseFor('PUT', 'draft');
  await input.fill('1');
  const saved = await draftResponse;
  assert.equal(saved.status(), 200, await saved.text());
  assert.equal(service.snapshot(questionRun).status, 'waiting');
  await page.keyboard.press('Escape');
  await questionDialog.waitFor({ state: 'detached' });
  await questionRow.click();
  assert.equal(await input.inputValue(), '1');
  const answerResponse = responseFor('POST', 'answer');
  await questionDialog.getByRole('button', { name: '提交回答' }).click();
  const answered = await answerResponse;
  assert.equal(answered.status(), 200, await answered.text());
  await questionDialog.waitFor({ state: 'detached' });
  await service.idle();
  assert.equal(service.snapshot(questionRun).output['p-result'], '1');

  assert.deepEqual(errors, []);
  console.log('工作台、基础节点、运行与多标签浏览器验收通过');
} finally {
  try {
    await browser?.close();
  } finally {
    const httpClosed = server?.listening
      ? new Promise((done) => server.close(done))
      : undefined;
    try {
      await service?.close();
    } finally {
      await httpClosed;
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
