/**
 * Pure team-subgraph model and view logic.
 *
 * The team view is a read-only projection of `Snapshot.boards`. Identities are resolved strictly
 * from `board.frame` + `board.owner`, `plan.version` and `team.id`; display names and round
 * numbers are never used to guess an identity.
 */
import type {
  Edge,
  Graph,
  Node,
  PublicFrame,
  PublicSlot,
  Snapshot,
  TeamBoardView,
  TeamTaskView,
  Trace,
} from '@weave/contracts';
import type { NodeOverlay } from '../workflow/nodeStatus';

export type TeamPlan = TeamBoardView['plans'][number];
export type TeamEntry = TeamBoardView['teams'][number];
export type TeamMember = TeamEntry['members'][number];
export type TeamMessage = TeamEntry['messages'][number];
export type TeamAssignment = TeamEntry['assignments'][number];
export type TeamTree = TeamBoardView['trees'][number];

export const TEAM_ORCHESTRATOR_ID = '@orchestrator';
export const TEAM_ORCHESTRATOR_NAME = '编排器';
/** Lane offset that clears the 252px member cards so a reverse edge stays visible and clickable. */
export const TEAM_EDGE_OFFSET = 168;

export const TEAM_TABS = [
  { id: 'graph', label: '团队图' },
  { id: 'tasks', label: '任务清单' },
  { id: 'messages', label: '消息' },
] as const;
export type TeamTab = (typeof TEAM_TABS)[number]['id'];

export type TeamPin = { slotId?: string; planVersion?: number; teamId?: string };
export type TeamViewState = {
  /** Supervisor node id in the parent graph. */
  owner: string;
  /** Parent frame id whose board record is shown; absent before the first run or without a match. */
  frameId?: string;
  /** Draft path of the graph containing the orchestrator (edit mode breadcrumbs). */
  draftPath?: string[];
  /** False while the user returned to the parent canvas; state is kept so re-entry restores it. */
  open?: boolean;
  /** Manual selection of round slot, plan version and team generation. Ignored while `follow` is true. */
  pin?: TeamPin;
  /** Follow the latest plan/team as records arrive. Defaults to true. */
  follow?: boolean;
  tab?: TeamTab;
  /** Selected graph node id: orchestrator or a member/preview-member node. */
  member?: string;
  /** Selected task-dependency edge key (`fromNodeId->toNodeId`). */
  edgeKey?: string;
  taskFocus?: { id: string; at: number };
};
export type TeamDraft = { body: string; wake: boolean };

export const TEAM_STATUS_LABELS: Record<string, string> = {
  active: '执行中',
  closing: '收尾中',
  blocked: '阻塞',
  handed: '已移交',
  closed: '已关闭',
};
export const PLAN_DECISION_LABELS: Record<string, string> = {
  approved: '已批准',
  automatic: '自动批准',
  revise: '提出修改',
  cancel: '已取消',
};
export function teamStatusLabel(status: string | undefined): string {
  return status ? TEAM_STATUS_LABELS[status] ?? status : '尚未生成';
}
export function planDecisionLabel(plan: TeamPlan | undefined): string {
  return plan?.decision ? PLAN_DECISION_LABELS[plan.decision.kind] ?? plan.decision.kind : '等待审批';
}

/** The exact board record for a parent frame and supervisor node; never matched by name. */
export function findTeamBoard(
  view: Snapshot | undefined,
  frameId: string | undefined,
  owner: string | undefined,
): TeamBoardView | undefined {
  if (!view?.boards || !frameId || !owner) return undefined;
  return view.boards.find((board) => board.frame === frameId && board.owner === owner);
}

/** Resolve the parent frame for a draft path (root → module node ids). */
export function frameAtDraftPath(root: PublicFrame | undefined, path: string[]): PublicFrame | undefined {
  if (!root) return undefined;
  let frame = root;
  for (const id of path) {
    const current = (frame.slots ?? []).find((slot) => slot.node === id && slot.child);
    const historical = current ?? (frame.history ?? []).find((slot) => slot.node === id && slot.child);
    if (!historical?.child) return undefined;
    frame = historical.child;
  }
  return frame;
}

/** Supervisor slots for a node in one frame, newest/current first. */
export function teamSupervisorSlots(frame: PublicFrame | undefined, owner: string): PublicSlot[] {
  if (!frame) return [];
  const current = (frame.slots ?? []).filter((slot) => slot.node === owner);
  const history = (frame.history ?? []).filter((slot) => slot.node === owner);
  return [...current, ...history];
}

export type TeamRoundOption = {
  /** Slot id identity; undefined for plans recorded without a slot. */
  slotId?: string;
  round?: number;
  label: string;
  planVersions: number[];
};

/**
 * Round choices derived from plan slot identities. Round labels are display only; selection and
 * resolution key on the slot id.
 */
export function teamRoundOptions(board: TeamBoardView | undefined, frame?: PublicFrame): TeamRoundOption[] {
  if (!board) return [];
  const rounds = new Map<string, number>();
  for (const slot of teamSupervisorSlots(frame, board.owner)) rounds.set(slot.id, slot.round);
  const groups = new Map<string, number[]>();
  for (const plan of board.plans) {
    const key = plan.slot ?? '';
    const list = groups.get(key) ?? [];
    list.push(plan.version);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([slotId, planVersions]) => {
      const round = slotId ? rounds.get(slotId) : undefined;
      return {
        ...(slotId ? { slotId } : {}),
        ...(round !== undefined ? { round } : {}),
        label:
          round !== undefined
            ? `第 ${round} 轮`
            : slotId
              ? `轮次 ${slotId.slice(0, 6)}`
              : '未关联轮次',
        planVersions: [...planVersions],
      };
    })
    .sort((a, b) => (a.round ?? Number.MAX_SAFE_INTEGER) - (b.round ?? Number.MAX_SAFE_INTEGER));
}

export type TeamLatestIdentity = {
  slotId?: string;
  planVersion?: number;
  teamId?: string;
  generation?: number;
};

export type TeamSelection = {
  plan?: TeamPlan;
  team?: TeamEntry;
  slotId?: string;
  planVersion?: number;
  teamId?: string;
  generation?: number;
  /** True when a plan exists but the selected version has no team yet. */
  preview: boolean;
  follow: boolean;
  hasUpdate: boolean;
  latest: TeamLatestIdentity;
};

