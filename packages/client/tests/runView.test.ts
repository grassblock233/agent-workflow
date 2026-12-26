import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  Edge,
  Graph,
  Interaction,
  Node,
  PublicFrame,
  PublicSlot,
  Snapshot,
  Trace,
} from '@weave/contracts';
import type { RunSnapshot } from '../src/run/types';
import { TraceEntry, TraceTools } from '../src/run/RunTrace';
import RunInspector, { discussionTopics } from '../src/run/RunInspector';
import MarkdownText from '../src/lib/markdown-text';
import ProcessView, { ToolActivityList } from '../src/run/ProcessView';
import { processSegments, filterProcessSegments, speakerLabels, toolGroupSummary } from '../src/run/processModel';

const node = (id: string, type: Node['type'] = 'agent', label?: string): Node => ({
  id,
  type,
  ...(label ? { label } : {}),
  config: {},
});

const slot = (
  id: string,
  nodeId: string,
  status: PublicSlot['status'],
  extra: Partial<PublicSlot> = {},
): PublicSlot => ({ id, node: nodeId, status, round: 1, ...extra });

const frame = (
  id: string,
  graph: Graph,
  slots: PublicSlot[] = [],
  extra: Partial<PublicFrame> = {},
): PublicFrame => ({ id, graph, status: 'completed', slots, history: [], ...extra });

const snapshot = (over: Partial<Snapshot> = {}): RunSnapshot => ({
  id: 'run-1',
  version: 3,
  lastEventSeq: 10,
  status: 'completed',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: 0,
  usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
  discussion: [],
  workflow: { name: '流程', graph: { nodes: [], edges: [] } },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: frame('root', { nodes: [], edges: [] }),
  interactions: [],
  operations: [],
  actions: [],
  live: true,
  ...over,
});

test('日志行渲染时间、级别、类型、节点、摘要与可展开详情', () => {
  const row: Trace = {
    id: 'req-1',
    nodeInvocationId: 'slot-a',
    time: '2026-12-18T00:00:01.000Z',
    type: 'business',
    detail: {
      agent: '编码者',
      model: 'm1',
      step: 1,
      startedAt: '2026-12-18T00:00:00.000Z',
      endedAt: '2026-12-18T00:00:02.000Z',
      reply: { status: 'completed', text: '任务完成', usage: { input: 10, output: 4 } },
      tools: [
        {
          id: 'call-1',
          name: 'read_file',
          arguments: { path: 'a.txt' },
          status: 'success',
          result: { status: 'success', data: { text: '内容' } },
          modelContent: '内容',
        },
      ],
    },
  };
  const html = renderToStaticMarkup(
    createElement(TraceEntry, { row, nodeLabel: '编码者', onLocate: () => {} }),
  );
  assert.match(html, /class="run-log-row[^"]*" data-level="info"/);
  assert.match(html, /模型回复/);
  assert.match(html, /编码者/);
  assert.match(html, /任务完成/);
  assert.match(html, /定位节点/);
  assert.match(html, /完整记录/);
  assert.match(html, /工具调用与结果/);
  assert.match(html, /read_file/);
  assert.match(html, /a\.txt/);
  assert.match(html, /内容/);
  assert.match(html, /耗时 2 秒|耗时 2\.0 秒/);
});

function renderTextNode(root: PublicFrame) {
  return renderToStaticMarkup(createElement(RunInspector, {
    projectId: 'project-1', runId: 'run-1', view: snapshot({ graph: root }), frame: root,
    selected: root.graph.nodes[0].id, refreshKey: 1, live: false, online: true, mode: 'snapshot', onEdgeClose: () => {},
  }));
}

test('输入和普通文本节点直接渲染本轮输出并保留复制操作', () => {
  for (const type of ['input', 'constant', 'template', 'concat', 'merge'] as const) {
    const key = type === 'input' || type === 'constant' ? 'value' : 'text';
    const root = frame('root', { nodes: [node('n', type)], edges: [] }, [
      slot('s', 'n', 'completed', { input: { material: '上游材料' }, output: { [key]: '**正文**' } }),
    ]);
    const html = renderTextNode(root);
    assert.match(html, /复制原文.*<strong>正文<\/strong>/s, type);
    assert.doesNotMatch(html, /上游材料|<details|选择输出端口|原始 JSON|放大阅读/, type);
  }
});

