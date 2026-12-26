import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  Graph,
  Node,
  PublicFrame,
  Snapshot,
  TeamBoardView,
  TeamTaskView,
  Trace,
} from '@weave/contracts';
import { processHistory, speakerHeaders, withLiveFragments } from '../src/run/processModel';
import { nodeKind, nodeTitle } from '../src/workflow/graph';
import { arrange, flatten, overview } from '../src/workflow/overview';
import {
  TEAM_ORCHESTRATOR_ID,
  type TeamGraphEdge,
  buildTeamGraphModel,
  dependencyRanks,
  filterTeamMessages,
  findTeamBoard,
  frameAtDraftPath,
  memberTraceTarget,
  orchestratorInvocationIds,
  orchestratorTraceTarget,
  relatedTeamMessages,
  resolveTeamSelection,
  selectTeamTraceEntries,
  teamSpeakerNames,
  selectedTeamEdge,
  selectedTeamNode,
  teamMemberOverlay,
  teamMessageAddresses,
  teamMessages,
  teamProcessMessages,
  teamForSlot,
  teamOrchestratorNodeKey,
  teamParty,
  teamRoundOptions,
  teamTaskBasis,
  teamTaskOwner,
  teamTaskStatus,
  teamTaskTree,
  type TeamEntry,
  type TeamMember,
  type TeamMessage,
  type TeamPlan,
} from '../src/run/teamLogic';

const supervisor: Node = {
  id: 'supervisor-node',
  type: 'agent',
  label: '编排器',
  config: {
    mode: 'supervisor',
    template: 'super-agent',
    inputs: [{ id: 'design', label: '设计规格' }],
  },
};

test('superagent 替换旧的默认显示名，保留自定义名称与普通 Agent', () => {
  const types = { nodes: [], operators: [], tools: [] };
  assert.equal(nodeKind(supervisor, types), 'superagent');
  for (const label of ['编排器', '', undefined, '编排并执行']) {
    assert.equal(nodeTitle({ ...supervisor, label }, types), '编排并执行');
  }
  assert.equal(nodeTitle({ ...supervisor, label: '自定义编排' }, types), '自定义编排');
  const regular: Node = { ...supervisor, config: { mode: 'normal' } };
  assert.equal(nodeTitle(regular, types), '编排器');
  assert.notEqual(nodeKind(regular, types), 'superagent');
});

const member = (
  id: string,
  name: string,
  status: TeamMember['status'] = 'idle',
  template = 'executor',
): TeamMember => ({
  id,
  instance: 'inst-' + id,
  name,
  status,
  template,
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
  reason: '计划理由',
  digest: 'digest-' + version,
  invocation: 'inv-plan-' + version,
  decision: { kind: 'approved', opinion: '同意' },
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
    task({ id: 'A', title: '数据库迁移', member: '数据库开发', owner: 'm-db', sha: 'sha-a' }),
    task({ id: 'B', title: '后端接口', member: '后端开发', owner: 'm-api', assignment: 'as-b', depends: ['A'] }),
    task({ id: 'C', title: '前端页面', member: '前端开发', owner: 'm-ui', wait: '等待并发名额' }),
    task({ id: 'D', title: '集成测试', member: '测试', depends: ['B', 'C'] }),
  ],
  assignments: [
    { id: 'as-a', member: 'm-db', task: 'A', started: 1, ended: 2, text: '完成', sha: 'sha-a' },
    { id: 'as-b', member: 'm-api', task: 'B', started: 3 },
  ],
  messages: [],
  ...over,
});

const board = (over: Partial<TeamBoardView> = {}): TeamBoardView => ({
  frame: 'frame-root',
  owner: 'supervisor-node',
  instance: 'supervisor-instance',
  plans: [plan(1)],
  teams: [team()],
  trees: [
    {
      id: 'tree-数据库开发',
      generation: 1,
      version: 1,
      branch: 'weave/a',
      path: '/tmp/a',
      head: 'abc',
      writer: 'as-a',
    },
  ],
  ...over,
});

const view = (boards: TeamBoardView[], extra: Partial<Snapshot> = {}): Snapshot =>
  ({
    id: 'run-1',
    version: 5,
    workflow: { name: '主流程', graph: { nodes: [supervisor], edges: [] } },
    graph: { id: 'frame-root', status: 'running', graph: { nodes: [supervisor], edges: [] }, slots: [], history: [] },
    interaction: [],
    interactions: [],
    discussion: [],
    boards,
    ...extra,
  }) as unknown as Snapshot;

test('按 board.frame + board.owner 精确定位记录，不用名称或轮次推断', () => {
  const other = board({ frame: 'frame-other', owner: 'supervisor-node' });
  const sameName = board({ frame: 'frame-root', owner: 'other-supervisor' });
  const wanted = board();
  const snapshot = view([other, sameName, wanted]);
  assert.equal(findTeamBoard(snapshot, 'frame-root', 'supervisor-node'), wanted);
  assert.equal(findTeamBoard(snapshot, 'frame-root', 'missing'), undefined);
  assert.equal(findTeamBoard(snapshot, 'frame-other', 'supervisor-node'), other);
  assert.equal(findTeamBoard(undefined, 'frame-root', 'supervisor-node'), undefined);

  const root: PublicFrame = {
    id: 'root',
    status: 'running',
    graph: { nodes: [supervisor], edges: [] },
    slots: [],
    history: [],
  };
  const child: PublicFrame = {
    id: 'child',
    status: 'running',
    graph: { nodes: [], edges: [] },
    slots: [],
    history: [],
  };
  const nested: PublicFrame = { ...root, slots: [{ id: 's1', node: 'module-1', status: 'expanded', round: 1, child }] };
  assert.equal(frameAtDraftPath(nested, []), nested);
  assert.equal(frameAtDraftPath(nested, ['module-1']), child);
  assert.equal(frameAtDraftPath(nested, ['module-1', 'missing']), undefined);
  assert.equal(frameAtDraftPath(undefined, []), undefined);
});