function latestTeamForPlan(board: TeamBoardView | undefined, version: number | undefined): TeamEntry | undefined {
  if (!board || version === undefined) return undefined;
  const matches = board.teams.filter((team) => team.version === version);
  return matches.sort((a, b) => a.generation - b.generation).at(-1);
}

export function latestTeamIdentity(board: TeamBoardView | undefined): TeamLatestIdentity {
  const plans = [...(board?.plans ?? [])].sort((a, b) => a.version - b.version);
  const plan = plans.at(-1);
  const team = latestTeamForPlan(board, plan?.version);
  return {
    ...(plan?.slot ? { slotId: plan.slot } : {}),
    ...(plan ? { planVersion: plan.version } : {}),
    ...(team ? { teamId: team.id, generation: team.generation } : {}),
  };
}

function selectionForPlan(
  board: TeamBoardView,
  plan: TeamPlan | undefined,
  requestedTeamId?: string,
): { plan?: TeamPlan; team?: TeamEntry } {
  if (!plan) return {};
  if (requestedTeamId) {
    const chosen = board.teams.find((team) => team.id === requestedTeamId);
    if (chosen && chosen.version === plan.version) return { plan, team: chosen };
  }
  return { plan, team: latestTeamForPlan(board, plan.version) };
}

/**
 * Resolve the displayed plan/team from the board and the independent team pin.
 *
 * - `follow` (default) follows the latest plan version, and its latest team generation.
 * - A manual pin selects by `team.id` first, then `plan.version`, then round `slotId`.
 * - `hasUpdate` is true only while manually viewing something older than the latest records;
 *   callers show a notice and never auto-jump.
 */
export function resolveTeamSelection(
  board: TeamBoardView | undefined,
  state: Pick<TeamViewState, 'follow' | 'pin'> = {},
): TeamSelection {
  const latest = latestTeamIdentity(board);
  const follow = state.follow !== false;
  if (!board || (!board.plans.length && !board.teams.length)) {
    return {
      preview: false,
      follow,
      hasUpdate: false,
      latest,
      ...(latest.slotId ? { slotId: latest.slotId } : {}),
    };
  }
  const plans = [...board.plans].sort((a, b) => a.version - b.version);
  if (!plans.length) {
    // Defensive: a team record without its plan still resolves by team.id/generation.
    const teams = [...board.teams].sort((a, b) => a.generation - b.generation);
    const team = teams.at(-1);
    return {
      ...(team ? { team } : {}),
      ...(team ? { planVersion: team.version, teamId: team.id, generation: team.generation } : {}),
      preview: false,
      follow,
      hasUpdate: false,
      latest,
    };
  }
  let plan: TeamPlan | undefined;
  let team: TeamEntry | undefined;
  if (follow) {
    plan = plans.at(-1);
    team = latestTeamForPlan(board, plan?.version);
  } else {
    const pin = state.pin ?? {};
    const pinnedTeam = pin.teamId ? board.teams.find((entry) => entry.id === pin.teamId) : undefined;
    if (pinnedTeam) {
      team = pinnedTeam;
      plan = plans.find((entry) => entry.version === pinnedTeam.version);
    } else if (pin.planVersion !== undefined) {
      plan = plans.find((entry) => entry.version === pin.planVersion);
      team = latestTeamForPlan(board, plan?.version);
    } else if (pin.slotId !== undefined) {
      const candidates = plans.filter((entry) => (entry.slot ?? '') === pin.slotId);
      plan = candidates.at(-1);
      team = latestTeamForPlan(board, plan?.version);
    } else {
      plan = plans.at(-1);
      team = latestTeamForPlan(board, plan?.version);
    }
    // A stale pin falls back to the latest available record rather than inventing one.
    if (!plan && !team) {
      plan = plans.at(-1);
      team = latestTeamForPlan(board, plan?.version);
    }
  }
  if (team && !plan) plan = plans.find((entry) => entry.version === team!.version);
  const planVersion = plan?.version;
  const teamId = team?.id;
  const generation = team?.generation;
  const selectedKey = `${planVersion ?? ''}:${teamId ?? ''}`;
  const latestKey = `${latest.planVersion ?? ''}:${latest.teamId ?? ''}`;
  const hasUpdate = !follow && (latest.planVersion !== undefined || latest.teamId !== undefined) &&
    selectedKey !== latestKey;
  return {
    ...(plan ? { plan } : {}),
    ...(team ? { team } : {}),
    ...(plan?.slot ?? (follow ? undefined : state.pin?.slotId)
      ? { slotId: plan?.slot ?? (follow ? undefined : state.pin?.slotId) }
      : {}),
    ...(planVersion !== undefined ? { planVersion } : {}),
    ...(teamId ? { teamId } : {}),
    ...(generation !== undefined ? { generation } : {}),
    preview: !!plan && !team,
    follow,
    hasUpdate,
    latest,
  };
}

/** Team was rebuilt for the same plan version; the latest generation alone can receive messages. */
export function selectedTeamIsLatest(board: TeamBoardView | undefined, team: TeamEntry | undefined): boolean {
  if (!board || !team) return false;
  const latest = board.teams.at(-1);
  return !!latest && latest.id === team.id;
}

export function teamPlansForRound(board: TeamBoardView | undefined, slotId: string | undefined): TeamPlan[] {
  if (!board) return [];
  return [...board.plans]
    .filter((plan) => (plan.slot ?? '') === (slotId ?? ''))
    .sort((a, b) => a.version - b.version);
}

export function teamTeamsForPlan(board: TeamBoardView | undefined, planVersion: number | undefined): TeamEntry[] {
  if (!board || planVersion === undefined) return [];
  return board.teams
    .filter((team) => team.version === planVersion)
    .sort((a, b) => a.generation - b.generation);
}

/* ------------------------------------------------------------------ parties / tasks */

export type TeamPartyKind = 'orchestrator' | 'member' | 'user' | 'host' | 'unknown';
export type TeamParty = { id: string; label: string; kind: TeamPartyKind };

