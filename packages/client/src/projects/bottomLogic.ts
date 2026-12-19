import type { Operation, PublicFrame, Snapshot, Trace, Values } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import type { RunSnapshot } from '../run/types';
import { nodeTitle } from '../workflow/graph';
import { runResultOutputs } from '../run/runLogic';

export type BottomLevel = 'info' | 'warn' | 'error';

export type BottomNodeRef = {
  node: string;
  label: string;
  slotId: string;
  frameId: string;
  status: string;
  round: number;
  reason?: string;
};

export type BottomPending = {
  runId: string;
  workflowId: string;
  workflowName?: string;
  runTitle: string;
  interactionId: string;
  title: string;
  kind: string;
  revision: number;
  node?: string;
  nodeLabel?: string;
  slotId?: string;
};

export type BottomDiscussion = {
  id: string;
  time: string;
  kind: string;
  label: string;
  text: string;
  slotId?: string;
  node?: string;
  nodeLabel?: string;
};

export type BottomDelivery = {
  has: boolean;
  output?: Values;
  delivery?: Values;
  specifications: number;
  artifacts: { id: string; status: string; path?: string; reason?: string }[];
  unknownOperations: { id: string; kind: string; status: string }[];
  cleanups: string[];
};

export type BottomIssue = {
  id: string;
  severity: 'error' | 'warn';
  code: string;
  title: string;
  detail?: string;
  runId?: string;
  node?: string;
  slotId?: string;
  action?: 'delivery' | 'settings' | 'node' | 'run';
};

/** Root frame, current child frames, and superseded/history frames in depth-first order. */
export function framesOf(root: PublicFrame): PublicFrame[] {
  const out: PublicFrame[] = [];
  const visit = (frame: PublicFrame) => {
    out.push(frame);
    for (const slot of [...frame.slots, ...frame.history]) {
      if (slot.child) visit(slot.child);
      for (const past of slot.past ?? []) visit(past);
    }
  };
  visit(root);
  return out;
}

export function nodeLabel(
  node: { id: string; type: string; label?: string; config?: Values } | undefined,
  fallback: string,
  nodes?: NodeCatalog,
) {
  if (!node) return fallback;
  const label = typeof node.label === 'string' ? node.label.trim() : '';
  if (label) return label;
  if (nodes) {
    try {
      const title = nodeTitle(node as never, nodes);
      if (title && title.trim()) return title;
    } catch {
      /* Fall back to the raw node id when the catalog cannot resolve a title. */
    }
  }
  const name = typeof node.config?.name === 'string' ? node.config.name.trim() : '';
  return name || node.id;
}

/** Map slot invocation ids to node identity and runtime state. */
export function nodeRefs(snapshot: Snapshot, nodes?: NodeCatalog): Map<string, BottomNodeRef> {
  const map = new Map<string, BottomNodeRef>();
  for (const frame of framesOf(snapshot.graph)) {
    for (const slot of [...frame.slots, ...frame.history]) {
      const node = frame.graph.nodes.find((item) => item.id === slot.node);
      map.set(slot.id, {
        node: slot.node,
        label: nodeLabel(node, slot.node, nodes),
        slotId: slot.id,
        frameId: frame.id,
        status: slot.status,
        round: slot.round,
        ...(slot.reason !== undefined ? { reason: slot.reason } : {}),
      });
    }
  }
  return map;
}

function pendingFrom(snapshot: RunSnapshot, refs: Map<string, BottomNodeRef>): BottomPending[] {
  const runTitle = snapshot.title || snapshot.id;
  return snapshot.interactions
    .filter((item) => item.status === 'Pending')
    .map((item) => {
      const slot = refs.get(item.source);
      return {
        runId: snapshot.id,
        workflowId: snapshot.workflowId,
        ...(snapshot.workflow?.name ? { workflowName: snapshot.workflow.name } : {}),
        runTitle,
        interactionId: item.id,
        title: item.title,
        kind: item.kind,
        revision: item.revision,
        ...(slot ? { node: slot.node, nodeLabel: slot.label, slotId: slot.slotId } : {}),
      };
    });
}

