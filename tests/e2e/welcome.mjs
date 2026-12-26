import { chromium } from 'playwright';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const tmp = await mkdtemp(join(tmpdir(), 'Weave 欢迎页 '));
const projA = join(tmp, 'proj-a');
const projB = join(tmp, 'proj-b');
await mkdir(projA, { recursive: true });
await mkdir(projB, { recursive: true });
await writeFile(join(projA, 'notes.txt'), '业务文件保持不变\n');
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
  const welcomeHeading = () => page.getByRole('heading', { level: 1, name: /织序/ });
  const recentList = () => page.getByRole('list', { name: '最近工程' });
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

  await page.goto(url);
  await welcomeHeading().waitFor();
  await page.getByText('还没有最近工程').waitFor();
  assert.match(await welcomeHeading().innerText(), /织序/);
  await button('新建工程').waitFor();
  await button('打开已有工程').waitFor();

  // 空白工程：选择目录、填写名称、默认模板，创建后进入首个工作流。
  await button('新建工程').click();
  const create = page.getByRole('dialog', { name: '新建工程', exact: true });
  await create.waitFor();
  const blankTemplate = create.getByRole('radio', { name: /空白工程/ });
  await blankTemplate.waitFor();
  assert.equal(await blankTemplate.getAttribute('aria-checked'), 'true');
  assert.ok((await create.boundingBox()).width > 900);
  const positions = () => create.getByRole('radio').evaluateAll((items) => items.map((item) => {
    const card = item.closest('label') ?? item;
    const { x, y, width, height } = card.getBoundingClientRect();
    return [x, y, width, height];
  }));
  await create.evaluate((dialog) => Promise.all(dialog.getAnimations().map((a) => a.finished)));
  const initial = await positions();
  for (const radio of await create.getByRole('radio').all()) {
    await radio.click();
    assert.equal(await radio.getAttribute('aria-checked'), 'true');
    assert.deepEqual(await positions(), initial);
  }
  await create.locator('#proj-create-name').fill('浏览器验收工程');
  await chooseDirectory(create, '选择此目录', 'proj-a');
  await blankTemplate.click();
  await create.getByText('空白工程', { exact: true }).first().waitFor();
  await create.getByRole('button', { name: '创建工程', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  await page.locator('.studio-tabs-empty').waitFor();
  await page.locator('.studio-workflow-link').filter({ hasText: '主流程' }).click();
  await page.waitForURL(/#project\/[^/]+\/workflow\/main/);
  await page.locator('.studio-shell').waitFor();
  await page.locator('.studio-tab').filter({ hasText: '主流程' }).waitFor();
  const projectId = page.url().match(/#project\/([^/]+)\//)[1];
  assert.equal(await readFile(join(projA, 'notes.txt'), 'utf8'), '业务文件保持不变\n');
  const manifest = JSON.parse(await readFile(join(projA, '.weave', 'project.json'), 'utf8'));
  assert.equal(manifest.id, projectId);
  assert.equal(manifest.name, '浏览器验收工程');
  assert.equal(manifest.template.id, 'blank');
  const workflowFile = JSON.parse(
    await readFile(join(projA, '.weave', 'workflows', 'main.json'), 'utf8'),
  );
  assert.equal(workflowFile.format, 'weave.resource/3');
  assert.equal(workflowFile.kind, 'workflow');
  assert.equal(workflowFile.id, 'main');
  assert.equal(workflowFile.version, 1);
  assert.equal('versions' in workflowFile, false);
  assert.match((await readdir(join(projA, '.weave'))).join(','), /project\.json/);

  // 重命名并保存，检查工程文件与标签同步。
  await button('菜单').click();
  await page.getByRole('menuitem', { name: '重命名当前工作流' }).click();
  const rename = page.getByRole('dialog', { name: '重命名工作流', exact: true });
  await rename.getByRole('textbox').fill('主流程（已编辑）');
  await rename.getByRole('button', { name: '确认重命名' }).click();
  await page.locator('.studio-tab').filter({ hasText: '主流程（已编辑）' }).waitFor();
  await page.locator('.studio-actions').getByRole('button', { name: /^保存\*?$/ }).click();
  await page.getByText(/^画布已保存$/).waitFor();
  assert.equal(await page.locator('.studio-tab').filter({ hasText: /\bv\d+\b/ }).count(), 0);
  const saved = JSON.parse(await readFile(join(projA, '.weave', 'workflows', 'main.json'), 'utf8'));
  assert.equal(saved.format, 'weave.resource/3');
  assert.equal('versions' in saved, false);
  assert.equal(saved.version, 2);
  assert.equal(saved.name, '主流程（已编辑）');
  assert.equal(saved.value.name, '主流程（已编辑）');

  await button('新建工作流').click();
  const flow = page.getByRole('dialog', { name: '新建工作流', exact: true });
  await flow.locator('#proj-new-workflow-name').fill('第二流程');
  await flow.getByRole('button', { name: '创建工作流', exact: true }).click();
  const tabs = page.locator('.studio-tab-main');
  await tabs.nth(1).waitFor();
  await tabs.first().dragTo(tabs.last());
  await tabs.last().click();
  const order = ['第二流程', '主流程（已编辑）'];
  assert.deepEqual(await page.locator('.studio-tab-name').allTextContents(), order);

  // 关闭工程回到欢迎页，最近列表应出现该工程及模板来源。
  await button('工程菜单').click();
  await page.getByRole('menuitem', { name: '关闭工程', exact: true }).click();
  await welcomeHeading().waitFor();
  await recentList().getByRole('listitem').filter({ hasText: '浏览器验收工程' }).waitFor();
  assert.match(await recentList().innerText(), /模板 · 空白工程/);
  await page.reload();
  await recentList().getByRole('listitem').filter({ hasText: '浏览器验收工程' }).waitFor();

  // 从最近列表重新打开，恢复已保存的工作流名称。
  await button('打开工程：浏览器验收工程').click();
  await page.waitForURL(new RegExp('#project/' + projectId + '$'));
  await page.locator('.studio-tab').filter({ hasText: '主流程（已编辑）' }).waitFor();
  assert.deepEqual(await page.locator('.studio-tab-name').allTextContents(), order);
  await page.getByRole('tab', { name: '主流程（已编辑）', selected: true }).waitFor();
  await page.locator('.studio-tab-close').first().click();
  await button('工程菜单').click();
  await page.getByRole('menuitem', { name: '关闭工程', exact: true }).click();
  await welcomeHeading().waitFor();

  // 使用需求分析模板在另一个目录创建工程：模板角色、工作流复制到工程目录。
  await button('新建工程').click();
  const second = page.getByRole('dialog', { name: '新建工程', exact: true });
  await second.waitFor();
  await second.locator('#proj-create-name').fill('模板验收工程');
  await chooseDirectory(second, '选择此目录', 'proj-b');
  await second.getByRole('radio', { name: /需求分析/ }).click();
  await second.getByText('需求主持人').waitFor();
  await second.getByRole('button', { name: '创建工程', exact: true }).click();
  await second.waitFor({ state: 'detached' });
  await page.locator('.studio-tabs-empty').waitFor();
  await page.locator('.studio-workflow-link').filter({ hasText: '需求分析' }).click();
  await page.locator('.studio-tab').filter({ hasText: '需求分析' }).waitFor();
  const agents = await readdir(join(projB, '.weave', 'agents'));
  assert.ok(agents.includes('analyst.json'));
  assert.ok(agents.includes('designer.json'));
  assert.ok(agents.includes('requirements-reviewer.json'));
  const copied = JSON.parse(
    await readFile(join(projB, '.weave', 'workflows', 'requirement-analysis.json'), 'utf8'),
  );
  assert.equal(copied.format, 'weave.resource/3');
  assert.equal('versions' in copied, false);
  assert.equal(copied.value.name, '需求分析');
  const original = JSON.parse(
    await readFile(join(projA, '.weave', 'workflows', 'main.json'), 'utf8'),
  );
  assert.equal(original.value.name, '主流程（已编辑）');

  await button('工程菜单').click();
  await page.getByRole('menuitem', { name: '关闭工程', exact: true }).click();
  await welcomeHeading().waitFor();
  const recentRows = recentList().getByRole('listitem');
  await recentRows.nth(1).waitFor();
  assert.equal(await recentRows.count(), 2);

  // 移除最近记录不删除工程目录。
  await page.getByRole('button', { name: '移除最近记录：模板验收工程', exact: true }).click();
  await page.getByText('已从最近记录移除“模板验收工程”').waitFor();
  assert.equal(await recentRows.count(), 1);
  assert.equal((await stat(join(projB, '.weave', 'project.json'))).isFile(), true);

  // 打开已有工程目录：选择 proj-a，恢复工程并进入工作流。
  await button('打开已有工程').click();
  const opener = page.getByRole('dialog', { name: '打开已有工程', exact: true });
  await opener.waitFor();
  await opener.getByRole('button', { name: 'proj-a', exact: true }).click();
  await opener.getByRole('button', { name: '打开此工程', exact: true }).click();
  await opener.waitFor({ state: 'detached' });
  await page.waitForURL(new RegExp('#project/' + projectId + '$'));
  await page.locator('.studio-tab').filter({ hasText: '主流程（已编辑）' }).waitFor();
  await page.locator('.studio-tab-close').click();
  await page.locator('.studio-tabs-empty').waitFor();
  await page.reload();
  await page.locator('.studio-tabs-empty').waitFor();
  assert.equal(await page.locator('.studio-tab').count(), 0);

  assert.deepEqual(errors, []);
  console.log('欢迎页与工程创建浏览器验收通过');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  await once(child, 'exit').catch(() => {});
  await rm(tmp, { recursive: true, force: true });
}
