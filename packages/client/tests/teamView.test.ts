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
  TeamInspector,
  TeamMessageList,
  TeamRunInspector,
  TeamSendArea,
  type TeamSideContext,
} from '../src/run/TeamInspector';
import { TeamDetails, TeamMessages, TeamTaskList } from '../src/run/TeamWorkspace';
import {
  TEAM_EDGE_OFFSET,
  TEAM_ORCHESTRATOR_ID,
  buildTeamGraphModel,
  resolveTeamSelection,
  selectedTeamEdge,
  selectedTeamNode,
  teamMessages,
  teamDraftKey,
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
    drafts: new Map(),
    ...over,
  };
}

function renderInspector(over: Partial<TeamSideContext> = {}, selectedId = 'm-api', Inspector = TeamSendArea) {
  const context = contextFor(over);
  const selected = selectedTeamNode(context.model, selectedId);
  assert.ok(selected, 'selected team node');
  return renderToStaticMarkup(createElement(Inspector, { context, selected }));
}

test('团队页展示选中成员的任务与相关消息，消息页单独提供发送区', () => {
  const html = renderInspector({}, 'm-api', TeamInspector);
  assert.match(html, /class="run-inspector team-inspector"/);
  assert.match(html, /data-team-node="m-api"/);
  assert.match(html, /后端开发/);
  assert.match(html, /当前任务与等待原因/);
  assert.match(html, /后端接口/);
  assert.match(html, /等待并发名额/);
  assert.doesNotMatch(html, /process-view|team-send/);
  assert.match(html, /相关消息/);
  assert.match(html, /请补充登录兼容测试/);
  assert.match(html, /接口已就绪，请核验/);
  const send = renderInspector();
  assert.match(send, /class="team-send"/);
  assert.match(send, /收件人：后端开发（成员）/);
  assert.match(send, /aria-label="消息内容"/);
  assert.match(send, /aria-label="唤醒收件人（需要回复）"/);
  assert.match(send, /aria-label="发送消息"/);
  assert.match(send, /发送只表示收件箱接受/);
  assert.doesNotMatch(html, /class="team-view"|team-diagram|内嵌/);
  // Member public process never includes local thoughts or system prompts in the rendered shell.
  assert.doesNotMatch(html, /localThought|systemPrompt|隐藏推理/);
});

test('成员空闲说明与普通节点状态；计划预览禁用发送且标明拟派成员', () => {
  const idle = renderInspector({}, TEAM_ORCHESTRATOR_ID);
  assert.match(renderInspector({}, TEAM_ORCHESTRATOR_ID, TeamInspector), /当前等待与阻塞/);
  assert.match(idle, /收件人：编排器/);
  assert.match(idle, /class="team-send"/);

  const previewBoard = board({ plans: [plan(1, { decision: undefined })], teams: [] });
  const selection = resolveTeamSelection(previewBoard, { follow: true });
  const previewModel = buildTeamGraphModel({
    board: previewBoard,
    plan: selection.plan,
    team: undefined,
    ownerNode: supervisor,
    frame,
    preview: true,
  });
  const previewContext: TeamSideContext = {
    ...contextFor(),
    plan: selection.plan,
    team: undefined,
    model: previewModel,
    preview: true,
    board: previewBoard,
  };
  const previewMember = selectedTeamNode(previewModel, previewModel.members[1].id)!;
  const details = renderToStaticMarkup(
    createElement(TeamInspector, { context: previewContext, selected: previewMember }),
  );
  const previewHtml = renderInspector(previewContext, previewMember.id);
  assert.match(previewHtml, /计划预览/);
  assert.match(previewHtml, /拟派成员：后端开发/);
  assert.match(previewHtml, /计划预览期间不能发送消息/);
  assert.match(renderInspector(previewContext, previewMember.id, TeamRunInspector), /计划预览中的成员尚未执行/);
  assert.match(details, /拟派任务/);
  assert.match(details, /后端接口/);
  assert.match(previewHtml, /textarea[^>]*disabled/);
  assert.match(previewHtml, /class="proj-btn primary team-send-submit"[^>]*disabled/);

  // Read-only history: send and wake are disabled with a clear reason.
  const history = renderInspector({ source: 'last', live: false, online: false, runStatus: 'completed' });
  assert.match(history, /当前使用上次运行记录或尚未运行，不能发送消息或唤醒成员/);
  assert.match(history, /textarea[^>]*disabled/);

  const firstRun = renderInspector({
    runId: undefined,
    view: undefined,
    parentFrame: undefined,
    frameId: undefined,
    board: undefined,
    plan: undefined,
    team: undefined,
    model: buildTeamGraphModel({ ownerNode: supervisor }),
    preview: false,
    source: 'none',
    live: false,
    online: false,
    runStatus: undefined,
    refreshKey: 0,
  }, TEAM_ORCHESTRATOR_ID);
  assert.match(firstRun, /尚未生成团队/);
  assert.match(firstRun, /尚未生成团队，不能发送消息/);
});

