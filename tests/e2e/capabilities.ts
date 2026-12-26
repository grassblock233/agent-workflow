/**
 * 能力库与能力绑定浏览器验收（W01–W03）。
 *
 * 使用进程内 Service、脚本模型和 tests/fixtures/mcp-counter.mjs，不访问真实网络或密钥；
 * 临时 HOME、数据库与状态目录与现有 e2e 一致。页面读取真实构建产物 dist。
 */
import { repositoryFixture } from '../fixtures/git';
import { chromium } from 'playwright';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import express from 'express';
import { Service } from '@weave/core';
import { createHttp } from '@weave/http';
import { model, scripted, answer, call } from '../fixtures/model';

const root = mkdtempSync(join(tmpdir(), 'Weave 能力验收 '));
const projectDir = join(root, 'proj');
const externalDir = join(root, 'external-import');
const singleFile = join(root, 'single-skill.md');
const counter = join(root, 'mcp-counter.log');
const marker = join(root, 'mcp-marker.log');
const fixturePath = resolve('tests/fixtures/mcp-counter.mjs');

mkdirSync(projectDir, { recursive: true });
repositoryFixture(projectDir);
mkdirSync(join(projectDir, '.agents', 'skills', 'code-review'), { recursive: true });
mkdirSync(join(externalDir, 'references'), { recursive: true });
writeFileSync(
  join(projectDir, '.agents', 'skills', 'code-review', 'SKILL.md'),
  '---\nname: code-review\ndescription: 工程代理同名技能\n---\n\nALTERNATE_SOURCE_BODY\n',
);
writeFileSync(
  join(externalDir, 'SKILL.md'),
  '---\nname: external-import\ndescription: 导入来源技能\n---\n\n导入正文 IMPORTED_BODY\n',
);
writeFileSync(join(externalDir, 'references', 'guide.md'), '导入附属说明 IMPORTED_RESOURCE\n');
writeFileSync(
  singleFile,
  '---\nname: single-skill\ndescription: 单文件导入技能\n---\n\n单文件正文 SINGLE_BODY\n',
);

// 让页面内目录选择器从临时 HOME 打开，与现有 e2e 的临时 HOME 模式一致。
// 先启动浏览器再改 HOME，确保 Playwright 仍能从原用户缓存找到 Chromium。
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.WEAVE_DB = join(root, 'state.db');
process.env.WEAVE_STATE_DIR = join(root, 'state');
process.env.DEEPSEEK_API_KEY = '';