/** Pending interactions for one run, resolving their source node labels. */
export function pendingItems(snapshot: RunSnapshot, nodes?: NodeCatalog): BottomPending[] {
  return pendingFrom(snapshot, nodeRefs(snapshot, nodes));
}

const discussionNames: Record<string, string> = {
  'discussion.topic': '主持人 · 议题',
  'discussion.selection': '主持人 · 点名',
  'discussion.speech': '公开发言',
  'discussion.summary': '主持人 · 汇总',
  'discussion.conclusion': '议题结论',
  'discussion.decision': '用户决定',
  'review.result': '独立审查',
};

/** Discussion and review trace entries in chronological order with node labels. */
export function discussionItems(snapshot: Snapshot, nodes?: NodeCatalog): BottomDiscussion[] {
  const refs = nodeRefs(snapshot, nodes);
  return snapshot.discussion.map((entry) => {
    const detail = (entry.detail ?? {}) as Values;
    const slot = refs.get(entry.nodeInvocationId);
    const text =
      typeof detail.text === 'string'
        ? detail.text
        : typeof detail.summary === 'string'
          ? detail.summary
          : typeof detail.question === 'string'
            ? detail.question
            : '';
    const role = typeof detail.role === 'string' && detail.role ? detail.role : '';
    return {
      id: entry.id,
      time: entry.time,
      kind: entry.type,
      label: discussionNames[entry.type] ?? entry.type,
      text: [role, text].filter(Boolean).join('：') || JSON.stringify(detail),
      ...(slot ? { slotId: slot.slotId, node: slot.node, nodeLabel: slot.label } : {}),
    };
  });
}

/** Output, delivery, artifact and unresolved-operation summary for one run. */
export function deliveryOf(snapshot: Snapshot): BottomDelivery {
  const unknownOperations = snapshot.operations
    .filter((op) => op.status === 'unknown' || op.status === 'partial')
    .map((op) => ({ id: op.id, kind: op.kind, status: op.status }));
  const artifacts = snapshot.artifacts.map((row) => {
    const value = row.value as Values;
    return {
      id: row.id,
      status: String(value.status ?? ''),
      ...(typeof value.copy === 'string'
        ? { path: value.copy }
        : typeof value.path === 'string'
          ? { path: value.path }
          : {}),
      ...(value.reason != null ? { reason: String(value.reason) } : {}),
    };
  });
  const cleanups = snapshot.cleanup ?? [];
  const has =
    snapshot.output !== undefined ||
    snapshot.delivery !== undefined ||
    snapshot.specifications.length > 0 ||
    artifacts.length > 0 ||
    runResultOutputs(snapshot.graph).length > 0 ||
    unknownOperations.length > 0 ||
    cleanups.length > 0;
  return {
    has,
    ...(snapshot.output !== undefined ? { output: snapshot.output } : {}),
    ...(snapshot.delivery !== undefined ? { delivery: snapshot.delivery } : {}),
    specifications: snapshot.specifications.length,
    artifacts,
    unknownOperations,
    cleanups,
  };
}

const artifactState: Record<string, string> = {
  written: '已写入',
  failed: '写入失败',
  copy: '已另存',
  kept: '已保留',
  queued: '等待写入',
  writing: '写入中',
  conflict: '文件已被修改',
  stale: '已有更新版本',
};