test('模块输出按端口渲染 Markdown 标题和表格，隐藏 JSON 包装', () => {
  for (const type of ['subgraph', 'call'] as const) {
    const root = frame('root', { nodes: [node('n', type)], edges: [] }, [
      slot('s', 'n', 'completed', {
        output: { spec: '另一份文档', design: '# 设计\n\n| 字号 |\n| --- |\n| **标准** |' },
      }),
    ], { portLabels: { n: { outputs: { design: '设计规格', spec: '需求规格' } } } });
    const html = renderTextNode(root);
    assert.match(html, /输出.*设计规格.*需求规格.*复制原文.*<h1>设计<\/h1>.*<table>.*<strong>标准<\/strong>/s, type);
    assert.doesNotMatch(html, /另一份文档|&quot;design&quot;|\\n/, type);
  }
});

test('入口和等待节点按快照输出端口顺序显示，等待节点可回退到输入端口配置', () => {
  for (const type of ['start', 'wait'] as const) {
    const ports = [{ id: 'a', label: '第一项' }, { id: 'b', label: '第二项' }];
    const n = node('n', type);
    if (type === 'wait') n.config.inputs = ports;
    const root = frame('root', { nodes: [n], edges: [] }, [
      slot('s', 'n', 'completed', { output: { b: '另一项', a: '**优先**' } }),
    ], type === 'start' ? { portLabels: { n: { outputs: { a: '第一项', b: '第二项' } } } } : {});
    const html = renderTextNode(root);
    assert.match(html, /第一项.*第二项.*<strong>优先<\/strong>/s, type);
    assert.doesNotMatch(html, /另一项|<details/, type);
  }
});

test('出口按运行端口顺序预览 Markdown，保留未命名结果且不展示内部 JSON', () => {
  const root = frame('root', { nodes: [node('out', 'end')], edges: [] }, [
    slot('end-1', 'out', 'completed', {
      input: { extra: false, design: '未选中的正文', requirement: '# 番茄钟\n\n| 功能 |\n| --- |\n| **暂停** |' },
    }),
  ], { portLabels: { out: { inputs: { missing: '未接入', requirement: '需求规格', design: '设计规格' } } } });
  const html = renderTextNode(root);
  assert.match(html, /需求规格.*番茄钟.*设计规格.*未选中的正文.*extra.*false/s);
  assert.equal(html.match(/复制原文/g)?.length, 3);
  assert.doesNotMatch(html, /原始 JSON|复制 JSON|原始数据/);
  assert.match(html, /<h1>番茄钟<\/h1>.*<table>.*<strong>暂停<\/strong>/s);
  assert.doesNotMatch(html, /未接入|选择输出端口|<summary|工作流结果/);
});

test('出口单端口直接展示正文，不显示折叠栏或端口选择器', () => {
  const root = frame('root', { nodes: [node('out', 'end')], edges: [] }, [
    slot('end-1', 'out', 'completed', { input: { text: '**已完成**' } }),
  ]);
  const html = renderTextNode(root);
  assert.match(html, /复制原文.*<strong>已完成<\/strong>/s);
  assert.doesNotMatch(html, /<details|工作流结果|选择输出端口|放大阅读/);
});

test('检查器：数据边显示端点、轮次与传递值', () => {
  const root = frame(
    'root',
    {
      nodes: [node('a', 'agent', '编码'), node('b', 'agent', '审查')],
      edges: [{ kind: 'data', from: ['a', 'text'], to: ['b', 'task'] }] satisfies Edge[],
    },
    [
      slot('slot-a', 'a', 'completed', { round: 1, output: { text: '你好' } }),
      slot('slot-b', 'b', 'completed', { round: 2, input: { task: '你好' } }),
    ],
  );
  const view = snapshot({ graph: root });
  const html = renderToStaticMarkup(
    createElement(RunInspector, {
      projectId: 'project-1',
      runId: 'run-1',
      view,
      frame: root,
      edge: 0,
      refreshKey: 3,
      live: true,
      online: true,
      onEdgeClose: () => {},
    }),
  );
  assert.match(html, /数据连线/);
  assert.match(html, /编码/);
  assert.match(html, /审查/);
  assert.match(html, /源第 1 轮/);
  assert.match(html, /目标第 2 轮/);
  assert.match(html, /你好/);
  assert.match(html, /数据边把源槽输出端口的值传给目标槽输入端口/);
});