const responses = [
  answer('', call('skill', { name: 'code-review' }, 'load-skill')),
  answer('', call('mcp__mock__load_tools', { tools: ['mcp__mock__echo'] }, 'load-mcp')),
  answer('', call('mcp__mock__echo', { text: 'approved' }, 'call-echo')),
  answer('完成能力验收。'),
  // 系统暂停场景：智能体调用 ask_user 进入等待，随后禁用其必需技能触发暂停。
  answer('', call('ask_user', { questions: [{ type: 'text', question: '暂停期间的待办' }] }, 'pause-probe')),
];
const fixture = scripted(...responses);
const service = new Service({
  templates: resolve('templates'),
  filename: join(root, 'state.db'),
  stateDir: join(root, 'state'),
  worktrees: join(root, 'worktrees'),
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
const app = createHttp(service);
app.use(express.static(resolve('dist')));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
const url = 'http://127.0.0.1:' + address.port;
const context = await browser.newContext({
  locale: 'zh-CN',
  timezoneId: 'UTC',
  viewport: { width: 1440, height: 900 },
});
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
page.setDefaultTimeout(15000);

let snapshotGets = 0;
page.on('request', (request) => {
  if (
    request.method() === 'GET' &&
    /\/api\/v1\/projects\/[^/]+\/runs\/[^/?]+$/.test(request.url())
  )
    snapshotGets++;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const button = (name: string) => page.getByRole('button', { name, exact: true });
/** 等待指定可见按钮进入期望的禁用状态，避免在状态提交前读取 disabled。 */
const waitButton = (name: string, disabled: boolean) =>
  page.waitForFunction(
    ({ name, disabled }) =>
      [...document.querySelectorAll('button')].some(
        (candidate) => candidate.textContent?.trim() === name && candidate.disabled === disabled,
      ),
    { name, disabled },
  );
const nav = (name: string) => page.locator('.studio-nav-item').filter({ hasText: name }).first();
const cardTab = (name: string) =>
  page.locator('.studio-card-tabs').getByRole('tab', { name, exact: true });
const bottomTab = (name: string) =>
  page.locator('.studio-bottom-tabs').getByRole('tab').filter({ hasText: name });
const pendingRow = (text: string | RegExp) =>
  page.locator('.studio-bottom-body .studio-run-row').filter({ hasText: text });
const counterLines = () =>
  existsSync(counter)
    ? readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean)
    : [];
const markerCount = () =>
  existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).length : 0;
const requestToolNames = (request: { tools?: { name?: string }[] }) =>
  (request.tools ?? []).map((tool) => tool.name ?? '').filter(Boolean).sort();
/** 两个连续 ask_user 工具节点：第一组 3 题（文本/单选/多选），第二组 1 题。 */
function askWorkflow(name: string, first: string, second: string) {
  return {
    name,
    graph: {
      nodes: [
        { id: 'in', type: 'start', config: { outputs: [] } },
        {
          id: 'q1',
          type: 'tool',
          config: {
            name: 'ask_user',
            params: {
              questions: {source:'literal',value:[
                { type: 'text', question: first },
                {
                  type: 'single_select',
                  question: '冲突如何处理？',
                  options: [{ label: '覆盖' }, { label: '跳过', recommended: true }],
                },
                {
                  type: 'multi_select',
                  question: '需要哪些通知？',
                  required: false,
                  allow_custom: true,
                  options: [{ label: '邮件' }, { label: '站内信' }],
                },
              ]},
            },
          },
        },
        {
          id: 'q2',
          type: 'tool',
          config: {
            name: 'ask_user',
            params: { questions: {source:'literal',value:[{ type: 'text', question: second }]} },
          },
        },
        { id: 'out', type: 'end', config: { inputs:[{id:'text',label:'正文'}] } },
      ],
      edges: [
        { id:'in-control', kind: 'control', from: 'in', to: 'q1' },
        { id:'q1-control', kind: 'control', from: 'q1', to: 'q2' },
        { id:'q2-control', kind: 'control', from: 'q2', to: 'out' },
        { id:'q2-data', kind: 'data', from: ['q2', 'text'], to: ['out', 'text'] },
      ],
    },
  };
}

const codeReviewFirst =
  '---\nname: code-review\ndescription: 审查代码变更\n---\n\n审查变更并给出结论。\nFIRST_VERSION_MARKER\n';
const codeReviewSecond = codeReviewFirst.replace('FIRST_VERSION_MARKER', 'SECOND_VERSION_MARKER');
const codeReviewExternal = codeReviewSecond.replace(
  'SECOND_VERSION_MARKER',
  'SECOND_VERSION_MARKER\nEXTERNAL_CONFLICT_MARKER',
);
const releaseCheckContent =
  '---\nname: release-check\ndescription: 发布前核对清单\nuser-invocable: true\ndisable-model-invocation: true\n---\n\n逐项核对发布清单。\nRELEASE_CHECK_BODY\n';

const openSkillDraft = async () => {
  await button('新建').click();
  const draft = page.locator('section[aria-label="技能编辑"]');
  await draft.waitFor();
  return draft;
};

try {
  // -------------------------------------------------------------------------
  // W01：创建工程，Skills 页签创建/查看/编辑、摘要冲突、导入、同名来源
  // -------------------------------------------------------------------------
  await page.goto(url);
  await page.getByRole('heading', { level: 1, name: /织序/ }).waitFor();
  await button('新建工程').click();
  const create = page.getByRole('dialog', { name: '新建工程', exact: true });
  await create.waitFor();
  await create.locator('#proj-create-name').fill('能力验收工程');
  await create.getByRole('button', { name: '选择目录', exact: true }).click();
  const projectChooser = page.getByRole('dialog', { name: '选择工程目录', exact: true });
  await projectChooser.waitFor();
  await projectChooser.getByRole('button', { name: 'proj', exact: true }).click();
  await projectChooser.getByRole('button', { name: '选择此目录', exact: true }).click();
  await projectChooser.waitFor({ state: 'detached' });
  await create.getByRole('radio', { name: /空白工程/ }).click();
  await create.getByRole('button', { name: '创建工程', exact: true }).click();
  await create.waitFor({ state: 'detached' });
  await page.locator('.studio-tabs-empty').waitFor();
  await page.locator('.studio-workflow-link').filter({ hasText: '主流程' }).click();
  await page.waitForURL(/#project\/[^/]+\/workflow\/main/);
  const projectId = decodeURIComponent(/#project\/([^/]+)/.exec(page.url())![1]!);
  await page.locator('.studio-shell').waitFor();

  await nav('能力库').click();
  await page.getByRole('heading', { name: '能力库', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Skills', exact: true }).click();
  const skillList = page.locator('.lib-skill-list');
  const skillDetail = page.locator('.lib-skill-detail');
  const draftSection = page.locator('section[aria-label="技能编辑"]');
  await skillList.locator('.lib-skill-row').filter({ hasText: 'code-review' }).waitFor();

  // 创建受管技能。
  let draft = await openSkillDraft();
  await draft.getByLabel('名称').fill('code-review');
  await draft.getByLabel('SKILL.md').fill(codeReviewFirst);
  await draft.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('技能已创建。').waitFor();
  await skillDetail.locator('h2').filter({ hasText: 'code-review' }).waitFor();
  assert.match(await skillDetail.innerText(), /同名来源/);
  await skillList.getByText(/同名来源 1/).first().waitFor({ timeout: 10000 });
  assert.match(await skillList.innerText(), /同名来源 1/);

  // 同名来源可切换查看。
  const alternative = skillDetail.getByRole('button', {
    name: 'project-agents/code-review',
    exact: true,
  });
  await alternative.waitFor();
  await alternative.click();
  await skillDetail.locator('.lib-code').filter({ hasText: 'project-agents' }).waitFor();
  await skillDetail.locator('pre').filter({ hasText: 'ALTERNATE_SOURCE_BODY' }).waitFor();
  await skillList.locator('.lib-skill-row').filter({ hasText: 'code-review' }).click();
  await skillDetail.locator('.lib-code').filter({ hasText: 'project' }).waitFor();

  // 编辑正文。
  await skillDetail.getByRole('button', { name: '编辑', exact: true }).click();
  await draftSection.waitFor();
  await draftSection.getByLabel('SKILL.md').fill(codeReviewSecond);
  await draftSection.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('技能正文已保存。').waitFor();
  await skillDetail.locator('pre').filter({ hasText: 'SECOND_VERSION_MARKER' }).waitFor();

  // 外部修改触发摘要冲突（409），服务端拒绝覆盖，界面保留草稿。
  await skillDetail.getByRole('button', { name: '编辑', exact: true }).click();
  await draftSection.waitFor();
  const loadedForEdit = await draftSection.getByLabel('SKILL.md').inputValue();
  assert.match(loadedForEdit, /^---\n/);
  assert.match(loadedForEdit, /name: "code-review"/);
  assert.match(loadedForEdit, /SECOND_VERSION_MARKER/);
  await draftSection.getByLabel('SKILL.md').fill(loadedForEdit + '\nDRAFT_CONFLICT_MARKER\n');
  writeFileSync(
    join(projectDir, '.weave', 'skills', 'code-review', 'SKILL.md'),
    codeReviewExternal,
  );
  await sleep(700);
  await draftSection.getByRole('button', { name: '保存', exact: true }).click();
  const conflictAlert = page.getByRole('alert').filter({ hasText: '摘要冲突' });
  await conflictAlert.waitFor();
  assert.match(await conflictAlert.innerText(), /草稿已保留/);
  assert.match(await draftSection.getByLabel('SKILL.md').inputValue(), /DRAFT_CONFLICT_MARKER/);
  await draftSection.getByRole('button', { name: '载入最新正文', exact: true }).click();
  await page.getByText('已载入磁盘上的最新正文；请核对后再保存。').waitFor();
  const reloadedForEdit = await draftSection.getByLabel('SKILL.md').inputValue();
  assert.match(reloadedForEdit, /^---\n/);
  assert.match(reloadedForEdit, /EXTERNAL_CONFLICT_MARKER/);
  assert.doesNotMatch(reloadedForEdit, /DRAFT_CONFLICT_MARKER/);
  await draftSection.getByRole('button', { name: '保存', exact: true }).click();
  await draftSection.waitFor({ state: 'detached' });
  assert.match(await skillDetail.locator('pre').innerText(), /EXTERNAL_CONFLICT_MARKER/);
  // 只允许用户调用的手动技能。
  draft = await openSkillDraft();
  await draft.getByLabel('名称').fill('release-check');
  await draft.getByLabel('SKILL.md').fill(releaseCheckContent);
  await draft.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('技能已创建。').waitFor();
  await skillDetail.locator('h2').filter({ hasText: 'release-check' }).waitFor();
  assert.match(await skillDetail.innerText(), /模型调用：禁止/);
  assert.match(await skillDetail.innerText(), /用户调用：允许/);

  // 导入本机技能目录：先预览来源、名称、摘要、文件和问题，再确认。
  await button('导入').click();
  const importSection = page.locator('section[aria-label="导入技能"]');
  await importSection.waitFor();
  await importSection.getByRole('button', { name: '选择目录', exact: true }).click();
  const skillChooser = page.getByRole('dialog', { name: '选择技能目录', exact: true });
  await skillChooser.waitFor();
  await skillChooser.getByRole('button', { name: 'external-import', exact: true }).click();
  await skillChooser.getByRole('button', { name: '选择此目录', exact: true }).click();
  await skillChooser.waitFor({ state: 'detached' });
  const importPath = importSection.getByLabel('本机技能目录或 .md 文件');
  assert.match(await importPath.inputValue(), /external-import$/);
  await importSection.getByRole('button', { name: '预览导入', exact: true }).click();
  const importPreview = importSection.locator('[aria-label="导入预览"]');
  await importPreview.waitFor();
  const importPreviewText = await importPreview.innerText();
  assert.match(importPreviewText, /目标来源 project/);
  assert.match(importPreviewText, /目标名称 external-import/);
  assert.match(importPreviewText, /摘要/);
  assert.match(importPreviewText, /SKILL\.md/);
  assert.match(importPreviewText, /references\/guide\.md/);
  assert.match(importPreviewText, /问题：没有阻塞导入的问题/);
  await importSection.getByRole('button', { name: '确认导入', exact: true }).click();
  await page.getByText('技能已导入。').waitFor();
  await skillDetail.locator('h2').filter({ hasText: 'external-import' }).waitFor();
  await skillDetail.getByRole('button', { name: 'references/guide.md', exact: true }).click();
  await skillDetail.locator('pre').filter({ hasText: 'IMPORTED_RESOURCE' }).waitFor();

  // 导入单个 .md 文件。
  await button('导入').click();
  await importSection.waitFor();
  await importSection.getByLabel('本机技能目录或 .md 文件').fill(singleFile);
  await importSection.getByRole('button', { name: '预览导入', exact: true }).click();
  await importPreview.waitFor();
  assert.match(await importPreview.innerText(), /目标名称 single-skill/);
  await importSection.getByRole('button', { name: '确认导入', exact: true }).click();
  await page.getByText('技能已导入。').waitFor();
  await skillDetail.locator('h2').filter({ hasText: 'single-skill' }).waitFor();
  assert.match(await skillDetail.locator('pre').innerText(), /SINGLE_BODY/);

  // -------------------------------------------------------------------------
  // W02：MCP 草稿探测、保存默认停用、启用、绑定别名
  // -------------------------------------------------------------------------
  await page.getByRole('tab', { name: 'MCP 服务', exact: true }).click();
  const mcp = page.locator('.lib-mcp-page');
  await mcp.getByRole('heading', { name: '添加 MCP 服务', exact: true }).waitFor();
  const mockRow = mcp.locator('.lib-skill-row').filter({ hasText: '模拟 MCP' });

  await mcp.getByLabel('连接标识').fill('mock');
  await mcp.getByLabel('显示名称').fill('模拟 MCP');
  await mcp.getByLabel('程序').fill('/nonexistent/weave-mcp-probe');
  await mcp.getByLabel(/参数（空格分隔）/).fill(fixturePath);
  await mcp.getByLabel('工作目录（可选）').fill(root);
  await mcp.getByLabel(/环境变量 JSON/).fill(
    JSON.stringify({ MCP_COUNTER: counter, MCP_MARKER: marker }),
  );
  const probePanel = page.locator('section[aria-label="测试连接确认"]');
  await button('测试连接').click();
  await probePanel.waitFor();
  const probeConfirmText = await probePanel.innerText();
  assert.match(probeConfirmText, /程序：\/nonexistent\/weave-mcp-probe/);
  assert.match(probeConfirmText, /参数（分项）/);
  assert.ok(probeConfirmText.includes(fixturePath));
  assert.match(probeConfirmText, /工作目录：/);
  assert.ok(probeConfirmText.includes(root));
  assert.match(probeConfirmText, /环境变量名：MCP_COUNTER、MCP_MARKER/);
  assert.match(probeConfirmText, /确认后将启动本机进程/);
  await probePanel.getByRole('button', { name: '确认并测试', exact: true }).click();
  const probeFailure = page.getByRole('alert').filter({ hasText: '测试连接失败' });
  await probeFailure.waitFor({ timeout: 20000 });
  assert.match(await probeFailure.innerText(), /草稿已保留/);
  assert.equal(await mcp.getByLabel('程序').inputValue(), '/nonexistent/weave-mcp-probe');
  assert.match(await mcp.getByLabel(/环境变量 JSON/).inputValue(), /MCP_COUNTER/);
  await waitButton('保存', true);

  // 修正草稿后测试成功，才允许保存。
  await mcp.getByLabel('程序').fill(process.execPath);
  await button('测试连接').click();
  await probePanel.waitFor();
  assert.ok((await probePanel.innerText()).includes(process.execPath));
  await probePanel.getByRole('button', { name: '确认并测试', exact: true }).click();
  await page.getByText(/测试连接成功：/).waitFor({ timeout: 20000 });
  await mcp.getByText(/请先点击“测试连接”/).waitFor({ state: 'detached' });
  await waitButton('保存', false);
  assert.ok(markerCount() >= 1, '探测应实际启动模拟 MCP 进程');

  // 保存默认停用。
  await button('保存').click();
  await page.getByText(/MCP 服务已保存，默认停用/).waitFor();
  await mcp.getByRole('heading', { name: '编辑服务 mock', exact: true }).waitFor();
  await mockRow.filter({ hasText: '已停用' }).waitFor();
  await mcp.getByText('测试结果：成功').waitFor();
  // MCP 配置详情不再显示配置版本编号。
  assert.doesNotMatch(await mcp.innerText(), /配置版本/);
  assert.equal(service.capabilities.mcpConfig('mock')?.enabled, false);

  // 启用需要确认，并展示已知影响范围。
  await button('启用').click();
  const enablePanel = page.locator('section[aria-label="启用服务确认"]');
  await enablePanel.waitFor();
  const enableText = await enablePanel.innerText();
  assert.match(enableText, /已知影响范围/);
  assert.match(enableText, /工程绑定 无/);
  assert.match(enableText, /已绑定角色 0/);
  assert.match(enableText, /活动连接 0/);
  await enablePanel.getByRole('button', { name: '确认启用', exact: true }).click();
  await page.getByText(/服务已启用/).waitFor({ timeout: 20000 });
  await mockRow.filter({ hasText: '工具 2' }).waitFor({ timeout: 20000 });
  assert.doesNotMatch(await mockRow.innerText(), /已停用/);
  await mockRow.filter({ hasText: /空闲|已连接/ }).waitFor({ timeout: 20000 });
  await mcp.getByText('mcp__mock__echo', { exact: true }).waitFor();
  assert.equal(service.capabilities.mcpConfig('mock')?.enabled, true);

  // 绑定工程别名，但先保持默认禁止授权。
  await mcp.getByLabel('逻辑别名').fill('mock');
  await button('绑定到工程').click();
  await page.getByText('工程已绑定别名 mock。').waitFor();
  await mcp.getByText('当前工程已绑定别名：mock').waitFor();
  await mcp.getByText(/当前工程授权：mock：禁止 · 已绑定角色 0/).first().waitFor();
  await mockRow.filter({ hasText: '工程绑定 1 · 角色 0' }).waitFor();

  // -------------------------------------------------------------------------
  // W03：角色编辑器能力配置、预览、MCP 禁止项与模式置灰
  // -------------------------------------------------------------------------
  const markerBeforePreview = markerCount();
  await nav('Agent 节点库').click();
  await page.getByRole('heading', { name: 'Agent 节点库', exact: true }).waitFor();
  await button('新建 Agent').click();
  const editor = page.getByRole('region', { name: '新建 Agent', exact: true });
  await editor.waitFor();
  await editor.locator('.studio-card-restore').waitFor();
  await editor.locator('.react-flow__node[data-id="role"]').click();
  await editor.locator('#agent-editor-id').fill('cap-mcp-role');
  await editor.locator('#agent-editor-name').fill('能力验收角色');
  await editor.locator('.react-flow__node[data-id="prompt"]').click();
  await editor.locator('#agent-editor-prompt').fill('按需加载技能并调用 MCP 工具完成验收。');
  const capabilitySection = editor.locator(
    'section[aria-labelledby="agent-editor-capabilities"]',
  );
  const choosePart = async (name: string) => {
    await editor.getByRole('tab', {name:'节点',exact:true}).click();
    await editor.locator('.studio-node-item').filter({hasText:name}).first().click();
  };
  await choosePart('code-review');
  const skillRows = capabilitySection.locator('.agent-row');
  assert.match(await skillRows.getByLabel('来源与名称').innerText(), /^project\/code-review/);
  await choosePart('release-check');
  assert.equal(await editor.locator('.react-flow__node').filter({hasText:'技能 ·'}).count(), 2);
  const modeTrigger = skillRows.getByLabel('调用方式');
  assert.equal((await modeTrigger.innerText()).trim(), '仅用户显式选择');
  await modeTrigger.click();
  const autoOption = page.getByRole('option', { name: '自动调用（模型按需加载）', exact: true });
  await autoOption.waitFor();
  assert.equal(await autoOption.getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Escape');
  await autoOption.waitFor({ state: 'hidden' });
  assert.match(await skillRows.innerText(), /禁止模型调用/);
  await skillRows.getByRole('checkbox', { name: /必需/ }).check();

  // 添加 MCP 绑定：显示已选数量、禁止项与工具选择。
  await choosePart('mock');
  const mcpRow = capabilitySection.locator('.agent-row').filter({ hasText: 'MCP 绑定 1' });
  await mcpRow.waitFor();
  // 角色编辑器异步读取工程 MCP 绑定与服务工具目录；等绑定与目录到位后再断言。
  await capabilitySection
    .locator('.agent-row')
    .filter({ hasText: 'MCP 绑定 1' })
    .filter({ hasText: '目录 2 项' })
    .waitFor({ timeout: 15000 });
  assert.match(await mcpRow.innerText(), /已选 0 项 \/ 目录 2 项/);
  assert.match(await mcpRow.innerText(), /禁止项：/);
  assert.match(await mcpRow.innerText(), /echo（未授权）/);
  assert.match(await mcpRow.innerText(), /write_note（未授权）/);
  await mcpRow.getByRole('checkbox', { name: /echo/ }).check();
  assert.match(await mcpRow.innerText(), /已选 1 项 \/ 目录 2 项/);
  await mcpRow.getByRole('checkbox', { name: /必需/ }).check();
  assert.equal((await mcpRow.getByLabel('加载方式').innerText()).trim(), '按需加载');

  // 预览：首轮工具不含未授权工具的加载器；缺失原因明确列出；手动技能可预览选择。
  await editor.getByRole('tab', {name:'预览',exact:true}).click();
  await editor.getByText('完整提示词预览', { exact: true }).click();
  await editor.getByRole('button', { name: '生成预览', exact: true }).click();
  const firstToolsSection = editor.locator('section[aria-label="首轮工具"]');
  await firstToolsSection.waitFor();
  const initialFirstToolsText = await firstToolsSection.innerText();
  assert.match(initialFirstToolsText, /skill/);
  assert.doesNotMatch(initialFirstToolsText, /mcp__mock__load_tools/);
  const missingSection = editor.locator('section[aria-label="缺失与阻塞原因"]');
  const missingText = await missingSection.innerText();
  assert.match(missingText, /启动前需选择必需的手动技能：release-check/);
  assert.match(missingText, /工具未授权：echo/);
  assert.match(missingText, /运行前请补齐必需的能力依赖/);
  assert.match(await editor.locator('section[aria-label="启动正文"]').innerText(), /固定加载 0/);
  const mcpPreview = editor.locator('section[aria-label="MCP 能力"]');
  assert.match(await mcpPreview.innerText(), /模拟 MCP|mock/);
  assert.match(await mcpPreview.innerText(), /授权：禁止/);
  assert.match(await mcpPreview.innerText(), /配置可用/);

  // 勾选手动技能后自动重新预览：启动正文出现，必需手动技能警告消失。
  await editor.getByRole('checkbox', { name: /release-check/ }).check();
  await editor.locator('section[aria-label="启动正文"]').filter({ hasText: '固定加载 1' }).waitFor();
  await editor.getByText(/逐项核对发布清单/).first().waitFor();
  await editor.locator('section[aria-label="启动正文"]').getByText(
    'project/release-check · 摘要',
    { exact: false },
  ).waitFor();
  await editor.locator('section[aria-label="启动正文"] pre').filter({ hasText: 'RELEASE_CHECK_BODY' }).waitFor();
  await missingSection.getByText('缺失与阻塞原因（2）').waitFor();
  assert.doesNotMatch(await missingSection.innerText(), /启动前需选择必需的手动技能/);
  assert.match(await missingSection.innerText(), /工具未授权：echo/);
  assert.match(await missingSection.innerText(), /运行前请补齐必需的能力依赖/);
  assert.equal(markerCount(), markerBeforePreview, '预览不应启动 MCP 进程');

  // 未授权绑定仍可保存为草稿。
  await editor.getByRole('button', { name: '创建角色', exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  const savedRole = service.projects.agent(projectId, 'cap-mcp-role').value;
  assert.deepEqual(
    savedRole.skills?.map((skill) => [skill.source, skill.id, skill.mode, skill.required]),
    [
      ['project', 'code-review', 'auto', false],
      ['project', 'release-check', 'manual', true],
    ],
  );
  assert.deepEqual(
    savedRole.mcp?.map((binding) => [binding.serverId, binding.tools, binding.loading, binding.required]),
    [['mock', ['echo'], 'on-demand', true]],
  );

  // 授权 echo 为“每次询问”，工具行与角色绑定应显示工程授权与角色数。
  await nav('能力库').click();
  await page.getByRole('tab', { name: 'MCP 服务', exact: true }).click();
  await mcp.getByRole('heading', { name: '添加 MCP 服务', exact: true }).waitFor();
  await mockRow.click();
  await mcp.getByRole('heading', { name: '编辑服务 mock', exact: true }).waitFor();
  const grantSelect = mcp.getByLabel('工具授权 mock mcp__mock__echo');
  await grantSelect.waitFor();
  await grantSelect.click();
  await page.getByRole('option', { name: '每次询问', exact: true }).click();
  await page.getByText(/工具授权已保存：mock \/ echo → 每次询问/).waitFor();
  await page.waitForFunction(
    () =>
      document
        .querySelector('button[aria-label="工具授权 mock mcp__mock__echo"]')
        ?.textContent?.includes('每次询问') === true,
  );
  await mcp.getByText('当前工程授权：mock：每次询问 · 已绑定角色 1').waitFor();
  await mcp.getByText('当前工程授权：mock：禁止 · 已绑定角色 0').first().waitFor();
  await mockRow.filter({ hasText: '工程绑定 1 · 角色 1' }).waitFor();

  // 重新打开角色编辑器：授权后不再提示 echo 未授权，预览首轮出现按需加载器。
  await nav('Agent 节点库').click();
  const roleCard = page.locator('.lib-agent-card').filter({ hasText: '能力验收角色' }).first();
  await roleCard.getByRole('button', { name: '编辑', exact: true }).click();
  const editEditor = page.getByRole('region', { name: /编辑 Agent/ });
  await editEditor.waitFor();
  await editEditor.locator('.react-flow__node').filter({hasText:'MCP ·'}).click();
  const editCapabilities = editEditor.locator(
    'section[aria-labelledby="agent-editor-capabilities"]',
  );
  const editMcpRow = editCapabilities.locator('.agent-row').filter({ hasText: 'MCP 绑定 1' });
  await editCapabilities
    .locator('.agent-row')
    .filter({ hasText: 'MCP 绑定 1' })
    .filter({ hasText: '已授权：每次询问' })
    .waitFor({ timeout: 15000 });
  assert.match(await editMcpRow.innerText(), /已授权：每次询问/);
  assert.match(await editMcpRow.innerText(), /禁止项：write_note（未授权）/);
  assert.doesNotMatch(await editMcpRow.innerText(), /echo（未授权）/);
  await editEditor.getByRole('tab', {name:'预览',exact:true}).click();
  await editEditor.getByText('完整提示词预览', { exact: true }).click();
  await editEditor.getByRole('button', { name: '生成预览', exact: true }).click();
  const previewFirstTools = editEditor.locator('section[aria-label="首轮工具"]');
  await previewFirstTools.filter({ hasText: 'mcp__mock__load_tools' }).waitFor();
  assert.doesNotMatch(
    await editEditor.locator('section[aria-label="缺失与阻塞原因"]').innerText(),
    /工具未授权：echo/,
  );
  await editEditor.getByRole('checkbox', { name: /release-check/ }).check();
  await editEditor.locator('section[aria-label="启动正文"]').filter({ hasText: '固定加载 1' }).waitFor();
  await editEditor
    .locator('section[aria-label="启动正文"] pre')
    .filter({ hasText: 'RELEASE_CHECK_BODY' })
    .waitFor();
  await editEditor.locator('section[aria-label="缺失与阻塞原因"]').getByText('缺失与阻塞原因（0）').waitFor();
  const previewToolsText = await previewFirstTools.innerText();
  const previewToolsLine = previewToolsText
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('首轮工具（'))!;
  const previewToolNames = previewToolsLine
    .replace(/^首轮工具（\d+）：/, '')
    .split('、')
    .map((name) => name.trim())
    .sort();
  assert.deepEqual(previewToolNames, ['finish_task', 'mcp__mock__load_tools', 'skill']);
  assert.equal(markerCount(), markerBeforePreview, '授权与预览不应再次启动 MCP 进程');
  await editEditor.getByRole('button', { name: '取消', exact: true }).click();
  await editEditor.waitFor({ state: 'detached' });

  // -------------------------------------------------------------------------
  // 种子工作流并运行：表单显式选择、审批、计数、运行过程
  // -------------------------------------------------------------------------
  service.projects.createWorkflow(projectId, {
    id: 'cap-flow',
    value: {
      name: '能力验收流程',
      graph: {
        nodes: [
          { id: 'start', type: 'start', config: { outputs:[{id:'task',label:'任务',default:'执行能力验收'}] } },
          { id: 'worker', type: 'agent', config: { mode:'normal',inputs:[{id:'task',label:'任务'}],template: 'cap-mcp-role' } },
          { id: 'end', type: 'end', config: { inputs:[{id:'text',label:'正文'}] } },
        ],
        edges: [
          { id:'start-data', kind: 'data', from: ['start', 'task'], to: ['worker', 'task'] },
          { id:'worker-data', kind: 'data', from: ['worker', 'text'], to: ['end', 'text'] },
        ],
      },
    } as never,
  });
  await page.goto(url + '/#project/' + encodeURIComponent(projectId) + '/workflow/cap-flow');
  await page.reload();
  await page.locator('.studio-shell').waitFor();
  await page.locator('.studio-tab').filter({ hasText: '能力验收流程' }).waitFor();

  // 首次运行事件流建立后主动断开一次，验证运行视图重连并重新拉取快照。
  let runStreamAttempts = 0;
  await page.route(/\/api\/v1\/runs\/[^/]+\/events/, async (route) => {
    runStreamAttempts++;
    if (runStreamAttempts === 1) {
      const after = Number(new URL(route.request().url()).searchParams.get('after'));
      const event = (seq: number) => 'id: ' + seq + '\nevent: node.waiting\ndata: {}\n\n';
      await sleep(1200);
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        body:
          event(after + 1) + event(after + 1) + event(after + 3) + 'event: snapshot.required\ndata: {}\n\n',
      });
    } else {
      await route.continue();
    }
  });

  const openRun = async () => {
    await page.locator('.studio-actions .studio-run-btn').click();
    const dialog = page.getByRole('dialog', { name:'选择本次运行的手动技能', exact: true });
    await dialog.waitFor();
    await dialog.getByRole('checkbox', { name: /release-check/ }).waitFor();
    return dialog;
  };
  const startRun = async () => {
    const dialog = await openRun();
    await dialog.getByRole('button', { name: '运行', exact: true }).click();
    return dialog;
  };
  const startRunWithRequiredSkill = async () => {
    const dialog = await openRun();
    await dialog.getByRole('checkbox', { name: /release-check/ }).check();
    await dialog.getByRole('button', { name: '运行', exact: true }).click();
    return dialog;
  };

  // 必需手动技能未选择时阻止启动：错误留在对话框内，必选复选框标记 aria-invalid。
  const snapshotsBefore = snapshotGets;
  const runDialog = await startRun();
  const missingSkillAlert = runDialog
    .getByRole('alert')
    .filter({ hasText: '请勾选所有必选的手动技能后再运行' });
  await missingSkillAlert.waitFor();
  assert.equal(
    await runDialog.getByRole('checkbox', { name: /release-check/ }).getAttribute('aria-invalid'),
    'true',
  );
  await runDialog.getByRole('checkbox', { name: /release-check/ }).check();
  await missingSkillAlert.waitFor({ state: 'detached' });
  await runDialog.getByRole('button', { name: '运行', exact: true }).click();
  await runDialog.waitFor({ state: 'detached' });
  // 运行留在当前工作流画布中，不进入独立运行页；等待中显示“终止”与待办角标。
  assert.match(page.url(), /#project\/[^/]+\/workflow\/cap-flow$/);
  await page.locator('.studio-terminate').waitFor();
  assert.equal(await page.locator('.run-view').count(), 0);
  assert.equal(await page.getByRole('button', { name: '终止', exact: true }).count(), 1);
  assert.equal(await page.getByText('最近运行', { exact: true }).count(), 0);
  await page.locator('.studio-run-mode').filter({ hasText: '等待中' }).waitFor();

  // 等待审批：待办在底部“待处理”，审批前业务调用计数为 0。
  await bottomTab('待处理').click();
  const pendingChip = pendingRow(/允许执行 mcp__mock__echo/);
  await pendingChip.first().waitFor({ timeout: 25000 });
  await page
    .locator('.studio-tab')
    .filter({ hasText: '能力验收流程' })
    .locator('.studio-tab-pending')
    .filter({ hasText: '1' })
    .first()
    .waitFor();
  assert.deepEqual(counterLines(), [], '审批前不应发送 MCP 业务调用');
  assert.equal(fixture.requests.length, 3);

  // 运行中可查看工具活动和等待提示。
  await page.locator('.studio-tab-pane:visible .react-flow__node[data-id="worker"]').click();
  const toolGroup = page.locator('.process-tools-head').first();
  await toolGroup.click();
  const activity = page.locator('.process-tool').first();
  await activity.locator('[data-slot="trace-collapsible-trigger"]').click();
  await activity.locator('[data-slot="trace-collapsible-content"]').waitFor();
  assert.equal(await page.locator('.run-diagnostics').count(), 0);
  await page.locator('.run-inspector-waiting').filter({ hasText: 'mcp__mock__echo' }).waitFor();

  // SSE 断线重连：重新拉取运行快照，审批待办不重复、不丢失。
  for (
    let i = 0;
    i < 250 && (runStreamAttempts < 2 || snapshotGets <= snapshotsBefore);
    i++
  )
    await sleep(100);
  assert.ok(runStreamAttempts >= 2, '断开后应重新建立运行事件流');
  assert.ok(snapshotGets > snapshotsBefore, 'SSE 重连后应重新拉取运行快照');
  await bottomTab('待处理').click();
  await pendingChip.first().waitFor({ timeout: 25000 });
  assert.equal(
    await pendingChip.count(),
    1,
    '重连后待办不应重复',
  );
  await page.unroute(/\/api\/v1\/runs\/[^/]+\/events/);

  // 浏览器完成审批：点击待办打开审批控件，显式允许后业务调用只发生一次。
  await pendingChip.first().click();
  const approvalDialog = page.getByRole('dialog', { name: '允许执行 mcp__mock__echo？', exact: true });
  await approvalDialog.waitFor();
  await approvalDialog.getByText('允许执行 mcp__mock__echo？').first().waitFor();
  await approvalDialog.getByRole('radio', { name: '允许', exact: true }).check();
  await approvalDialog.getByRole('button', { name: '提交回答', exact: true }).click();
  await approvalDialog.waitFor({ state: 'detached' });
  // 运行结束后工具栏恢复编辑操作。
  await page.locator('.studio-actions .studio-run-btn').waitFor({ timeout: 30000 });
  for (let i = 0; i < 80 && counterLines().length === 0; i++) await sleep(100);
  assert.deepEqual(counterLines(), ['echo'], '批准后业务调用应恰好发生一次');
  assert.equal(fixture.requests.length, 4);

  // 实际首轮请求与预览：工具集合一致；启动正文与按需加载顺序正确。
  assert.deepEqual(requestToolNames(fixture.requests[0]!), previewToolNames);
  assert.deepEqual(requestToolNames(fixture.requests[2]!), [
    'finish_task',
    'mcp__mock__echo',
    'mcp__mock__load_tools',
    'skill',
  ]);
  const firstMessages = JSON.stringify(fixture.requests[0]!.messages);
  assert.match(firstMessages, /RELEASE_CHECK_BODY/);
  assert.doesNotMatch(firstMessages, /EXTERNAL_CONFLICT_MARKER/);
  const secondRequest = JSON.stringify(fixture.requests[1]!.messages);
  assert.match(secondRequest, /审查变更并给出结论/);
  assert.match(secondRequest, /EXTERNAL_CONFLICT_MARKER/);
  assert.match(JSON.stringify(fixture.requests[3]!.messages), /approved/);

  // 完成后仍可回看工具活动。
  await page.locator('.studio-tab-pane:visible .react-flow__node[data-id="worker"]').click();
  await cardTab('运行').click();
  await page.locator('.process-tools-head').first().waitFor();
  assert.equal(await page.locator('.run-diagnostics').count(), 0);

  // -------------------------------------------------------------------------
  // W02：撤权与停用后再次请求被拒绝
  // -------------------------------------------------------------------------
  await nav('能力库').click();
  await page.getByRole('tab', { name: 'MCP 服务', exact: true }).click();
  await mcp.getByRole('heading', { name: '添加 MCP 服务', exact: true }).waitFor();
  await mockRow.click();
  await mcp.getByRole('heading', { name: '编辑服务 mock', exact: true }).waitFor();
  const grantSelect2 = mcp.getByLabel('工具授权 mock mcp__mock__echo');
  await grantSelect2.click();
  await page.getByRole('option', { name: '禁止', exact: true }).click();
  await page.getByText(/工具授权已保存：mock \/ echo → 禁止/).waitFor();
  await mcp.getByText('当前工程授权：mock：禁止 · 已绑定角色 1').waitFor();

  // 撤权后启动被预检拒绝，不发送业务调用。
  await page.goto(url + '/#project/' + encodeURIComponent(projectId) + '/workflow/cap-flow');
  await page.locator('.studio-tab').filter({ hasText: '能力验收流程' }).waitFor();
  let blockedDialog = await startRunWithRequiredSkill();
  const denyAlert = blockedDialog.getByRole('alert').filter({ hasText: /MCP_FORBIDDEN/ });
  await denyAlert.waitFor({ timeout: 20000 });
  await blockedDialog.getByRole('link', { name: '打开能力库修复', exact: true }).waitFor();
  await blockedDialog.getByRole('button', { name: '取消', exact: true }).first().click();
  await blockedDialog.waitFor({ state: 'detached' });
  assert.deepEqual(counterLines(), ['echo']);
  assert.equal(fixture.requests.length, 4);

  // 恢复授权后停用服务；停用前列出已知影响范围。
  await nav('能力库').click();
  await page.getByRole('tab', { name: 'MCP 服务', exact: true }).click();
  await mcp.getByRole('heading', { name: '添加 MCP 服务', exact: true }).waitFor();
  await mockRow.click();
  await mcp.getByRole('heading', { name: '编辑服务 mock', exact: true }).waitFor();
  await mcp.getByLabel('工具授权 mock mcp__mock__echo').click();
  await page.getByRole('option', { name: '每次询问', exact: true }).click();
  await page.getByText(/工具授权已保存：mock \/ echo → 每次询问/).waitFor();
  await button('停用').click();
  const disablePanel = page.locator('section[aria-label="停用服务确认"]');
  await disablePanel.waitFor();
  const disableText = await disablePanel.innerText();
  assert.match(disableText, /已知影响范围/);
  assert.match(disableText, /工程绑定 mock/);
  assert.match(disableText, /已绑定角色 1/);
  assert.match(disableText, /活动连接 0/);
  await disablePanel.getByRole('button', { name: '确认停用', exact: true }).click();
  await page.getByText(/服务已停用/).waitFor({ timeout: 20000 });
  await mockRow.filter({ hasText: '已停用' }).waitFor();

  // 停用后启动被预检拒绝。
  await page.goto(url + '/#project/' + encodeURIComponent(projectId) + '/workflow/cap-flow');
  await page.locator('.studio-tab').filter({ hasText: '能力验收流程' }).waitFor();
  blockedDialog = await startRunWithRequiredSkill();
  await blockedDialog.getByRole('alert').filter({ hasText: /MCP_DISABLED/ }).waitFor({ timeout: 20000 });
  await blockedDialog.getByRole('button', { name: '取消', exact: true }).first().click();
  await blockedDialog.waitFor({ state: 'detached' });
  assert.deepEqual(counterLines(), ['echo']);
  assert.equal(fixture.requests.length, 4);

  // -------------------------------------------------------------------------
  // W01：引用定位、禁用/删除影响范围与 SSE 重连重取
  // -------------------------------------------------------------------------
  await nav('能力库').click();
  await page.getByRole('tab', { name: 'Skills', exact: true }).click();
  await skillList.locator('.lib-skill-row').filter({ hasText: 'code-review' }).waitFor();
  await skillList.locator('.lib-skill-row').filter({ hasText: 'code-review' }).click();
  const references = page.locator('section[aria-label="技能引用"]');
  await references.getByText(/角色 能力验收角色（工程专属）/).waitFor();
  await references.getByText(/工作流 cap-flow · 节点 worker/).waitFor();
  assert.match(await references.innerText(), /当前工程引用：角色 1 · 工作流节点 1/);
  // 引用按角色与节点位置统计，不再出现角色版本号。
  assert.doesNotMatch(await references.innerText(), /角色版本|roleVersions/);
  const roleLink = references.getByRole('link', { name: '打开角色库', exact: true });
  const workflowLink = references.getByRole('link', { name: '打开工作流', exact: true });
  assert.match(await roleLink.getAttribute('href') ?? '', /\/agents$/);
  assert.match(await workflowLink.getAttribute('href') ?? '', /\/workflow\/cap-flow$/);

  // 有引用时删除被阻止，并列出受影响角色与工作流。
  await skillDetail.getByRole('button', { name: '删除', exact: true }).click();
  const deletePanel = page.locator('section[aria-label="删除技能确认"]');
  await deletePanel.waitFor();
  const deleteText = await deletePanel.innerText();
  assert.match(deleteText, /受影响角色 能力验收角色（工程专属）/);
  assert.match(deleteText, /受影响节点 工作流 cap-flow · 节点 worker/);
  assert.match(deleteText, /仍有引用/);
  assert.equal(await deletePanel.getByRole('button', { name: '确认删除', exact: true }).isDisabled(), true);
  await deletePanel.getByRole('button', { name: '取消', exact: true }).click();

  // 禁用前列出受影响角色与活动运行，并说明已发模内容无法收回。
  await skillDetail.getByRole('button', { name: '禁用', exact: true }).click();
  const disableSkillPanel = page.locator('section[aria-label="禁用技能确认"]');
  await disableSkillPanel.waitFor();
  const disableSkillText = await disableSkillPanel.innerText();
  assert.match(disableSkillText, /已经发给模型的内容无法收回/);
  assert.match(disableSkillText, /受影响角色 能力验收角色（工程专属）/);
  assert.match(disableSkillText, /活动运行 0/);
  await disableSkillPanel.getByRole('button', { name: '确认禁用', exact: true }).click();
  await page.getByText(/已禁用该技能/).waitFor();
  await skillList
    .locator('.lib-skill-row')
    .filter({ hasText: 'code-review' })
    .filter({ hasText: '已禁用' })
    .waitFor();
  await skillDetail.getByRole('button', { name: '启用', exact: true }).click();
  await page.getByText(/已恢复该技能/).waitFor();
  await skillList
    .locator('.lib-skill-row')
    .filter({ hasText: 'code-review' })
    .filter({ hasText: '启用' })
    .waitFor();

  // 引用跳转：打开角色库。
  await roleLink.click();
  await page.getByRole('heading', { name: 'Agent 节点库', exact: true }).waitFor();
  await page.waitForURL(/\/agents$/);

  // Skills 页 SSE 断线重连后重新拉取目录：首次事件流在建立后关闭，期间直接改工作区不触发事件。
  let skillStreams = 0;
  await page.route('**/capability-events', async (route) => {
    skillStreams++;
    if (skillStreams === 1) {
      await sleep(1800);
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        body: 'event: ready\ndata: {}\n\n',
      });
    } else {
      await route.continue();
    }
  });
  await nav('能力库').click();
  await page.getByRole('tab', { name: 'Skills', exact: true }).click();
  await skillList.locator('.lib-skill-row').filter({ hasText: 'single-skill' }).waitFor();
  const ws = service.library.current('workspaces', projectId);
  service.library.publish(
    'workspaces',
    {
      ...ws.value,
      disabledSkills: [...(ws.value.disabledSkills ?? []), { source: 'project', id: 'single-skill' }],
    },
    ws.id,
    ws.version,
  );
  await skillList
    .locator('.lib-skill-row')
    .filter({ hasText: 'single-skill' })
    .filter({ hasText: '已禁用' })
    .waitFor({ timeout: 30000 });
  assert.ok(skillStreams >= 2, 'Skills 事件流断开后应自动重连');
  await page.unroute('**/capability-events');

  // MCP 页 SSE 断线重连后重新拉取服务列表：首次事件流建立后关闭。
  let mcpStreams = 0;
  await page.route('**/capability-events', async (route) => {
    mcpStreams++;
    if (mcpStreams === 1) {
      await sleep(1800);
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        body: 'event: ready\ndata: {}\n\n',
      });
    } else {
      await route.continue();
    }
  });
  await page.getByRole('tab', { name: 'MCP 服务', exact: true }).click();
  await mcp.getByRole('heading', { name: '添加 MCP 服务', exact: true }).waitFor();
  await service.capabilities.applyMcp({
    connectionId: 'sse-probe',
    name: '断线探测服务',
    transport: { type: 'stdio', command: process.execPath, args: [fixturePath] },
    toolLoading: 'on-demand',
    enabled: false,
  });
  await mcp
    .locator('.lib-skill-row')
    .filter({ hasText: '断线探测服务' })
    .waitFor({ timeout: 30000 });
  assert.ok(mcpStreams >= 2, 'MCP 事件流断开后应自动重连');
  await page.unroute('**/capability-events');

  // -------------------------------------------------------------------------
  // MCP：保存/修改保留未展示字段；修改前测试与影响范围；删除确认
  // -------------------------------------------------------------------------
  const preserveConfig = {
    connectionId: 'preserve',
    name: '保留字段服务',
    transport: { type: 'stdio', command: process.execPath, args: [fixturePath] },
    startupTimeoutMs: 12345,
    toolCallTimeoutMs: 23456,
    closeTimeoutMs: 3456,
    exclusiveResourceKey: 'preserve-key',
    reconnect: { enabled: false, maxAttempts: 7 },
    toolLoading: 'on-demand',
    enabled: false,
  };
  await service.capabilities.applyMcp(preserveConfig);
  const preserveRow = mcp.locator('.lib-skill-row').filter({ hasText: '保留字段服务' });
  await preserveRow.waitFor({ timeout: 15000 });
  await preserveRow.click();
  await mcp.getByRole('heading', { name: '编辑服务 preserve', exact: true }).waitFor();
  await mcp.getByLabel('显示名称').fill('保留字段服务改名');
  await button('保存').click();
  await page.getByText(/MCP 服务配置已保存/).waitFor();
  let stored = service.capabilities.mcpConfig('preserve')!;
  assert.equal(stored.name, '保留字段服务改名');
  assert.equal(stored.startupTimeoutMs, 12345);
  assert.equal(stored.toolCallTimeoutMs, 23456);
  assert.equal(stored.closeTimeoutMs, 3456);
  assert.equal(stored.exclusiveResourceKey, 'preserve-key');
  assert.equal(stored.reconnect.maxAttempts, 7);

  // 修改目标参数后必须先重新测试，再确认修改影响范围。
  await mcp.getByLabel(/参数（空格分隔）/).fill(fixturePath + ' --extra');
  await mcp.getByText(/请先点击“测试连接”/).waitFor();
  await waitButton('保存', true);
  await button('测试连接').click();
  await probePanel.waitFor();
  await probePanel.getByRole('button', { name: '确认并测试', exact: true }).click();
  await page.getByText(/测试连接成功：/).waitFor({ timeout: 20000 });
  await mcp.getByText(/请先点击“测试连接”/).waitFor({ state: 'detached' });
  await waitButton('保存', false);
  await button('保存').click();
  const savePanel = page.locator('section[aria-label="保存修改确认"]');
  await savePanel.waitFor();
  const savePanelText = await savePanel.innerText();
  assert.match(savePanelText, /已知影响范围/);
  assert.match(savePanelText, /工程绑定 无/);
  assert.match(savePanelText, /已绑定角色 0/);
  assert.match(savePanelText, /活动连接 0/);
  await savePanel.getByRole('button', { name: '确认保存修改', exact: true }).click();
  await savePanel.waitFor({ state: 'detached' });
  stored = service.capabilities.mcpConfig('preserve')!;
  assert.deepEqual(
    (stored.transport as unknown as { args?: string[] }).args,
    [fixturePath, '--extra'],
  );
  assert.equal(stored.startupTimeoutMs, 12345);
  assert.equal(stored.exclusiveResourceKey, 'preserve-key');

  // 删除前列出影响范围，确认后移除。
  await button('删除服务').click();
  const deleteServicePanel = page.locator('section[aria-label="删除服务确认"]');
  await deleteServicePanel.waitFor();
  assert.match(await deleteServicePanel.innerText(), /已知影响范围/);
  await deleteServicePanel.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.getByText('MCP 服务配置已删除。').waitFor();
  await preserveRow.waitFor({ state: 'detached' });
  assert.equal(service.capabilities.mcpConfig('preserve'), undefined);

  // 只填写名称也能保存，纯数字名称在 YAML 中仍是字符串。
  await page.getByRole('tab', { name: 'Skills', exact: true }).click();
  draft = await openSkillDraft();
  await draft.getByLabel('名称').pressSequentially('132');
  assert.match(await draft.getByLabel('SKILL.md').inputValue(), /^name: "132"$/m);
  await draft.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('技能已创建。').waitFor();
  await skillDetail.locator('h2').filter({ hasText: '132' }).waitFor();

  // -------------------------------------------------------------------------
  // 问题卡：分页、必答定位、草稿关闭/从待处理重开、多工作流队列与按工作流终止
  // -------------------------------------------------------------------------
  service.projects.createWorkflow(projectId, {
    id: 'qa-a',
    value: askWorkflow('问答流程甲', '文档放在哪里？', '第二轮问题？') as never,
  });
  service.projects.createWorkflow(projectId, {
    id: 'qa-b',
    value: askWorkflow('问答流程乙', '后台问题一？', '后台问题二？') as never,
  });
  await page.goto(url + '/#project/' + encodeURIComponent(projectId) + '/workflow/qa-a');
  await page.reload();
  await page.locator('.studio-shell').waitFor();
  await page.locator('.studio-tab').filter({ hasText: '问答流程甲' }).waitFor();

  const startRunNow = async () => {
    await page.locator('.studio-actions .studio-run-btn').click();
  };
  const card = page.locator('.question-card');
  const runOf = (workflowId: string) =>
    service.projects.runs(projectId).find((row) => row.workflowId === workflowId);
  const statusOf = (workflowId: string) => {
    const run = runOf(workflowId);
    return run ? service.snapshot(run.id).status : undefined;
  };
  const waitStatus = async (workflowId: string, statuses: string[], label: string) => {
    for (let i = 0; i < 150; i++) {
      if (statuses.includes(statusOf(workflowId) ?? '')) return;
      await sleep(100);
    }
    throw Error('等待运行状态超时：' + label + ' / ' + statusOf(workflowId));
  };
  const tabBadge = (name: string) =>
    page.locator('.studio-tab').filter({ hasText: name }).locator('.studio-tab-pending');

  const canvas = page.locator('.studio-tab-pane:visible .react-flow');
  const original = await canvas.elementHandle();
  const geometry = () => canvas.evaluate(el=>[el.clientWidth,el.clientHeight,el.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform]);
  await page.getByRole('button',{name:'缩小',exact:true}).click();
  const before = await geometry();
  await startRunNow();
  await card.waitFor({ timeout: 20000 });
  assert.equal(await card.locator('.question-card-count').innerText(), '1/3');
  assert.match(await card.innerText(), /文档放在哪里？/);
  assert.equal(await page.getByRole('button', { name: '终止', exact: true }).count(), 1);
  assert.ok(await original!.evaluate(el=>el.isConnected && !!el.getClientRects().length));
  assert.deepEqual(await geometry(),before);
  assert.equal(await page.getByRole('button',{name:'工作流全览'}).getAttribute('aria-pressed'),'false');
  const q1 = canvas.locator('.react-flow__node[data-id="q1"]');
  const q2 = canvas.locator('.react-flow__node[data-id="q2"]');
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.studio-tab-pane:not([hidden]) .react-flow')!.getBoundingClientRect();
    const prompt = document.querySelector('.question-card')!.getBoundingClientRect();
    return canvas.bottom >= prompt.bottom;
  });
  await q1.click();
  assert.ok((await q1.boundingBox())!.x < (await q2.boundingBox())!.x);
  const handle = page.getByRole('separator', { name: '调整卡片宽度' });
  await handle.press('End');
  await page.waitForFunction(() => {
    const panel = document.querySelector('.studio-card')!.getBoundingClientRect();
    const prompt = document.querySelector('.question-card')!.getBoundingClientRect();
    return panel.width > 480 && prompt.right <= panel.left;
  });
  const resized=await geometry();
  await card.getByLabel('文档放在哪里？').fill('docs/');
  await card.getByRole('button', { name: '下一步', exact: true }).click();
  assert.equal(await card.locator('.question-card-count').innerText(), '2/3');
  assert.deepEqual(await geometry(),resized);
  await card.getByRole('button', { name: '下一步', exact: true }).click();
  assert.equal(await card.locator('.question-card-count').innerText(), '3/3');
  // 必答项缺项时定位到首个缺项，不提交半份回答。
  await card.getByRole('button', { name: '提交', exact: true }).click();
  await card.locator('.question-card-error').waitFor();
  assert.match(await card.locator('.question-card-error').innerText(), /请先完成第 2 题：冲突如何处理？/);
  assert.equal(await card.locator('.question-card-count').innerText(), '2/3');
  await card.getByRole('radio', { name: '跳过', exact: true }).check();
  await card.getByRole('button', { name: '下一步', exact: true }).click();
  await card.getByRole('checkbox', { name: '邮件', exact: true }).check();
  await card.getByRole('button', { name: '提交', exact: true }).click();
  // 第一组回答后同一次运行继续显示第二组队首问题。
  await card.getByText(/第二轮问题？/).waitFor({ timeout: 20000 });
  assert.equal(await card.locator('.question-card-count').innerText(), '1/1');
  await page.locator('.process-user').filter({ hasText: 'docs/' }).waitFor();
  await card.getByLabel('第二轮问题？').fill('草稿内容');
  await sleep(900);
  // 关闭只保存草稿，不产生回答；通过“待处理”重开并恢复草稿。
  await card.getByRole('button', { name: '关闭问题卡（保留草稿）' }).click();
  await card.waitFor({ state: 'detached' });
  await bottomTab('待处理').click();
  const pendingA = page.locator('.studio-bottom-body .studio-run-row').filter({ hasText: '问答流程甲' });
  await pendingA.first().waitFor();
  await pendingA.first().click();
  await card.waitFor();
  assert.equal(await card.getByLabel('第二轮问题？').inputValue(), '草稿内容');

  // 后台工作流提问只更新角标与待处理计数，不抢当前工作流的问题卡。
  await page.locator('.studio-workflow-link').filter({ hasText: '问答流程乙' }).click();
  await page.locator('.studio-tab').filter({ hasText: '问答流程乙' }).waitFor();
  await startRunNow();
  await card.getByText(/后台问题一？/).waitFor({ timeout: 20000 });
  await tabBadge('问答流程甲').waitFor();
  assert.equal(await tabBadge('问答流程甲').getAttribute('aria-label'), '1 项待处理');
  await page.waitForFunction(() => {
    const tab = [...document.querySelectorAll('.studio-bottom-tabs [role="tab"]')].find((el) =>
      el.textContent?.includes('待处理'),
    );
    return tab?.querySelector('.studio-count')?.textContent === '2';
  });
  await bottomTab('待处理').click();
  await page.locator('.studio-bottom-body .studio-run-row').filter({ hasText: '问答流程乙' }).waitFor();
  assert.equal(await page.locator('.studio-bottom-body .studio-run-row').count(), 2);
  const pendingText = await page.locator('.studio-bottom-body').innerText();
  assert.match(pendingText, /问答流程甲/);
  assert.match(pendingText, /问答流程乙/);

  // 切回甲：显示甲自己的队首与草稿，不消费乙的问题。
  await page.locator('.studio-tab-main').filter({ hasText: '问答流程甲' }).click();
  await card.waitFor();
  await card.getByText(/第二轮问题？/).waitFor();
  assert.equal(await card.getByLabel('第二轮问题？').inputValue(), '草稿内容');
  await waitStatus('qa-a', ['waiting'], '问答流程甲等待');
  // 终止只作用于当前工作流；乙继续等待并保留待办。
  await page.getByRole('button', { name: '终止', exact: true }).click();
  await waitStatus('qa-a', ['cancelled'], '终止问答流程甲');
  await page.locator('.studio-actions .studio-run-btn').waitFor({ timeout: 20000 });
  assert.equal(statusOf('qa-b'), 'waiting');
  await page.locator('.studio-tab').filter({ hasText: '问答流程乙' }).locator('.studio-tab-pending').waitFor();

  // 关闭工作流标签不等于终止运行；从侧栏重开仍连接原运行与问题。
  await page.locator('.studio-tab-main').filter({ hasText: '问答流程乙' }).click();
  await card.getByText(/后台问题一？/).waitFor();
  await page.locator('.studio-tab').filter({ hasText: '问答流程乙' }).locator('.studio-tab-close').click();
  await page.locator('.studio-tab').filter({ hasText: '问答流程乙' }).waitFor({ state: 'detached' });
  assert.equal(statusOf('qa-b'), 'waiting');
  // 只断开实时事件。运行快照和问答接口仍然可达。
  const runEvents = /\/api\/v1\/runs\/[^/]+\/events/;
  await page.route(runEvents, route => route.abort());
  await page
    .locator('.studio-workflow-row')
    .filter({ hasText: '问答流程乙' })
    .locator('.studio-tab-pending')
    .waitFor();
  await page.locator('.studio-workflow-link').filter({ hasText: '问答流程乙' }).click();
  await page.locator('.studio-tab').filter({ hasText: '问答流程乙' }).waitFor();
  await card.waitFor();
  await card.getByText(/后台问题一？/).waitFor();
  const draftUrl = /\/interactions\/[^/]+\/draft$/;
  let releaseDraft!: () => void;
  const delayed = new Promise<void>(resolve => { releaseDraft = resolve; });
  let draftWrites = 0;
  await page.route(draftUrl, async route => {
    draftWrites++;
    await delayed;
    await route.continue();
  });
  const snapshotUrl = /\/projects\/[^/]+\/runs\/[^/?]+$/;
  await page.route(snapshotUrl, route => route.abort());
  const reconnect = card.getByRole('button', { name: '重新连接' });
  await reconnect.waitFor();
  await card.getByLabel('后台问题一？').fill('关闭前的草稿');
  await card.getByRole('button', { name: '下一步' }).click();
  await card.getByRole('button', { name: '下一步' }).click();
  assert.ok(await card.getByRole('button', { name: '提交', exact: true }).isDisabled());
  assert.equal(draftWrites, 0);
  const answered = page.waitForRequest(/\/interactions\/[^/]+\/answer$/);
  try {
    const saving = page.waitForRequest(draftUrl);
    await page.unroute(snapshotUrl);
    await reconnect.click();
    await reconnect.waitFor({ state: 'detached' });
    await card.getByRole('button', { name: '关闭问题卡（保留草稿）' }).click();
    await saving;
    await card.waitFor({ state: 'detached' });
    await bottomTab('待处理').click();
    await pendingRow('问答流程乙').first().click();
    await card.getByText('3/3', { exact: true }).waitFor();
    await card.getByRole('button', { name: '上一题' }).click();
    await card.getByRole('button', { name: '上一题' }).click();
    assert.equal(await card.getByLabel('后台问题一？').inputValue(), '关闭前的草稿');
    await card.getByLabel('后台问题一？').fill('重新打开后修改');
    await card.getByRole('button', { name: '下一步' }).click();
    await card.getByRole('radio', { name: '跳过', exact: true }).check();
    await card.getByRole('button', { name: '下一步' }).click();
    assert.equal(draftWrites, 1, '关闭与卸载只能保存一次');
    assert.ok(await card.getByRole('button', { name: '提交', exact: true }).isEnabled());
    await card.getByRole('button', { name: '提交', exact: true }).click();
  } finally {
    releaseDraft();
  }
  const payload = (await answered).postDataJSON();
  assert.equal(payload.expectedVersion, 2);
  assert.ok(Object.values(payload.answers).some(value => (value as { text?: string }).text === '重新打开后修改'));
  await card.getByText(/后台问题二？/).waitFor();
  assert.equal(draftWrites, 1);
  await page.unroute(draftUrl);
  // 终止请求发出后，另一窗口先保存草稿，旧版本会被服务端拒绝。
  const cancelUrl = /\/runs\/[^/]+\/cancel$/;
  let cancels = 0;
  await page.route(cancelUrl, async route => {
    const run = service.snapshot(runOf('qa-b')!.id);
    if (++cancels === 1) {
      const pending = run.interactions.find(item => item.status === 'Pending')!;
      service.answer(pending.id, pending.revision, { [pending.questions[0].id]: { text: '新草稿' } }, true);
    }
    await route.continue();
  });
  await page.getByRole('button', { name: '终止', exact: true }).click();
  await waitStatus('qa-b', ['cancelled'], '终止问答流程乙');
  assert.equal(cancels, 2);
  await page.unroute(cancelUrl);
  await page.unroute(runEvents);
  await page.locator('.studio-actions .studio-run-btn').waitFor({ timeout: 20000 });

  // -------------------------------------------------------------------------
  // 系统暂停：必需技能被禁用后运行暂停，保留问题卡与“问题”原因，仍可终止
  // -------------------------------------------------------------------------
  service.projects.createAgent(projectId, {
    id: 'pause-viewer',
    value: {
      name: '暂停验收角色',
      systemPrompt: '加载必需技能并等待用户回答。',
      tools: ['ask_user'],
      skills: [{ id: 'code-review', source: 'project', mode: 'auto', required: true }],
    },
  } as never);
  service.projects.createWorkflow(projectId, {
    id: 'pause-flow',
    value: {
      name: '暂停验收流程',
      graph: {
        nodes: [
          { id: 'start', type: 'start', config: { outputs:[{id:'task',label:'任务',default:'执行能力验收'}] } },
          { id: 'worker', type: 'agent', config: { mode:'normal',inputs:[{id:'task',label:'任务'}],template: 'pause-viewer' } },
          { id: 'end', type: 'end', config: { inputs:[{id:'text',label:'正文'}] } },
        ],
        edges: [
          { id:'start-data', kind: 'data', from: ['start', 'task'], to: ['worker', 'task'] },
          { id:'worker-data', kind: 'data', from: ['worker', 'text'], to: ['end', 'text'] },
        ],
      },
    } as never,
  });
  await page.goto(url + '/#project/' + encodeURIComponent(projectId) + '/workflow/pause-flow');
  await page.reload();
  await page.locator('.studio-shell').waitFor();
  await page.locator('.studio-tab').filter({ hasText: '暂停验收流程' }).waitFor();
  await page.locator('.studio-actions .studio-run-btn').click();
  await card.getByText(/暂停期间的待办/).waitFor({ timeout: 25000 });
  await page.locator('.studio-run-mode').filter({ hasText: '等待中' }).waitFor();
  await waitStatus('pause-flow', ['waiting'], '暂停场景等待');
  const wsNow = service.library.current('workspaces', projectId);
  service.library.publish(
    'workspaces',
    {
      ...wsNow.value,
      disabledSkills: [
        ...((wsNow.value as { disabledSkills?: { source: string; id: string }[] }).disabledSkills ?? []),
        { source: 'project', id: 'code-review' },
      ],
    } as never,
    wsNow.id,
    wsNow.version,
  );
  await waitStatus('pause-flow', ['paused'], '禁用必需技能触发系统暂停');
  await page.locator('.studio-run-mode').filter({ hasText: '已暂停' }).waitFor({ timeout: 20000 });
  assert.equal(await page.getByRole('button', { name: '终止', exact: true }).count(), 1);
  assert.equal(await card.count(), 1, '系统暂停期间保留问题卡与待办');
  await bottomTab('问题').click();
  await page.locator('.studio-bottom-body').getByText(/运行已暂停：.*SKILL_DISABLED/).waitFor();
  // 暂停中仍可终止；终止后回到编辑状态且不再显示问题卡。
  await page.getByRole('button', { name: '终止', exact: true }).click();
  await waitStatus('pause-flow', ['cancelled'], '暂停中终止');
  await page.locator('.studio-actions .studio-run-btn').waitFor({ timeout: 20000 });
  assert.equal(await card.count(), 0);

  assert.deepEqual(errors, []);
  console.log(
    '能力库 W01–W03 浏览器验收通过：技能创建/编辑/冲突/导入/引用、MCP 探测/启停/授权/审批、预览与运行过程、SSE 重连与影响范围、问题卡与系统暂停',
  );
} finally {
  await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await service.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
}
