import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Interaction } from '@weave/contracts';
import PromptDetails from '../src/approval/PromptDetails';
import { Todo } from '../src/approval/Todo';

function interaction(overrides: Partial<Interaction> = {}): Interaction {
  return {
    id: 'i1',
    source: 'agent-execution',
    kind: 'execution_preview',
    title: '确认执行子图',
    revision: 1,
    status: 'Pending',
    questions: [],
    ...overrides,
  };
}

const previewDetails = {
  summary: '将执行 2 个任务',
  taskDocument: { title: '任务文档', markdown: '# 任务\n- 编写' },
  agents: [
    { node: 'a1', role: '编码者', tools: ['read_file', 'apply_patch'], model: 'm1' },
    { node: 'a2', role: '审查者', tools: [] },
  ],
  members: [
    {
      id: 'member-1',
      role: 'coder',
      template: 'coder-template',
      tools: [],
      model: 'm1',
      status: 'ready',
    },
  ],
  tools: ['read_file', 'shell'],
  dependencies: [
    { node: 'a2', label: '审查', requires: ['a1'] },
    { node: 'a3', requires: [] },
  ],
  confirmations: [{ node: 'a1', kind: 'shell', title: '执行命令' }],
};

test('execution_preview 预览渲染摘要、任务文档、Agent、成员、工具、依赖与确认', () => {
  const html = renderToStaticMarkup(
    createElement(PromptDetails, { item: interaction({ details: previewDetails }) }),
  );
  assert.match(html, /将执行 2 个任务/);
  assert.match(html, /任务文档：任务文档/);
  assert.match(html, /# 任务\n- 编写/);
  assert.match(html, /执行 Agent/);
  assert.match(html, /编码者/);
  assert.match(html, /节点 a1 · 模型 m1 · 工具 read_file、apply_patch/);
  assert.match(html, /审查者/);
  assert.match(html, /工具 无/);
  assert.match(html, /成员/);
  assert.match(html, /member-1/);
  assert.match(html, /角色 coder · 模板 coder-template · 状态 ready · 模型 m1/);
  assert.match(html, /工具：无/);
  assert.match(html, /可用工具/);
  assert.match(html, /read_file、shell/);
  assert.match(html, /依赖/);
  assert.match(html, /审查（a2）：a1/);
  assert.match(html, /a3：无前置依赖/);
  assert.match(html, /所需确认/);
  assert.match(html, /执行命令/);
  assert.match(html, /节点 a1 · 类型 shell/);
});

test('execution_preview 无 details 时 PromptDetails 不渲染，未知结构回退 JSON 文本', () => {
  assert.equal(
    renderToStaticMarkup(createElement(PromptDetails, { item: interaction({ details: undefined }) })),
    '',
  );
  const html = renderToStaticMarkup(
    createElement(PromptDetails, {
      item: interaction({ details: { future: { kept: true } } }),
    }),
  );
  assert.match(html, /<pre>/);
  assert.match(html, /future/);
});

test('Todo 为 execution_preview 提供“确认执行子图”标题并保留选项', () => {
  const html = renderToStaticMarkup(
    createElement(Todo, {
      item: interaction({
        title: '执行子图预览',
        details: previewDetails,
        questions: [
          {
            id: 'q1',
            type: 'single_select',
            question: '确认执行子图',
            options: [
              { id: 'approve', label: '批准' },
              { id: 'cancel', label: '取消' },
            ],
          },
        ],
      }),
      onEdit: () => {},
      visible: true,
      refresh: () => {},
      online: true,
    }),
  );
  assert.match(html, /<strong>执行子图预览<\/strong>/);
  assert.match(html, /确认执行子图 · v1/);
  assert.match(html, /批准/);
  assert.match(html, /取消/);
  assert.match(html, /将执行 2 个任务/);
  assert.match(html, /执行 Agent/);
});
