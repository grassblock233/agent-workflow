import { useMemo, useState } from 'react';
import type { Interaction, PublicFrame, Trace, Values } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { status, toText } from '../api/index';
import Icon from '../primitives/Icon';
import { runFrameTitle } from './frameLogic';
import ProcessView from './ProcessView';
import {
  describeEdge,
  formatDuration,
  nodeTraceSummary,
  shortRunId,
  type NodeTraceInvocation,
  type NodeTraceRequest,
  type NodeTraceSummary,
} from './runLogic';
import { TraceTools } from './RunTrace';
import NodeStatusBadge from '../workflow/NodeStatusBadge';
import type { NodeOverlay } from '../workflow/nodeStatus';
import type { FragmentStore } from '../conversation/discussionRows';
import type { RunSnapshot } from './types';
import { useRunTrace } from './useRunTrace';

function StateBadge({ state }: { state: string }) {
  return (
    <span className={'run-state is-' + state}>
      <Icon name="circle-fill" size={8} /> {status(state)}
    </span>
  );
}

const skillModeLabel: Record<string, string> = {
  auto: '自动调用（按需加载）',
  always: '固定加载',
  manual: '仅用户显式选择',
};
const mcpLoadingLabel: Record<string, string> = {
  'on-demand': '按需加载',
  direct: '首轮直接加载',
};

function shortDigest(value: unknown) {
  return typeof value === 'string' && value ? value.slice(0, 19) + '…' : '未提供';
}