test('检查器：节点显示公开过程，不提供子图入口、重跑或试跑', () => {
  const root = frame('root', { nodes: [node('a', 'agent', '编码')], edges: [] }, [
    slot('slot-a', 'a', 'completed', { round: 2, input: { task: '写代码' }, output: { text: '完成' } }),
  ]);
  const child = frame('child', { nodes: [node('c1', 'agent', '子任务')], edges: [] }, [
    slot('slot-c', 'c1', 'running'),
  ]);
  const view = snapshot({
    graph: {
      ...root,
      slots: [
        {
          ...slot('slot-a', 'a', 'completed', {
            round: 2,
            input: { task: '写代码' },
            output: { text: '完成' },
          }),
          child,
        },
      ],
    },
  });
  const render = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(RunInspector, {
        projectId: 'project-1',
        runId: 'run-1',
        view,
        frame: view.graph,
        selected: 'a',
        refreshKey: 3,
        live: true,
        online: true,
        mode: 'run',
        onEdgeClose: () => {},
        ...over,
      }),
    );
  const rootHtml = render();
  assert.match(rootHtml, /编码/);
  assert.match(rootHtml, /第 2 轮/);
  assert.doesNotMatch(rootHtml, /展开子图|查看上次执行子图/);
  assert.match(rootHtml, /执行过程/);
  assert.doesNotMatch(rootHtml, /运行详情|run-diagnostics/);
  assert.doesNotMatch(rootHtml, /写代码|节点耗时|模型调用记录/);
  const input = frame('input', { nodes: [node('a', 'start')], edges: [] }, root.slots);
  const details = render({ frame: input });
  assert.doesNotMatch(details, /运行详情|写代码|节点耗时|模型调用记录|run-diagnostics/);
  assert.doesNotMatch(rootHtml, /从此节点运行|单节点试跑|重新运行|局部重跑/);

  // Keep the round visible even when the draft has changed.
  const lastHtml = render({
    mode: 'last',
    live: false,
    online: false,
    overlay: {
      status: 'completed',
      round: 2,
      fromLastRun: true,
      changed: true,
      runName: '旧名称',
    },
  });
  assert.match(lastHtml, /第 2 轮/);
  assert.doesNotMatch(lastHtml, /run-inspector-origin|草稿中的节点内容已修改/);
  assert.doesNotMatch(lastHtml, /查看当前定义|展开子图|查看上次执行子图/);

  // Snapshot reading is read-only, with no current-definition jump.
  const snapshotHtml = render({ mode: 'snapshot', live: false, online: false });
  assert.match(snapshotHtml, /只读快照/);
  assert.doesNotMatch(snapshotHtml, /查看当前定义|展开子图|查看上次执行子图/);
});