test('计划版本与团队代次分别记录：跟随最新、手动旧版本、有更新提示与预览', () => {
  const plan1 = plan(1);
  const plan2 = plan(2, {
    slot: 'slot-2',
    decision: undefined,
    invocation: 'inv-plan-2',
    tasks: [task({ id: 'A', title: '新版迁移', member: '数据库开发' })],
  });
  const boardTwoPlans = board({ plans: [plan1, plan2], teams: [team()] });
  const latest = resolveTeamSelection(boardTwoPlans, { follow: true });
  assert.equal(latest.plan?.version, 2);
  assert.equal(latest.team, undefined);
  assert.equal(latest.preview, true);
  assert.equal(latest.hasUpdate, false);

  const manualOld = resolveTeamSelection(boardTwoPlans, {
    follow: false,
    pin: { teamId: 'team-gen1' },
  });
  assert.equal(manualOld.plan?.version, 1);
  assert.equal(manualOld.team?.id, 'team-gen1');
  assert.equal(manualOld.preview, false);
  assert.equal(manualOld.hasUpdate, true);
  assert.deepEqual(manualOld.latest, { slotId: 'slot-2', planVersion: 2 });

  // Same plan version can have several team generations; team.id is the identity.
  const gen1 = team();
  const gen2 = team({
    id: 'team-gen2',
    generation: 2,
    members: [
      member('n-db', '数据库开发', 'idle'),
      member('n-api', '后端开发', 'running'),
      member('n-ui', '前端开发', 'idle'),
      member('n-test', '测试', 'idle'),
    ],
    tasks: [task({ id: 'A', title: '数据库迁移', member: '数据库开发', owner: 'n-db' })],
  });
  const rebuilt = board({ plans: [plan1], teams: [gen1, gen2] });
  const follow = resolveTeamSelection(rebuilt, { follow: true });
  assert.equal(follow.team?.id, 'team-gen2');
  assert.equal(follow.generation, 2);
  assert.equal(follow.hasUpdate, false);
  const oldGen = resolveTeamSelection(rebuilt, { follow: false, pin: { teamId: 'team-gen1' } });
  assert.equal(oldGen.team?.id, 'team-gen1');
  assert.equal(oldGen.planVersion, 1);
  assert.equal(oldGen.hasUpdate, true);
  // A stale pin falls back to the latest records instead of inventing one.
  const stale = resolveTeamSelection(rebuilt, { follow: false, pin: { teamId: 'gone' } });
  assert.equal(stale.team?.id, 'team-gen2');
  assert.equal(resolveTeamSelection(undefined, { follow: true }).plan, undefined);
});

test('轮次、计划与团队选择列表以槽/版本/团队 ID 为键', () => {
  const second = team({
    id: 'team-round2',
    generation: 2,
    version: 2,
    members: [member('m2', '数据库开发', 'idle')],
    tasks: [task({ id: 'A2', title: '二轮迁移', member: '数据库开发', owner: 'm2' })],
  });
  const plan2 = plan(2, { slot: 'slot-2', tasks: [task({ id: 'A2', title: '二轮迁移', member: '数据库开发' })] });
  const b = board({ plans: [plan(1, { slot: 'slot-1' }), plan2], teams: [team(), second] });
  const frame: PublicFrame = {
    id: 'frame-root',
    status: 'running',
    graph: { nodes: [supervisor], edges: [] },
    slots: [{ id: 'slot-2', node: 'supervisor-node', status: 'running', round: 2 }],
    history: [{ id: 'slot-1', node: 'supervisor-node', status: 'completed', round: 1 }],
  };
  const rounds = teamRoundOptions(b, frame);
  assert.deepEqual(
    rounds.map((option) => [option.slotId, option.round, option.label, option.planVersions]),
    [
      ['slot-1', 1, '第 1 轮', [1]],
      ['slot-2', 2, '第 2 轮', [2]],
    ],
  );
  assert.equal(teamForSlot(b, 'slot-1')?.id, 'team-gen1');
  assert.equal(teamForSlot(b, 'slot-2')?.id, 'team-round2');
  assert.equal(teamForSlot(b, 'slot-3'), undefined);
  const byRound = resolveTeamSelection(b, { follow: false, pin: { slotId: 'slot-1' } });
  assert.equal(byRound.plan?.version, 1);
  assert.equal(byRound.team?.id, 'team-gen1');
  const manualPlan = resolveTeamSelection(b, { follow: false, pin: { teamId: 'team-round2' } });
  assert.equal(manualPlan.team?.id, 'team-round2');
  assert.equal(manualPlan.slotId, 'slot-2');

  // A pinned older team must read its own round slot rather than the current round's status.
  const pinnedOld = resolveTeamSelection(b, {
    follow: false,
    pin: { teamId: 'team-gen1' },
  });
  const oldModel = buildTeamGraphModel({
    board: b,
    plan: pinnedOld.plan,
    team: pinnedOld.team,
    ownerNode: supervisor,
    frame,
    runStatus: 'running',
  });
  assert.equal(oldModel.orchestrator.overlay?.status, 'completed');
  assert.equal(oldModel.orchestrator.overlay?.round, 1);
});

test('团队激活时即按计划连线，指定成员优先于推荐成员，认领后跟随实际负责人', () => {
  const tasks = plan(1).tasks;
  const initial = buildTeamGraphModel({ team: team({ tasks }) });
  assert.deepEqual(initial.edges.map(e => e.key), ['m-db->m-api', 'm-api->m-test', 'm-ui->m-test']);
  assert.equal(initial.edges[0].pairs[0].state, 'pending');
  assert.equal(initial.edges[0].pairs[0].ready, false);
  assert.deepEqual(initial.layout, buildTeamGraphModel({ team: team() }).layout);
  const route = (fields: Partial<TeamTaskView>) => buildTeamGraphModel({
    team: team({ tasks: [tasks[0], { ...tasks[1], recommendedId: 'm-api', ...fields }] }),
  }).edges.map(e => e.key);
  assert.deepEqual(route({ assignee: '前端开发' }), ['m-db->m-ui']);
  assert.deepEqual(route({ owner: 'm-test' }), ['m-db->m-test']);
  assert.deepEqual(route({ member: '', recommendedId: undefined }), []);
});