/** Problems worth surfacing in the bottom panel: dependencies, failed nodes, unknown operations, export conflicts. */
export function issuesFor(
  project: { missing: { kind: string; id: string; reason: string }[] },
  snapshot?: Snapshot,
  nodes?: NodeCatalog,
): BottomIssue[] {
  const out: BottomIssue[] = [];
  for (const item of project.missing) {
    out.push({
      id: 'missing:' + item.kind + ':' + item.id,
      severity: 'error',
      code: 'MISSING_DEPENDENCY',
      title: `${item.kind} ${item.id} 缺失`,
      detail: item.reason,
      action: 'settings',
    });
  }
  if (!snapshot) return out;
  const refs = nodeRefs(snapshot, nodes);
  if (snapshot.reason && ['paused', 'pausing'].includes(snapshot.status)) {
    out.push({
      id: 'run-paused',
      severity: 'warn',
      code: 'RUN_PAUSED',
      title: snapshot.reason === 'GIT_BASE_UNAVAILABLE' ? '无法读取启动时的 Git 仓库或提交' : '运行已暂停：' + snapshot.reason,
      detail: snapshot.reason === 'GIT_BASE_UNAVAILABLE'
        ? '请恢复原仓库和提交后重新核对。'
        : '解除阻塞后会由服务重新核验并恢复；无需手动继续。',
      runId: snapshot.id,
      action: 'run',
    });
  }
  if (snapshot.reason && ['failed', 'blocked', 'cancelled'].includes(snapshot.status)) {
    const statusLabel =
      snapshot.status === 'blocked'
        ? '运行阻塞'
        : snapshot.status === 'cancelled'
          ? '运行已取消'
          : '运行失败';
    out.push({
      id: 'run-reason',
      severity: snapshot.status === 'cancelled' ? 'warn' : 'error',
      code: 'RUN_' + snapshot.status.toUpperCase(),
      title: `${statusLabel}：${snapshot.reason}`,
      detail: snapshot.reason,
      runId: snapshot.id,
    });
  }
  for (const frame of framesOf(snapshot.graph)) {
    for (const slot of [...frame.slots, ...frame.history]) {
      if (slot.status !== 'failed' && slot.status !== 'blocked') continue;
      const ref = refs.get(slot.id);
      out.push({
        id: 'node:' + slot.id,
        severity: slot.status === 'blocked' ? 'warn' : 'error',
        code: slot.status === 'blocked' ? 'NODE_BLOCKED' : 'NODE_FAILED',
        title: `${ref?.label ?? slot.node} ${slot.status === 'blocked' ? '已阻塞' : '执行失败'}`,
        ...(slot.reason ? { detail: slot.reason } : {}),
        runId: snapshot.id,
        node: slot.node,
        slotId: slot.id,
        action: 'node',
      });
    }
  }
  for (const op of snapshot.operations as Operation[]) {
    if (op.status !== 'unknown' && op.status !== 'partial') continue;
    out.push({
      id: 'operation:' + op.id,
      severity: 'error',
      code: 'OPERATION_UNRESOLVED',
      title: `外部操作结果待核对 · ${op.kind}`,
      detail:
        op.status === 'unknown'
          ? '结果未知，重跑前需要先核对，避免重复执行。'
          : '只有部分效果得到确认，重跑前需要先核对。',
      runId: snapshot.id,
      action: 'delivery',
    });
  }
  if (snapshot.cleanup?.length)
    out.push({
      id: 'cleanup',
      severity: 'warn',
      code: 'CLEANUP_PENDING',
      title: '尚未完成清理',
      detail: snapshot.cleanup.join('、'),
      runId: snapshot.id,
      action: 'delivery',
    });
  for (const row of snapshot.artifacts) {
    const value = row.value as Values;
    const status = String(value.status ?? '');
    if (!['conflict', 'failed', 'stale'].includes(status)) continue;
    out.push({
      id: 'artifact:' + row.id,
      severity: status === 'stale' ? 'warn' : 'error',
      code: 'ARTIFACT_' + status.toUpperCase(),
      title: `导出文件${artifactState[status] ?? status}`,
      detail: [value.copy ?? value.path, value.reason].filter(Boolean).map(String).join(' · '),
      runId: snapshot.id,
      action: 'delivery',
    });
  }
  return out;
}

