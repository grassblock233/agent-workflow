import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement, type RefObject } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Catalog, Node, ProjectInfo, PublicFrame, PublicSlot } from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import SideCard, { cardTabs, type CardTab } from '../src/projects/SideCard';
import type { EditorActions, EditorState } from '../src/workflow/Editor';
import type { RunSnapshot } from '../src/run/types';
import type { WorkbenchMode } from '../src/projects/runBinding';

const project = (): ProjectInfo =>
  ({
    id: 'project-1',
    name: '工程',
    path: '/tmp/project-1',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    workflows: [],
    agents: [],
    modules: [],
    runs: [],
    missing: [],
    workspaceVersion: 1,
  }) as ProjectInfo;

const catalog = (): Catalog =>
  ({
    providers: [],
    models: [],
    workspaces: [],
    'agent-templates': [],
    workflows: [],
  }) as unknown as Catalog;

const types = (): NodeCatalog => ({ nodes: [], operators: [], tools: [] });

const node = (id: string, type: Node['type'], label: string, config: Record<string, unknown> = {}): Node => ({
  id,
  type,
  label,
  config,
});

const frame = (id: string, nodes: Node[], slots: PublicSlot[] = []): PublicFrame => ({
  id,
  status: 'running',
  graph: { nodes, edges: [] },
  slots,
  history: [],
});

const snapshot = (graph: PublicFrame): RunSnapshot => ({
  id: 'run-1',
  version: 2,
  lastEventSeq: 2,
  status: 'completed',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: 0,
  usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
  discussion: [],
  workflow: { name: '流程', graph: graph.graph },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph,
  interactions: [],
  operations: [],
  actions: [],
  live: true,
});

const actions: EditorActions = {
  openCopy: () => undefined,
  save: async () => true,
  locate: () => undefined,
  undo: () => undefined,
  redo: () => undefined,
  cut: () => undefined,
  copy: () => undefined,
  paste: () => undefined,
  selectAll: () => undefined,
  discard: () => undefined,
  addNode: () => undefined,
  updateNode: () => undefined,
  removeSelected: () => undefined,
  duplicateSelected: () => undefined,
  addLink: () => undefined,
  deletePort: () => undefined,
  rename: () => undefined,
  enter: () => undefined,
  navigate: () => undefined,
  select: () => undefined,
};

type RenderOptions = {
  tab?: CardTab;
  mode?: 'edit' | 'running' | 'snapshot';
  snapshot?: boolean;
  locked?: boolean;
  view?: RunSnapshot;
  frame?: PublicFrame;
  selected?: string;
  state?: EditorState;
  lastView?: RunSnapshot;
  runId?: string;
  onEnter?: (nodeId: string) => void;
};

function sideCardProps(over: RenderOptions) {
  const mode = over.mode ?? 'edit';
  const viewMode: WorkbenchMode = mode === 'running' ? 'run' : mode;
  return {
    collapsed: false,
    tab: over.tab ?? 'nodes',
    project: project(),
    projectId: 'project-1',
    catalog: catalog(),
    types: types(),
    mode: viewMode,
    snapshot: over.snapshot ?? mode === 'snapshot',
    locked: over.locked ?? mode !== 'edit',
    ...(over.state ? { state: over.state } : {}),
    actions,
    ...(over.runId ? { runId: over.runId } : {}),
    ...(over.view ? { view: over.view } : {}),
    ...(over.frame && over.view ? { frameId: over.frame.id, frames: over.frame === over.view.graph ? [over.frame] : [over.view.graph, over.frame] } : {}),
    ...(over.selected ? { selected: over.selected } : {}),
    ...(over.lastView ? { lastView: over.lastView } : {}),
    ...(over.onEnter ? { onEnter: over.onEnter } : {}),
    refreshKey: 2,
    live: mode === 'running',
    online: mode === 'running',
    gitRefreshKey: 0,
    panelRef: { current: null } as RefObject<HTMLElement | null>,
    onTab: () => undefined,
    onCollapse: () => undefined,
    onSelect: () => undefined,
  };
}

function render(over: RenderOptions) {
  return renderToStaticMarkup(createElement(SideCard, sideCardProps(over)));
}