test('团队图复用普通 Agent 节点与任务依赖；同向合并、无自环、反向错开、成环安全', () => {
  const b = board();
  const selection = resolveTeamSelection(b, { follow: true });
  const model = buildTeamGraphModel({
    board: b,
    plan: selection.plan,
    team: selection.team,
    ownerNode: supervisor,
    frame: undefined,
  });
  // Ordinary agent nodes only: orchestrator pinned first, members keep their names/templates.
  assert.deepEqual(model.graph.nodes.map((node) => node.type), ['agent', 'agent', 'agent', 'agent', 'agent']);
  assert.equal(model.nodes[0].id, TEAM_ORCHESTRATOR_ID);
  assert.equal(model.nodes[0].kind, 'orchestrator');
  assert.equal(model.nodes[0].node.config.mode, 'supervisor');
  assert.equal(model.members[0].node.label, '数据库开发');
  assert.equal(model.members[0].node.config.template, 'executor');
  assert.equal((model.members[0].node.config as { mode?: string }).mode, 'normal');
  // Layout: orchestrator above every member.
  const orch = model.layout[TEAM_ORCHESTRATOR_ID];
  assert.ok(model.members.every((m) => model.layout[m.id].y > orch.y));
  // Keep both incoming dependencies while D is waiting for its prerequisites.
  assert.deepEqual(model.edges.map((edge) => edge.key), ['m-db->m-api', 'm-api->m-test', 'm-ui->m-test']);
  assert.equal(model.edges[0].pairs.length, 1);
  // Entry arrows follow dependencies without shifting inspector indices or entering the overview.
  assert.deepEqual(model.graph.edges.slice(0, model.edges.length), model.memberGraph.edges);
  assert.deepEqual(model.graph.edges.slice(model.edges.length).map(e => [e.from, e.to]),
    ['m-db', 'm-ui'].map(id => [TEAM_ORCHESTRATOR_ID, id]));
  assert.ok(model.graph.edges.every((edge) => edge.kind === 'control'));

  // The proposed endpoint keeps both arrows without claiming B.
  const unclaimed = team({
    tasks: [
      task({ id: 'A', title: '数据库迁移', member: '数据库开发', owner: 'm-db', sha: 'sha-a' }),
      task({ id: 'B', title: '后端接口', member: '后端开发', depends: ['A'] }),
      task({ id: 'C', title: '前端页面', member: '前端开发', owner: 'm-ui' }),
      task({ id: 'D', title: '集成测试', member: '测试', owner: 'm-test', depends: ['B', 'C'] }),
    ],
  });
  const unclaimedBoard = board({ teams: [unclaimed] });
  const unclaimedModel = buildTeamGraphModel({
    board: unclaimedBoard,
    plan: selection.plan,
    team: unclaimed,
    ownerNode: supervisor,
  });
  assert.deepEqual(unclaimedModel.edges.map((edge) => edge.key), model.edges.map(e => e.key));
  const unclaimedTask = unclaimedModel.tasks.find((entry) => entry.id === 'B')!;
  const owner = teamTaskOwner(unclaimedTask, { board: unclaimedBoard, team: unclaimed, preview: false });
  assert.equal(owner.pending, true);
  assert.equal(owner.name, '待认领');
  assert.equal(owner.nodeId, undefined);
  assert.equal(owner.proposed, '后端开发');
  assert.equal(teamTaskStatus(unclaimedTask).label, '待认领');

  // Preview uses proposed owners from the plan; no actual owner yet.
  const previewBoard = board({ plans: [plan(1)], teams: [] });
  const previewSelection = resolveTeamSelection(previewBoard, { follow: true });
  const previewModel = buildTeamGraphModel({
    board: previewBoard,
    plan: previewSelection.plan,
    team: previewSelection.team,
    ownerNode: supervisor,
    preview: true,
  });
  assert.equal(previewModel.preview, true);
  assert.deepEqual(previewModel.graph.edges.filter(e => e.from === TEAM_ORCHESTRATOR_ID).map(e => e.to),
    ['preview:1:0', 'preview:1:2']);
  assert.equal(previewModel.members.every((item) => item.kind === 'preview'), true);
  assert.deepEqual(previewModel.edges.map((edge) => edge.key).sort(), [
    'preview:1:0->preview:1:1',
    'preview:1:1->preview:1:3',
    'preview:1:2->preview:1:3',
  ]);
  const previewOwner = teamTaskOwner(previewModel.tasks[0], {
    board: previewBoard,
    plan: previewSelection.plan,
    preview: true,
  });
  assert.equal(previewOwner.pending, true);
  assert.equal(previewOwner.name, '待认领');
  assert.equal(previewOwner.proposed, '数据库开发');
  assert.ok(previewOwner.nodeId?.startsWith('preview:'));

  // Same-direction owner pairs merge with every task pair in detail; self-loops never draw.
  const merged = team({
    tasks: [
      task({ id: 'A1', title: '迁移一', member: '数据库开发', owner: 'm-db', sha: 'sha-a1' }),
      task({ id: 'A2', title: '迁移二', member: '数据库开发', owner: 'm-db', sha: 'sha-a2' }),
      task({ id: 'B1', title: '接口一', member: '后端开发', owner: 'm-api', depends: ['A1'] }),
      task({ id: 'B2', title: '接口二', member: '后端开发', owner: 'm-api', depends: ['A2'] }),
      task({ id: 'B3', title: '接口三', member: '后端开发', owner: 'm-api', depends: ['B1'] }),
      task({ id: 'SELF', title: '自依赖', member: '后端开发', owner: 'm-api', depends: ['B1'] }),
    ],
  });
  const mergedModel = buildTeamGraphModel({ board: b, plan: selection.plan, team: merged, ownerNode: supervisor });
  const ab = mergedModel.edges.find((edge) => edge.key === 'm-db->m-api')!;
  assert.deepEqual(ab.pairs.map((pair) => pair.key), ['A1->B1', 'A2->B2']);
  assert.equal(mergedModel.edges.some((edge) => edge.fromNodeId === edge.toNodeId), false);
  assert.equal(mergedModel.edges.some((edge) => edge.key === 'm-api->m-api'), false);
  // B1→B2 is a same-member dependency: kept in the task list only.
  assert.equal(mergedModel.edges.some((edge) => edge.key.includes('m-api->m-api')), false);

  // Opposite dependencies must leave the downward path centered.
  const cyclic = team({
    tasks: [
      task({ id: 'X', title: 'A 前置', member: '数据库开发', owner: 'm-db', sha: 'sha-x' }),
      task({ id: 'Y', title: 'B 依赖', member: '后端开发', owner: 'm-api', depends: ['X'] }),
      task({ id: 'Z', title: 'A 再依赖', member: '数据库开发', owner: 'm-db', depends: ['Y'] }),
      task({ id: 'W', title: 'A 后续', member: '数据库开发', owner: 'm-db', depends: ['Z'] }),
    ],
  });
  const cyclicModel = buildTeamGraphModel({ board: b, plan: selection.plan, team: cyclic, ownerNode: supervisor });
  const forward = cyclicModel.edges.find((edge) => edge.key === 'm-db->m-api')!;
  const reverse = cyclicModel.edges.find((edge) => edge.key === 'm-api->m-db')!;
  assert.ok(forward && reverse);
  assert.equal(forward.back, false);
  assert.equal(reverse.back, true);
  const pair = buildTeamGraphModel({ team: { ...cyclic, members: cyclic.members.slice(0, 2) } });
  const routes = pair.graph.edges as TeamGraphEdge[];
  assert.deepEqual(routes.map(e => e.team.kind), ['dependency', 'dependency', 'entry']);
  assert.equal(routes[0].team.side, undefined);
  assert.equal(routes[0].team.lane, undefined);
  assert.equal(routes[1].team.side, 'right');
  assert.equal(cyclicModel.edges.length, 2);
  for (const memberNode of cyclicModel.members) {
    const pos = cyclicModel.layout[memberNode.id];
    assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
  }
  assert.ok(Object.values(cyclicModel.memberRanks).every(Number.isFinite));
  // Cycle-safe layout does not throw or loop; the overview does not call it a dependency cycle.
  assert.deepEqual(dependencyRanks(['a', 'b'], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]), { a: 0, b: 1 });
  assert.deepEqual(dependencyRanks(['a', 'b'], [{ from: 'b', to: 'a' }]), { a: 1, b: 0 });

  const parallel = buildTeamGraphModel({ team: team({
    members: cyclic.members.slice(0, 3),
    tasks: [
      task({ id: 'A', title: '开发一', member: '数据库开发', owner: 'm-db', depends: [] }),
      task({ id: 'B', title: '开发二', member: '后端开发', owner: 'm-api', depends: [] }),
      task({ id: 'V', title: '核验', member: '前端开发', owner: 'm-ui', depends: ['A', 'B'] }),
      task({ id: 'A2', title: '修正一', member: '数据库开发', owner: 'm-db', depends: ['V'] }),
      task({ id: 'B2', title: '修正二', member: '后端开发', owner: 'm-api', depends: ['V'] }),
    ],
  }) });
  const returns = (parallel.graph.edges as TeamGraphEdge[]).filter(e => e.from === 'm-ui');
  assert.deepEqual(returns.map(e => [e.to, e.team.side]), [['m-db', 'left'], ['m-api', 'right']]);
  const incoming = (parallel.graph.edges as TeamGraphEdge[]).filter(e => e.to === 'm-ui');
  assert.deepEqual(incoming.map(e => e.team.into), [-7, 7]);

  // A three-member cycle has a backward edge without a direct reverse pair. It still gets a
  // lane offset so the arrow stays outside the cards.
  const cycle3 = team({
    tasks: [
      task({ id: 'X', title: 'A 前置', member: '数据库开发', owner: 'm-db', sha: 'sha-x' }),
      task({ id: 'Y', title: 'B 依赖', member: '后端开发', owner: 'm-api', depends: ['X'] }),
      task({ id: 'Z', title: 'C 依赖', member: '前端开发', owner: 'm-ui', depends: ['Y'] }),
      task({ id: 'W', title: 'A 收尾', member: '数据库开发', owner: 'm-db', depends: ['Z'] }),
    ],
  });
  const cycle3Model = buildTeamGraphModel({ board: b, plan: selection.plan, team: cycle3, ownerNode: supervisor });
  const backOnly = cycle3Model.edges.find((edge) => edge.key === 'm-ui->m-db')!;
  assert.ok(backOnly);
  assert.equal(backOnly.back, true);
});

