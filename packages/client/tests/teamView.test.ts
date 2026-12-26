import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type RefObject } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  Catalog,
  Node,
  ProjectInfo,
  PublicFrame,
  Snapshot,
  TeamBoardView,
  TeamTaskView,
} from '@weave/contracts';
import type { NodeCatalog } from '../src/api/index';
import type { RunSnapshot } from '../src/run/types';
import SideCard from '../src/projects/SideCard';
import RunInspector from '../src/run/RunInspector';
import TeamWorkspace from '../src/run/TeamWorkspace';
import { teamEdgePath } from '../src/workflow/Canvas';
import {
  TeamEdgeInspector,
  TeamMessageList,
  TeamRunInspector,
  type TeamSideContext,
} from '../src/run/TeamInspector';
import { TeamDetails, TeamMessages, TeamTaskList } from '../src/run/TeamWorkspace';
import {
  TEAM_ORCHESTRATOR_ID,
  buildTeamGraphModel,
  resolveTeamSelection,
  selectedTeamEdge,
  selectedTeamNode,
  teamMessages,
  type TeamEntry,
  type TeamMember,
  type TeamPlan,
  type TeamTab,
} from '../src/run/teamLogic';
import type { CanvasMemory } from '../src/workflow/viewport';

const supervisor: Node = {
  id: 'supervisor-node',
  type: 'agent',
  label: '编排器',
  config: { mode: 'supervisor', template: 'super-agent', inputs: [{ id: 'design', label: '设计规格' }] },
};

const member = (id: string, name: string, status: TeamMember['status'] = 'idle'): TeamMember => ({
  id,
  instance: 'inst-' + id,
  name,
  status,
  template: 'executor',
  source: 'plan',
});

const task = (over: Partial<TeamTaskView> & { id: string; title: string; member: string }): TeamTaskView => ({
  description: '描述 ' + over.title,
  depends: [],
  tree: 'tree-' + over.member,
  target: '范围 ' + over.title,
  verification: '核验 ' + over.title,
  revision: 1,
  ...over,
});

const plan = (version: number, over: Partial<TeamPlan> = {}): TeamPlan => ({
  id: 'plan-' + version,
  version,
  slot: 'slot-1',
  reason: '先迁移再接口，最后集成测试',
  digest: 'digest-' + version,
  invocation: 'inv-plan-' + version,
  decision: { kind: 'approved', opinion: '按计划执行' },
  members: [
    { name: '数据库开发', template: 'executor' },
    { name: '后端开发', template: 'executor' },
    { name: '前端开发', template: 'executor' },
    { name: '测试', template: 'executor' },
  ],
  tasks: [
    task({ id: 'A', title: '数据库迁移', member: '数据库开发' }),
    task({ id: 'B', title: '后端接口', member: '后端开发', depends: ['A'] }),
    task({ id: 'C', title: '前端页面', member: '前端开发' }),
    task({ id: 'D', title: '集成测试', member: '测试', depends: ['B', 'C'] }),
  ],
  ...over,
});