/** Resolve a message/task address to a display label without guessing across generations. */
export function teamParty(id: string, board?: TeamBoardView, team?: TeamEntry): TeamParty {
  if (id === 'user') return { id, label: '用户', kind: 'user' };
  if (id === 'host') return { id, label: '宿主', kind: 'host' };
  if (board && id === board.instance) return { id, label: TEAM_ORCHESTRATOR_NAME, kind: 'orchestrator' };
  const member = team?.members.find((entry) => entry.id === id);
  if (member) return { id, label: member.name, kind: 'member' };
  return { id, label: id, kind: 'unknown' };
}

export function teamMemberName(
  id: string | undefined,
  board?: TeamBoardView,
  team?: TeamEntry,
): string | undefined {
  if (!id) return undefined;
  if (board && id === board.instance) return TEAM_ORCHESTRATOR_NAME;
  return team?.members.find((entry) => entry.id === id)?.name;
}

export type TeamTaskStatus = 'verified' | 'blocked' | 'waiting' | 'running' | 'claimed' | 'unclaimed';
export const TEAM_TASK_STATUS_LABELS: Record<TeamTaskStatus, string> = {
  verified: '已核验',
  blocked: '阻塞',
  waiting: '等待',
  running: '执行中',
  claimed: '已认领',
  unclaimed: '待认领',
};

/**
 * Task state from the projected public fields. Plan preview tasks have no owner yet and stay
 * "待认领"; the plan's proposed owner is only a recommendation.
 */
export function teamTaskStatus(task: TeamTaskView, preview = false): { state: TeamTaskStatus; label: string } {
  let state: TeamTaskStatus;
  if (task.sha) state = 'verified';
  else if (task.blocker) state = 'blocked';
  else if (task.wait) state = 'waiting';
  else if (task.assignment) state = 'running';
  else if (task.owner && !preview) state = 'claimed';
  else state = 'unclaimed';
  return { state, label: TEAM_TASK_STATUS_LABELS[state] };
}

export type TeamTaskOwner = {
  /** Node id in the team graph (runtime owner member id or preview member node id). */
  nodeId?: string;
  /** Runtime member id when an actual owner accepted the task. */
  memberId?: string;
  name: string;
  /** True when no actual owner has claimed the task. */
  pending: boolean;
  /** Plan-recommended member name, when present. */
  proposed?: string;
};

export function previewMemberNodeId(planVersion: number | undefined, index: number): string {
  return `preview:${planVersion ?? 0}:${index}`;
}

function previewMemberMap(plan: TeamPlan | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const [index, member] of (plan?.members ?? []).entries())
    map.set(member.name, previewMemberNodeId(plan?.version, index));
  return map;
}

/** Owner shown in the task list and used to route dependency edges. */
export function teamTaskOwner(
  task: TeamTaskView,
  context: { board?: TeamBoardView; plan?: TeamPlan; team?: TeamEntry; preview?: boolean },
): TeamTaskOwner {
  const { board, plan, team } = context;
  const preview = context.preview ?? !team;
  if (preview) {
    const nodeId = task.member ? previewMemberMap(plan).get(task.member) : undefined;
    return {
      ...(nodeId ? { nodeId } : {}),
      name: '待认领',
      pending: true,
      ...(task.member ? { proposed: task.member } : {}),
    };
  }
  if (!task.owner) {
    return {
      name: '待认领',
      pending: true,
      ...(task.member ? { proposed: task.member } : {}),
    };
  }
  const name = teamMemberName(task.owner, board, team) ?? task.owner;
  return { nodeId: task.owner, memberId: task.owner, name, pending: false };
}

export function teamTaskDepends(
  task: TeamTaskView,
  tasks: readonly TeamTaskView[],
): { id: string; title?: string; task?: TeamTaskView }[] {
  return task.depends.map((id) => {
    const found = tasks.find((entry) => entry.id === id);
    return { id, ...(found ? { title: found.title, task: found } : {}) };
  });
}

export function teamTaskCreator(
  task: TeamTaskView,
  context: { board?: TeamBoardView; plan?: TeamPlan; team?: TeamEntry; preview?: boolean },
): string {
  if (task.creator) return teamParty(task.creator, context.board, context.team).label;
  if (task.source === 'supplement' || task.source === 'supervisor') return '编排器';
  if (task.source === 'plan' || context.preview) return '计划';
  return '计划';
}

export function teamTaskSourceLabel(task: TeamTaskView, preview = false): string {
  if (task.source === 'supplement') return '补充任务';
  if (task.source === 'supervisor') return '编排器补充';
  if (task.source === 'plan' || preview) return '计划';
  return '计划';
}

/** Resolve the basis task id to a readable title, keeping the id in the detail view. */
export function teamTaskBasis(task: TeamTaskView, tasks: readonly TeamTaskView[]): string | undefined {
  if (!task.basis) return undefined;
  const found = tasks.find((entry) => entry.id === task.basis);
  return found ? `${found.title}（${task.basis}）` : task.basis;
}

/** Tree record for the selected plan version/generation, falling back to the task tree id. */
export function teamTaskTree(
  task: TeamTaskView,
  board: TeamBoardView | undefined,
  planVersion: number | undefined,
  teamId?: string,
): TeamTree | undefined {
  if (!board?.trees || !task.tree) return undefined;
  const all = board.trees.filter((tree) => tree.id === task.tree);
  // The same logical tree can be re-leased in a later rebuilding generation. Prefer the lease
  // bound to the selected team; older projections without `team` keep the previous fallback.
  const scoped = teamId ? all.filter((tree) => !tree.team || tree.team === teamId) : all;
  const matches = scoped.length ? scoped : all;
  const byVersion = matches.find((tree) => tree.version === planVersion);
  return byVersion ?? matches.at(-1);
}

export function teamTreeWriterLabel(
  tree: TeamTree | undefined,
  team: TeamEntry | undefined,
  board?: TeamBoardView,
): string | undefined {
  if (!tree?.writer) return undefined;
  const assignment = team?.assignments.find((entry) => entry.id === tree.writer);
  if (assignment) return teamMemberName(assignment.member, board, team) ?? assignment.member;
  return tree.writer;
}

/* ------------------------------------------------------------------ dependencies */