test('检查器：多轮节点列出轮次筛选，默认显示当前轮', () => {
  const root = frame(
    'root',
    { nodes: [node('task', 'template', '整理')], edges: [] },
    [slot('task-2', 'task', 'running', { round: 2, output: { text: '第二轮正文' } })],
    {
      history: [
        slot('task-1', 'task', 'failed', {
          round: 1,
          output: { text: '第一轮正文' },
          reason: '第一轮失败',
        }),
      ],
    },
  );
  const html = renderTextNode(root);
  assert.match(html, /run-node-filter[^"]*"[^>]*><div class="[^"]*process-filter[^"]*" data-centered="true"><button[^>]*aria-label="切换轮次"/);
  // Options mount only when the Select opens; the closed trigger carries the selected round label.
  assert.match(html, /aria-label="切换轮次"[^>]*>.*第 2 轮（最新）/s);
  assert.doesNotMatch(html, /第 1 轮/);
  assert.match(html, /第二轮正文/);
  assert.doesNotMatch(html, /第一轮正文|第一轮失败/);

  const agent = frame(
    'root',
    { nodes: [node('a', 'agent', '编码')], edges: [] },
    [slot('a-2', 'a', 'completed', { round: 2 })],
    { history: [slot('a-1', 'a', 'completed', { round: 1 })] },
  );
  assert.match(renderTextNode(agent), /aria-label="切换轮次"/);
  agent.graph.nodes[0] = node('a', 'module', '群聊讨论');
  assert.match(renderTextNode(agent), /aria-label="切换轮次"/);
});

test('检查器：单轮节点不显示轮次筛选', () => {
  const root = frame(
    'root',
    { nodes: [node('task', 'template', '整理')], edges: [] },
    [slot('task-1', 'task', 'completed', { round: 2, output: { text: '唯一正文' } })],
  );
  const html = renderTextNode(root);
  assert.doesNotMatch(html, /切换轮次/);
  assert.match(html, /唯一正文/);
});

test('过程模型：工具按实例分组、发言者过滤不拼接两组，问题在原位置展示', () => {
  const entries: Trace[] = [
    {
      id: 'inv-1',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:00.000Z',
      type: 'invocation',
      detail: { agent: '需求主持人', instance: 'inst-host', invocationId: 'inv-1', status: 'completed' },
    },
    {
      id: 'req-1',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:01.000Z',
      type: 'business',
      detail: {
        agent: '需求主持人',
        instance: 'inst-host',
        invocationId: 'inv-1',
        reply: { status: 'completed', text: '我先核对现有的导入入口。' },
        tools: [
          { id: 't1', name: 'read_file', arguments: { path: 'src/import.ts' }, status: 'success' },
          { id: 't2', name: 'read_file', arguments: { path: 'src/routes.ts' }, status: 'success' },
        ],
      },
    },
    {
      id: 'inv-2',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:03.000Z',
      type: 'invocation',
      detail: { agent: '独立审查者', instance: 'inst-review', invocationId: 'inv-2', status: 'completed' },
    },
    {
      id: 'req-2',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:04.000Z',
      type: 'business',
      detail: {
        agent: '独立审查者',
        instance: 'inst-review',
        invocationId: 'inv-2',
        reply: { status: 'completed', text: '还需要说明遇到重复记录时如何处理。' },
        tools: [{ id: 't3', name: 'shell', arguments: { command: 'npm test' }, status: 'success' }],
      },
    },
    {
      id: 'inv-3',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:06.000Z',
      type: 'invocation',
      detail: { agent: '需求主持人', instance: 'inst-host', invocationId: 'inv-3', status: 'completed' },
    },
    {
      id: 'req-3',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:07.000Z',
      type: 'business',
      detail: {
        agent: '需求主持人',
        instance: 'inst-host',
        invocationId: 'inv-3',
        reply: { status: 'completed', text: '规范需要明确重复记录的合并规则。' },
      },
    },
  ];
  const interactions: Interaction[] = [
    {
      id: 'q-1',
      source: 'slot-a',
      kind: 'business',
      title: '重复记录要覆盖还是跳过？',
      revision: 1,
      status: 'Pending',
      questions: [
        { id: 'qu-1', type: 'single_select', question: '重复记录要覆盖还是跳过？', required: true, options: [] },
      ],
    },
  ];
  const segments = processSegments({ entries, interactions, slotId: 'slot-a' });
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ['text', 'tools', 'text', 'tools', 'text', 'interaction'],
  );
  const groups = segments.filter((segment) => segment.kind === 'tools');
  assert.equal(groups.length, 2);
  assert.equal(groups[0].kind === 'tools' && groups[0].summary, '读取了 2 个文件');
  assert.equal(groups[1].kind === 'tools' && groups[1].summary, '执行了 1 条命令');
  assert.equal((groups[0] as { speaker?: string }).speaker, 'inst-host');
  assert.equal((groups[1] as { speaker?: string }).speaker, 'inst-review');
  const labels = speakerLabels(segments);
  assert.equal(labels.get('inst-host'), '需求主持人');
  assert.equal(labels.get('inst-review'), '独立审查者');
  // Filtering leaves the middle speaker out without concatenating the surrounding tool groups.
  assert.deepEqual(
    filterProcessSegments(segments, 'inst-host').map((segment) => segment.kind),
    ['text', 'tools', 'text', 'interaction'],
  );

  const html = renderToStaticMarkup(
    createElement(ProcessView, { entries, interactions, slotId: 'slot-a', running: false }),
  );
  assert.match(html, /全部 Agent/);
  assert.match(html, /需求主持人/);
  assert.match(html, /独立审查者/);
  assert.match(html, /我先核对现有的导入入口/);
  assert.match(html, /读取了 2 个文件/);
  assert.match(html, /执行了 1 条命令/);
  assert.match(html, /重复记录要覆盖还是跳过/);
  assert.match(html, /待回答/);
  assert.doesNotMatch(html, /read_file/);
  assert.doesNotMatch(html, /npm test|src\/routes.ts/);

  const single = renderToStaticMarkup(
    createElement(ProcessView, {
      entries: entries.slice(0, 2),
      slotId: 'slot-a',
      running: true,
    }),
  );
  assert.match(single, /角色：需求主持人/);
  assert.doesNotMatch(single, /全部 Agent/);
});

