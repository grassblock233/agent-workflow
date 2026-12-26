import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Interaction } from '@weave/contracts';
import PromptDetails from '../src/approval/PromptDetails';
import { Todo } from '../src/approval/Todo';
import PendingInteraction from '../src/approval/PendingInteraction';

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

test('模型中断显示 HTTP 原因和处理建议，保留原始错误码', () => {
  for (const [code, reason] of [
    ['HTTP_402', /余额不足.*充值/],
    ['HTTP_401', /认证失败.*API 密钥/],
    ['HTTP_429', /请求受到限制.*稍后重试/],
    ['HTTP_503', /暂时不可用.*稍后重试/],
    ['HTTP_499', /模型服务返回错误/],
    ['TIMEOUT', /模型请求超时/],
  ] as const) {
    const item = interaction({ kind: 'model_interrupted', details: { code, model: 'deepseek-flash' } });
    const html = renderToStaticMarkup(createElement(PromptDetails, { item }));
    assert.match(html, reason);
    assert.ok(html.includes(`deepseek-flash · ${code}`));
  }
});

test('待办弹窗合并重复标题，断线时保留输入控件并禁止提交', () => {
  const title = '需要处理模型请求';
  const item = interaction({
    kind: 'model_interrupted',
    title,
    details: { code: 'HTTP_402' },
    questions: [
      { id: 'q', type: 'single_select', question: title, options: [{ id: 'retry', label: '重新请求' }] },
      { id: 't', type: 'text', question: '重试的单次输出额度（Token，可选）', required: false, options: [] },
    ],
  });
  const html = renderToStaticMarkup(
    createElement(PendingInteraction, { item, online: false, onClose: () => {}, refresh: () => {} }),
  );
  assert.equal(html.split(title).length, 2);
  assert.match(html, /正在重新连接.*余额不足.*重新请求.*<textarea.*跳过/s);
  assert.doesNotMatch(html, /（选答）/);
  assert.match(html, /<button[^>]*disabled[^>]*>提交回答/);
});

test('核对显示前次指导、证据与可用决定，选填备注没有第二个跳过开关', () => {
  const item = interaction({
    id:'op-2', kind:'reconciliation', title:'外部操作结果未知',
    details:{operationId:'op',stage:'验收',role:'检查员',summary:'前台 Shell · npm test',
      attempt:2, previous:{action:'让 Agent 重试',note:'改用脚本'}, observed:'缺少退出记录'},
    questions:[
      {id:'q',type:'single_select',question:'如何处理？',options:
        ['重新核对','跳过','让 Agent 重试','终止'].map(label => ({id:label,label}))},
      {id:'note',type:'text',question:'补充说明',required:false,options:[]},
    ],
  });
  const html = renderToStaticMarkup(createElement(PendingInteraction, {
    item, online:true, refresh:() => {}, onClose:() => {},
  }));
  assert.match(html, /稍后处理.*验收.*检查员.*第 2 次尝试.*npm test.*改用脚本.*缺少退出记录.*确认提交/s);
  assert.equal(html.match(/type="radio"/g)?.length, 4);
  assert.doesNotMatch(html, /type="checkbox"|checked=""/);
});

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
      onClose: () => {},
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
      refresh: () => {},
      online: true,
    }),
  );
  assert.match(html, /<h2 id="pending-interaction-title">执行子图预览<\/h2>/);
  assert.match(html, /确认执行子图 · v1/);
  assert.match(html, /批准/);
  assert.match(html, /取消/);
  assert.match(html, /将执行 2 个任务/);
  assert.match(html, /执行 Agent/);
  assert.doesNotMatch(html, /保存草稿/);
});