export type TeamDependencyEdge = {
  key: string;
  fromNodeId: string;
  toNodeId: string;
  fromName: string;
  toName: string;
  /** All prerequisite → dependent task pairs merged into this directed member edge. */
  pairs: TeamTaskPair[];
  /** Pixel offset so opposite dependency directions stay visibly separate. */
  offset: number;
  /** True when the source member is ranked below the target (a retained reverse dependency). */
  back: boolean;
};

export type TeamTaskPair = {
  key: string;
  fromTask: TeamTaskView;
  toTask: TeamTaskView;
  fromNodeId: string;
  toNodeId: string;
  fromName: string;
  toName: string;
  /** The prerequisite task has been verified. */
  ready: boolean;
  state: 'preview' | 'verified' | 'blocked' | 'waiting' | 'claimed' | 'running' | 'pending';
  label: string;
  blocker?: string;
  wait?: string;
};

export function dependencyPair(
  fromTask: TeamTaskView,
  toTask: TeamTaskView,
  owners: { from: TeamTaskOwner; to: TeamTaskOwner },
  preview: boolean,
): TeamTaskPair {
  const ready = !!fromTask.sha;
  let state: TeamTaskPair['state'];
  let label: string;
  if (preview) {
    state = 'preview';
    label = '计划预览 · 尚未执行';
  } else if (fromTask.sha) {
    state = 'verified';
    label = '前置任务已核验';
  } else if (fromTask.blocker) {
    state = 'blocked';
    label = '前置任务阻塞';
  } else if (fromTask.wait) {
    state = 'waiting';
    label = '前置任务等待中';
  } else if (fromTask.assignment) {
    state = 'running';
    label = '前置任务执行中';
  } else if (fromTask.owner) {
    state = 'claimed';
    label = '前置任务已认领';
  } else {
    state = 'pending';
    label = '前置任务待认领';
  }
  const blocker = toTask.blocker ?? fromTask.blocker;
  const wait = toTask.wait ?? fromTask.wait;
  return {
    key: `${fromTask.id}->${toTask.id}`,
    fromTask,
    toTask,
    fromNodeId: owners.from.nodeId ?? '',
    toNodeId: owners.to.nodeId ?? '',
    fromName: owners.from.name,
    toName: owners.to.name,
    ready,
    state,
    label,
    ...(blocker ? { blocker } : {}),
    ...(wait ? { wait } : {}),
  };
}

/**
 * Cycle-safe dependency ranks. Kahn's algorithm with a deterministic break when the remaining
 * member graph contains a cycle (legal when two members depend on each other across tasks).
 */
export function dependencyRanks(
  nodeIds: readonly string[],
  edges: readonly { from: string; to: string }[],
): Record<string, number> {
  const rank: Record<string, number> = Object.fromEntries(nodeIds.map((id) => [id, 0]));
  const order = new Map(nodeIds.map((id, index) => [id, index]));
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>(nodeIds.map((id) => [id, 0]));
  const seen = new Set<string>();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (!order.has(edge.from) || !order.has(edge.to)) continue;
    const key = edge.from + '\u0000' + edge.to;
    if (seen.has(key)) continue;
    seen.add(key);
    let list = outgoing.get(edge.from);
    if (!list) {
      list = [];
      outgoing.set(edge.from, list);
    }
    list.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  const remaining = new Set(nodeIds);
  while (remaining.size) {
    let ready = [...remaining].filter((id) => (indegree.get(id) ?? 0) === 0);
    if (!ready.length) {
      // Break a legal member cycle at the earliest declared member; scheduling still uses the task graph.
      const next = [...remaining].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))[0];
      ready = [next];
    }
    ready.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    for (const id of ready) {
      if (!remaining.has(id)) continue;
      remaining.delete(id);
      for (const target of outgoing.get(id) ?? []) {
        if (remaining.has(target)) {
          rank[target] = Math.max(rank[target] ?? 0, (rank[id] ?? 0) + 1);
          indegree.set(target, Math.max(0, (indegree.get(target) ?? 0) - 1));
        }
      }
    }
  }
  return rank;
}

/* ------------------------------------------------------------------ graph model */

export type TeamNodeModel = {
  id: string;
  kind: 'orchestrator' | 'member' | 'preview';
  name: string;
  memberId?: string;
  instance?: string;
  template?: string;
  model?: string;
  status?: string;
  node: Node;
  overlay?: NodeOverlay;
  order: number;
  preview: boolean;
};

export type TeamGraphEdge = Edge & {
  id: string;
  kind: 'control';
  from: string;
  to: string;
  team: { offset: number; key: string; count: number; label: string };
};

export type TeamGraphModel = {
  orchestrator: TeamNodeModel;
  members: TeamNodeModel[];
  nodes: TeamNodeModel[];
  edges: TeamDependencyEdge[];
  tasks: TeamTaskView[];
  preview: boolean;
  graph: Graph;
  /** Members-only graph used by the workflow overview team layer. */
  memberGraph: Graph;
  layout: Record<string, { x: number; y: number }>;
  overlays: Map<string, NodeOverlay>;
  memberRanks: Record<string, number>;
};

const CARD_WIDTH = 252;
const COLUMN_STEP = 360;
const ROW_STEP = 224;
const MEMBER_TOP = 236;

function clean(part: string | undefined): string {
  return (part ?? '').trim();
}

function orchestratorNode(ownerNode: Node | undefined): Node {
  const inputs = ownerNode?.config?.inputs;
  if (ownerNode && ownerNode.type === 'agent' && ownerNode.config?.mode === 'supervisor') {
    return {
      ...structuredClone(ownerNode),
      id: TEAM_ORCHESTRATOR_ID,
      type: 'agent',
      label: clean(typeof ownerNode.label === 'string' ? ownerNode.label : undefined) || TEAM_ORCHESTRATOR_NAME,
      config: { ...structuredClone(ownerNode.config) },
    };
  }
  return {
    id: TEAM_ORCHESTRATOR_ID,
    type: 'agent',
    label: TEAM_ORCHESTRATOR_NAME,
    config: {
      mode: 'supervisor',
      template: 'super-agent',
      inputs: Array.isArray(inputs)
        ? structuredClone(inputs)
        : [
            { id: 'design', label: '设计规格' },
            { id: 'feedback', label: '退回意见', required: false },
          ],
      keepContext: true,
      confirm: true,
    },
  };
}