test('团队图为同侧返回、跨层依赖和行间折线分配独立通道，保留依赖索引', () => {
  for (const [ids, links] of [
    ['ABC', 'AB BC CA CB'],
    ['ABCD', 'AB BC CD AC AD'],
    ['ABCDE', 'AE BE CE DE EA EB EC ED'],
  ]) {
    const members = [...ids].map(id => member(id, id));
    const tasks = [
      ...members.map(({ id }) => task({ id, title: id, owner: id, member: id })),
      ...links.split(' ').map(id => task({ id, title: id, member: id[1], owner: id[1], depends: [id[0]] })),
    ];
    const model = buildTeamGraphModel({ team: team({ members, tasks }) });
    const edges = model.graph.edges as TeamGraphEdge[];
    assert.deepEqual(edges.slice(0, model.edges.length).map(e => e.team.key), model.edges.map(e => e.key));
    const lanes = edges.filter(e => e.team.lane !== undefined);
    assert.ok(lanes.length >= 2 && model.fitPaddingX > 0);
    assert.equal(new Set(lanes.map(e => model.layout[e.from].x + e.team.lane!)).size, lanes.length);
    for (const key of [
      (e: TeamGraphEdge) => [e.from, e.team.side, e.team.out],
      (e: TeamGraphEdge) => [e.to, e.team.side, e.team.into],
    ]) {
      assert.equal(new Set(edges.map(e => JSON.stringify(key(e)))).size, edges.length);
    }
    if (ids === 'ABCDE') {
      const interior = lanes.filter(e => !e.team.side);
      assert.deepEqual(interior.map(e => e.team.startGap), [0, 14]);
      assert.deepEqual(interior.map(e => e.team.endGap), [0, 14]);
    }
  }
});

