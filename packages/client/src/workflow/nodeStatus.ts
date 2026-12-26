import type {
  Graph,
  Interaction,
  Node,
  PublicFrame,
  PublicSlot,
  Snapshot,
} from '@weave/contracts';
import {
  CircleCheckIcon,
  CircleHelpIcon,
  CircleIcon,
  CircleSlashIcon,
  CircleStopIcon,
  CircleXIcon,
  HourglassIcon,
  OctagonAlertIcon,
  PauseCircleIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  WorkflowIcon,
  type LucideIcon,
} from 'lucide-react';

/** Execution status union shared with the workflow contracts. */
export type NodeStatus = PublicSlot['status'];

/** Display overlay for one node on the canvas, whether it comes from the live frame or the last run. */
export type NodeOverlay = {
  status: NodeStatus;
  round?: number;
  reason?: string;
  waiting?: 'question' | 'approval' | 'other';
  childWaiting?: boolean;
  /** True when the overlay is projected from the previous round onto the editable draft. */
  fromLastRun?: boolean;
  /** True when the draft node content differs from the run-time node content. */
  changed?: boolean;
  /** Node name recorded at run time; differs from the current draft name after a rename. */
  runName?: string;
  slotId?: string;
  frameId?: string;
};

export type NodeStatusDescription = {
  /** 状态图标直接是 Lucide 组件对象，由调用方按子元素/icon 渲染，不保留名称表。 */
  icon: LucideIcon;
  label: string;
  tone: 'idle' | 'active' | 'waiting' | 'paused' | 'done' | 'error' | 'muted';
};

/** Fixed icon + text for every execution status; status never relies on color alone. */
export function describeNodeStatus(overlay: Pick<NodeOverlay, 'status' | 'waiting' | 'childWaiting'>): NodeStatusDescription {
  switch (overlay.status) {
    case 'pending':
      return { icon: CircleIcon, label: '未开始', tone: 'muted' };
    case 'running':
      return { icon: RefreshCwIcon, label: '执行中', tone: 'active' };
    case 'expanded':
      return { icon: WorkflowIcon, label: '子图执行中', tone: 'active' };
    case 'waiting':
      return {
        icon:
          overlay.waiting === 'question'
            ? CircleHelpIcon
            : overlay.waiting === 'approval'
              ? ShieldCheckIcon
              : HourglassIcon,
        label:
          overlay.waiting === 'question'
            ? '等待回答'
            : overlay.waiting === 'approval'
              ? '等待审批'
              : overlay.childWaiting
                ? '子图等待中'
                : '等待中',
        tone: 'waiting',
      };
    case 'paused':
      return { icon: PauseCircleIcon, label: '已暂停', tone: 'paused' };
    case 'completed':
      return { icon: CircleCheckIcon, label: '已完成', tone: 'done' };
    case 'failed':
      return { icon: TriangleAlertIcon, label: '失败', tone: 'error' };
    case 'blocked':
      return { icon: OctagonAlertIcon, label: '已阻塞', tone: 'error' };
    case 'skipped':
      return { icon: CircleSlashIcon, label: '已跳过', tone: 'muted' };
    case 'cancelled':
      return { icon: CircleStopIcon, label: '已终止', tone: 'muted' };
    case 'superseded':
      return { icon: CircleXIcon, label: '已替换', tone: 'muted' };
    default:
      return { icon: CircleIcon, label: String(overlay.status), tone: 'idle' };
  }
}

export function isWaitingOverlay(overlay: NodeOverlay | undefined): boolean {
  if (!overlay) return false;
  return (
    overlay.waiting !== undefined ||
    overlay.childWaiting === true ||
    overlay.status === 'waiting' ||
    overlay.status === 'paused'
  );
}

function frameTrail(root: PublicFrame): PublicFrame[] {
  const out: PublicFrame[] = [];
  const seen = new Set<string>();
  const visit = (frame: PublicFrame) => {
    if (!frame || seen.has(frame.id)) return;
    seen.add(frame.id);
    out.push(frame);
    for (const slot of frame.slots ?? []) if (slot.child) visit(slot.child);
  };
  visit(root);
  return out;
}

type SlotHit = { frame: PublicFrame; slot: PublicSlot };

function slotIndex(root: PublicFrame): Map<string, SlotHit> {
  const map = new Map<string, SlotHit>();
  for (const frame of frameTrail(root)) {
    for (const slot of frame.slots ?? []) map.set(slot.id, { frame, slot });
  }
  return map;
}

function questionKind(item: Interaction): 'question' | 'approval' | 'other' {
  if (item.kind === 'business' && item.questions.length > 0) return 'question';
  if (item.kind === 'shell_approval' || item.kind === 'approval' || item.kind === 'plan') return 'approval';
  return 'other';
}

/**
 * Status overlays for one execution frame.
 *
 * - Nodes without a slot in the current frame get no badge (they are not pretended to be queued).
 * - Pending business questions and approvals mark their source node as waiting.
 * - A parent whose child frame still has waiting descendants keeps its subgraph entry and a
 *   waiting hint, so the source does not need to be found layer by layer.
 */
