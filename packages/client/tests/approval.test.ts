import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Interaction, TeamBoardView } from '@weave/contracts';
import PromptDetails from '../src/approval/PromptDetails';
import { previousTeamPlan, taskChanges } from '../src/approval/planDiff';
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

test('按任务 ID 比较，忽略字段、依赖、任务顺序和修订号，保留新增与移除', () => {
  const original = [
    { id: 'A', title: '执行', depends: ['B', 'C'], revision: 1 },
    { id: 'B', title: '准备', member: '甲', verification: '检查' },
    { id: 'C', title: '规划' },
  ];
  const current = [
    { ...original[1], member: '乙', verification: '回归' },
    { title: '执行', depends: ['C', 'B'], id: 'A', revision: 3 },
    { id: 'D', title: '交付' },
  ];
  const rows = taskChanges(current, original);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ['修改', '沿用', '新增', '移除'],
  );
  assert.deepEqual(rows[0].changed, ['member', 'verification']);
  assert.deepEqual(original[0].depends, ['B', 'C']);
  assert.equal(taskChanges(current)[0].kind, '');
});

test('执行计划从同一个看板找上一版，找不到时不猜测变化', () => {
  const task = {
    id: 'T1',
    title: '确认',
    description: '检查输入',
    tree: 'W1',
    member: '甲',
    target: '验收',
    verification: '手动',
    depends: [],
    revision: 1,
  };
  const before = {
    id: 'p',
    version: 1,
    digest: 'd1',
    reason: '',
    members: [{ name: '甲', template: 'executor' }],
    tasks: [task],
  };
  const details = { ...before, version: 2, digest: 'd2', tasks: [{ ...task, verification: '自动' }] };
  const board: TeamBoardView = {
    frame: 'f',
    owner: 'n',
    instance: 'i',
    plans: [before, details],
    teams: [],
    trees: [],
  };
  const other = {
    ...board,
    plans: [
      { ...before, digest: 'q1' },
      { ...details, digest: 'q2' },
    ],
  };
  assert.equal(previousTeamPlan(details, [other, board]), before);
  assert.equal(previousTeamPlan(details, [other]), undefined);
  const item = interaction({ kind: 'team_plan', details });
  const html = renderToStaticMarkup(createElement(PromptDetails, { item, boards: [board] }));
  assert.match(html, /修改 1/);
  assert.match(html, /验证方式/);
  assert.match(html, /<del>手动<\/del>/);
  assert.match(html, /<ins>自动<\/ins>/);
  assert.match(html, /aria-pressed="false"/);
  const missing = renderToStaticMarkup(createElement(PromptDetails, { item, boards: [other] }));
  assert.match(missing, /仅展示本版/);
  assert.doesNotMatch(missing, /只看变化|<del>/);
});

test('旧版任务计划展示依赖和验收条件的前后值，首版不标记为新增', () => {
  const task = {
    id: 'A',
    title: '打包',
    description: '',
    dependencies: ['B'],
    acceptanceCriteria: ['可运行'],
  };
  const previous = { version: 1, tasks: [task], deferred: ['引导页'] };
  const plan = { version: 2, tasks: [{ ...task, dependencies: [], acceptanceCriteria: ['可安装'] }] };
  const render = (details: object) =>
    renderToStaticMarkup(createElement(PromptDetails, { item: interaction({ kind: 'plan', details }) }));
  const html = render({ plan, previous, base: 'abc' });
  assert.match(html, /更改了依赖、验收条件/);
  assert.match(html, /<del>可运行<\/del>/);
  assert.match(html, /<ins>可安装<\/ins>/);
  assert.match(html, /延期验收/);
  assert.doesNotMatch(render({ plan: previous }), /只看变化|新增|未找到上一版/);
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
  assert.match(html, /<strong>执行子图预览<\/strong>/);
  assert.match(html, /确认执行子图 · v1/);
  assert.match(html, /批准/);
  assert.match(html, /取消/);
  assert.match(html, /将执行 2 个任务/);
  assert.match(html, /执行 Agent/);
  assert.doesNotMatch(html, /保存草稿/);
});