test('过程模型：进行中的工具组给出活动摘要，同角色不同实例保持独立身份', () => {
  const entries: Trace[] = [
    {
      id: 'req-a',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:01.000Z',
      type: 'business',
      detail: {
        agent: '审查者：检查代码',
        instance: 'inst-1',
        invocationId: 'inv-1',
        tools: [{ id: 't1', name: 'read_file', arguments: { path: 'src/a.ts' } }],
      },
    },
    {
      id: 'req-b',
      nodeInvocationId: 'slot-a',
      time: '2026-12-18T00:00:02.000Z',
      type: 'business',
      detail: {
        agent: '审查者: 核对质量',
        instance: 'inst-2',
        invocationId: 'inv-2',
        tools: [{ id: 't2', name: 'grep', arguments: { pattern: 'foo' } }],
      },
    },
  ];
  const segments = processSegments({ entries, slotId: 'slot-a' });
  assert.equal(segments.length, 2);
  assert.equal(segments[0].kind === 'tools' && segments[0].active, true);
  assert.match(segments[0].kind === 'tools' ? segments[0].summary : '', /正在读取 a\.ts/);
  const labels = speakerLabels(segments);
  assert.equal(labels.get('inst-1'), '审查者 · inst-1');
  assert.equal(labels.get('inst-2'), '审查者 · inst-2');
});

test('工具活动用动作和说明展示，隐藏证据编号和原始参数', () => {
  const html = renderToStaticMarkup(createElement(ToolActivityList, { tools: [
    { id: 'a', name: 'select_speaker', arguments: { question: '请复核布局' },
      evidenceRef: 'private-id', status: 'error', result: { code: 'CANCELLED' } },
    { id: 'b', name: 'shell', arguments: { command: 'npm test', description: '验证布局' }, status: 'success' },
  ] }));
  assert.match(html, /选择发言人.*请复核布局.*已取消.*运行命令.*验证布局/s);
  assert.doesNotMatch(html, /private-id|select_speaker|npm test|<pre>/);
});

test('正式发言替代同一调用的重复回复，保留工具和其他成员的相同回复', () => {
  const text = '思考摘要：存在误删风险。\n\n允许撤销';
  const row = (id: string, type: string, detail: unknown): Trace => ({
    id, type, detail, nodeInvocationId: 'slot', time: '2026-12-19T10:00:00Z',
  });
  const segments = processSegments({
    entries: [
      row('a', 'business', { invocationId: 'one', reply: { text }, tools: [{ name: 'read', id: 'r' }] }),
      row('b', 'business', { invocationId: 'two', reply: { text } }),
    ],
    discussion: [row('c', 'discussion.speech', { invocationId: 'one', text })],
  });
  assert.deepEqual(segments.map(s => s.id), ['tools:a:r', 'b', 'c']);
});

test('快照点名不会把主持人的汇总归到被点名的成员', () => {
  const entries = ['discussion.selection', 'discussion.summary'].map((type, index) => ({
    type, id: String(index), nodeInvocationId: 'slot', time: '2026-12-19T10:00:00Z',
    detail: { invocationId: 'host', agent: index ? undefined : '产品', text: index ? '总结' : '如何恢复？' },
  }));
  assert.equal(processSegments({ entries })[1].speakerLabel, '主持人');
});

test('群聊按议题关联公开依据，缺少摘要时保留原文', () => {
  const row = (type: string, text: string, topic = 'T1'): Trace => ({
    id: text, type, nodeInvocationId: 'slot', time: '2026-12-19T10:00:00Z',
    detail: { discussion: 'd', topic, text, role: '评审', reasoning: '隐藏内容' },
  });
  const entries = [
    row('discussion.topic', '撤销'),
    row('discussion.selection', '如何恢复？'),
    row('discussion.selection', '其他提问', 'T2'),
    row('discussion.speech', '思考摘要：误删可恢复。\r\n\r\n**保留五秒**'),
    row('discussion.speech', '历史发言', 'T3'),
    row('discussion.summary', '思考摘要：已达成一致。\n\n结论'),
    row('discussion.speech', '思考摘要：只有一行', 'T4'),
    row('discussion.speech', '未再次点名'),
  ];
  const html = renderToStaticMarkup(createElement(ProcessView, { entries }));
  assert.doesNotMatch(html, /<details/);
  // The trace id doubles as the item message id in this fixture; the visible paragraph stays unique.
  assert.equal(html.match(/<p>如何恢复？<\/p>/g)?.length, 1);
  assert.match(html, /主持人.*如何恢复？.*误删可恢复。.*<strong>保留五秒<\/strong>/s);
  assert.match(html, /历史发言.*已达成一致。.*结论.*只有一行/s);
  assert.doesNotMatch(html, /隐藏内容|<details open|发言背景|主持人提问 ·/);
});

