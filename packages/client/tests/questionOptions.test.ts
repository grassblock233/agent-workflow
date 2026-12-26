import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QuestionOptions } from '../src/workflow/QuestionOptions';

test('问题选项编辑：保留选项分组语义与行/按钮名称，不使用 fieldset 承载动态列表', () => {
  const html = renderToStaticMarkup(
    createElement(QuestionOptions, {
      options: [
        { label: '继续', recommended: true },
        { label: '暂停' },
      ],
      single: true,
      change: () => undefined,
    }),
  );
  // 根节点是普通 div 分组：Chromium 在 flex fieldset 中增删带 @container/field-group 的
  // FieldGroup 兄弟节点时会把其高度算成 0，导致删除选项后行失去布局盒。
  assert.match(html, /^<div role="group" aria-label="选项" class="[^"]*\bquestion-options\b/);
  assert.doesNotMatch(html, /<fieldset/);
  assert.match(html, /data-slot="field-group"/);
  assert.equal((html.match(/class="[^"]*\bquestion-option\b/g) ?? []).length, 2);
  assert.match(html, /aria-label="选项 1"/);
  assert.match(html, /aria-label="选项 2"/);
  assert.match(html, /aria-label="推荐选项 1"/);
  assert.match(html, /aria-label="推荐选项 2"/);
  assert.match(html, /aria-label="删除选项 1"/);
  assert.match(html, /aria-label="删除选项 2"/);
  assert.match(html, />添加选项</);
  assert.match(html, />选项</);
  assert.match(html, />2 \/ 6</);
});

test('问题选项编辑：达到 6 项上限后不再渲染添加按钮，空选项行露出错误提示', () => {
  const options = Array.from({ length: 6 }, (_, index) => ({ label: '选项' + (index + 1) }));
  const full = renderToStaticMarkup(
    createElement(QuestionOptions, { options, single: false, change: () => undefined }),
  );
  assert.doesNotMatch(full, />添加选项</);
  assert.doesNotMatch(full, /请填写选项/);

  const withEmpty = renderToStaticMarkup(
    createElement(QuestionOptions, {
      options: [{ label: '' }, { label: '暂停' }],
      single: false,
      change: () => undefined,
    }),
  );
  assert.match(withEmpty, /role="alert"[^>]*>请填写选项 1 或删除该行</);
});
