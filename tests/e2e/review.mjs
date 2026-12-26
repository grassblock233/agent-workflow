import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Exercise the workbench's real Todo, draft writer and HTTP client with an isolated four-issue report.
const issues = ['参数校验', '失败提示', '抽取服务', '表单间距'].map((title, k) => ({
  id: String(k),
  title,
  severity: 'major',
  reason: '问题 ' + k,
  locations: [],
  evidenceRefs: ['run'],
}));
const item = {
  id: 'review',
  source: 'judge',
  kind: 'review_confirmation',
  status: 'Pending',
  revision: 1,
  title: '打回确认',
  questions: [{ id: 'reply', type: 'text', options: [] }],
  details: {
    binding: { reviewId: 'r', round: 1 },
    text: '完整审查原文',
    issues,
    policy: { acceptRisk: true },
    evidence: [{ ref: 'run', tool: 'shell', success: false }],
  },
};
const script = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: 'tsx',
    contents:
      "import { createRoot } from 'react-dom/client'; import { Todo } from './packages/client/src/approval/Todo';" +
      "import { ReviewHistory } from './packages/client/src/run/ReviewHistory';" +
      'const root = createRoot(document.body); window.showHistory = (review, interactions) => root.render(<ReviewHistory review={review} interactions={interactions}/>);' +
      'root.render(<Todo online item={' +
      JSON.stringify(item) +
      '} refresh={()=>{}} onClose={()=>{}}/>);',
  },
  jsx: 'automatic',
  bundle: true,
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', (error) => console.error(error));
  let receipt;
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.endsWith('/session')) return route.fulfill({ json: { csrf: 'test' } });
    if (url.includes('/interactions/')) {
      const body = route.request().postDataJSON();
      if (url.endsWith('/answer')) receipt = JSON.parse(body.answers.reply.text);
      return route.fulfill({ json: { ...item, revision: body.expectedVersion + 1, draft: body.answers } });
    }
    return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
  });
  await page.goto('http://127.0.0.1/');
  await page.addScriptTag({ content: script.outputFiles[0].text });
  const submit = page.getByRole('button', { name: /确认打回/ });
  await submit.waitFor();
  assert.ok(await submit.isDisabled());
  assert.equal(await page.locator('legend').count(), 4);
  await page.getByText('查看原始审查').click();
  await page.getByText('完整审查原文').waitFor();
  const fixes = page.getByRole('checkbox', { name: '修复' });
  await fixes.nth(0).check();
  await page.getByPlaceholder(/逐项指示/).fill('采用统一校验');
  await fixes.nth(0).uncheck();
  assert.ok(await submit.isDisabled());
  await page.getByText('添加修改要求').click();
  await page.getByPlaceholder(/预期行为/).fill('防重复提交');
  assert.ok(await submit.isEnabled());
  await page.getByText('移除补充').click();
  assert.ok(await submit.isDisabled());
  await fixes.nth(0).check();
  assert.equal(await page.getByPlaceholder(/逐项指示/).inputValue(), '采用统一校验');
  await fixes.nth(1).check();
  await page
    .getByRole('checkbox', { name: /接受风险/ })
    .nth(3)
    .check();
  await page.getByPlaceholder('必填风险理由').fill('保持现状');
  await page.getByText('添加修改要求').click();
  await page.getByPlaceholder(/预期行为/).fill('防重复提交');
  await page.getByPlaceholder(/整轮约束/).fill('保持现有架构');
  assert.equal(await submit.textContent(), '确认打回（2 项修复，1 项补充）');
  await Promise.all([page.waitForResponse((r) => r.url().endsWith('/answer')), submit.click()]);
  assert.deepEqual(
    receipt.decisions.map((d) => d.action),
    ['fix', 'fix', 'defer', 'accept_risk'],
  );
  assert.equal(receipt.additions[0].text, '防重复提交');
  assert.equal(receipt.generalInstruction, '保持现有架构');
  await page.evaluate(
    ({ reply, issues }) =>
      window.showHistory(
        {
          reply,
          issues,
          candidate: 'deadbeef',
          text: '完整审查原文',
          changes: ['guard.ts'],
          checks: [{ revisionId: 'R1', resolved: true, result: '已验证双击', evidenceRefs: ['run'] }],
          evidence: [{ ref: 'run', tool: 'shell', success: true }],
        },
        [{ id: 'diff', kind: 'revision_scope', details: { sha: 'deadbeef', diff: '+preventDuplicate()' } }],
      ),
    { reply: receipt, issues },
  );
  await page.getByText('完整审查原文').waitFor();
  await page.getByText(/参数校验 · 修复/).waitFor();
  await page.getByText(/已验证双击/).waitFor();
  await page.getByText('核对实际差异').click();
  await page.getByText('+preventDuplicate()').waitFor();
} finally {
  await browser.close();
}
