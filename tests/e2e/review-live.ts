import { once } from 'node:events';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import express from 'express';
import type { Service } from '@weave/core';
import { createHttp } from '@weave/http';

export async function reviewLive(
  s: Service,
  project: string,
  id: string,
  stage: 'submit' | 'scope' | 'history',
  additionOnly: boolean,
) {
  const app = createHttp(s).use(express.static(resolve(process.env.WEAVE_E2E_DIST || 'dist')));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
    const p = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    p.setDefaultTimeout(15000);
    await p.goto('http://127.0.0.1:' + address.port + '/#project/' + project + '/run/' + id);
    const snap = () => s.snapshot(id);
    const btn = (name: string) => p.getByRole('button', { name, exact: true });
    const original = snap().boards![0].reviews![0].text;
    const choice = additionOnly ? '确认范围' : '允许本次变更';
    if (stage === 'history') {
      await p.locator('.react-flow__node[data-id="execution"]:visible').dblclick();
      await p.locator('.react-flow__node[data-id="reviewer"]:visible').click();
      if (await btn('展开右侧卡片').isVisible()) await btn('展开右侧卡片').click();
      await p.locator('.studio-card-tabs').getByRole('tab', { name: '运行' }).click();
      const panel = p.locator('.run-inspector-section').filter({ hasText: '独立审查' }).first();
      await panel.getByText(/R1 · 已修复/).waitFor();
      assert.match(await panel.innerText(), /guard.cjs/);
      await panel.getByText('核对实际差异', { exact: true }).click();
      assert.match(await panel.innerText(), /pending/);
      assert.ok((await panel.innerText()).includes(choice));
      if (!additionOnly) assert.match(await panel.innerText(), /主题配置与防重复提交无关/);
      await panel.getByText('验证证据').click();
      assert.match(await panel.innerText(), /shell/);
      await p.getByRole('combobox', { name: '切换轮次' }).click();
      await p.getByRole('option', { name: /第 1 轮/ }).click();
      await panel.getByText(/快速双击 · /).waitFor();
      assert.ok((await panel.innerText()).includes(original));
      assert.match(await panel.innerText(), additionOnly ? /快速双击 · 暂不处理/ : /快速双击 · 修复/);

      return;
    }
    await p.locator('.studio-bottom-tabs').getByRole('tab', { name: '待处理' }).click();
    const open = async () => {
      await p.locator('.studio-bottom-body .studio-run-row').first().click();
      await p.locator('dialog.pending-interaction').waitFor();
    };
    await open();
    const d = p.locator('dialog.pending-interaction'),
      submit = d.getByRole('button', { name: /确认打回/ });

    if (stage === 'scope') {
      await d.getByText('完整差异').waitFor();
      if (!additionOnly) {
        assert.match(await d.innerText(), /guard.cjs · 新版第 2 行/);
        assert.match(await d.innerText(), /主题配置与防重复提交无关/);
        assert.match(await d.innerText(), /改变界面配色/);
      }
      await d.getByRole('radio', { name: choice, exact: true }).check();
      const [res] = await Promise.all([
        p.waitForResponse((r) => r.url().endsWith('/answer')),
        d.getByRole('button', { name: '提交回答' }).click(),
      ]);
      assert.ok(res.ok(), await res.text());
      return;
    }
    await submit.waitFor();
    assert.equal(await d.locator('legend').count(), 4);
    await d.getByText('查看原始审查').click();
    assert.ok((await d.innerText()).includes(original));
    const f = d.getByRole('checkbox', { name: '修复' }),
      note = d.getByPlaceholder(/逐项指示/);
    await f.first().check();
    await note.first().fill(additionOnly ? '撤销批注' : '统一校验');
    await f.first().uncheck();
    await d.getByText('添加修改要求').click();
    await d.getByPlaceholder(/预期行为/).fill('临时补充');
    const save = p.waitForResponse(
      (r) =>
        r.url().endsWith('/draft') &&
        r.ok() &&
        r.request().postData()?.includes('临时补充') === false &&
        !!r
          .request()
          .postData()
          ?.includes(additionOnly ? '撤销批注' : '统一校验'),
    );
    await d.getByText('移除补充').click();
    assert.ok(await submit.isDisabled());
    await save;
    await p.keyboard.press('Escape');
    await p.reload();
    await open();
    assert.ok(await submit.isDisabled());
    await f.first().check();
    assert.equal(await note.first().inputValue(), additionOnly ? '撤销批注' : '统一校验');
    if (additionOnly) await f.first().uncheck();
    else {
      await f.nth(1).check();
      await d
        .getByRole('checkbox', { name: /接受风险/ })
        .nth(3)
        .check();
      await d.getByPlaceholder('必填风险理由').fill('保持现状');
    }
    await d.getByText('添加修改要求').click();
    await d.getByPlaceholder(/预期行为/).fill('防重复提交');
    await d.getByPlaceholder(/整轮约束/).fill('保持现有架构');
    const list = d.getByLabel('最终清单');
    assert.equal(await list.locator('li').count(), additionOnly ? 1 : 3);
    assert.doesNotMatch(await list.innerText(), /建议-[23]|撤销批注/);
    assert.equal(snap().boards![0].teams.length, 1);
    assert.match(await p.locator('body').innerText(), /已打回 0 次/);
    assert.ok(snap().boards![0].trees.every((x) => !x.writer));

    const [res] = await Promise.all([p.waitForResponse((r) => r.url().endsWith('/answer')), submit.click()]);
    assert.ok(res.ok(), await res.text());
    const payload = JSON.parse(Object.values<{ text: string }>(res.request().postDataJSON().answers)[0].text);
    assert.deepEqual(
      payload.decisions.map((x: { action: string }) => x.action),
      additionOnly ? Array(4).fill('defer') : ['fix', 'fix', 'defer', 'accept_risk'],
    );
    assert.doesNotMatch(JSON.stringify(payload), /撤销批注/);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
}
