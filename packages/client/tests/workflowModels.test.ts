import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Catalog } from '@weave/contracts';
import { DecisionFields, decisionModelOptions } from '../src/workflow/TextFields';

const models = [
  {
    id: 'default',
    version: 1,
    value: {
      name: '默认模型',
      providerId: 'default',
      id: 'deepseek-flash',
      window: 128000,
      maxOutput: 65536,
      tools: true,
    },
  },
  {
    id: 'fast',
    version: 1,
    value: {
      name: '快速模型',
      providerId: 'default',
      id: 'fast',
      window: 128000,
      maxOutput: 65536,
      tools: true,
    },
  },
] as unknown as Catalog['models'];

test('判断 Agent 的模型选项只显示一个默认模型且不再渲染原生 select', () => {
  const html = renderToStaticMarkup(
    createElement(DecisionFields, {
      config: { mode: 'judge', inputs: [], question: '是否通过？', predicate: {} },
      models,
      patch: () => undefined,
    }),
  );
  assert.match(html, /判断问题/);
  assert.match(html, /格式重试次数/);
  assert.doesNotMatch(html, /<select/);
  assert.deepEqual(decisionModelOptions(models), [
    { value: '', label: '工程默认' },
    { value: 'default', label: '默认模型' },
    { value: 'fast', label: '快速模型' },
  ]);
  assert.equal(
    decisionModelOptions(models).filter((option) => option.label === '默认模型').length,
    1,
  );
  // 当前模型不在目录时保留一次“不可用”项，不与目录项重复。
  assert.deepEqual(decisionModelOptions(models, 'gone'), [
    { value: '', label: '工程默认' },
    { value: 'gone', label: 'gone（不可用）' },
    { value: 'default', label: '默认模型' },
    { value: 'fast', label: '快速模型' },
  ]);
  assert.equal(
    decisionModelOptions(models, 'fast').filter((option) => option.label === '快速模型').length,
    1,
  );
});