function memberNode(
  id: string,
  name: string,
  template: string,
  model: string | undefined,
  preview: boolean,
): Node {
  return {
    id,
    type: 'agent',
    label: name,
    config: {
      mode: 'normal',
      template,
      ...(model ? { model } : {}),
      ...(preview ? { recommended: true } : {}),
      inputs: [{ id: 'task', label: '任务材料' }],
    },
  };
}

/** Map member statuses back onto ordinary node statuses; no team-only status is introduced. */
export function teamMemberOverlay(member: TeamMember, team: TeamEntry): NodeOverlay | undefined {
  const assignments = team.assignments
    .filter((assignment) => assignment.member === member.id)
    .sort((a, b) => a.started - b.started);
  const latest = assignments.at(-1);
  const task = latest?.task
    ? team.tasks.find((entry) => entry.owner === member.id && entry.id === latest.task)
    : undefined;
  const reason = task?.wait ?? task?.blocker ?? latest?.blocked;
  switch (member.status) {
    case 'running':
      return { status: 'running', ...(reason ? { reason } : {}) };
    case 'waiting':
      return { status: 'waiting', waiting: 'other', ...(reason ? { reason } : {}) };
    case 'released': {
      if (latest?.blocked) return { status: 'blocked', reason: latest.blocked };
      if (latest && latest.ended !== undefined) return { status: 'completed' };
      return { status: 'cancelled' };
    }
    case 'idle':
    default: {
      if (!latest) return { status: 'pending' };
      if (latest.blocked) return { status: 'blocked', reason: latest.blocked };
      if (latest.ended !== undefined) return { status: 'completed' };
      return { status: 'pending' };
    }
  }
}

export function teamOrchestratorOverlay(input: {
  team?: TeamEntry;
  plan?: TeamPlan;
  preview: boolean;
  slot?: PublicSlot;
  runStatus?: string;
}): NodeOverlay | undefined {
  const { team, plan, preview, slot, runStatus } = input;
  if (slot) {
    return {
      status: slot.status,
      ...(slot.round !== undefined ? { round: slot.round } : {}),
      ...(slot.reason ? { reason: slot.reason } : {}),
    };
  }
  if (preview) {
    if (!plan?.decision) return { status: 'waiting', waiting: 'approval' };
    if (['approved', 'automatic'].includes(plan.decision.kind)) return { status: 'pending' };
    return { status: 'cancelled' };
  }
  if (team) {
    if (team.status === 'active' || team.status === 'closing') return { status: 'running' };
    if (team.status === 'blocked') return { status: 'blocked' };
    if (runStatus && ['failed', 'cancelled', 'blocked'].includes(runStatus))
      return { status: runStatus as NodeOverlay['status'] };
    return { status: 'completed' };
  }
  return undefined;
}

export type BuildTeamGraphInput = {
  board?: TeamBoardView;
  plan?: TeamPlan;
  team?: TeamEntry;
  ownerNode?: Node;
  frame?: PublicFrame;
  runStatus?: string;
  /** Artificial preview even when a team record exists (not used by the main model). */
  preview?: boolean;
};