const team = (over: Partial<TeamEntry> = {}): TeamEntry => ({
  id: 'team-gen1',
  generation: 1,
  version: 1,
  status: 'active',
  wakes: 0,
  coordinated: true,
  invocations: ['inv-consult-1'],
  members: [
    member('m-db', '数据库开发', 'idle'),
    member('m-api', '后端开发', 'running'),
    member('m-ui', '前端开发', 'waiting'),
    member('m-test', '测试', 'idle'),
  ],
  tasks: [
    task({
      id: 'A', title: '数据库迁移', member: '数据库开发', owner: 'm-db', sha: 'sha-a',
      source: 'plan', revision: 3, verification: '迁移脚本可重放', target: '数据库 schema',
    }),
    task({
      id: 'B', title: '后端接口', member: '后端开发', owner: 'm-api', depends: ['A'], assignment: 'as-b',
      source: 'supplement', creator: 'm-db', basis: 'A', revision: 2, verification: '接口测试通过',
      target: '登录接口', wait: '等待并发名额',
    }),
    task({
      id: 'C', title: '前端页面', member: '前端开发', owner: 'm-ui', assignment: 'as-c', revision: 1, verification: '页面可用',
      target: '登录页',
    }),
    task({
      id: 'D', title: '集成测试', member: '测试', depends: ['B', 'C'], revision: 1, verification: '端到端通过',
      target: '全链路',
    }),
  ],
  assignments: [
    { id: 'as-a', member: 'm-db', task: 'A', started: 1, ended: 2, text: '完成', sha: 'sha-a' },
    { id: 'as-b', member: 'm-api', task: 'B', started: 3 },
  ],
  messages: [
    { id: 'msg-1', from: 'user', to: 'm-api', sequence: 1, body: '请补充登录兼容测试', wake: true, kind: 'user' },
    {
      id: 'msg-2', from: 'm-api', to: 'm-test', sequence: 2, body: '接口已就绪，请核验', wake: false,
      delivered: 'inv-work-2', replyTo: 'msg-1', task: 'B',
    },
    { id: 'msg-3', from: 'm-test', to: 'supervisor-instance', sequence: 3, body: '收到，开始核验', wake: true },
  ],
  ...over,
});

const board = (over: Partial<TeamBoardView> = {}): TeamBoardView => ({
  frame: 'frame-root',
  owner: 'supervisor-node',
  instance: 'supervisor-instance',
  plans: [plan(1)],
  teams: [team()],
  trees: [
    { id: 'tree-后端开发', generation: 1, version: 1, branch: 'weave/api', path: '/tmp/api', head: 'def', writer: 'as-b' },
  ],
  ...over,
});

const frame: PublicFrame = {
  id: 'frame-root',
  status: 'running',
  graph: { nodes: [supervisor], edges: [] },
  slots: [{ id: 'slot-1', node: 'supervisor-node', status: 'running', round: 1 }],
  history: [],
};

const snapshot = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({
  id: 'run-1',
  version: 5,
  lastEventSeq: 10,
  status: 'running',
  title: '一次运行',
  workspaceId: 'project-1',
  workflowId: 'wf-1',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:01:00.000Z',
  pending: 0,
  usage: { input: 0, output: 0, cachedInput: 0, incomplete: false, cacheUnknown: false },
  discussion: [],
  workflow: { name: '主流程', graph: frame.graph },
  workspace: { name: '工程', path: '/tmp/project-1', grants: {} },
  graph: frame,
  interactions: [],
  operations: [],
  actions: [],
  live: true,
  ...over,
});

const modelFor = (b: TeamBoardView) => {
  const selection = resolveTeamSelection(b, { follow: true });
  return buildTeamGraphModel({
    board: b,
    plan: selection.plan,
    team: selection.team,
    ownerNode: supervisor,
    frame,
    runStatus: 'running',
    preview: selection.preview,
  });
};

function contextFor(over: Partial<TeamSideContext> = {}): TeamSideContext {
  const b = board();
  const selection = resolveTeamSelection(b, { follow: true });
  const model = modelFor(b);
  return {
    projectId: 'project-1',
    runId: 'run-1',
    view: snapshot(),
    parentFrame: frame,
    frameId: 'frame-root',
    board: b,
    plan: selection.plan,
    team: selection.team,
    model,
    owner: 'supervisor-node',
    preview: false,
    source: 'live',
    live: true,
    online: true,
    runStatus: 'running',
    refreshKey: 5,
    ...over,
  };
}

function renderInspector(over: Partial<TeamSideContext> = {}, selectedId = 'm-api', Inspector = TeamRunInspector) {
  const context = contextFor(over);
  const selected = selectedTeamNode(context.model, selectedId);
  assert.ok(selected, 'selected team node');
  return renderToStaticMarkup(createElement(Inspector, { context, selected }));
}

