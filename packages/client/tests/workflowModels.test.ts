import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Catalog } from '@weave/contracts';
import { DecisionFields } from '../src/workflow/TextFields';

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

function optionLabels(select: string) {
  return [...select.matchAll(/<option[^>]*value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((match) => [
    match[1],
    match[2],
  ]);
}

test('判断 Agent 的模型下拉只显示一个默认模型', () => {
  const html = renderToStaticMarkup(
    createElement(DecisionFields, {
      config: { mode: 'judge', inputs: [], question: '是否通过？', predicate: {} },
      models,
      patch: () => undefined,
    }),
  );
  const modelSelect = /<select[^>]*>([\s\S]*?)<\/select>/.exec(html)?.[0] ?? '';
  const options = optionLabels(modelSelect);
  assert.deepEqual(options, [
    ['', '工程默认'],
    ['default', '默认模型'],
    ['fast', '快速模型'],
  ]);
  assert.equal(options.filter(([, label]) => label === '默认模型').length, 1);
});