/** Build the read-only team graph model reused by the main team canvas and the workflow overview. */
export function buildTeamGraphModel(input: BuildTeamGraphInput): TeamGraphModel {
  const { board, plan, team, frame } = input;
  const preview = input.preview ?? !team;
  const tasks = team?.tasks ?? plan?.tasks ?? [];
  const memberSpecs: TeamMember[] = team
    ? (team.members ?? [])
    : (plan?.members ?? []).map((member, index) => ({
        ...member,
        id: previewMemberNodeId(plan?.version, index),
        instance: '',
        status: 'idle',
      }));
  const orchNode = orchestratorNode(input.ownerNode);
  const orchSlots = frame && board ? teamSupervisorSlots(frame, board.owner) : [];
  const orchSlot =
    (plan?.slot ? orchSlots.find((slot) => slot.id === plan.slot) : undefined) ?? orchSlots[0];
  const orchOverlay = teamOrchestratorOverlay({
    team,
    plan,
    preview,
    slot: orchSlot,
    runStatus: input.runStatus,
  });
  const orchestrator: TeamNodeModel = {
    id: TEAM_ORCHESTRATOR_ID,
    kind: 'orchestrator',
    name: clean(typeof orchNode.label === 'string' ? orchNode.label : undefined) || TEAM_ORCHESTRATOR_NAME,
    node: orchNode,
    ...(orchOverlay ? { overlay: orchOverlay } : {}),
    order: -1,
    preview,
  };
  const members: TeamNodeModel[] = memberSpecs.map((member, index) => {
    const runtime = !!team;
    const node = memberNode(member.id, member.name, member.template, member.model, !runtime);
    const overlay = runtime ? teamMemberOverlay(member, team) : undefined;
    return {
      id: member.id,
      kind: runtime ? 'member' : 'preview',
      name: member.name,
      ...(runtime ? { memberId: member.id, instance: member.instance, status: member.status } : {}),
      template: member.template,
      ...(member.model ? { model: member.model } : {}),
      node,
      ...(overlay ? { overlay } : {}),
      order: index,
      preview: !runtime,
    };
  });
  const ownerByNode = new Map<string, TeamTaskOwner>();
  for (const task of tasks) ownerByNode.set(task.id, teamTaskOwner(task, { board, plan, team, preview }));
  const pairs: { raw: TeamTaskPair; fromIndex: number; toIndex: number }[] = [];
  for (const [toIndex, task] of tasks.entries()) {
    for (const dep of task.depends) {
      const fromTask = tasks.find((entry) => entry.id === dep);
      if (!fromTask) continue;
      const fromOwner = ownerByNode.get(fromTask.id);
      const toOwner = ownerByNode.get(task.id);
      if (!fromOwner?.nodeId || !toOwner?.nodeId) continue;
      if (fromOwner.nodeId === toOwner.nodeId) continue;
      const fromIndex = members.findIndex((member) => member.id === fromOwner.nodeId);
      const toIndex = members.findIndex((member) => member.id === toOwner.nodeId);
      if (fromIndex < 0 || toIndex < 0) continue;
      pairs.push({
        raw: dependencyPair(fromTask, task, { from: fromOwner, to: toOwner }, preview),
        fromIndex,
        toIndex,
      });
    }
  }
  // Merge same-direction owner pairs; detail keeps every prerequisite → dependent task pair.
  const grouped = new Map<string, TeamDependencyEdge>();
  for (const { raw } of pairs) {
    const key = raw.fromNodeId + '->' + raw.toNodeId;
    const existing = grouped.get(key);
    if (existing) {
      existing.pairs.push(raw);
      continue;
    }
    grouped.set(key, {
      key,
      fromNodeId: raw.fromNodeId,
      toNodeId: raw.toNodeId,
      fromName: raw.fromName,
      toName: raw.toName,
      pairs: [raw],
      offset: 0,
      back: false,
    });
  }
  const edges = [...grouped.values()];
  const memberRanks = dependencyRanks(
    members.map((member) => member.id),
    edges.map((edge) => ({ from: edge.fromNodeId, to: edge.toNodeId })),
  );
  for (const edge of edges) {
    edge.back = (memberRanks[edge.fromNodeId] ?? 0) > (memberRanks[edge.toNodeId] ?? 0);
  }
  // Opposite dependency directions get opposite lanes so both remain legible.
  const assigned = new Set<string>();
  for (const edge of edges) {
    if (edge.offset !== 0) continue;
    const reverse = grouped.get(edge.toNodeId + '->' + edge.fromNodeId);
    if (reverse && reverse !== edge) {
      if (!assigned.has(edge.key)) {
        edge.offset = TEAM_EDGE_OFFSET;
        reverse.offset = -TEAM_EDGE_OFFSET;
        assigned.add(edge.key);
        assigned.add(reverse.key);
      }
    }
  }
  // A cycle can produce a backward edge without a matching reverse edge. Give it a lane too,
  // otherwise it would run through the member cards in the same way as an opposite pair.
  for (const edge of edges) {
    if (edge.back && edge.offset === 0) edge.offset = TEAM_EDGE_OFFSET;
  }
  // Cycle-safe layered layout: orchestrator above all members, ranks by row.
  const rows = new Map<number, string[]>();
  for (const member of members) {
    const rank = memberRanks[member.id] ?? 0;
    const row = rows.get(rank) ?? [];
    row.push(member.id);
    rows.set(rank, row);
  }
  const layout: Record<string, { x: number; y: number }> = {};
  let widest = 1;
  const orderedRows = [...rows.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, ids] of orderedRows) widest = Math.max(widest, ids.length);
  for (const [rank, ids] of orderedRows) {
    const sorted = ids
      .map((id) => members.find((member) => member.id === id)!)
      .sort((a, b) => a.order - b.order);
    for (const [index, member] of sorted.entries()) {
      layout[member.id] = {
        x: (index - (sorted.length - 1) / 2) * COLUMN_STEP,
        y: MEMBER_TOP + rank * ROW_STEP,
      };
    }
  }
  const memberXs = members.map((member) => layout[member.id]?.x ?? 0);
  const orchestratorX =
    memberXs.length > 0 ? (Math.min(...memberXs) + Math.max(...memberXs)) / 2 : 0;
  layout[TEAM_ORCHESTRATOR_ID] = { x: orchestratorX, y: 0 };
  // Translate centers to top-left positions using the standard card width.
  for (const id of Object.keys(layout)) layout[id] = { x: layout[id].x - CARD_WIDTH / 2, y: layout[id].y };

  const nodes: TeamNodeModel[] = [orchestrator, ...members];
  const graphNodes: Node[] = nodes.map((entry) => entry.node);
  const graphEdges: TeamGraphEdge[] = edges.map((edge) => ({
    id: 'team-dep:' + edge.key,
    kind: 'control',
    from: edge.fromNodeId,
    to: edge.toNodeId,
    team: {
      offset: edge.offset,
      key: edge.key,
      count: edge.pairs.length,
      label: `${edge.fromName} → ${edge.toName} · ${edge.pairs.length} 项依赖`,
    },
  }));
  const graph: Graph = { nodes: graphNodes, edges: graphEdges };
  const memberGraph: Graph = { nodes: members.map((member) => member.node), edges: graphEdges };
  const overlays = new Map<string, NodeOverlay>();
  for (const entry of nodes) if (entry.overlay) overlays.set(entry.id, entry.overlay);
  return {
    orchestrator,
    members,
    nodes,
    edges,
    tasks,
    preview,
    graph,
    memberGraph,
    layout,
    overlays,
    memberRanks,
  };
}

export function selectedTeamNode(model: TeamGraphModel, member: string | undefined): TeamNodeModel | undefined {
  if (!member) return undefined;
  return model.nodes.find((node) => node.id === member);
}

export function selectedTeamEdge(
  model: TeamGraphModel,
  edgeKey: string | undefined,
): { edge: TeamDependencyEdge; index: number } | undefined {
  if (!edgeKey) return undefined;
  const index = model.edges.findIndex((edge) => edge.key === edgeKey);
  return index >= 0 ? { edge: model.edges[index], index } : undefined;
}

/* ------------------------------------------------------------------ messages */

export type TeamMessageDelivery = 'pending' | 'claimed' | 'user';

export type TeamMessageView = {
  message: TeamMessage;
  from: TeamParty;
  to: TeamParty;
  delivery: TeamMessageDelivery;
  deliveryLabel: string;
  wakeLabel: string;
  kindLabel?: string;
  replyToSequence?: number;
  taskTitle?: string;
  taskId?: string;
};

export function teamMessageDelivery(message: TeamMessage): {
  delivery: TeamMessageDelivery;
  label: string;
} {
  if (message.delivered === 'user') return { delivery: 'user', label: '用户已接收' };
  if (message.delivered) return { delivery: 'claimed', label: '已领取' };
  return { delivery: 'pending', label: '待领取' };
}