test('依赖箭头侧卡：任务对、依赖状态、阻塞原因、定位任务与负责人入口', () => {
  const context = contextFor();
  const model = context.model;
  const edge = selectedTeamEdge(model, model.edges[0].key)!.edge;
  const html = renderToStaticMarkup(createElement(TeamEdgeInspector, { context, edge }));
  assert.match(html, /class="[^"]*run-inspector[^"]*team-edge-detail/);
  assert.match(html, /data-edge-key="m-db-&gt;m-api"/);
  assert.match(html, /任务依赖/);
  assert.match(html, /数据库迁移/);
  assert.match(html, /后端接口/);
  assert.match(html, /依赖状态：/);
  assert.match(html, /前置任务已核验/);
  assert.match(html, /阻塞原因：/);
  assert.match(html, /无/);
  assert.match(html, /定位到任务/);
  assert.match(html, /team-member-link[^"]*"[^>]*>数据库开发</);
  assert.match(html, /team-member-link[^"]*"[^>]*>后端开发</);
  assert.match(html, /反向依赖（保留，调度依据任务图）|正向依赖/);

  // A blocked dependency lists both states and the concrete reason.
  const blockedTeam = team({
    tasks: team().tasks.map((entry) =>
      entry.id === 'B' ? { ...entry, blocker: '外部依赖失败', wait: undefined } : entry,
    ),
  });
  const blockedBoard = board({ teams: [blockedTeam] });
  const blockedSelection = resolveTeamSelection(blockedBoard, { follow: true });
  const blockedModel = buildTeamGraphModel({
    board: blockedBoard, plan: blockedSelection.plan, team: blockedTeam, ownerNode: supervisor, frame, runStatus: 'running',
  });
  const blockedContext: TeamSideContext = {
    ...contextFor(),
    board: blockedBoard,
    team: blockedTeam,
    model: blockedModel,
  };
  const blockedEdge = selectedTeamEdge(blockedModel, blockedModel.edges[0].key)!.edge;
  const blockedHtml = renderToStaticMarkup(
    createElement(TeamEdgeInspector, { context: blockedContext, edge: blockedEdge }),
  );
  assert.match(blockedHtml, /阻塞原因：<\/small>外部依赖失败/);
  assert.match(blockedHtml, /team-task-status[^"]*is-verified"[^>]*>已核验/);
  assert.match(blockedHtml, /team-task-status[^"]*is-blocked"[^>]*>阻塞/);
});

test('任务：标题/状态/实际负责人/前置/阻塞原因，展开详情与只读限制', () => {
  const b = board();
  const t = team();
  const html = renderToStaticMarkup(
    createElement(TeamTaskList, {
      tasks: t.tasks,
      board: b,
      plan: plan(1),
      team: t,
      preview: false,
      taskFocus: { id: 'D', at: 2 },
    }),
  );
  assert.match(html, /class="team-task-list\b/);
  assert.match(html, /共享任务板/);
  assert.doesNotMatch(html, /只读|修订|创建者/);
  assert.match(html, /数据库迁移/);
  assert.match(html, /后端接口/);
  assert.match(html, /集成测试/);
  assert.match(html, /team-task-status[^"]*is-verified"[^>]*>已核验/);
  assert.match(html, /team-task-status[^"]*is-running"[^>]*>执行中/);
  assert.match(html, /team-task-status[^"]*is-waiting"[^>]*>等待/);
  assert.match(html, /team-task-status[^"]*is-unclaimed"[^>]*>待认领/);
  assert.match(html, /team-member-link team-task-owner[^"]*"[^>]*>后端开发</);
  assert.match(html, /待认领/);
  assert.match(html, /拟派：测试/);
  assert.match(html, /前置：数据库迁移/);
  assert.match(html, /前置：后端接口、前端页面/);
  assert.match(html, /等待并发名额/);
  // Focused task is open and carries its full read-only detail.
  assert.match(html, /team-task-item[^"]*is-focused[^"]*"[^>]*data-task-id="D"/);
  assert.match(html, /aria-expanded="true"/);
  assert.doesNotMatch(html, /依赖关系|后续任务/);
  assert.match(html, /team-task-fold[^"]*"[^>]*\binert\b/);
  assert.match(html, /登录接口/);
  assert.match(html, /tree-后端开发/);
  assert.match(html, /分支 weave\/api/);
  assert.match(html, /接口测试通过/);
  assert.match(html, /尚未核验/);
  assert.match(html, /依据/);
  assert.match(html, /数据库迁移（A）/);
  assert.doesNotMatch(html, /<select|<input|<textarea|contenteditable/);
  assert.doesNotMatch(html, /在团队图中查看负责人/);

  // Preview tasks show unclaimed actual owners and proposed assignees.
  const previewBoard = board({ plans: [plan(1, { decision: undefined })], teams: [] });
  const previewHtml = renderToStaticMarkup(
    createElement(TeamTaskList, {
      tasks: plan(1).tasks,
      board: previewBoard,
      plan: plan(1),
      preview: true,
    }),
  );
  assert.match(previewHtml, /待认领/);
  assert.match(previewHtml, /拟派：<button[^>]*>数据库开发<\/button>/);
  assert.doesNotMatch(previewHtml, /已核验/);
});

test('消息页签：按发送者/接收者筛选，解析成员名/编排器/用户/宿主，区分投递/领取/唤醒/回复/任务', () => {
  const b = board();
  const t = team();
  const html = renderToStaticMarkup(createElement(TeamMessages, { team: t, board: b, preview: false }));
  assert.match(html, /class="team-messages\b/);
  assert.match(html, /aria-label="按发送者筛选"/);
  assert.match(html, /aria-label="按接收者筛选"/);
  assert.doesNotMatch(html, /集中展示当前代次|team-message-badge/);
  assert.match(html, /team-message-route.*team-text.*team-message-meta/s);
  assert.match(html, /用户/);
  assert.match(html, /后端开发/);
  assert.match(html, /测试/);
  assert.match(html, /编排器/);
  assert.match(html, /待领取/);
  assert.match(html, /已领取/);
  assert.match(html, /唤醒/);
  assert.match(html, /仅通知/);
  assert.match(html, /回复 #1/);
  assert.match(html, /任务 后端接口/);
  assert.match(html, /接口已就绪，请核验/);
  assert.doesNotMatch(html, /localThought|systemPrompt|隐藏推理/);

  const previewHtml = renderToStaticMarkup(
    createElement(TeamMessages, { team: undefined, board: board({ teams: [] }), preview: true }),
  );
  assert.match(previewHtml, /计划预览没有消息记录/);
  assert.doesNotMatch(previewHtml, /按发送者筛选/);

  // Shared list helper resolves all four party kinds and delivery states.
  const views = teamMessages(t, { board: b });
  const listHtml = renderToStaticMarkup(createElement(TeamMessageList, { messages: views }));
  assert.match(listHtml, /data-party="user"/);
  assert.match(listHtml, /data-party="orchestrator"/);
  assert.match(listHtml, /data-delivery="pending"/);
  assert.match(listHtml, /data-delivery="claimed"/);
});

test('团队图始终显示画布和共享面包屑，版本、更新提示和空态只在侧卡', () => {
  const context = contextFor();
  const state = { owner: supervisor.id, frameId: frame.id, open: true, follow: true, tab: 'tasks' as const };
  const onChange = () => undefined;
  const html = renderToStaticMarkup(
    createElement(TeamWorkspace, {
      ...context,
      active: true,
      state,
      crumbs: [
        { key: 'root', label: '主流程', frameId: frame.id },
        { key: 'team', label: '编排并执行', current: true },
      ],
      nodeTypes: { nodes: [], operators: [], tools: [] } as NodeCatalog,
      memory: new Map<string, CanvasMemory>(),
      onExit: () => undefined,
      onChange,
    }),
  );
  assert.match(html, /class="canvas-bar run-breadcrumb team-breadcrumb\b/);
  assert.match(html, /aria-label="团队路径"/);
  assert.match(html, /主流程/);
  assert.match(html, /aria-current="page"[^>]*>\s*<span[^>]*>编排并执行<\/span>/);
  assert.match(html, /class="team-graph\b/);
  assert.doesNotMatch(html, /hidden=""|team-bar|team-selectors|任务|team-messages|team-graph-empty/);

  const details = renderToStaticMarkup(createElement(TeamDetails, { context, state, onChange }));
  assert.doesNotMatch(details, /计划版本|计划 v|先迁移再接口/);
  assert.match(details, /aria-label="团队代次"/);
  assert.doesNotMatch(details, /跟随最新/);
  assert.match(details, /第 1 代 · 执行中/);
  assert.match(details, /team-roster.*编排器.*后端开发/s);

  const twoPlans = board({ plans: [plan(1), plan(2, { decision: undefined })] });
  const oldHtml = renderToStaticMarkup(
    createElement(TeamDetails, {
      context: { ...context, board: twoPlans },
      state: { ...state, follow: false, pin: { teamId: 'team-gen1' } },
      onChange,
    }),
  );
  assert.doesNotMatch(oldHtml, /跟随最新/);
  assert.match(oldHtml, /有更新：新计划/);
  assert.match(oldHtml, /第 1 代/);

  const empty = contextFor({
    runId: undefined, board: undefined, plan: undefined, team: undefined,
    model: buildTeamGraphModel({ ownerNode: supervisor }), source: 'none', live: false,
  });
  const emptyHtml = renderToStaticMarkup(createElement(TeamDetails, { context: empty, state, onChange }));
  assert.match(emptyHtml, /尚未生成团队/);
  assert.doesNotMatch(emptyHtml, /team-selectors/);
  assert.match(renderInspector(empty, TEAM_ORCHESTRATOR_ID, TeamRunInspector), /运行工作流后，在画布上选择节点/);
});

test('同列正向依赖垂直向下，返回线沿右侧圆角绕行，跨层依赖从外侧经过', () => {
  assert.equal(teamEdgePath(100, 200, 100, 260), 'M 100 200 V 260');
  const back = teamEdgePath(232, 360, 242, 200, { side: true });
  assert.match(back, /^M 232 360 H 266 Q 276 360 276 350 V 210 Q 276 200 266 200 H 242$/);
  assert.match(teamEdgePath(100, 200, 100, 500, { lane: -162 }), /Q -62 224 -62 234 V 470/);
  assert.match(teamEdgePath(100, 500, 280, 200, { lane: 342 }), /Q 442 524 442 514 V 190/);
});

test('团队侧卡复用普通节点过程，任务、消息和依赖详情独立显示', () => {
  const context = contextFor();
  const model = context.model;
  const project = (): ProjectInfo =>
    ({
      id: 'project-1', name: '工程', path: '/tmp/project-1', createdAt: '', updatedAt: '',
      workflows: [], agents: [], modules: [], runs: [], missing: [], workspaceVersion: 1,
    }) as ProjectInfo;
  const renderCard = (selected?: string, edge?: boolean, tab?: TeamTab, collapsed = false) =>
    renderToStaticMarkup(
      createElement(SideCard, {
        collapsed,
        tab: 'nodes',
        project: project(),
        projectId: 'project-1',
        catalog: { providers: [], models: [], workspaces: [], 'agent-templates': [], workflows: [] } as unknown as Catalog,
        types: { nodes: [], operators: [], tools: [] },
        mode: 'run',
        snapshot: false,
        locked: true,
        view: snapshot(),
        frameId: 'frame-root',
        selected,
        refreshKey: 5,
        live: true,
        online: true,
        gitRefreshKey: 0,
        panelRef: { current: null } as RefObject<HTMLElement | null>,
        onTab: () => undefined,
        onCollapse: () => undefined,
        onSelect: () => undefined,
        team: {
          context,
          state: { owner: supervisor.id, tab },
          onChange: () => undefined,
          ...(selected ? { selected: selectedTeamNode(model, selected)! } : {}),
          ...(edge ? { edge: selectedTeamEdge(model, model.edges[0].key)!.edge } : {}),
        },
      }),
    );
  const memberHtml = renderCard('m-api');
  for (const output of [memberHtml, renderCard(TEAM_ORCHESTRATOR_ID)]) {
    assert.match(output, /class="[^"]*run-inspector[^"]*run-node/);
    assert.match(output, /class="[^"]*run-node-filter[^"]*"/);
    assert.match(output, /class="[^"]*run-conversation[^"]*"/);
    assert.match(output, /aria-label="节点公开过程"/);
    assert.doesNotMatch(output, /当前等待与阻塞|相关消息|team-send|公开执行记录/);
  }
  assert.match(memberHtml, /后端开发/);
  assert.match(renderCard(TEAM_ORCHESTRATOR_ID), /编排并执行/);
  // 所有团队页签保持挂载；未激活面板隐藏且不可聚焦，内容仍保留在 DOM 中。
  const tabPanels = (html: string) =>
    [...html.matchAll(/<div[^>]*data-slot="tabs-content"[^>]*>/g)].map(([tag]) => tag);
  const memberPanels = tabPanels(memberHtml);
  assert.equal(memberPanels.length, 4);
  assert.equal(
    memberPanels.filter(
      (tag) => /\shidden=""/.test(tag) && /\sinert=""/.test(tag) && /tabindex="-1"/.test(tag),
    ).length,
    3,
  );
  assert.ok(memberPanels.some((tag) => !/\shidden=""/.test(tag) && /id="studio-card-body"/.test(tag)));
  assert.match(memberHtml, /team-selectors/);
  // 卡片收起时内容仍挂载在 DOM 中，由 data-collapsed / inert 让它不可见、不可聚焦。
  const collapsedCard = renderCard('m-api', false, 'run', true);
  assert.match(collapsedCard, /process-view/);
  const cardTag = collapsedCard.match(/<div[^>]*\bstudio-card\b[^>]*>/)?.[0] ?? '';
  assert.match(cardTag, /data-collapsed="true"/);
  assert.match(cardTag, /inert=""/);
  assert.match(renderCard('m-api', false, 'team'), /team-roster/);
  assert.match(renderCard('m-api', false, 'tasks'), /共享任务板/);
  assert.doesNotMatch(renderCard('m-api', false, 'messages'), /收件人|textarea|team-send/);
  const edgeHtml = renderCard(undefined, true);
  assert.match(edgeHtml, /class="[^"]*run-inspector[^"]*team-edge-detail/);
  assert.match(edgeHtml, /定位到任务/);
  const emptyHtml = renderCard();
  assert.match(emptyHtml, /在画布上选择一个节点/);

  const runHtml = renderToStaticMarkup(
    createElement(RunInspector, {
      projectId: 'project-1',
      runId: 'run-1',
      view: snapshot(),
      frame,
      selected: 'supervisor-node',
      refreshKey: 5,
      live: true,
      online: true,
      mode: 'run',
      onEdgeClose: () => undefined,
      nodes: { nodes: [], operators: [], tools: [] },
    }),
  );
  assert.match(runHtml, /编排并执行/);
  assert.doesNotMatch(runHtml, /进入团队/);
  assert.doesNotMatch(runHtml, /team-view|team-diagram|团队图/);
  const snapshotHtml = renderToStaticMarkup(
    createElement(RunInspector, {
      projectId: 'project-1',
      runId: 'run-1',
      view: snapshot({ status: 'completed' }),
      frame: { ...frame, status: 'completed' },
      selected: 'supervisor-node',
      refreshKey: 5,
      live: false,
      online: false,
      mode: 'snapshot',
      onEdgeClose: () => undefined,
      nodes: { nodes: [], operators: [], tools: [] },
    }),
  );
  assert.match(snapshotHtml, /只读快照/);
  assert.doesNotMatch(snapshotHtml, /进入团队/);
});