test('侧卡页签按 节点/属性/运行/Git 排列；快照隐藏 Git', () => {
  assert.deepEqual(
    cardTabs.map((tab) => [tab.id, tab.label]),
    [
      ['nodes', '节点'],
      ['properties', '属性'],
      ['run', '运行'],
      ['git', 'Git'],
    ],
  );
  const html = render({ tab: 'nodes' });
  const order = ['节点', '属性', '运行', 'Git'];
  let last = -1;
  for (const label of order) {
    const index = html.indexOf('>' + label + '<');
    assert.ok(index > last, label + ' should appear in order');
    last = index;
  }
  const snap = render({ tab: 'nodes', mode: 'snapshot', snapshot: true });
  assert.doesNotMatch(snap, />Git</);
  assert.match(snap, /只读快照不显示添加节点目录/);
  assert.match(snap, />运行</);
});

test('编辑/执行期间节点目录可浏览但禁用添加', () => {
  const state: EditorState = {
    draft: { name: '流程', graph: { nodes: [], edges: [] } },
    graph: { nodes: [], edges: [] },
    selection: [],
    path: [],
    canUndo: false,
    canRedo: false,
    dirty: false,
    busy: false,
    clipboardReady: false,
  };
  const html = render({ tab: 'nodes', mode: 'running', locked: true, state });
  assert.match(html, /节点目录（只读）/);
  const edit = render({ tab: 'nodes', mode: 'edit', locked: false, state });
  assert.match(edit, /添加节点/);
});

test('属性页在编辑态可编辑，在执行/快照态只读并隐藏复制删除', () => {
  const draftNode = node('n1', 'text', '文本', { value: '草稿内容' });
  const state: EditorState = {
    draft: { name: '流程', graph: { nodes: [draftNode], edges: [] } },
    graph: { nodes: [draftNode], edges: [] },
    selected: 'n1',
    node: draftNode,
    selection: ['n1'],
    path: [],
    canUndo: false,
    canRedo: false,
    dirty: false,
    busy: false,
    clipboardReady: false,
  };
  const edit = render({ tab: 'properties', mode: 'edit', locked: false, state });
  assert.match(edit, /节点属性/);
  assert.match(edit, /草稿内容/);
  assert.match(edit, /复制节点/);
  assert.match(edit, /删除节点/);

  // Run-time public configuration is shown read-only with no duplicate/remove controls.
  const runNode = node('n1', 'text', '文本', { value: '运行时值' });
  const runFrame = frame('root', [runNode], [{ id: 's1', node: 'n1', status: 'running', round: 1 }]);
  const view = snapshot(runFrame);
  const run = render({ tab: 'properties', mode: 'running', view, frame: runFrame, selected: 'n1' });
  assert.match(run, /节点属性 · 运行配置/);
  assert.match(run, /只读/);
  assert.match(run, /运行时值/);
  assert.doesNotMatch(run, /复制节点|删除节点/);
  const snap = render({ tab: 'properties', mode: 'snapshot', snapshot: true, view, frame: runFrame, selected: 'n1' });
  assert.match(snap, /以下为当时公开配置，只读/);
});

test('子工作流尚未执行时，属性和运行页都展示子图节点的只读表单', () => {
  const root = frame('root', [node('n1', 'constant', '父节点', { value: '父图值' })]);
  const inlineGraph = frame('child', [node('n1', 'constant', '子节点', { value: '子图值' })]).graph;
  for (const mode of ['running', 'snapshot'] as const) {
    for (const tab of ['properties', 'run'] as const) {
      const props = sideCardProps({ mode, tab, view: snapshot(root), frame: root, selected: 'n1' });
      const html = renderToStaticMarkup(createElement(SideCard, { ...props, inlineGraph }));
      assert.match(html, /子工作流尚未执行/);
      assert.match(html, /<fieldset[^>]*disabled/);
      assert.match(html, /常量值/);
      assert.match(html, /子图值/);
      assert.doesNotMatch(html, /父图值|<pre>|复制节点|删除节点/);
    }
  }
});