test('草稿按团队与收件人隔离：切换成员或团队不会带走未发送内容', () => {
  const drafts = new Map<string, { body: string; wake: boolean }>([
    [teamDraftKey('team-gen1', 'm-api'), { body: '只给后端的草稿', wake: false }],
  ]);
  const apiHtml = renderInspector({ drafts }, 'm-api');
  assert.match(apiHtml, /只给后端的草稿/);
  const uiHtml = renderInspector({ drafts }, 'm-ui');
  assert.doesNotMatch(uiHtml, /只给后端的草稿/);
  assert.match(uiHtml, /收件人：前端开发（成员）/);
  // New generation with the same member name/id must not inherit the old draft or address.
  const nextTeam = team({
    id: 'team-gen2',
    generation: 2,
    members: [member('m-api', '后端开发', 'idle'), member('m-ui', '前端开发', 'idle')],
    tasks: [],
    assignments: [],
    messages: [],
  });
  const nextBoard = board({ teams: [nextTeam] });
  const nextSelection = resolveTeamSelection(nextBoard, { follow: true });
  const nextModel = buildTeamGraphModel({
    board: nextBoard, plan: nextSelection.plan, team: nextTeam, ownerNode: supervisor, frame, runStatus: 'running',
  });
  const html = renderToStaticMarkup(
    createElement(TeamSendArea, {
      context: {
        ...contextFor(),
        board: nextBoard,
        team: nextTeam,
        model: nextModel,
        drafts,
      },
      selected: selectedTeamNode(nextModel, 'm-api')!,
    }),
  );
  assert.doesNotMatch(html, /只给后端的草稿/);
  assert.match(html, /data-team-id="team-gen2"/);
  assert.match(html, /data-to="m-api"/);
});

test('依赖箭头侧卡：任务对、依赖状态、阻塞原因、定位任务清单与负责人入口', () => {
  const context = contextFor();
  const model = context.model;
  const edge = selectedTeamEdge(model, model.edges[0].key)!.edge;
  const html = renderToStaticMarkup(createElement(TeamEdgeInspector, { context, edge }));
  assert.match(html, /class="run-inspector team-edge-detail"/);
  assert.match(html, /data-edge-key="m-db-&gt;m-api"/);
  assert.match(html, /任务依赖/);
  assert.match(html, /数据库迁移/);
  assert.match(html, /后端接口/);
  assert.match(html, /依赖状态：/);
  assert.match(html, /前置任务已核验/);
  assert.match(html, /阻塞原因：/);
  assert.match(html, /无/);
  assert.match(html, /定位到任务清单/);
  assert.match(html, /class="team-member-link"[^>]*>数据库开发</);
  assert.match(html, /class="team-member-link"[^>]*>后端开发</);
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
  assert.match(blockedHtml, /class="team-task-status is-verified"[^>]*>已核验/);
  assert.match(blockedHtml, /class="team-task-status is-blocked"[^>]*>阻塞/);
});