const traceLabels: Record<string, string> = {
  business: '模型回复',
  summary: '上下文总结',
  tool: '工具批次',
  invocation: '角色调用',
  'run.created': '运行创建',
  'run.completed': '运行完成',
  'run.failed': '运行失败',
  'run.blocked': '运行阻塞',
  'run.cancelled': '运行取消',
  'run.paused': '运行暂停',
  'run.resumed': '运行继续',
  'run.updated': '运行更新',
  'node.claimed': '节点开始',
  'node.running': '节点运行',
  'node.completed': '节点完成',
  'node.failed': '节点失败',
  'node.waiting': '节点等待',
  'node.blocked': '节点阻塞',
  'node.skipped': '节点跳过',
  'node.cancelled': '节点取消',
  'node.paused': '节点暂停',
  'node.expanded': '节点展开',
  'node.checkpoint': '节点检查点',
  'interaction.answered': '待办已回答',
  'interaction.draft': '待办草稿',
  'operation.intent': '外部操作登记',
  'operation.reconciled': '外部操作核对',
  'artifact.exported': '导出写入',
  'artifact.failed': '导出失败',
  'graph.edit': '运行时图编辑',
  'team.created': '创建成员',
  'team.assigned': '分派成员',
  'team.completed': '成员完成',
  'team.failed': '成员失败',
  'team.stopped': '停止成员',
  'team.removed': '移除成员',
  'agent-execution.delivery': 'Agent 执行交付',
};

export function traceLabel(entry: Trace): string {
  return traceLabels[entry.type] ?? entry.type;
}

/** Classify a trace row for filtering and compact display. */
export function traceLevel(entry: Trace): BottomLevel {
  const detail = (entry.detail ?? {}) as Values;
  const type = entry.type;
  if (/failed|blocked|cancelled|error|revoked|conflict|gap|rejected|timeout/i.test(type)) return 'error';
  if (type === 'business' || type === 'summary') {
    const reply = detail.reply as Values | undefined;
    if (reply?.status === 'failed') return 'error';
    if (reply && reply.status !== 'completed') return 'warn';
    return 'info';
  }
  if (type === 'invocation') {
    const status = String(detail.status ?? '');
    if (['failed', 'blocked', 'cancelled'].includes(status)) return 'error';
    if (['waiting', 'paused'].includes(status)) return 'warn';
    return 'info';
  }
  if (
    /waiting|paused|pausing|cancelling|unknown|interrupted|pending|repair|retry|warn|stale|cleanup/i.test(
      type,
    )
  )
    return 'warn';
  if (detail.status === 'unknown' || detail.status === 'partial') return 'warn';
  return 'info';
}

/** One-line summary for a trace row; full details stay available in the log row. */
export function traceSummary(entry: Trace): string {
  const detail = (entry.detail ?? {}) as Values;
  if (entry.type === 'business' || entry.type === 'summary') {
    const reply = detail.reply as Values | undefined;
    const text = typeof reply?.text === 'string' ? reply.text : '';
    return text.trim() ? text.trim() : String(reply?.status ?? '尚未取得响应');
  }
  if (entry.type === 'invocation') {
    return [detail.agent, detail.status, detail.steps != null ? detail.steps + ' 步' : '']
      .filter(Boolean)
      .map(String)
      .join(' · ');
  }
  if (entry.type === 'tool') {
    const entries = Array.isArray(detail.entries) ? (detail.entries as Values[]) : [];
    return entries
      .map((item) => String((item.call as Values | undefined)?.name ?? ''))
      .filter(Boolean)
      .join('、');
  }
  const text = detail.text ?? detail.summary ?? detail.reason ?? detail.message ?? detail.task;
  return typeof text === 'string' ? text.slice(0, 240) : '';
}

/** Aggregate pending counts for the bottom strip and tab badge. */
export function bottomPendingTotal(runs: { id: string; pending?: number }[], active?: RunSnapshot): number {
  const others = runs
    .filter((run) => !active || run.id !== active.id)
    .reduce((total, run) => total + (run.pending ?? 0), 0);
  return others + (active?.pending ?? 0);
}

export { artifactState };