test('成员状态映射回普通节点状态；任务状态、负责人与依据可查', () => {
  const base = team();
  const byId = (id: string) => base.members.find((entry) => entry.id === id)!;
  assert.equal(teamMemberOverlay(byId('m-api'), base)?.status, 'running');
  assert.equal(teamMemberOverlay(byId('m-ui'), base)?.status, 'waiting');
  assert.equal(teamMemberOverlay(byId('m-ui'), base)?.waiting, 'other');
  const pendingIdle = team({ members: [member('m-pending', '待命', 'idle')], assignments: [] });
  assert.equal(teamMemberOverlay(pendingIdle.members[0], pendingIdle)?.status, 'pending');
  const doneIdle = team({
    members: [member('m-done', '完成', 'idle')],
    assignments: [{ id: 'a', member: 'm-done', task: 'A', started: 1, ended: 2, sha: 'sha' }],
    tasks: [task({ id: 'A', title: '完成', member: '完成', owner: 'm-done', sha: 'sha' })],
  });
  assert.equal(teamMemberOverlay(doneIdle.members[0], doneIdle)?.status, 'completed');
  const releasedEmpty = team({ members: [member('m-r', '释放', 'released')], assignments: [] });
  assert.equal(teamMemberOverlay(releasedEmpty.members[0], releasedEmpty)?.status, 'cancelled');
  const releasedBlocked = team({
    members: [member('m-b', '阻塞', 'released')],
    assignments: [{ id: 'a', member: 'm-b', task: 'A', started: 1, ended: 2, blocked: '团队关闭' }],
    tasks: [task({ id: 'A', title: '阻塞', member: '阻塞', owner: 'm-b', blocker: '团队关闭' })],
  });
  assert.equal(teamMemberOverlay(releasedBlocked.members[0], releasedBlocked)?.status, 'blocked');
  assert.equal(teamMemberOverlay(releasedBlocked.members[0], releasedBlocked)?.reason, '团队关闭');
  const tasklessRunning = team({
    members: [member('m-run', '运行', 'running')],
    assignments: [{ id: 'a-run', member: 'm-run', started: 1 }],
    tasks: [task({ id: 'A', title: '等待', member: '运行', owner: 'm-run', wait: '等待并发名额' })],
  });
  // A coordination call without a task must not inherit the reason of an unrelated owned task.
  assert.equal(teamMemberOverlay(tasklessRunning.members[0], tasklessRunning)?.reason, undefined);
  const resumed = team({
    ...tasklessRunning,
    assignments: [{ id: 'a-run', member: 'm-run', started: 1, task: 'A' }],
  });
  assert.equal(teamMemberOverlay(resumed.members[0], resumed)?.reason, undefined);
  assert.equal(teamMemberOverlay({ ...resumed.members[0], status: 'waiting' }, resumed)?.reason, '等待并发名额');
  // Only ordinary NodeStatus values are emitted.
  const ordinary = new Set([
    'pending', 'running', 'waiting', 'paused', 'completed', 'failed', 'blocked',
    'skipped', 'cancelled', 'superseded', 'expanded',
  ]);
  for (const state of [byId('m-api'), byId('m-ui'), pendingIdle.members[0], doneIdle.members[0], releasedEmpty.members[0], releasedBlocked.members[0]]) {
    const source = state === pendingIdle.members[0] ? pendingIdle : state === doneIdle.members[0] ? doneIdle : state === releasedEmpty.members[0] ? releasedEmpty : state === releasedBlocked.members[0] ? releasedBlocked : base;
    const overlay = teamMemberOverlay(state, source);
    assert.ok(overlay && ordinary.has(overlay.status), overlay?.status);
  }

  const b = board();
  const statuses = [
    teamTaskStatus(task({ id: 'v', title: 'v', member: 'x', sha: 'sha' })),
    teamTaskStatus(task({ id: 'b', title: 'b', member: 'x', blocker: '外部阻塞' })),
    teamTaskStatus(task({ id: 'w', title: 'w', member: 'x', wait: '等待并发名额' })),
    teamTaskStatus(task({ id: 'r', title: 'r', member: 'x', owner: 'm-api', assignment: 'as-b' })),
    teamTaskStatus(task({ id: 'c', title: 'c', member: 'x', owner: 'm-api' })),
    teamTaskStatus(task({ id: 'u', title: 'u', member: 'x' })),
  ];
  assert.deepEqual(statuses.map((entry) => entry.label), ['已核验', '阻塞', '等待', '执行中', '已认领', '待认领']);
  const runtime = base.tasks[1];
  const runtimeOwner = teamTaskOwner(runtime, { board: b, team: base, preview: false });
  assert.equal(runtimeOwner.name, '后端开发');
  assert.equal(runtimeOwner.nodeId, 'm-api');
  assert.equal(runtimeOwner.pending, false);
  const supplemental = task({
    id: 'T2',
    title: '补充兼容测试',
    member: '测试',
    owner: 'm-test',
    source: 'supplement',
    creator: 'm-api',
    basis: 'D',
  });
  const tasks = [...base.tasks, supplemental];
  assert.equal(teamTaskBasis(supplemental, tasks), '集成测试（D）');
  // A logical tree re-leased by a later generation resolves to the selected team's record.
  const reusedTreeBoard = board({
    trees: [
      {
        id: 'tree-数据库开发', generation: 1, version: 1, branch: 'weave/old', path: '/tmp/old',
        head: 'old', writer: 'as-old', team: 'team-gen1',
      },
      {
        id: 'tree-数据库开发', generation: 2, version: 1, branch: 'weave/new', path: '/tmp/new',
        head: 'new', writer: 'as-new', team: 'team-gen2',
      },
    ],
  });
  assert.equal(teamTaskTree(base.tasks[0], reusedTreeBoard, 1, 'team-gen1')?.head, 'old');
  assert.equal(teamTaskTree(base.tasks[0], reusedTreeBoard, 1, 'team-gen2')?.head, 'new');

  // Orchestrator / selected node helpers.
  const selection = resolveTeamSelection(b, { follow: true });
  const model = buildTeamGraphModel({ board: b, plan: selection.plan, team: selection.team, ownerNode: supervisor });
  assert.equal(selectedTeamNode(model, 'm-api')?.name, '后端开发');
  assert.equal(selectedTeamNode(model, TEAM_ORCHESTRATOR_ID)?.kind, 'orchestrator');
  assert.equal(selectedTeamNode(model, 'missing'), undefined);
  assert.equal(selectedTeamEdge(model, model.edges[0].key)?.index, 0);
  assert.equal(selectedTeamEdge(model, 'missing'), undefined);
  assert.equal(teamTaskStatus(base.tasks[0]).state, 'verified');
  // Completed prerequisite stays in the model for traceability.
  assert.equal(model.edges[0].pairs[0].ready, true);
  const tree = buildTeamGraphModel({ board: b, plan: selection.plan, team: selection.team, ownerNode: supervisor });
  assert.equal(tree.members[0].overlay?.status, 'completed');
});