export function teamMessageView(
  message: TeamMessage,
  context: { board?: TeamBoardView; team?: TeamEntry },
): TeamMessageView {
  const from = teamParty(message.from, context.board, context.team);
  const to = teamParty(message.to, context.board, context.team);
  const delivery = teamMessageDelivery(message);
  const replyTo = message.replyTo
    ? context.team?.messages.find((entry) => entry.id === message.replyTo)
    : undefined;
  const task = message.task
    ? context.team?.tasks.find((entry) => entry.id === message.task)
    : undefined;
  const kindLabel =
    message.kind === 'user'
      ? '用户消息'
      : message.kind === 'ready'
        ? '就绪通知'
        : message.kind === 'replan'
          ? '重排请求'
          : message.kind === 'message'
            ? undefined
            : undefined;
  return {
    message,
    from,
    to,
    delivery: delivery.delivery,
    deliveryLabel: delivery.label,
    wakeLabel: message.wake ? '唤醒' : '仅通知',
    ...(kindLabel ? { kindLabel } : {}),
    ...(replyTo ? { replyToSequence: replyTo.sequence } : {}),
    ...(message.task ? { taskId: message.task } : {}),
    ...(task ? { taskTitle: task.title } : {}),
  };
}

export function teamMessages(
  team: TeamEntry | undefined,
  context: { board?: TeamBoardView },
): TeamMessageView[] {
  return [...(team?.messages ?? [])]
    .sort((a, b) => a.sequence - b.sequence)
    .map((message) => teamMessageView(message, { ...context, team }));
}

export function filterTeamMessages(
  messages: readonly TeamMessageView[],
  filter: { from?: string; to?: string },
): TeamMessageView[] {
  return messages.filter(
    (entry) =>
      (!filter.from || entry.message.from === filter.from) &&
      (!filter.to || entry.message.to === filter.to),
  );
}

export function relatedTeamMessages(
  team: TeamEntry | undefined,
  address: string | undefined,
  context: { board?: TeamBoardView },
): TeamMessageView[] {
  if (!address) return [];
  return teamMessages(team, context).filter(
    (entry) => entry.message.from === address || entry.message.to === address,
  );
}

export type TeamMessageAddress = { id: string; label: string; kind: TeamPartyKind };

/** Sender/recipient filter options present in the current team's messages. */
export function teamMessageAddresses(
  team: TeamEntry | undefined,
  context: { board?: TeamBoardView },
  side: 'from' | 'to',
): TeamMessageAddress[] {
  const seen = new Set<string>();
  const list: TeamMessageAddress[] = [];
  for (const entry of teamMessages(team, context)) {
    const party = entry[side];
    if (seen.has(party.id)) continue;
    seen.add(party.id);
    list.push({ id: party.id, label: party.label, kind: party.kind });
  }
  return list;
}

/* ------------------------------------------------------------------ trace targets */

export type TeamTraceTarget =
  | {
      kind: 'member';
      enabled: boolean;
      node?: string;
      instance?: string;
      slotId?: string;
    }
  | {
      kind: 'orchestrator';
      enabled: boolean;
      node?: string;
      invocationIds: string[];
      /** Planning runs have no finalized plan invocation yet; show their public supervisor rows. */
      allowAll: boolean;
    };

/** Team agent calls store their invocation scope as JSON [runId, frameId, supervisor owner]. */
export function teamOrchestratorNodeKey(runId: string, frameId: string, owner: string): string {
  return JSON.stringify([runId, frameId, owner]);
}

export function orchestratorInvocationIds(plan?: TeamPlan, team?: TeamEntry): string[] {
  const ids = new Set<string>();
  if (plan?.invocation) ids.add(plan.invocation);
  for (const id of team?.invocations ?? []) if (id) ids.add(id);
  return [...ids];
}

export function supervisorSlotId(plan: TeamPlan | undefined, frame: PublicFrame | undefined, owner: string): string | undefined {
  return (
    plan?.slot ??
    (frame ? teamSupervisorSlots(frame, owner)[0]?.id : undefined)
  );
}

/** Member rows live under the supervisor slot and are filtered by their instance id. */
export function memberTraceTarget(input: {
  runId?: string;
  frame?: PublicFrame;
  plan?: TeamPlan;
  owner: string;
  member?: TeamMember;
}): TeamTraceTarget {
  if (!input.runId || !input.member) return { kind: 'member', enabled: false };
  const slotId = supervisorSlotId(input.plan, input.frame, input.owner);
  if (!slotId) return { kind: 'member', enabled: false, instance: input.member.instance };
  return {
    kind: 'member',
    enabled: true,
    node: slotId,
    instance: input.member.instance,
    slotId,
  };
}

/**
 * Orchestrator rows live under the synthetic team scope. With finalized invocation ids in
 * `plan.invocation` / `team.invocations` only those rows are shown; a planning run (no plan yet)
 * shows the public rows under that scope.
 */
export function orchestratorTraceTarget(input: {
  runId?: string;
  frameId?: string;
  owner: string;
  plan?: TeamPlan;
  team?: TeamEntry;
  planning?: boolean;
}): TeamTraceTarget {
  if (!input.runId || !input.frameId)
    return { kind: 'orchestrator', enabled: false, invocationIds: [], allowAll: false };
  const invocationIds = orchestratorInvocationIds(input.plan, input.team);
  const allowAll = input.planning === true && invocationIds.length === 0;
  return {
    kind: 'orchestrator',
    enabled: invocationIds.length > 0 || allowAll,
    node: teamOrchestratorNodeKey(input.runId, input.frameId, input.owner),
    invocationIds,
    allowAll,
  };
}

function detailRecord(row: Trace): Record<string, unknown> | undefined {
  const detail = row.detail;
  return detail && typeof detail === 'object' && !Array.isArray(detail)
    ? (detail as Record<string, unknown>)
    : undefined;
}

/** Remove local-only thoughts before handing public trace rows to the process reader. */
export function stripPrivateTraceEntries(entries: readonly Trace[]): Trace[] {
  return entries.map((row) => {
    const detail = detailRecord(row);
    if (!detail || !('localThought' in detail)) return row;
    const { localThought: _localThought, ...rest } = detail;
    return { ...row, detail: rest };
  });
}

