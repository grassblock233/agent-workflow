/**
 * 布局回归浏览器验收：用真实构建产物核对几类容易在窄屏或浮层下回归的对齐与可用性约束。
 * 覆盖创建模板计数行、工作流页签与操作按钮高度、底部页签宽度、删除弹窗宽度、
 * 资源卡片页脚对齐、模型配置内存卡片与窄屏设置页、Agent 编辑器窄屏画布、触屏行内操作。
 */
import { repositoryFixture } from '../fixtures/git';
import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { model } from '../fixtures/model';

const root = mkdtempSync(join(tmpdir(), 'Weave 布局回归 '));
const dir = join(root, '布局工程');
mkdirSync(dir);
repositoryFixture(dir);
const service = new Service({
  templates: resolve('templates'),
  filename: join(root, 'db'),
  stateDir: join(root, 'state'),
  defaults: {
    provider: { name: 'DeepSeek', baseURL: 'https://api.deepseek.com', protocol: 'chat' },
    model: {
      name: 'DeepSeek Flash',
      providerId: 'default',
      id: 'deepseek-flash',
      window: model.window,
      maxOutput: model.maxOutput,
    },
  },
});
const app = createHttp(service);
app.use(express.static(resolve('dist')));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
const url = 'http://127.0.0.1:' + address.port;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const errors: string[] = [];

/** 把元素按垂直位置聚成行，避免弹窗里其它文本干扰测量。 */
const clusters = <T extends { top: number }>(items: T[], tolerance = 12) => {
  const sorted = [...items].sort((a, b) => a.top - b.top);
  const rows: T[][] = [];
  for (const item of sorted) {
    const row = rows.at(-1);
    if (row && Math.abs(row[0]!.top - item.top) <= tolerance) row.push(item);
    else rows.push([item]);
  }
  return rows;
};