test('Markdown 保留可滚动代码和表格，移除复制操作', () => {
  const html = renderToStaticMarkup(createElement(MarkdownText, { text: '    hello\n\n|列|\n|---|\n|值|' }));
  assert.match(html, /<pre.*hello.*markdown-table.*<table>/s);
  assert.doesNotMatch(html, /复制|<button/);
});

test('运行对话按调用识别发言者，问题和用户回答留在后续发言之前', () => {
  const row = (id: string, type: string, detail: unknown): Trace => ({
    id, type, detail, nodeInvocationId: 'analysis', time: '2026-12-19T10:00:00Z',
  });
  const invocationId = '12345678-0000-0000-0000-000000000000';
  const question = { id: 'q', type: 'text' as const, question: '目标读者是谁？', options: [] };
  const entries = [
    row(invocationId, 'invocation', { agent: '主持人', instance: 'host' }),
    row('request', 'business', { invocationId, tools: [
      { name: 'ask_user', id: 'ask', arguments: { questions: [question] }, status: 'success' },
    ] }),
    row('reply', 'discussion.speech', { invocationId, text: '将补充游览路线。' }),
  ];
  const interactions: Interaction[] = [{
    id: 'question', source: 'analysis', kind: 'business', title: '需要你的回答',
    revision: 2, status: 'Consumed', questions: [question], answer: { q: { text: '游客' } },
  }];
  const discussion = [{ ...row('foreign', 'discussion.speech', { text: '其他节点' }), nodeInvocationId: 'design' }];
  const html = renderToStaticMarkup(createElement(ProcessView, {
    entries, discussion, interactions, slotId: 'analysis', brief: '介绍西湖',
  }));
  assert.match(html, /process-user.*介绍西湖.*主持人.*目标读者.*process-user.*游客.*将补充游览路线/s);
  assert.match(html, /向你提问/);
  assert.doesNotMatch(html, /12345678|其他节点/);
  const round = processSegments({ entries: [row('round', 'business', {
    tools: [{ id: 'r', name: 'run_round', status: 'success' }],
  })] })[0];
  assert.equal(round.kind === 'tools' && round.summary, '组织一轮讨论');
});

test('失败的提交只标记状态，折叠时不渲染大参数，后续成功单独说明', () => {
  const tools = [
    { id: 'a', name: 'finish_task', status: 'error', arguments: { outputs: { conclusion: '长正文' } },
      result: { status: 'error', code: 'UNKNOWN_OUTPUT conclusion' } },
    { id: 'b', name: 'finish_task', status: 'success' },
  ];
  const details = renderToStaticMarkup(createElement(TraceTools, { tools }));
  assert.match(details, /当前角色未声明输出字段「conclusion」/);
  assert.doesNotMatch(details, /长正文|<pre>/);
  const entries = [{ id: 'req', type: 'business', time: '', nodeInvocationId: 'slot', detail: { tools } }];
  const html = renderToStaticMarkup(createElement(ProcessView, { entries }));
  assert.match(html, /提交任务结果.*1 次失败.*最后一次成功/);
});