test('消息解析为成员名/编排器/用户/宿主，区分投递、领取、唤醒、回复与任务', () => {
  const messages: TeamMessage[] = [
    {
      id: 'msg-1', from: 'user', to: 'm-api', sequence: 1, body: '请补充登录兼容测试', wake: true, kind: 'user',
    },
    {
      id: 'msg-2', from: 'm-api', to: 'm-test', sequence: 2, body: '已处理，请核验', wake: false, delivered: 'inv-work-2',
      replyTo: 'msg-1', task: 'B',
    },
    {
      id: 'msg-3', from: 'm-test', to: 'supervisor-instance', sequence: 3, body: '收到', wake: true, delivered: 'user', kind: 'message',
    },
    {
      id: 'msg-4', from: 'host', to: 'm-db', sequence: 4, body: '宿主提示', wake: false,
    },
  ];
  const b = board();
  const t = team({ messages });
  const views = teamMessages(t, { board: b });
  assert.deepEqual(views.map((entry) => [entry.from.label, entry.to.label]), [
    ['用户', '后端开发'],
    ['后端开发', '测试'],
    ['测试', '编排器'],
    ['宿主', '数据库开发'],
  ]);
  assert.equal(views[0].deliveryLabel, '待领取');
  assert.equal(views[0].wakeLabel, '唤醒');
  assert.equal(views[0].kindLabel, '用户消息');
  assert.equal(views[1].deliveryLabel, '已领取');
  assert.equal(views[1].wakeLabel, '仅通知');
  assert.equal(views[1].replyToSequence, 1);
  assert.equal(views[1].taskTitle, '后端接口');
  assert.equal(views[2].deliveryLabel, '用户已接收');
  assert.equal(views[3].from.kind, 'host');
  assert.equal(teamParty('m-api', b, t).kind, 'member');
  assert.equal(teamParty('supervisor-instance', b, t).label, '编排器');
  assert.equal(teamParty('unknown', b, t).kind, 'unknown');
  assert.equal(teamParty('unknown', b, t).label, 'unknown');
  assert.deepEqual(filterTeamMessages(views, { from: 'm-api' }).map((entry) => entry.message.id), ['msg-2']);
  assert.deepEqual(filterTeamMessages(views, { to: 'm-test' }).map((entry) => entry.message.id), ['msg-2']);
  assert.deepEqual(filterTeamMessages(views, { from: 'user', to: 'm-api' }).map((entry) => entry.message.id), ['msg-1']);
  assert.deepEqual(relatedTeamMessages(t, 'm-api', { board: b }).map((entry) => entry.message.id), ['msg-1', 'msg-2']);
  assert.deepEqual(relatedTeamMessages(t, 'supervisor-instance', { board: b }).map((entry) => entry.message.id), ['msg-3']);
  assert.deepEqual(teamMessageAddresses(t, { board: b }, 'from').map((entry) => entry.label), ['用户', '后端开发', '测试', '宿主']);
  assert.deepEqual(teamMessageAddresses(t, { board: b }, 'to').map((entry) => entry.label), ['后端开发', '测试', '编排器', '数据库开发']);
});