/** 仅把轨迹中的能力事件转成可读步骤，不推断快照没有的状态。 */
function capabilityStepLabel(row: Trace): string | undefined {
  const detail = (row.detail ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const tool = text(detail.publicName) ?? text(detail.tool) ?? '';
  switch (row.type) {
    case 'skill.loaded':
      return '加载技能 ' + [text(detail.source), text(detail.id)].filter(Boolean).join('/');
    case 'skill.resource.read':
      return '读取技能资源 ' + [text(detail.id), text(detail.path)].filter(Boolean).join('/');
    case 'skill.load.failed':
      return '技能加载失败 ' + [text(detail.id), text(detail.code)].filter(Boolean).join(' ');
    case 'mcp.tools.loaded':
      return (
        '加载 MCP 工具 ' +
        (text(detail.serverId) ?? '') +
        '：' +
        (Array.isArray(detail.tools) ? detail.tools.map(String).join('、') : '')
      );
    case 'mcp.call.started':
      return '调用 MCP 工具 ' + tool;
    case 'mcp.call.completed':
      return 'MCP 调用完成 ' + tool;
    case 'mcp.call.failed':
      return 'MCP 调用失败 ' + tool;
    case 'mcp.call.unknown':
      return 'MCP 调用结果未知 ' + tool;
    default:
      return undefined;
  }
}

function JsonBlock({ label, value, empty }: { label: string; value: unknown; empty: string }) {
  if (value === undefined)
    return (
      <p className="run-hint">
        {label}：{empty}
      </p>
    );
  return (
    <details className="run-json" open>
      <summary>{label}</summary>
      <pre>{toText(value)}</pre>
    </details>
  );
}

function TokenUsage({
  usage,
}: {
  usage: {
    input?: number;
    output?: number;
    cachedInput?: number;
    incomplete?: boolean;
    cacheUnknown?: boolean;
  };
}) {
  return (
    <small className="run-usage-line">
      输入 {usage.input ?? 0} · 输出 {usage.output ?? 0} · 缓存 {usage.cachedInput ?? 0} Token
      {usage.incomplete ? '（部分用量未知）' : ''}
      {usage.cacheUnknown ? '（缓存用量未知）' : ''}
    </small>
  );
}

function InvocationBlock({
  invocation,
  usage,
}: {
  invocation: NodeTraceInvocation;
  usage?: NodeTraceSummary['usage'];
}) {
  const state = invocation.status ?? 'unknown';
  return (
    <div className="run-invocation">
      <div className="run-invocation-head">
        <strong>{invocation.agent ?? '角色调用'}</strong>
        <StateBadge state={state} />
        <small>
          {invocation.steps ?? 0} 步 · 耗时 {formatDuration(invocation.durationMs)}
          {invocation.completion ? ' · ' + invocation.completion : ''}
        </small>
      </div>
      {invocation.usage ? <TokenUsage usage={invocation.usage} /> : usage && <TokenUsage usage={usage} />}
      {invocation.reason && (
        <p role="alert" className="proj-alert">
          原因：{invocation.reason}
        </p>
      )}
      {invocation.outputText && (
        <details>
          <summary>最终回复</summary>
          <pre>{invocation.outputText}</pre>
        </details>
      )}
    </div>
  );
}

function RequestBlock({ request }: { request: NodeTraceRequest }) {
  const estimate = request.estimate;
  const occupancy =
    estimate?.value !== undefined && estimate.window ? (estimate.value / estimate.window) * 100 : undefined;
  const state = request.status ?? 'unknown';
  return (
    <details className="run-request">
      <summary>
        <strong>
          {request.kind === 'summary' ? '上下文摘要' : '模型请求'}
          {request.step != null ? ' · 第 ' + request.step + ' 步' : ''}
        </strong>
        <small>
          {request.model ?? '模型未知'} · <StateBadge state={state} /> · 耗时{' '}
          {formatDuration(request.durationMs)}
          {request.retryOf ? ' · 重试自 ' + shortRunId(request.retryOf) : ''}
        </small>
      </summary>
      <div className="run-request-body">
        {estimate && estimate.value !== undefined && (
          <small className="run-usage-line">
            输入估算 {estimate.value}
            {estimate.window !== undefined ? ' / ' + estimate.window : ''} Token
            {occupancy !== undefined && Number.isFinite(occupancy)
              ? '（' + occupancy.toFixed(1) + '%）'
              : ''}
          </small>
        )}
        {request.usage && <TokenUsage usage={request.usage} />}
        {request.error && (
          <p role="alert" className="proj-alert">
            请求错误：{request.error}
          </p>
        )}
        {request.tools.length > 0 && (
          <>
            <h5>工具调用与结果</h5>
            <TraceTools tools={request.tools as unknown as Values[]} />
          </>
        )}
        {request.compression && (
          <details>
            <summary>上下文压缩</summary>
            <pre>{toText(request.compression)}</pre>
          </details>
        )}
      </div>
    </details>
  );
}

export type RunTabMode = 'run' | 'snapshot' | 'last';

export function NodeInspector({
  projectId,
  runId,
  view,
  nodes,
  frame,
  selected,
  refreshKey,
  live,
  online,
  overlay,
  fragments,
  mode,
  onSelect,
  onEnter,
  onShowCurrentDefinition,
}: {
  projectId: string;
  runId: string;
  view: RunSnapshot;
  nodes?: NodeCatalog;
  frame: PublicFrame;
  selected: string;
  refreshKey: number;
  live: boolean;
  online: boolean;
  overlay?: NodeOverlay;
  fragments?: FragmentStore;
  mode: RunTabMode;
  onSelect: (node?: string) => void;
  onEnter?: (nodeId: string) => void;
  onShowCurrentDefinition?: () => void;
}) {
  const node = frame.graph.nodes.find((item) => item.id === selected);
  const slot = frame.slots.find((item) => item.node === selected);
  const title = runFrameTitle(node, selected, nodes);
  const pending: Interaction[] = slot
    ? view.interactions.filter((item) => item.status === 'Pending' && item.source === slot.id)
    : [];
  const { entries, loading, error, reload } = useRunTrace(
    projectId,
    runId,
    { node: slot?.id },
    refreshKey,
    !!slot,
  );
  const [expanded, setExpanded] = useState<boolean>();
  const chat = !!slot && (['module', 'agent'].includes(node?.type ?? '') ||
    view.interactions.some((item) => item.source === slot.id && item.kind === 'business') ||
    entries.some((row) => ['business', 'summary', 'tool'].includes(row.type)) || !!pending.length);
  const showDetails = expanded ?? !chat;
  const summary = useMemo(
    () => nodeTraceSummary(showDetails ? entries : [], Date.now()),
    [entries, showDetails],
  );
  const requestTools = new Set(
    summary.requests.flatMap((request) => request.tools.map((tool) => tool.id + ':' + tool.name)),
  );
  const extraTools = summary.tools.filter((tool) => !requestTools.has(tool.id + ':' + tool.name));
  const instances = slot
    ? (view.capabilityState ?? []).filter((instance) => instance.slotId === slot.id)
    : [];
  const capabilitySteps = (showDetails ? entries : [])
    .map(capabilityStepLabel)
    .filter((step): step is string => step !== undefined);
  const blockReasons: string[] = [];
  if (slot?.reason) blockReasons.push('槽位原因：' + slot.reason);
  if (pending.length) blockReasons.push('等待用户处理：' + pending.map((item) => item.title).join('、'));
  if (slot && ['waiting', 'failed', 'blocked'].includes(slot.status))
    for (const step of capabilitySteps)
      if (/失败|结果未知/.test(step)) blockReasons.push(step);
  const mcpOperations = slot
    ? (view.operations ?? []).filter((operation) => operation.kind === 'mcp')
    : [];
  const fromLastRun = mode === 'last' || overlay?.fromLastRun === true;
  const changed = overlay?.changed === true;
  const noTools = !summary.requests.length && !summary.tools.length;
  const brief = slot?.input?.brief;
  const only = mode === 'last';

  return (
    <div className="run-inspector run-node" aria-label="节点执行过程">
      <header className="run-inspector-head">
        <div>
          <h3>{title}</h3>
          {mode === 'snapshot' && <small>只读快照</small>}
        </div>
        {slot && <NodeStatusBadge overlay={overlay ?? { status: slot.status, round: slot.round }} />}
        <button type="button" className="proj-btn" onClick={() => onSelect(undefined)}>
          关闭
        </button>
      </header>
      {fromLastRun && (
        <p className="run-inspector-origin" role="note">
          <strong>来自上次运行</strong> · {changed
            ? '草稿中的节点内容已修改；这里保留的是上次运行的实际输入、输出与过程。'
            : '以下为该工作流上一轮的实际记录；重命名或移动节点不会改变这里的当时名称。'}
          {overlay?.runName && overlay.runName !== title ? ' 当时名称：' + overlay.runName : ''}
        </p>
      )}
      {slot ? (
        <>
          {slot.reason && (slot.reason !== 'interaction' || !pending.length) && (
            <p role="status" className="run-inspector-reason">
              等待/失败原因：{slot.reason}
            </p>
          )}
          {pending.some((item) => item.kind !== 'business') && (
            <p role="status" className="run-inspector-waiting">
              等待用户处理：{pending.map((item) => item.title).join('、')}
            </p>
          )}
          {slot.child && (
            <div className="run-inspector-actions">
              <button type="button" className="proj-btn" onClick={() => onEnter?.(slot.node)}>
                <Icon name="diagram-3" size={13} /> {only ? '查看上次执行子图' : '展开子图'}
              </button>
              {onShowCurrentDefinition && (
                <button type="button" className="proj-btn" onClick={onShowCurrentDefinition}>
                  查看当前定义
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <p className="run-hint">
          {fromLastRun
            ? '该节点在上次运行中没有活动槽位（新增、替换或尚未执行）。'
            : '该节点当前没有活动槽位；等待到达或查看其他节点。'}
        </p>
      )}
      {chat && (
        <section className="run-conversation" aria-label="节点过程">
          <ProcessView
            key={slot.id}
            brief={typeof brief === 'string' ? brief : undefined}
            entries={entries}
            discussion={view.discussion}
            interactions={view.interactions}
            slotId={slot.id}
            fragments={fragments}
            running={live && online && slot.status === 'running'}
            loading={loading}
            error={error}
            onRetry={reload}
          />
        </section>
      )}
      <details
        className="run-diagnostics"
        open={showDetails}
        onToggle={(event) => {
          if (event.currentTarget.open !== showDetails) setExpanded(event.currentTarget.open);
        }}
      >
        <summary>运行详情 · 输入输出、调用与能力</summary>
        {showDetails && (
          <>
            <p className="run-inspector-meta">
              {view.workflow.name} · 运行 <code title={view.id}>{shortRunId(view.id)}</code>
              {' · 节点 '}<code>{selected}</code>{node && ' · ' + node.type}
            </p>
            <section className="run-inspector-section" aria-label="节点输入输出">
              <JsonBlock label="输入" value={slot?.input} empty="（无输入）" />
              <JsonBlock
                label="输出"
                value={slot?.output}
                empty={slot?.status === 'skipped' ? '（已跳过）' : '（尚未产生输出）'}
              />
            </section>
            <section className="run-inspector-section" aria-label="模型调用与工具">
              <header className="run-inspector-section-head">
                <h4>模型调用与工具</h4>
                <small>节点耗时 {formatDuration(summary.durationMs)}</small>
              </header>
              {!slot && <p className="run-hint">没有槽位，无法读取调用记录。</p>}
              {slot && loading && !entries.length && <p role="status">正在读取调用记录…</p>}
              {slot && error && (
                <>
                  <p role="alert" className="proj-alert">
                    {error}
                  </p>
                  <button type="button" className="proj-btn" onClick={reload}>
                    重试读取
                  </button>
                </>
              )}
              {slot && !loading && !error && noTools && (
                <p className="run-hint">该节点暂无模型调用记录。</p>
              )}
              {summary.invocations.length > 0 && (
                <div className="run-invocations">
                  {summary.invocations.map((invocation) => (
                    <InvocationBlock
                      key={invocation.id}
                      invocation={invocation}
                      usage={summary.invocations.length === 1 ? summary.usage : undefined}
                    />
                  ))}
                </div>
              )}
              {summary.requests.length > 0 && (
                <div className="run-requests">
                  {summary.requests.map((request) => (
                    <RequestBlock key={request.id} request={request} />
                  ))}
                </div>
              )}
              {extraTools.length > 0 && (
                <details className="run-extra-tools">
                  <summary>其他工具调用（{extraTools.length}）</summary>
                  <TraceTools tools={extraTools as unknown as Values[]} />
                </details>
              )}
            </section>
            {slot && (
              <section className="run-inspector-section" aria-label="上下文来源">
                <h4>上下文来源</h4>
                {summary.injections.length > 0 ? (
                  <ul className="run-context-list">
                    {summary.injections.map((injection) => (
                      <li key={injection.id}>
                        <small>{injection.source}</small>
                        <details>
                          <summary>注入内容</summary>
                          <pre>{injection.text}</pre>
                        </details>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="run-hint">没有上下文注入记录。</p>
                )}
              </section>
            )}
            {slot && (
              <section className="run-inspector-section" aria-label="能力">
                <header className="run-inspector-section-head">
                  <h4>能力</h4>
                  <small>{instances.length ? '实例 ' + instances.length + ' 个' : '无能力绑定'}</small>
                </header>
                <p className="run-hint">
                  当前阻塞原因：
                  {blockReasons.length ? blockReasons.join('；') : '无（槽位未阻塞，待办与能力事件无失败记录）'}
                </p>
                {instances.map((instance) => {
                  const loadedSkills = instance.skills.filter((skill) => skill.loaded).length;
                  const mcpTools = instance.mcp.flatMap((entry) => entry.tools);
                  const loadedMcp = mcpTools.filter((tool) => tool.loaded).length;
                  const operations = mcpOperations.filter((operation) => {
                    const intent = (operation.intent ?? {}) as Record<string, unknown>;
                    return intent.instanceId === instance.instanceId;
                  });
                  const instanceSteps = entries
                    .filter((row) => {
                      const detail = (row.detail ?? {}) as Record<string, unknown>;
                      return !detail.instanceId || detail.instanceId === instance.instanceId;
                    })
                    .map(capabilityStepLabel)
                    .filter((step): step is string => step !== undefined);
                  return (
                    <div
                      key={instance.instanceId}
                      className="run-context-list"
                      data-capability-instance={instance.instanceId}
                    >
                      <p className="run-hint">
                        <strong>{instance.role}</strong> · 实例{' '}
                        <code title={instance.instanceId}>{shortRunId(instance.instanceId)}</code> · 槽位{' '}
                        <code>{instance.slotId}</code>
                      </p>
                      <p className="run-hint">
                        技能 已加载 {loadedSkills} / 已绑定 {instance.skills.length} · MCP 已加载 {loadedMcp} / 已授权{' '}
                        {mcpTools.length}
                      </p>
                      {instance.skills.map((skill) => (
                        <p key={skill.source + '/' + skill.id} className="run-hint">
                          技能 <strong>{skill.id}</strong> · 来源 {skill.source} · 加载方式{' '}
                          {skillModeLabel[skill.mode] ?? skill.mode} · 内容摘要 {shortDigest(skill.digest)} ·{' '}
                          {skill.loaded ? '已加载' : '未加载'}
                        </p>
                      ))}
                      {instance.mcp.map((entry) => {
                        const loaded = entry.tools.filter((tool) => tool.loaded).length;
                        const callDigests = new Map<string, unknown>();
                        for (const operation of operations) {
                          const intent = (operation.intent ?? {}) as Record<string, unknown>;
                          if (intent.serverId !== entry.serverId || typeof intent.tool !== 'string') continue;
                          callDigests.set(intent.tool, intent.toolDigest);
                        }
                        return (
                          <div key={entry.serverId}>
                            <p className="run-hint">
                              MCP <strong>{entry.serverId}</strong> · 来源连接 {entry.connectionId || '未绑定'} ·
                              已加载 {loaded} / 已授权 {entry.tools.length}
                            </p>
                            {entry.tools.map((tool) => (
                              <p key={tool.rawName} className="run-hint">
                                工具 {tool.publicName}（原名 {tool.rawName}） · 加载方式{' '}
                                {mcpLoadingLabel[tool.loading] ?? tool.loading} · {tool.loaded ? '已加载' : '未加载'}
                                {callDigests.has(tool.rawName)
                                  ? ' · 工具摘要 ' + shortDigest(callDigests.get(tool.rawName))
                                  : ''}
                              </p>
                            ))}
                            {!entry.tools.length && (
                              <p className="run-hint">未绑定或未授权任何工具（快照未提供诊断明细）。</p>
                            )}
                            {operations.length > 0 && (
                              <div className="run-hint">
                                {operations.map((operation) => {
                                  const intent = (operation.intent ?? {}) as Record<string, unknown>;
                                  return (
                                    <p key={operation.id}>
                                      操作 {operation.status} · 工具{' '}
                                      {String(intent.publicName ?? intent.tool ?? '')} · 目标摘要{' '}
                                      {shortDigest(intent.targetDigest)} · 工具摘要{' '}
                                      {shortDigest(intent.toolDigest)}
                                    </p>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {!instance.skills.length && !instance.mcp.length && (
                        <p className="run-hint">此实例没有绑定技能或 MCP 工具。</p>
                      )}
                      {instanceSteps.length > 0 ? (
                        <details open>
                          <summary>加载与调用步骤（{instanceSteps.length}）</summary>
                          <ul className="run-context-list">
                            {instanceSteps.map((step, index) => (
                              <li key={index}>
                                <small>{step}</small>
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : (
                        <p className="run-hint">轨迹中暂无技能加载或 MCP 调用步骤。</p>
                      )}
                    </div>
                  );
                })}
                {!instances.length && <p className="run-hint">该节点没有能力绑定记录。</p>}
                <p className="run-hint">
                  能力计数与摘要来自运行快照和已记录操作；阻塞原因取自槽位、待办与轨迹事件，快照未包含能力诊断明细。
                </p>
              </section>
            )}
          </>
        )}
      </details>
    </div>
  );
}

export function EdgeInspector({
  frame,
  edge,
  nodes,
  onClose,
}: {
  frame: PublicFrame;
  edge: number;
  nodes?: NodeCatalog;
  onClose: () => void;
}) {
  const transfer = describeEdge(frame, edge, nodes);
  if (!transfer) {
    return (
      <div className="run-inspector">
        <p className="run-hint">选中的连线已不在当前子图中。</p>
      </div>
    );
  }
  const labels: Record<string, string> = {
    data: '数据连线',
    control: '控制连线',
    feedback: '反馈连线',
    memory: '记忆授权',
  };
  return (
    <div className="run-inspector">
      <header className="run-inspector-head">
        <div>
          <h3>{labels[transfer.kind] ?? transfer.kind}</h3>
          <small>连线 #{transfer.index + 1}</small>
        </div>
        <button type="button" className="proj-btn" onClick={onClose}>
          关闭
        </button>
      </header>
      <p className="run-edge-endpoints">
        <strong>{transfer.source.title}</strong>{' '}
        <code>
          {transfer.source.node}
          {transfer.source.port ? '.' + transfer.source.port : ''}
        </code>{' '}
        → <strong>{transfer.target.title}</strong>{' '}
        <code>
          {transfer.target.node}
          {transfer.target.port ? '.' + transfer.target.port : ''}
        </code>
      </p>
      {transfer.kind !== 'memory' && (
        <p className="run-edge-state">
          <small>
            源第 {transfer.source.round ?? '—'} 轮 · 目标第 {transfer.target.round ?? '—'} 轮 · 源状态{' '}
            {transfer.source.status ? status(transfer.source.status) : '—'} · 目标状态{' '}
            {transfer.target.status ? status(transfer.target.status) : '—'} ·{' '}
            {transfer.skipped ? '已跳过或条件未命中' : '已生效'}
          </small>
        </p>
      )}
      {transfer.condition && (
        <p className="run-edge-condition">
          <small>
            条件{' '}
            {transfer.condition.when !== undefined
              ? 'when=' + String(transfer.condition.when)
              : 'case=' + String(transfer.condition.case ?? '')}
            ；实际结果 {toText(transfer.condition.actual)}；{' '}
            {transfer.condition.matched ? '命中' : '未命中'}
          </small>
        </p>
      )}
      {transfer.map && (
        <p className="run-edge-condition">
          <small>
            反馈映射：{' '}
            {Object.entries(transfer.map)
              .map(([targetPort, sourcePort]) => targetPort + ' ← ' + sourcePort)
              .join('；')}
            {transfer.limit !== undefined ? '；迭代上限 ' + transfer.limit : ''}
          </small>
        </p>
      )}
      <section className="run-inspector-section" aria-label="传递值">
        <h4>传递值</h4>
        {transfer.transfers.length ? (
          transfer.transfers.map((item, index) => (
            <div className="run-edge-value" key={index}>
              <small>
                源 {transfer.source.title}.{item.sourcePort}
                {item.present ? '' : '（无值）'}
              </small>
              <pre>{toText(item.sourceValue ?? '（无）')}</pre>
              <small>
                目标 {transfer.target.title}.{item.targetPort}（
                {transfer.kind === 'feedback' ? '反馈/下一轮输入' : '输入'}）
              </small>
              <pre>{toText(item.targetValue ?? '（无）')}</pre>
            </div>
          ))
        ) : (
          <p className="run-hint">该边不传递数据值。</p>
        )}
      </section>
      <p className="run-hint">{transfer.note}</p>
    </div>
  );
}

export default function RunInspector({
  projectId,
  runId,
  view,
  nodes,
  frame,
  selected,
  edge,
  refreshKey,
  live,
  online,
  overlay,
  fragments,
  mode = 'run',
  onSelect,
  onEnter,
  onEdgeClose,
  onShowCurrentDefinition,
}: {
  projectId: string;
  runId: string;
  view: RunSnapshot;
  nodes?: NodeCatalog;
  frame: PublicFrame;
  selected?: string;
  edge?: number;
  refreshKey: number;
  live: boolean;
  online: boolean;
  overlay?: NodeOverlay;
  fragments?: FragmentStore;
  mode?: RunTabMode;
  onSelect: (node?: string) => void;
  onEnter?: (nodeId: string) => void;
  onEdgeClose: () => void;
  onShowCurrentDefinition?: () => void;
}) {
  if (edge !== undefined) return <EdgeInspector frame={frame} edge={edge} nodes={nodes} onClose={onEdgeClose} />;
  if (selected)
    return (
      <NodeInspector
        key={runId + frame.id + selected}
        projectId={projectId}
        runId={runId}
        view={view}
        nodes={nodes}
        frame={frame}
        selected={selected}
        refreshKey={refreshKey}
        live={live}
        online={online}
        overlay={overlay}
        fragments={fragments}
        mode={mode}
        onSelect={onSelect}
        onEnter={onEnter}
        onShowCurrentDefinition={onShowCurrentDefinition}
      />
    );
  return (
    <div className="run-inspector run-inspector-empty">
      <p className="run-hint">在画布上选择节点，查看执行过程。</p>
    </div>
  );
}