test('只读快照的属性页可在禁用字段之外进入子图', async (t) => {
  const subgraph = node('analysis', 'subgraph', '需求分析', { graph: { nodes: [], edges: [] } });
  const rootFrame = frame('root', [subgraph], [
    { id: 'slot-analysis', node: 'analysis', status: 'completed', round: 1 },
  ]);
  const view = snapshot(rootFrame);
  const over: RenderOptions = {
    tab: 'properties',
    mode: 'snapshot',
    snapshot: true,
    view,
    frame: rootFrame,
    selected: 'analysis',
  };
  const html = render(over);
  assert.match(html, /<fieldset class="properties" disabled=""/);
  assert.match(html, /<\/fieldset><button type="button">进入子图<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*disabled[^>]*>进入子图<\/button>/);

  // The navigation button stays usable even though the rest of the read-only form is disabled.
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/' });
  const { document } = dom.window;
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const globals = {
    window: dom.window,
    document,
    localStorage: dom.window.localStorage,
    ResizeObserver: ResizeObserverStub,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const { createRoot } = await import('react-dom/client');
  const main = document.querySelector('main')!;
  const root = createRoot(main);
  const entered: string[] = [];
  try {
    await act(async () => {
      root.render(
        createElement(SideCard, sideCardProps({ ...over, onEnter: (id) => entered.push(id) })),
      );
    });
    const button = [...main.querySelectorAll('button')].find((item) => item.textContent === '进入子图');
    assert.ok(button);
    assert.equal(button.closest('fieldset'), null);
    await act(async () => button.click());
    assert.deepEqual(entered, ['analysis']);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('运行页：编辑态无记录时显示说明；有上一轮时展示过程且无重跑按钮；执行态展示节点过程', () => {
  const empty = render({ tab: 'run', mode: 'edit' });
  assert.match(empty, /class="studio-empty"><i class="bi bi-play-fill"/);
  assert.match(empty, /运行工作流后，在画布上选择节点即可查看执行过程。/);

  const runNode = node('a', 'agent', '编码');
  const runFrame = frame('root', [runNode], [
    { id: 'slot-a', node: 'a', status: 'completed', round: 2, input: { task: '写代码' }, output: { text: '完成' } },
  ]);
  const view = snapshot(runFrame);
  const nested = snapshot(frame('parent', [], [{ id: 'module', node: 'm', status: 'running', round: 1, child: runFrame }]));
  for (const mode of ['running', 'snapshot'] as const) {
    const html = render({ tab: 'run', mode, view: nested, frame: runFrame, selected: 'a' });
    assert.doesNotMatch(html, /执行帧|选择子图帧|子图 1/);
    assert.match(html, /编码/);
  }
  const unselected = render({ tab: 'run', mode: 'running', view, frame: runFrame });
  assert.match(unselected, /class="studio-empty"><i class="bi bi-play-fill"/);
  assert.match(unselected, /在画布上选择一个节点后，这里会显示它的执行过程。/);
  const last = render({
    tab: 'run',
    mode: 'edit',
    lastView: view,
    selected: 'a',
    state: {
      draft: { name: '流程', graph: runFrame.graph },
      graph: runFrame.graph,
      selected: 'a',
      node: runNode,
      selection: ['a'],
      path: [],
      canUndo: false,
      canRedo: false,
      dirty: false,
      busy: false,
      clipboardReady: false,
    },
  });
  assert.doesNotMatch(last, /run-inspector-origin|以下为该工作流上一轮的实际记录/);
  assert.match(last, /编码/);
  assert.doesNotMatch(last, /运行详情|run-diagnostics/);
  assert.doesNotMatch(last, /写代码/);
  assert.doesNotMatch(last, /从此节点运行|单节点试跑|重新运行/);

  const live = render({ tab: 'run', mode: 'running', view, frame: runFrame, selected: 'a' });
  assert.match(live, /执行过程/);
  assert.doesNotMatch(live, /运行详情|run-diagnostics/);
  assert.doesNotMatch(live, /节点耗时/);
  assert.doesNotMatch(live, /从此节点运行|单节点试跑|重新运行/);

  const snap = render({ tab: 'run', mode: 'snapshot', snapshot: true, view, frame: runFrame, selected: 'a' });
  assert.match(snap, /只读快照/);
  assert.match(snap, /执行过程/);
});

test('Git 页签渲染只读变更面板；快照中不挂载 Git', () => {
  const html = render({ tab: 'git', mode: 'edit', locked: false });
  assert.match(html, /aria-label="Git 变更"/);
  assert.match(html, /Git 变更/);
  const snap = render({ tab: 'git', mode: 'snapshot', snapshot: true });
  assert.doesNotMatch(snap, /aria-label="Git 变更"/);
  // Hidden Git tab falls back to a readable tab instead of rendering nothing.
  assert.match(snap, /节点属性|在画布上选择节点/);
});