test('本机过程按成员实例、编排器计划和协调调用筛选思考、工具和正文', () => {
  const rows: Trace[] = [
    {
      id: 'inv-plan-1', nodeInvocationId: 'slot-1', type: 'invocation', time: '2026-12-20T00:00:01Z',
      detail: { instance: 'inst-sup', agent: '编排器', invocationId: 'inv-plan-1' },
    },
    {
      id: 'req-plan-1', nodeInvocationId: 'slot-1', type: 'business', time: '2026-12-20T00:00:02Z',
      detail: {
        instance: 'inst-sup', invocationId: 'inv-plan-1', localThought: { reasoning: '编排思考' },
        reply: { text: '计划完成' }, tools: [{ id: 'tool', name: 'finalize_plan', status: 'success' }],
      },
    },
    {
      id: 'inv-work-1', nodeInvocationId: 'slot-1', type: 'invocation', time: '2026-12-20T00:00:03Z',
      detail: { instance: 'inst-m-api', agent: '执行者', invocationId: 'inv-work-1' },
    },
    {
      id: 'req-work-1', nodeInvocationId: 'slot-1', type: 'business', time: '2026-12-20T00:00:04Z',
      detail: {
        instance: 'inst-m-api', invocationId: 'inv-work-1', localThought: { reasoning: '私有思考' },
        reply: { text: '接口完成' }, tools: [],
      },
    },
    {
      id: 'req-other', nodeInvocationId: 'slot-1', type: 'business', time: '2026-12-20T00:00:05Z',
      detail: { instance: 'inst-m-db', invocationId: 'inv-work-2', reply: { text: '其他成员' } },
    },
    {
      id: 'inv-old', nodeInvocationId: 'scope', type: 'invocation', time: '2026-12-20T00:00:06Z',
      detail: { instance: 'inst-sup', invocationId: 'inv-old' },
    },
    {
      id: 'req-old', nodeInvocationId: 'scope', type: 'business', time: '2026-12-20T00:00:07Z',
      detail: { instance: 'inst-sup', invocationId: 'inv-old', reply: { text: '旧计划' } },
    },
  ];
  const b = board();
  const t = team();
  const planEntry = plan(1);
  assert.equal(teamOrchestratorNodeKey('run-1', 'frame-root', 'supervisor-node'), JSON.stringify(['run-1', 'frame-root', 'supervisor-node']));
  assert.deepEqual(orchestratorInvocationIds(planEntry, t), ['inv-plan-1', 'inv-consult-1']);
  assert.deepEqual(orchestratorInvocationIds(undefined, undefined), []);

  const memberTarget = memberTraceTarget({
    runId: 'run-1',
    frame: {
      id: 'frame-root', status: 'running', graph: { nodes: [], edges: [] }, slots: [],
      history: [{ id: 'slot-1', node: 'supervisor-node', status: 'completed', round: 1 }],
    },
    plan: { ...planEntry, slot: undefined },
    owner: 'supervisor-node',
    member: t.members.find((entry) => entry.id === 'm-api')!,
  });
  assert.deepEqual(memberTarget, {
    kind: 'member',
    enabled: true,
    node: 'slot-1',
    instance: 'inst-m-api',
    slotId: 'slot-1',
  });
  assert.equal(memberTraceTarget({ runId: 'run-1', owner: 'supervisor-node' }).enabled, false);
  assert.deepEqual(selectTeamTraceEntries(memberTarget, rows).map((row) => row.id), ['inv-work-1', 'req-work-1']);
  const memberEntries = selectTeamTraceEntries(memberTarget, rows);
  const speakerNames = teamSpeakerNames(b);
  const history = processHistory({ entries: memberEntries, slotId: memberTarget.node, speakerNames });
  assert.equal(history.segments[0].speakerLabel, '后端开发');
  assert.match(JSON.stringify(history.segments), /私有思考/);
  const live = withLiveFragments(history, {
    'inv-work-1': { requestId: 'a', nodeInvocationId: 'slot-1', text: '本成员回复', reasoning: '实时思考' },
    'inv-work-2': { requestId: 'b', nodeInvocationId: 'slot-1', text: '其他成员回复' },
  }, true);
  assert.match(JSON.stringify(live), /本成员回复/);
  assert.doesNotMatch(JSON.stringify(live), /其他成员回复|编排思考/);
  assert.match(JSON.stringify(live), /实时思考/);

  const orchTarget = orchestratorTraceTarget({
    runId: 'run-1',
    frameId: 'frame-root',
    owner: 'supervisor-node',
    plan: planEntry,
    team: t,
  });
  assert.deepEqual(orchTarget, {
    kind: 'orchestrator',
    enabled: true,
    node: JSON.stringify(['run-1', 'frame-root', 'supervisor-node']),
    teamId: t.id,
    invocationIds: ['inv-plan-1', 'inv-consult-1'],
    allowAll: false,
  });
  assert.deepEqual(selectTeamTraceEntries(orchTarget, rows).map((row) => row.id), ['inv-plan-1', 'req-plan-1']);
  const supervisor = processHistory({ entries: selectTeamTraceEntries(orchTarget, rows), slotId: orchTarget.node });
  const stream = withLiveFragments(supervisor, {
    'inv-plan-1': { requestId: 'new', nodeInvocationId: 'slot-1', text: '', reasoning: '编排实时片段' },
    'inv-work-1': { requestId: 'a', nodeInvocationId: 'slot-1', text: '成员内容' },
  }, true);
  for (const expected of ['编排思考', 'finalize_plan', '计划完成', '编排实时片段'])
    assert.ok(JSON.stringify(stream).includes(expected));
  assert.doesNotMatch(JSON.stringify(stream), /成员内容|旧计划/);
  const outer = processHistory({ entries: rows.slice(0, 4), slotId: 'slot-1', speakerNames });
  const mixed = withLiveFragments(outer, {
    'inv-plan-1': { requestId: 'req-plan-1', nodeInvocationId: 'slot-1', text: '已保存的预览' },
    'new-member': { requestId: 'b', nodeInvocationId: 'slot-1', instance: 'inst-m-api', role: '执行者', text: '新回复' },
  });
  assert.doesNotMatch(JSON.stringify(mixed), /已保存的预览/);
  assert.equal(mixed.at(-1)?.speakerLabel, '后端开发');
  // Planning runs have no finalized invocation id yet: public supervisor rows are readable.
  const planningTarget = orchestratorTraceTarget({
    runId: 'run-1',
    frameId: 'frame-root',
    owner: 'supervisor-node',
    planning: true,
  });
  assert.equal(planningTarget.kind === 'orchestrator' && planningTarget.allowAll, true);
  assert.ok(selectTeamTraceEntries(planningTarget, rows).length >= 3);
  assert.equal(orchestratorTraceTarget({ owner: 'supervisor-node' }).enabled, false);
});