export function nodeStatuses(
  frame: PublicFrame,
  interactions: readonly Interaction[] = [],
): Map<string, NodeOverlay> {
  const map = new Map<string, NodeOverlay>();
  const pending = interactions.filter((item) => item.status === 'Pending');
  const hits = slotIndex(frame);
  const waitingBySlot = new Map<string, 'question' | 'approval' | 'other'>();
  for (const item of pending) {
    const hit = hits.get(item.source);
    if (!hit) continue;
    const kind = questionKind(item);
    const previous = waitingBySlot.get(item.source);
    if (previous !== 'question') waitingBySlot.set(item.source, kind);
  }

  // Bottom-up: compute whether a frame contains any waiting slot, then mark its parent slot.
  const frameHasWaiting = new Map<string, boolean>();
  const visit = (current: PublicFrame): boolean => {
    let any = false;
    for (const slot of current.slots ?? []) {
      let waiting = waitingBySlot.has(slot.id) || slot.status === 'waiting' || slot.status === 'paused';
      let childWaiting = false;
      if (slot.child) {
        childWaiting = visit(slot.child);
        if (childWaiting) waiting = true;
      }
      const overlay: NodeOverlay = {
        status: slot.status,
        ...(slot.round !== undefined ? { round: slot.round } : {}),
        ...(slot.reason !== undefined ? { reason: slot.reason } : {}),
        ...(waitingBySlot.has(slot.id)
          ? { waiting: waitingBySlot.get(slot.id)! }
          : childWaiting
            ? { waiting: 'other' as const }
            : slot.status === 'waiting'
              ? { waiting: 'other' as const }
              : {}),
        ...(childWaiting ? { childWaiting: true } : {}),
        slotId: slot.id,
        frameId: current.id,
      };
      const node = current.graph.nodes.find((item) => item.id === slot.node);
      if (node) map.set(slot.node, overlay);
      if (waiting || childWaiting) any = true;
    }
    frameHasWaiting.set(current.id, any);
    return any;
  };
  visit(frame);
  return map;
}

/** True when any node in the frame (or its child frames) is waiting on a human. */
export function frameHasPending(frame: PublicFrame, interactions: readonly Interaction[] = []): boolean {
  const overlays = nodeStatuses(frame, interactions);
  for (const overlay of overlays.values()) if (overlay.waiting) return true;
  return false;
}

function sameNodeType(draft: Node, runtime: Node | undefined): runtime is Node {
  return !!runtime && String(runtime.type) === String(draft.type);
}

/**
 * Project the last round's status onto the editable draft by stable identity (`id` + `type`).
 *
 * Renames, moves and parameter edits keep the association. New nodes get no overlay; a node
 * replaced by a different entity (same id, other type) does not inherit the old state. A draft
 * node whose config differs from the run-time content is flagged so the run tab can mark the
 * result as coming from the previous run.
 */
export function lastRunStatuses(snapshot: Snapshot, draftGraph: Graph): Map<string, NodeOverlay> {
  const map = new Map<string, NodeOverlay>();
  const root = snapshot.graph;
  const rootSlots = new Map<string, SlotHit>();
  for (const slot of root.slots ?? []) rootSlots.set(slot.node, { frame: root, slot });
  const allNodes = new Map<string, { node: Node; hit: SlotHit }>();
  for (const frame of frameTrail(root)) {
    for (const slot of frame.slots ?? []) {
      const node = frame.graph.nodes.find((item) => item.id === slot.node);
      if (node && !allNodes.has(node.id)) allNodes.set(node.id, { node, hit: { frame, slot } });
    }
  }
  const pending = snapshot.interactions.filter((item) => item.status === 'Pending');
  const hits = slotIndex(root);
  const waitingBySlot = new Map<string, 'question' | 'approval' | 'other'>();
  for (const item of pending) {
    const hit = hits.get(item.source);
    if (hit) waitingBySlot.set(item.source, questionKind(item));
  }
  for (const draft of draftGraph.nodes) {
    const rootHit = rootSlots.get(draft.id);
    const found =
      rootHit && sameNodeType(draft, rootHit.frame.graph.nodes.find((item) => item.id === draft.id))
        ? { node: rootHit.frame.graph.nodes.find((item) => item.id === draft.id)!, hit: rootHit }
        : allNodes.get(draft.id);
    if (!found || !sameNodeType(draft, found.node)) continue;
    const { slot } = found.hit;
    const changed = JSON.stringify(draft.config ?? {}) !== JSON.stringify(found.node.config ?? {});
    const waiting = waitingBySlot.get(slot.id);
    map.set(draft.id, {
      status: slot.status,
      ...(slot.round !== undefined ? { round: slot.round } : {}),
      ...(slot.reason !== undefined ? { reason: slot.reason } : {}),
      ...(waiting ? { waiting } : slot.status === 'waiting' ? { waiting: 'other' as const } : {}),
      ...(slot.child ? { childWaiting: nodeStatuses(slot.child, pending).size > 0 } : {}),
      fromLastRun: true,
      changed,
      ...(typeof found.node.label === 'string' && found.node.label.trim()
        ? { runName: found.node.label.trim() }
        : {}),
      slotId: slot.id,
      frameId: found.hit.frame.id,
    });
  }
  return map;
}

/** Nodes in the draft that have no previous-round record (new / replaced entities). */
export function nodesWithoutLastRound(snapshot: Snapshot, draftGraph: Graph): string[] {
  const overlays = lastRunStatuses(snapshot, draftGraph);
  return draftGraph.nodes.filter((node) => !overlays.has(node.id)).map((node) => node.id);
}