try {
  // ---------------------------------------------------------------- 欢迎页与桌面工作台
  {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.setDefaultTimeout(15000);
    await page.goto(url);
    await page.getByRole('heading', { level: 1, name: /织序/ }).waitFor();

    // 新建工程模板卡片：同一行的“工作流/角色”计数行必须贴齐卡片底部。
    await page.getByRole('button', { name: '新建工程', exact: true }).click();
    const create = page.getByRole('dialog', { name: '新建工程', exact: true });
    await create.waitFor();
    await create.getByRole('radio', { name: /软件开发/ }).waitFor();
    const templateCounts = await create.evaluate((dialog) =>
      [...dialog.querySelectorAll('label')]
        .map((label) => {
          const count = [...label.querySelectorAll('span')].find((span) =>
            /^\d+ 个工作流 · \d+ 个角色$/.test(span.textContent?.trim() ?? ''),
          );
          if (!count) return null;
          const card = label.getBoundingClientRect();
          return { top: card.top, bottom: count.getBoundingClientRect().bottom };
        })
        .filter((row): row is { top: number; bottom: number } => !!row),
    );
    const templateRows = clusters(templateCounts);
    assert.ok(templateRows.some((row) => row.length >= 2), '模板卡片应至少有同一行的多张卡片');
    for (const row of templateRows) {
      const bottoms = row.map((item) => item.bottom);
      assert.ok(
        Math.max(...bottoms) - Math.min(...bottoms) <= 2,
        '同一行模板卡片的计数行底部必须对齐：' + JSON.stringify(row),
      );
    }
    await create.getByRole('button', { name: '取消', exact: true }).click();
    await create.waitFor({ state: 'detached' });

    // 创建工程（与其余套件一致，布局从真实页面进入）。
    const project = service.projects.create({ name: '布局回归工程', path: dir, templateId: 'software-development' });
    service.projects.ensureWorkspace(project.id);
    // 第二个工作流让拖动手柄与删除按钮参与触屏可见性验证。
    service.projects.createWorkflow(project.id, {
      id: 'second',
      value: {
        name: '第二流程',
        graph: {
          nodes: [
            { id: 'start', type: 'input', config: { value: 'hello' } },
            { id: 'end', type: 'end', config: { inputs: [{ id: 'text', label: '正文' }] } },
          ],
          edges: [{ id: 'e', kind: 'data', from: ['start', 'value'], to: ['end', 'text'] }],
        },
      },
    });
    writeFileSync(join(dir, '.git/info/exclude'), '/.weave/\n', { flag: 'a' });
    const base = `${url}/#project/${encodeURIComponent(project.id)}`;
    await page.goto(`${base}/workflow/software-development`);
    await page.locator('.studio-shell').waitFor();
    await page.locator('.studio-tab-pane:visible .react-flow__node').first().waitFor();
    await page.waitForTimeout(500);

    // 工作流页签胶囊与同行动作按钮等高；底部页签只包住自身内容，不再拉成整条灰带。
    const tabBox = await page.locator('.studio-tab').first().boundingBox();
    const menuBox = await page.locator('.studio-menu-trigger').boundingBox();
    const bottomTabsBox = await page.locator('.studio-bottom-tabs').boundingBox();
    const bottomHeadBox = await page.locator('.studio-bottom-head').boundingBox();
    assert.ok(tabBox && menuBox, '工作流页签与菜单按钮应可见');
    assert.ok(
      Math.abs(tabBox.height - menuBox.height) <= 1,
      `页签高度应与菜单按钮一致：tab=${tabBox.height} menu=${menuBox.height}`,
    );
    assert.equal(Math.round(tabBox.height), 32);
    assert.ok(bottomTabsBox && bottomHeadBox, '底部页签栏应可见');
    assert.ok(
      bottomTabsBox.width < bottomHeadBox.width - 100,
      `底部页签轨道不应被拉满整行：tabs=${bottomTabsBox.width} head=${bottomHeadBox.width}`,
    );

    // 删除工作流确认弹窗使用共享宽度（不再被 AlertDialog 基类压成 384px）。
    await page.getByRole('button', { name: '菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '删除当前工作流', exact: true }).click();
    const deletion = page.getByRole('alertdialog', { name: '是否删除工作流', exact: true });
    await deletion.waitFor();
    await page.waitForTimeout(250);
    const deletionBox = await deletion.boundingBox();
    assert.ok(deletionBox, '删除弹窗应有几何尺寸');
    assert.ok(deletionBox.width >= 440 && deletionBox.width <= 480, '删除弹窗宽度应约为 460px：' + deletionBox.width);
    await deletion.getByRole('button', { name: '取消', exact: true }).click();
    await deletion.waitFor({ state: 'detached' });

    // 资源库工具卡片：同一行页脚必须贴底对齐，不能有的贴内容、有的贴底。
    await page.goto(`${base}/tools`);
    await page.getByRole('button', { name: '查看详情 read_file', exact: true }).waitFor();
    const toolFooters = await page.evaluate(() =>
      [...document.querySelectorAll('.cap-tool')]
        .map((card) => {
          const footer = card.querySelector('[data-slot="card-footer"]');
          if (!footer) return null;
          return {
            top: card.getBoundingClientRect().top,
            footer: footer.querySelector('button')?.getBoundingClientRect().top ?? footer.getBoundingClientRect().top,
          };
        })
        .filter((row): row is { top: number; footer: number } => !!row),
    );
    const toolRows = clusters(toolFooters);
    for (const row of toolRows) {
      const tops = row.map((item) => item.footer);
      assert.ok(
        Math.max(...tops) - Math.min(...tops) <= 2,
        '同一行工具卡片的页脚操作必须水平对齐：' + JSON.stringify(row),
      );
    }

    // 模型提供商编辑表单与卡片头部使用同一内边距。
    await page.getByRole('button', { name: '工程菜单', exact: true }).click();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    await settings.waitFor();
    await settings.getByRole('tab', { name: '模型配置', exact: true }).click();
    const provider = settings.locator('.model-provider').filter({ hasText: 'DeepSeek' }).first();
    await provider.waitFor();
    await provider.getByRole('button', { name: '编辑', exact: true }).click();
    await provider.locator('.model-editor').waitFor();
    const padding = await provider.evaluate((card) => {
      const editor = card.querySelector('.model-editor')!;
      const label = editor.querySelector('label') ?? editor.querySelector('h4');
      const cardRect = card.getBoundingClientRect();
      const rect = label?.getBoundingClientRect();
      return rect ? rect.left - cardRect.left : -1;
    });
    assert.ok(padding >= 10, '提供商编辑表单应与卡片头部保持内边距：' + padding);
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
    await settings.waitFor({ state: 'detached' });

    const projectBase = base;
    await context.close();

    // ------------------------------------------------------------ 窄屏设置与 Agent 编辑器
    const narrow = await browser.newContext({ locale: 'zh-CN', viewport: { width: 390, height: 844 } });
    const narrowPage = await narrow.newPage();
    narrowPage.on('pageerror', (error) => errors.push(error.message));
    narrowPage.setDefaultTimeout(15000);
    await narrowPage.goto(`${projectBase}/agents`);
    await narrowPage.getByRole('heading', { name: 'Agent 节点库', exact: true }).waitFor();
    await narrowPage.getByRole('button', { name: '打开导航', exact: true }).click();
    await narrowPage.getByRole('dialog', { name: '工作区导航', exact: true }).waitFor();
    await narrowPage.getByRole('button', { name: '工程菜单', exact: true }).click();
    await narrowPage.getByRole('menuitem', { name: '设置', exact: true }).click();
    const narrowSettings = narrowPage.getByRole('dialog', { name: '设置', exact: true });
    await narrowSettings.waitFor();

    // 410 宽度以下设置分类改为顶部横向页签，模型卡片头部的按钮换行，不与标题/徽标重叠。
    await narrowSettings.getByRole('tab', { name: '模型配置', exact: true }).click();
    const narrowProvider = narrowSettings.locator('.model-provider').filter({ hasText: 'DeepSeek' }).first();
    await narrowProvider.waitFor();
    const layout = await narrowPage.evaluate(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1)!;
      const tablist = dialog.querySelector('[aria-label="设置分类"]')!;
      const card = dialog.querySelector('.model-provider')!;
      const name = card.querySelector('.model-provider-name')!;
      const badge = card.querySelector('.model-status')!;
      const actions = card.querySelector('.model-actions')!;
      const nameBox = name.getBoundingClientRect();
      const badgeBox = badge.getBoundingClientRect();
      const actionsBox = actions.getBoundingClientRect();
      const cardBox = card.getBoundingClientRect();
      return {
        direction: getComputedStyle(tablist).flexDirection,
        name: { left: nameBox.left, right: nameBox.right, top: nameBox.top, bottom: nameBox.bottom },
        badge: { left: badgeBox.left, right: badgeBox.right, top: badgeBox.top, bottom: badgeBox.bottom },
        actions: {
          left: actionsBox.left,
          right: actionsBox.right,
          top: actionsBox.top,
          bottom: actionsBox.bottom,
        },
        card: { left: cardBox.left, right: cardBox.right, top: cardBox.top, bottom: cardBox.bottom },
        scrollX: [...dialog.querySelectorAll('*')].some((element) => {
          const style = getComputedStyle(element);
          return (
            (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
            element.scrollWidth > element.clientWidth + 1
          );
        }),
      };
    });
    const overlaps = (first: typeof layout.name, second: typeof layout.name) =>
      Math.min(first.right, second.right) - Math.max(first.left, second.left) > 1 &&
      Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top) > 1;
    assert.equal(layout.direction, 'row', '窄屏设置分类应横向排列：' + JSON.stringify(layout));
    assert.equal(
      overlaps(layout.actions, layout.name) || overlaps(layout.actions, layout.badge),
      false,
      '窄屏模型卡片的操作按钮不得与标题/徽标重叠：' + JSON.stringify(layout),
    );
    assert.ok(layout.actions.right <= layout.card.right + 1, '模型卡片操作按钮不得溢出卡片：' + JSON.stringify(layout));
    assert.equal(layout.scrollX, false, '窄屏设置弹窗不得出现横向滚动：' + JSON.stringify(layout));

    // 工程设置页在 390 宽度下也不得产生内部横向滚动。
    await narrowSettings.getByRole('tab', { name: '工程设置', exact: true }).click();
    await narrowSettings.getByRole('heading', { name: '名称与位置', exact: true }).waitFor();
    const projectScrollX = await narrowPage.evaluate(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1)!;
      return [...dialog.querySelectorAll('*')].some((element) => {
        const style = getComputedStyle(element);
        return (
          (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
          element.scrollWidth > element.clientWidth + 1
        );
      });
    });
    assert.equal(projectScrollX, false, '窄屏工程设置不应横向滚动');
    await narrowSettings.getByRole('button', { name: '关闭设置', exact: true }).click();
    await narrowSettings.waitFor({ state: 'detached' });

    // Agent 编辑器在 390 宽度下画布必须有实际宽度，节点留在可视范围内。
    await narrowPage
      .locator('.lib-agent-card')
      .filter({ has: narrowPage.getByRole('button', { name: '编辑', exact: true }) })
      .first()
      .getByRole('button', { name: '编辑', exact: true })
      .click();
    await narrowPage.locator('.agent-editor').waitFor();
    await narrowPage.locator('.agent-editor .react-flow__node').first().waitFor();
    await narrowPage.waitForTimeout(500);
    const editorCanvas = await narrowPage.evaluate(() => {
      const flow = document.querySelector('.agent-editor .react-flow')!.getBoundingClientRect();
      const nodes = [...document.querySelectorAll('.agent-editor .react-flow__node')].map((node) =>
        node.getBoundingClientRect(),
      );
      return {
        width: flow.width,
        visible: nodes.some((rect) => rect.right > 0 && rect.left < innerWidth && rect.width > 0),
      };
    });
    assert.ok(editorCanvas.width >= 340, '390 宽度下 Agent 编辑器画布应完整占宽：' + JSON.stringify(editorCanvas));
    assert.equal(editorCanvas.visible, true, '390 宽度下 Agent 编辑器节点应可见：' + JSON.stringify(editorCanvas));
    await narrow.close();

    // ------------------------------------------------------------ 触屏与窄屏外壳
    const touch = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const touchPage = await touch.newPage();
    touchPage.on('pageerror', (error) => errors.push(error.message));
    touchPage.setDefaultTimeout(15000);
    // 尚未初始化 Git 时，窄屏动作栏仍应保持两行：Git 待处理收进菜单，不挤占动作组。
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    await touchPage.goto(`${projectBase}/workflow/software-development`);
    await touchPage.locator('.studio-shell').waitFor();
    await touchPage.locator('.studio-tab-pane:visible .react-flow__node').first().waitFor();
    await touchPage.waitForTimeout(500);
    const media = await touchPage.evaluate(() => ({
      coarse: matchMedia('(pointer: coarse)').matches,
      hoverNone: matchMedia('(hover: none)').matches,
    }));
    assert.deepEqual(media, { coarse: true, hoverNone: true });

    // 窄屏动作栏：全览按钮与动作组在空间足够时同一行，贴左排列。
    const actionRow = await touchPage.evaluate(() => {
      const overview = [...document.querySelectorAll('.studio-actionbar button')].find(
        (button) => button.textContent?.trim() === '工作流全览',
      )!;
      const actions = document.querySelector('.studio-actions')!;
      return {
        overview: overview.getBoundingClientRect(),
        actions: actions.getBoundingClientRect(),
      };
    });
    assert.ok(
      Math.abs(actionRow.overview.top - actionRow.actions.top) <= 6,
      '390 宽度下全览与动作按钮应在同一行：' + JSON.stringify(actionRow),
    );
    assert.ok(actionRow.actions.right <= 350, '窄屏动作组应跟随全览按钮贴左，不靠右悬空：' + JSON.stringify(actionRow));
    await touchPage.getByRole('button', { name: '菜单', exact: true }).click();
    await touchPage.getByRole('menuitem', { name: 'Git 待处理', exact: true }).waitFor();
    await touchPage.keyboard.press('Escape');
    await touchPage.waitForTimeout(250);

    // 触屏设备直接显示工作流行的排序/删除按钮，抽屉里不渲染无效的“收起侧栏”按钮。
    await touchPage.getByRole('button', { name: '打开导航', exact: true }).click();
    const drawer = touchPage.getByRole('dialog', { name: '工作区导航', exact: true });
    await drawer.waitFor();
    await touchPage.waitForTimeout(300);
    const touchStyles = await touchPage.evaluate(() => {
      const remove = document.querySelector('.studio-workflow-delete');
      const grip = document.querySelector('.studio-workflow-grip');
      const tab = document.querySelector('.studio-tab-main');
      return {
        deleteButton: remove
          ? { opacity: getComputedStyle(remove).opacity, pointerEvents: getComputedStyle(remove).pointerEvents }
          : null,
        gripButton: grip
          ? { opacity: getComputedStyle(grip).opacity, pointerEvents: getComputedStyle(grip).pointerEvents }
          : null,
        collapse: document.querySelectorAll('.studio-collapse').length,
        touchAction: tab ? getComputedStyle(tab).touchAction : null,
      };
    });
    assert.ok(touchStyles.deleteButton, '触屏抽屉应包含删除工作流按钮');
    assert.equal(touchStyles.deleteButton.opacity, '1', '触屏设备删除按钮应直接显示：' + JSON.stringify(touchStyles));
    assert.notEqual(touchStyles.deleteButton.pointerEvents, 'none', '触屏设备删除按钮应可点击：' + JSON.stringify(touchStyles));
    assert.ok(touchStyles.gripButton, '多个工作流时应包含排序手柄');
    assert.equal(touchStyles.gripButton.opacity, '1', '触屏设备排序手柄应直接显示：' + JSON.stringify(touchStyles));
    assert.equal(touchStyles.collapse, 0, '抽屉中不应渲染收起侧栏按钮');
    assert.equal(touchStyles.touchAction, 'pan-y', '工作流页签应保留纵向滚动并允许横向拖拽');
    await touch.close();
  }

  assert.deepEqual(errors, []);
  console.log('布局回归浏览器验收通过');
} catch (error) {
  console.error(errors, error);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => undefined);
  if (server.listening) await new Promise<void>((done) => server.close(() => done()));
  await service.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