function invocationMatches(row: Trace, ids: ReadonlySet<string>): boolean {
  if (ids.has(row.id)) return true;
  const detail = detailRecord(row);
  const invocationId = detail?.invocationId;
  return typeof invocationId === 'string' && ids.has(invocationId);
}

export function selectTeamTraceEntries(
  target: TeamTraceTarget,
  entries: readonly Trace[],
): Trace[] {
  const publicRows = stripPrivateTraceEntries(entries);
  if (target.kind === 'member') {
    if (!target.instance) return [];
    return publicRows.filter((row) => detailRecord(row)?.instance === target.instance);
  }
  if (target.allowAll && target.invocationIds.length === 0) return publicRows;
  const ids = new Set(target.invocationIds);
  return publicRows.filter((row) => invocationMatches(row, ids));
}

/* ------------------------------------------------------------------ sending */

export type TeamSendSource = 'live' | 'last' | 'snapshot' | 'none';

/** Run states whose team records are read-only: sending, waking and approvals are disabled. */
export const TEAM_READONLY_RUN_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'blocked',
  'cancelling',
] as const;
export function teamRunReadOnly(runStatus: string | undefined): boolean {
  return !!runStatus && (TEAM_READONLY_RUN_STATUSES as readonly string[]).includes(runStatus);
}

export type TeamSendTarget = {
  kind: 'orchestrator' | 'member' | 'preview' | 'none';
  id?: string;
  name: string;
  exists: boolean;
  released?: boolean;
};

export type TeamSendAvailability = {
  allowed: boolean;
  code:
    | 'ok'
    | 'preview'
    | 'no-team'
    | 'snapshot'
    | 'history'
    | 'run-ended'
    | 'old-team'
    | 'team-ended'
    | 'offline'
    | 'no-recipient'
    | 'released';
  reason?: string;
};

/**
 * Decide whether a user message can be sent right now. A successful send only means the inbox
 * accepted it; callers keep that distinction in the UI copy.
 */
export function teamSendAvailability(input: {
  source: TeamSendSource;
  live: boolean;
  online: boolean;
  runStatus?: string;
  hasTeam: boolean;
  preview: boolean;
  teamIsLatest: boolean;
  teamStatus?: string;
  target: TeamSendTarget;
}): TeamSendAvailability {
  const { source, live, online, runStatus, hasTeam, preview, teamIsLatest, teamStatus, target } = input;
  if (preview) {
    return {
      allowed: false,
      code: 'preview',
      reason: '计划预览期间不能发送消息；请等待计划批准并生成团队。',
    };
  }
  if (!hasTeam) {
    return { allowed: false, code: 'no-team', reason: '尚未生成团队，不能发送消息。' };
  }
  if (source === 'snapshot') {
    return { allowed: false, code: 'snapshot', reason: '只读快照不能发送消息或唤醒成员。' };
  }
  if (source === 'last' || source === 'none') {
    return {
      allowed: false,
      code: 'history',
      reason: '当前使用上次运行记录或尚未运行，不能发送消息或唤醒成员。',
    };
  }
  if (!live || teamRunReadOnly(runStatus)) {
    return {
      allowed: false,
      code: 'run-ended',
      reason:
        runStatus === 'cancelling'
          ? '运行正在终止，不能发送消息或唤醒成员。'
          : '运行已结束，不能发送消息或唤醒成员。',
    };
  }
  if (!teamIsLatest) {
    return {
      allowed: false,
      code: 'old-team',
      reason: '当前查看的是旧代团队，只有最新代可接收消息。',
    };
  }
  if (!teamStatus || !['active', 'blocked', 'closing'].includes(teamStatus)) {
    return { allowed: false, code: 'team-ended', reason: '团队已关闭或移交，不能发送消息。' };
  }
  if (!online) {
    return { allowed: false, code: 'offline', reason: '实时连接已断开，恢复连接后才能发送消息。' };
  }
  if (target.kind === 'none' || !target.exists || !target.id) {
    return { allowed: false, code: 'no-recipient', reason: '请选择可接收消息的成员或编排器。' };
  }
  if (target.kind === 'preview') {
    return {
      allowed: false,
      code: 'preview',
      reason: '计划预览期间不能向拟派成员发送消息。',
    };
  }
  if (target.released) {
    return { allowed: false, code: 'released', reason: '该成员已释放，不能接收消息。' };
  }
  return { allowed: true, code: 'ok' };
}

export function teamDraftKey(teamId: string | undefined, to: string | undefined): string {
  return (teamId ?? '') + '\u0000' + (to ?? '');
}

export function teamDraft(drafts: ReadonlyMap<string, TeamDraft> | undefined, key: string): TeamDraft {
  return drafts?.get(key) ?? { body: '', wake: true };
}

/** Resolve the send target for the selected graph node. */
export function teamSendTarget(input: {
  board?: TeamBoardView;
  team?: TeamEntry;
  preview: boolean;
  selected?: TeamNodeModel;
  plan?: TeamPlan;
}): TeamSendTarget {
  const { board, team, preview, selected, plan } = input;
  if (preview) {
    const name =
      selected?.kind === 'preview'
        ? selected.name
        : selected?.kind === 'orchestrator'
          ? TEAM_ORCHESTRATOR_NAME
          : '';
    return {
      kind: selected?.kind === 'preview' ? 'preview' : selected?.kind === 'orchestrator' ? 'orchestrator' : 'none',
      name,
      exists: !!selected,
    };
  }
  if (!selected || !team || !board) {
    return { kind: selected?.kind === 'orchestrator' ? 'orchestrator' : 'none', name: selected?.name ?? '', exists: false };
  }
  if (selected.kind === 'orchestrator') {
    return { kind: 'orchestrator', id: board.instance, name: TEAM_ORCHESTRATOR_NAME, exists: true };
  }
  const member = team.members.find((entry) => entry.id === selected.id);
  if (!member) return { kind: 'member', id: selected.id, name: selected.name, exists: false };
  return {
    kind: 'member',
    id: member.id,
    name: member.name,
    exists: true,
    ...(member.status === 'released' ? { released: true } : {}),
  };
}

/** The plan/team identity key an outgoing message is addressed to; drafts never cross it. */
export function teamAddressKey(teamId: string | undefined, to: string | undefined): string {
  return teamDraftKey(teamId, to);
}
