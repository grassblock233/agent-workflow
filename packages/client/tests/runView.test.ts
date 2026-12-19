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
import { TraceEntry } from '../src/run/RunTrace';
import RunInspector from '../src/run/RunInspector';
import ProcessView from '../src/run/ProcessView';
import { processSegments, filterProcessSegments, speakerLabels } from '../src/run/processModel';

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
  specifications: [],
  workflow: { name: '流程', graph: { nodes: [], edges: [] } },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: frame('root', { nodes: [], edges: [] }),
  interactions: [],
  operations: [],
  actions: [],
  artifacts: [],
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
  assert.match(html, /run-log-row is-info/);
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
      onSelect: () => {},
      onEnter: () => {},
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

test('检查器：节点显示公开过程、输入输出与子图入口，不再出现重跑或试跑', () => {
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
        onSelect: () => {},
        onEnter: () => {},
        onEdgeClose: () => {},
        ...over,
      }),
    );
  const rootHtml = render();
  assert.match(rootHtml, /编码/);
  assert.match(rootHtml, /第 2 轮/);
  assert.match(rootHtml, /写代码/);
  assert.match(rootHtml, /完成/);
  assert.match(rootHtml, /展开子图/);
  assert.match(rootHtml, /执行过程/);
  assert.match(rootHtml, /节点耗时/);
  assert.match(rootHtml, /该节点暂无模型调用记录/);
  assert.match(rootHtml, /流程 · 运行 <code title="run-1">run-1<\/code>/);
  assert.doesNotMatch(rootHtml, /从此节点运行|单节点试跑|重新运行|局部重跑/);

  // Viewing the previous round (edit + last run) marks the origin and the changed draft content.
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
    onShowCurrentDefinition: () => {},
  });
  assert.match(lastHtml, /来自上次运行/);
  assert.match(lastHtml, /草稿中的节点内容已修改/);
  assert.match(lastHtml, /查看当前定义/);

  // Snapshot reading is read-only, with no current-definition jump.
  const snapshotHtml = render({ mode: 'snapshot', live: false, online: false });
  assert.match(snapshotHtml, /只读快照/);
  assert.doesNotMatch(snapshotHtml, /查看当前定义/);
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
  // Tool groups are collapsed by default, so individual tool names are not rendered yet.
  assert.doesNotMatch(html, /read_file/);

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
        agent: '审查者',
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
        agent: '审查者',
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