test('运行卡片只在压缩生效时显示一次，按实例筛选，不展示分段摘要', () => {
  const row = (id: string, type: string, detail: object) => ({
    id, type, nodeInvocationId: 'chat', time: '', detail: { agent: '主持人', instance: 'host', ...detail },
  });
  const entries = [
    row('first', 'business', { reply: { text: '开始' } }),
    row('summary1', 'summary', { reply: { text: '内部摘要' } }),
    row('summary2', 'summary', { reply: { text: '第二段摘要' } }),
    row('next', 'business', {
      compression: { before: 5100, after: 2100, covered: ['a', 'b'], messageCount: 4 },
      reply: { text: '继续讨论' },
    }),
    row('failed', 'business', { compression: { before: 20, after: 20, covered: [], warning: 'NO_LEGAL_CUT' } }),
    row('other', 'business', { agent: '成员', instance: 'other', reply: { text: '成员发言' } }),
  ];
  const segments = processSegments({ entries });
  assert.deepEqual(segments.map(s => s.kind), ['text', 'compression', 'text', 'text']);
  assert.equal(filterProcessSegments(segments, segments[3].speaker).length, 1);
  const html = renderToStaticMarkup(createElement(ProcessView, { entries }));
  assert.match(html, /开始.*上下文已压缩 · 4 条历史消息.*约减少 3,000 tokens.*继续讨论/s);
  // Collapsed collapsible bodies stay unmounted: the estimate detail only appears after expanding.
  assert.doesNotMatch(html, /5,100|2,100|内部摘要|第二段摘要|NO_LEGAL_CUT/);
});

test('议题列表按节点隔离，同一讨论内改名保留原顺序', () => {
  const row = (discussion: string, topic: string, text: string, nodeInvocationId = 'chat'): Trace => ({
    id: text, nodeInvocationId, type: 'discussion.topic', time: '', detail: { discussion, topic, text },
  });
  const topics = discussionTopics([
    row('a', 'T1', '旧标题'), row('a', 'T2', '布局'), row('a', 'T1', '新标题'),
    row('b', 'T1', '配色'), row('a', 'T3', '其他节点', 'other'),
  ], 'chat');
  assert.deepEqual(topics.map(topic => topic.title), ['新标题', '布局', '配色']);
});

test('议题按讨论与节点匹配裁决，终止保留已完成状态', () => {
  const rows: Trace[] = [];
  function add(type: string, topic: string, title = topic) {
    rows.push({ id: String(rows.length), nodeInvocationId: 'slot', type: 'discussion.' + type,
      detail: { discussion: 'd', topic, text: title }, time: '' });
  }
  for (const id of ['a', 'b', 'c', 'd']) add('topic', id);
  add('selection', 'a');
  add('conclusion', 'a');
  add('speech', 'b');
  add('topic', 'b', '重新命名');
  add('selection', 'c');
  const pending: Interaction = {
    kind: 'arbitration', source: 'slot', id: 'vote', status: 'Pending', title: '裁决',
    revision: 1, details: { discussion: 'd', topic: 'c' }, questions: [],
  };
  const states = (stopped = false) => discussionTopics(rows, 'slot', [pending,
    { ...pending, details: { discussion: 'other', topic: 'd' } },
  ], stopped).map(item => item.state);
  assert.deepEqual(states(), ['done', 'active', 'arbitration', 'pending']);
  assert.deepEqual(states(true), ['done', 'stopped', 'stopped', 'stopped']);
  pending.status = 'Answered';
  assert.equal(states()[2], 'active');
  add('conclusion', 'c');
  assert.equal(states()[2], 'done');
});

test('主持人与整轮成员的头像先于各自思考和正文，批量发言不重复', () => {
  const entries: Trace[] = [];
  function add(type: string, invocationId: string, detail: object) {
    entries.push({ type, id: String(entries.length), time: '', nodeInvocationId: 'slot',
      detail: { invocationId, ...detail } });
  }
  add('business', 'h', { agent: '需求主持人', instance: 'host', localThought: { reasoning: '安排' },
    tools: [{ name: 'select_speaker', id: 's', status: 'success' }] });
  add('discussion.selection', 'h', { agent: '产品', text: '**请复核**' });
  for (const name of ['产品', '设计'])
    add('business', name, { agent: name, instance: name, localThought: { reasoning: '检查' }, reply: { text: name + '回答' } });
  for (const name of ['产品', '设计'])
    add('discussion.speech', name, { role: name, text: name + '回答', round: 2 });
  const html = renderToStaticMarkup(createElement(ProcessView, { entries }));
  assert.equal(html.match(/class="[^"]*\bprocess-avatar\b/g)?.length, 3);
  assert.match(html, /需求主持人<\/strong>.*思考，选择发言人.*<strong>请复核<\/strong>.*产品<\/strong>.*第 2 轮.*思考.*产品回答.*设计<\/strong>.*第 2 轮.*思考.*设计回答/s);
  assert.doesNotMatch(html, /主持人提问 ·|产品 · 思考/);
});