test('全览为编排器附加团队层：复用模型、成员环不成环告警、无记录不可展开', () => {
  const graph: Graph = {
    nodes: [supervisor],
    edges: [],
  };
  const frame: PublicFrame = {
    id: 'frame-root',
    status: 'running',
    graph,
    slots: [{ id: 'slot-1', node: 'supervisor-node', status: 'expanded', round: 1 }],
    history: [],
  };
  const cyclicTeam = team({
    tasks: [
      task({ id: 'X', title: 'A 前置', member: '数据库开发', owner: 'm-db', sha: 'sha-x' }),
      task({ id: 'Y', title: 'B 依赖', member: '后端开发', owner: 'm-api', depends: ['X'] }),
      task({ id: 'Z', title: 'A 再依赖', member: '数据库开发', owner: 'm-db', depends: ['Y'] }),
    ],
  });
  const b = board({ teams: [cyclicTeam] });
  const run = view([b], {
    graph: frame,
    workflow: { name: '主流程', graph },
  });
  const source = { id: 'wf-1', workflow: { name: '主流程', graph }, run };
  const layer = overview(source);
  const item = layer.items.find((entry) => entry.node.id === 'supervisor-node')!;
  assert.ok(item.child, 'orchestrator expands into a team layer');
  assert.ok(item.child.team);
  assert.equal(item.child.team.owner, 'supervisor-node');
  assert.equal(item.child.team.frame, 'frame-root');
  assert.equal(item.child.team.teamId, 'team-gen1');
  assert.deepEqual(layer.issues, []);
  assert.equal(
    flatten(layer).some((entry) => entry.issue?.includes('依赖成环')),
    false,
  );
  const teamItems = item.child.items;
  assert.equal(teamItems.length, 4);
  assert.ok(teamItems.every((entry) => entry.path[0] === 'wf-1' && entry.path[1] === 'supervisor-node'));
  // Edges in the overview team layer are the same dependency pairs as the main model.
  const selection = resolveTeamSelection(b, { follow: true });
  const model = buildTeamGraphModel({ board: b, plan: selection.plan, team: selection.team, ownerNode: supervisor, runStatus: 'running' });
  assert.deepEqual(
    item.child.graph.edges.map((edge) => `${(edge as { from: string }).from}->${(edge as { to: string }).to}`).sort(),
    model.edges.map((edge) => edge.key).sort(),
  );
  // Expanding and arranging keeps working with opposite dependency offsets and parent edges intact.
  const layout = arrange(layer, new Set(flatten(layer).map((entry) => entry.key)));
  assert.equal(layout.layer, layer);
  assert.equal(layer.graph.edges.length, 0);
  assert.ok(layout.boxes[0].child);

  // No execution record: orchestrator cannot expand, and the overview says why.
  const emptyRun = view([], { graph: frame, workflow: { name: '主流程', graph } });
  const emptyLayer = overview({ id: 'wf-1', workflow: { name: '主流程', graph }, run: emptyRun });
  const emptyItem = emptyLayer.items.find((entry) => entry.node.id === 'supervisor-node')!;
  assert.equal(emptyItem.child, undefined);
  assert.equal(emptyItem.issue, '尚无团队记录');
  // Draft overview without a run has no team expansion at all.
  const draftLayer = overview({ id: 'wf-1', workflow: { name: '主流程', graph } });
  assert.equal(draftLayer.items[0].child, undefined);
  assert.equal(draftLayer.items[0].issue, undefined);

  // Plan preview has no team yet but still expands with the proposed members.
  const previewBoard = board({ plans: [plan(1, { decision: undefined })], teams: [] });
  const previewRun = view([previewBoard], { graph: frame, workflow: { name: '主流程', graph } });
  const previewLayer = overview({ id: 'wf-1', workflow: { name: '主流程', graph }, run: previewRun });
  const previewItem = previewLayer.items.find((entry) => entry.node.id === 'supervisor-node')!;
  assert.ok(previewItem.child?.team?.preview);
  assert.equal(previewItem.child?.items.length, 4);
  assert.deepEqual(previewLayer.issues, []);
});

test('合并冲突、编排器回复和清理按团队代次过滤，连续显示在同一头像下', () => {
  const target = orchestratorTraceTarget({
    runId: 'run-1', frameId: 'frame-root', owner: 'supervisor-node', plan: plan(1), team: team(),
  });
  const speaker = { instance: 'inst-sup', agent: '编排器' };
  const git = { ...speaker, team: 'team-gen1', branch: 'codex/integration-one', tree: 'W1' };
  const rows: Trace[] = [
    { id: 'old', type: 'team.git', time: '2026-12-21T01:00:00Z', nodeInvocationId: 'scope',
      detail: { ...git, team: 'other', action: 'merge', status: 'completed' } },
    { id: 'merge', type: 'team.git', time: '2026-12-21T01:00:01Z', nodeInvocationId: 'scope',
      detail: { ...git, action: 'merge', status: 'conflict', conflicts: ['a.txt'] } },
    { id: 'reply', type: 'business', time: '2026-12-21T01:00:02Z', nodeInvocationId: 'scope',
      detail: { ...speaker, invocationId: 'inv-consult-1', reply: { text: '已解决冲突' } } },
    { id: 'remove', type: 'team.git', time: '2026-12-21T01:00:03Z', nodeInvocationId: 'scope',
      detail: { ...git, action: 'remove', status: 'retained', reason: '工作树被锁定' } },
  ];
  const entries = selectTeamTraceEntries(target, rows);
  const { segments } = processHistory({ entries, slotId: target.node });
  assert.deepEqual(segments.map(s => s.kind), ['git', 'text', 'git']);
  assert.deepEqual([...speakerHeaders(segments).keys()], ['merge']);
  assert.ok(segments.every(s => s.speakerLabel === '编排器'));
  const [merge, , removal] = segments;
  assert.ok(merge.kind === 'git' && removal.kind === 'git');
  assert.equal(merge.tone, 'warn');
  assert.match(merge.summary, /合并代码.*存在冲突/);
  assert.ok(merge.details.includes('冲突文件 a.txt'));
  assert.match(removal.summary, /保留工作树.*W1/);
  assert.ok(removal.details.includes('工作树被锁定'));
});

test('过程按发送时间合并本代收发，旧消息按领取调用与序号定位，重复记录和成功发送只显示一次', () => {
  const b = board();
  const base = { from: 'm-api', to: b.instance, wake: true, body: '完成' };
  const old = { ...base, id: 'old', sequence: 1, delivered: 'call' };
  const sent = { ...base, id: 'sent', sequence: 2, from: b.instance, to: 'm-api',
    sentAt: '2026-12-21T01:00:02Z' };
  const t = team({ messages: [
    sent, old, sent,
    { ...base, id: 'private', sequence: 3, to: 'm-test' },
    { ...base, id: 'late', sequence: 4 },
  ] });
  const messages = teamProcessMessages(b, t, b.instance);
  assert.deepEqual(teamProcessMessages(b, team({ id: 'next' }), b.instance), []);
  assert.deepEqual(teamProcessMessages(b, t, 'm-test')?.map(a => a.message.id), ['private']);
  const row = { nodeInvocationId: 'slot', type: 'business' };
  const detail = { instance: b.instance, invocationId: 'call' };
  const entries = [
    { ...row, id: 'first', time: '2026-12-21T01:00:01Z', detail: { ...detail,
      localThought: { reasoning: '分析' }, tools: [{ name: 'send_message', status: 'success' }] } },
    { ...row, id: 'second', time: '2026-12-21T01:00:03Z', detail: { ...detail,
      tools: [{ name: 'send_message', status: 'failed', modelContent: '拒绝' }] } },
  ];
  const { segments } = processHistory({ entries, messages });
  const activities = segments.flatMap(segment => segment.kind === 'tools' ? segment.activities : []);
  assert.deepEqual(activities.map(a => 'message' in a ? [a.message.id, a.outgoing, a.peer]
    : 'thought' in a ? a.thought : a.tool.modelContent), [
    ['old', false, '后端开发'], '分析', ['sent', true, '后端开发'], '拒绝', ['late', false, '后端开发'],
  ]);
  assert.equal(segments[0].at, undefined);
});