test('任务清单：标题/状态/实际负责人/前置/阻塞原因，展开详情与只读限制', () => {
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
  assert.match(html, /class="team-task-list"/);
  assert.match(html, /共享任务板/);
  assert.match(html, /只读/);
  assert.match(html, /数据库迁移/);
  assert.match(html, /后端接口/);
  assert.match(html, /集成测试/);
  assert.match(html, /class="team-task-status is-verified"[^>]*>已核验/);
  assert.match(html, /class="team-task-status is-running"[^>]*>执行中/);
  assert.match(html, /class="team-task-status is-waiting"[^>]*>等待/);
  assert.match(html, /class="team-task-status is-unclaimed"[^>]*>待认领/);
  assert.match(html, /class="team-member-link team-task-owner"[^>]*>后端开发</);
  assert.match(html, /待认领/);
  assert.match(html, /拟派：测试/);
  assert.match(html, /前置：数据库迁移/);
  assert.match(html, /前置：后端接口、前端页面/);
  assert.match(html, /等待：等待并发名额/);
  // Focused task is open and carries its full read-only detail.
  assert.match(html, /class="team-task-item is-focused"[^>]*data-task-id="D"/);
  assert.match(html, /<details[^>]*open=""[^>]*data-task-id="D"/);
  assert.match(html, /创建者 \/ 来源/);
  assert.match(html, /数据库开发 · 补充任务/);
  assert.match(html, /登录接口/);
  assert.match(html, /tree-后端开发/);
  assert.match(html, /分支 weave\/api/);
  assert.match(html, /修订 2/);
  assert.match(html, /接口测试通过/);
  assert.match(html, /尚未核验/);
  assert.match(html, /依据/);
  assert.match(html, /数据库迁移（A）/);
  assert.doesNotMatch(html, /<select|<input|<textarea|contenteditable/);
  assert.match(html, /在团队图中查看负责人/);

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
  assert.match(html, /class="team-messages"/);
  assert.match(html, /aria-label="按发送者筛选"/);
  assert.match(html, /aria-label="按接收者筛选"/);
  assert.match(html, /查看消息不会触发领取/);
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
  assert.match(html, /class="canvas-bar run-breadcrumb team-breadcrumb"/);
  assert.match(html, /aria-label="团队路径"/);
  assert.match(html, /主流程/);
  assert.match(html, /aria-current="page">编排并执行/);
  assert.match(html, /class="team-graph"/);
  assert.doesNotMatch(html, /hidden=""|team-bar|team-selectors|任务清单|team-messages|team-graph-empty/);

  const details = renderToStaticMarkup(createElement(TeamDetails, { context, state, onChange }));
  assert.match(details, /aria-label="计划版本"/);
  assert.match(details, /aria-label="团队代次"/);
  assert.match(details, /跟随最新/);
  assert.match(details, /第 1 轮 · 计划 v1 · 第 1 代 · 执行中/);
  assert.match(details, /先迁移再接口/);

  const twoPlans = board({ plans: [plan(1), plan(2, { decision: undefined })] });
  const oldHtml = renderToStaticMarkup(
    createElement(TeamDetails, {
      context: { ...context, board: twoPlans },
      state: { ...state, follow: false, pin: { planVersion: 1 } },
      onChange,
    }),
  );
  assert.match(oldHtml, /aria-pressed="false"[^>]*title="跟随最新/);
  assert.match(oldHtml, /有更新：计划 v2/);
  assert.match(oldHtml, /第 1 轮 · 计划 v1 · 第 1 代/);

  const empty = contextFor({
    runId: undefined, board: undefined, plan: undefined, team: undefined,
    model: buildTeamGraphModel({ ownerNode: supervisor }), source: 'none', live: false,
  });
  const emptyHtml = renderToStaticMarkup(createElement(TeamDetails, { context: empty, state, onChange }));
  assert.match(emptyHtml, /尚未生成团队/);
  assert.doesNotMatch(emptyHtml, /team-selectors/);
  assert.match(renderInspector(empty, TEAM_ORCHESTRATOR_ID, TeamRunInspector), /运行工作流后，在画布上选择节点/);
});

test('团队依赖边在正向与反向都朝目标端口弯曲，反向边不再绕出画布', () => {
  const forward = teamEdgePath(100, 200, 100, 424, 0);
  const forwardControls = /^M 100 200 C 100 ([\d.]+), 100 ([\d.]+), 100 424$/.exec(forward);
  assert.ok(forwardControls);
  assert.ok(Number(forwardControls[1]) > 200 && Number(forwardControls[1]) < 424);
  assert.ok(Number(forwardControls[2]) > 200 && Number(forwardControls[2]) < 424);

  const reverse = teamEdgePath(100, 424, 100, 200, -TEAM_EDGE_OFFSET);
  const reverseControls = /^M 100 424 C (-?[\d.]+) ([\d.]+), (-?[\d.]+) ([\d.]+), 100 200$/.exec(reverse);
  assert.ok(reverseControls);
  assert.equal(Number(reverseControls[1]), 100 - TEAM_EDGE_OFFSET);
  assert.equal(Number(reverseControls[3]), 100 - TEAM_EDGE_OFFSET);
  // Both controls stay between the reverse edge's ports; the old path looped below the source.
  assert.ok(Number(reverseControls[2]) < 424 && Number(reverseControls[2]) > 200);
  assert.ok(Number(reverseControls[4]) < 424 && Number(reverseControls[4]) > 200);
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
    assert.match(output, /class="run-inspector run-node"/);
    assert.match(output, /class="run-node-filter"/);
    assert.match(output, /class="run-conversation"/);
    assert.match(output, /aria-label="节点公开过程"/);
    assert.doesNotMatch(output, /当前等待与阻塞|相关消息|team-send|公开执行记录|team-selectors/);
  }
  assert.match(memberHtml, /后端开发/);
  assert.match(renderCard(TEAM_ORCHESTRATOR_ID), /编排并执行/);
  assert.doesNotMatch(renderCard('m-api', false, 'run', true), /process-view/);
  assert.match(renderCard('m-api', false, 'team'), /当前任务与等待原因/);
  assert.match(renderCard('m-api', false, 'tasks'), /共享任务板/);
  assert.match(renderCard('m-api', false, 'messages'), /收件人：后端开发（成员）/);
  const edgeHtml = renderCard(undefined, true);
  assert.match(edgeHtml, /class="run-inspector team-edge-detail"/);
  assert.match(edgeHtml, /定位到任务清单/);
  const emptyHtml = renderCard();
  assert.match(emptyHtml, /在画布上选择一个节点/);

  // Run page: selected supervisor keeps ordinary inspector behavior plus an "进入团队" entry.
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
      onEnterTeam: () => undefined,
      nodes: { nodes: [], operators: [], tools: [] },
    }),
  );
  assert.match(runHtml, /编排并执行/);
  assert.match(runHtml, /进入团队/);
  assert.doesNotMatch(runHtml, /team-view|team-diagram|团队图/);
  // The same inspector in a snapshot shows the read-only badge and still offers the entry.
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
      onEnterTeam: () => undefined,
      nodes: { nodes: [], operators: [], tools: [] },
    }),
  );
  assert.match(snapshotHtml, /只读快照/);
  assert.match(snapshotHtml, /进入团队/);
});
