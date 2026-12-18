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
const moved = join(tmp, 'proj-moved');
const second = join(tmp, 'proj-b');
await mkdir(src, { recursive: true });
await mkdir(moved, { recursive: true });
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

  await page.goto(url);
  await page.locator('.welcome').waitFor();
  await createProject('资源验收工程', 'proj-src', 'requirement-analysis');
  await page.waitForURL(/#project\/[^/]+\/workflow\/requirement-analysis/);

  // 模型库：缺凭据时测试直接报告且不发送请求。
  await nav('模型库').click();
  await page.getByRole('heading', { name: '模型库' }).waitFor();
  const provider = page.locator('.lib-row').filter({ hasText: 'DeepSeek' }).first();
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

  await nav('工具库').click();
  await page.getByRole('heading', { name: '工具库', exact: true }).waitFor();
  await page.getByRole('heading', { name: '基础提示词', exact: true }).waitFor();
  await page.getByRole('searchbox', { name: '搜索工具' }).fill('memory_');
  await page.getByRole('button', { name: 'memory_read', exact: true }).click();
  await page.getByRole('heading', { name: 'memory_read', exact: true }).waitFor();
  await page.getByText('画布连线授予只读或读写权限。', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'memory_write', exact: true }).click();
  await page.getByRole('heading', { name: 'memory_write', exact: true }).waitFor();

  await page.getByRole('searchbox', { name: '搜索工具' }).fill('xyznotfound');
  await page.getByRole('status').getByText('没有匹配的工具').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'memory_write', exact: true }).count(), 0);
  await page.getByRole('button', { name: '清除搜索' }).click();
  await page.getByRole('heading', { name: 'memory_write', exact: true }).waitFor();
  await page.getByRole('searchbox', { name: '搜索工具' }).fill('memory_read');
  await page.getByRole('heading', { name: 'memory_read', exact: true }).waitFor();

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

  await button('返回欢迎页').click();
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

  // 模块库：展示内置模块。
  await nav('模块库').click();
  await page.getByRole('heading', { name: '模块库' }).waitFor();
  await page.locator('.lib-agent-card').first().waitFor();
  const modules = await page.locator('.lib-page').innerText();
  assert.match(modules, /内置/);
  assert.match(modules, /任务计划|需求讨论与独立审查|执行、汇总与独立验收/);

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
  await page.locator('.lib-agent-card').filter({ hasText: '弹窗验收模块' }).waitFor();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openModule.click();
  assert.equal(await moduleDialog.evaluate((dialog) => dialog.getAnimations().length), 0);
  await page.keyboard.press('Escape');
  await moduleDialog.waitFor({ state: 'detached' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // 工程设置：展示缺失依赖、重新检查，迁移目录并核对源/目标与保留副本。
  await nav('工程设置').click();
  await page.getByRole('heading', { name: '工程设置' }).waitFor();
  const settingsText = await page.locator('.lib-page').innerText();
  assert.match(settingsText, /缺失|依赖/);
  assert.match(settingsText, /凭据/);
  await page.getByRole('button', { name: /重新检查/ }).click();
  await page.getByText(/重新检查完成/).waitFor();
  await page.getByRole('button', { name: '选择新目录', exact: true }).click();
  const moveDialog = page.getByRole('dialog', { name: '选择新的工程目录' });
  await moveDialog.waitFor();
  await moveDialog.getByRole('button', { name: 'proj-moved', exact: true }).click();
  await moveDialog.getByRole('button', { name: '预检此目录', exact: true }).click();
  await moveDialog.waitFor({ state: 'detached' });
  const preview = page.locator('.lib-move');
  await preview.waitFor();
  const previewText = await preview.innerText();
  assert.match(previewText, /原位置/);
  assert.match(previewText, /需要重新授权/);
  await preview.getByRole('button', { name: '确认迁移到新目录', exact: true }).click();
  await page.getByText(/工程已迁移到/).waitFor();
  await access(join(moved, '.weave', 'project.json'));
  await access(join(second, '.weave.bak', 'project.json'));
  await assert.rejects(access(join(second, '.weave', 'project.json')));
  assert.match(await page.locator('.lib-page').innerText(), /proj-moved/);

  assert.deepEqual(errors, []);
  console.log('模型库、Agent 节点库、工具库、模块库、工程设置与目录迁移浏览器验收通过');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  await once(child, 'exit').catch(() => {});
  await rm(tmp, { recursive: true, force: true });
}