test('同一成员连续换轮时新头像出现在本轮思考之前', () => {
  const entries: Trace[] = [];
  for (const round of [1, 2]) {
    const base = { time: '', nodeInvocationId: 'slot' };
    const detail = { invocationId: 'i' + round, agent: '作者', instance: 'author' };
    entries.push(
      { ...base, type: 'business', id: 'b' + round, detail: { ...detail,
        localThought: { reasoning: '准备' }, reply: { text: '回答' + round } } },
      { ...base, type: 'discussion.speech', id: 's' + round, detail: { ...detail, round, text: '回答' + round } },
    );
  }
  const html = renderToStaticMarkup(createElement(ProcessView, { entries }));
  assert.equal(html.match(/class="[^"]*\bprocess-avatar\b/g)?.length, 2);
  assert.match(html, /第 1 轮.*思考.*回答1.*第 2 轮.*思考.*回答2/s);
});

test('记忆池按帧和节点展示快照，区分空池和缺失记录', () => {
  const graph = frame('child', { nodes: [node('m', 'memory')], edges: [] }, [slot('s', 'm', 'completed')]);
  const pool = {
    frameId: 'child', nodeId: 'm', name: '设计决定', maxEntries: 20, maxChars: 5000,
    count: 1, chars: 4, entries: [{
      id: '1', text: '保留接口', writer: { nodeId: 'a', name: '设计者' }, createdAt: '2026-12-20T12:00:00Z',
    }],
  };
  const render = (mode: 'last' | 'run' | 'snapshot', memoryPools?: Snapshot['memoryPools']) =>
    renderToStaticMarkup(createElement(RunInspector, {
      projectId: 'p', runId: 'r', view: snapshot({ graph, memoryPools }), frame: graph,
      selected: 'm', refreshKey: 1, live: mode === 'run', online: true, mode, onEdgeClose: () => {},
    }));
  for (const mode of ['last', 'run', 'snapshot'] as const) {
    const html = render(mode, [{ ...pool, frameId: 'root', name: '其他帧' }, { ...pool, nodeId: 'n', name: '其他池' }, pool]);
    assert.match(html, /设计决定.*条数.*字符数.*设计者.*保留接口/s);
    const progress = (label: string, now: number, max: number) =>
      new RegExp(
        `<div(?=[^>]*data-slot="progress")(?=[^>]*role="progressbar")(?=[^>]*aria-label="${label}")(?=[^>]*aria-valuenow="${now}")(?=[^>]*aria-valuemax="${max}")[^>]*>`,
      );
    assert.match(html, progress('条数', 1, 20));
    assert.match(html, progress('字符数', 4, 5000));
    assert.match(html, /data-slot="collapsible"/);
    assert.match(html, /aria-expanded="true"/);
    assert.match(html, /data-slot="collapsible-content"/);
    assert.doesNotMatch(html, /<details/);
    if (mode === 'last') assert.doesNotMatch(html, /来自上次运行/);
    assert.doesNotMatch(html, /其他帧|其他池/);
  }
  assert.match(render('run', [{ ...pool, entries: [], count: 0, chars: 0 }]), /本次运行暂无记忆/);
  assert.match(render('last'), /未记录此记忆池/);
});

test('记忆池活动显示池名，摘要与文件读写分开计数', () => {
  const tools = [
    { id: 'r', name: 'memory_read', result: { data: { pool: '决策' } }, status: 'success' },
    { id: 'w', name: 'memory_write', arguments: { pool: '结论', text: '原始参数' }, status: 'running' },
  ];
  const html = renderToStaticMarkup(createElement(ToolActivityList, { tools }));
  assert.match(html, /读取记忆池.*决策.*写入记忆池.*结论/s);
  assert.doesNotMatch(html, /文件|原始参数/);
  assert.equal(toolGroupSummary(tools, true).summary, '正在写入记忆池 · 结论');
  assert.equal(toolGroupSummary([...tools, { id: 'g', name: 'grep' }], false).summary,
    '读取记忆池 1 次，写入记忆池 1 次，搜索内容');
  assert.equal(toolGroupSummary([...tools, { id: 'f', name: 'read_file' }], false).summary,
    '读取了 1 个文件，读取记忆池 1 次，写入记忆池 1 次');
});
