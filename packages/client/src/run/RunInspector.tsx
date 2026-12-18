import type { PublicFrame, Values } from '@weave/contracts';
import type { NodeCatalog } from '../api/index';
import { status, toText } from '../api/index';
import Icon from '../primitives/Icon';
import { runFrameTitle } from './frameLogic';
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
import type { RunSnapshot } from './types';
import { useRunTrace } from './useRunTrace';

export type RunRerunTarget = {
  slotId: string;
  node: string;
  label?: string;
  only: boolean;
};

function StateBadge({ state }: { state: string }) {
  return (
    <span className={'run-state is-' + state}>
      <Icon name="circle-fill" size={8} /> {status(state)}
    </span>
  );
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
    <details className="run-request" open>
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
        {request.text && (
          <details>
            <summary>模型回复</summary>
            <pre>{request.text}</pre>
          </details>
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

function NodeInspector({
  projectId,
  runId,
  view,
  nodes,
  frame,
  selected,
  refreshKey,
  live,
  online,
  onSelect,
  onEnter,
  onRerun,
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
  onSelect: (node?: string) => void;
  onEnter: (nodeId: string) => void;
  onRerun: (target: RunRerunTarget) => void;
}) {
  const node = frame.graph.nodes.find((item) => item.id === selected);
  const slot = frame.slots.find((item) => item.node === selected);
  const title = runFrameTitle(node, selected, nodes);
  const isRoot = frame.id === view.graph.id;
  const canRerun = live && online;
  const pending = slot
    ? view.interactions.filter((item) => item.status === 'Pending' && item.source === slot.id)
    : [];
  const { entries, loading, error, reload } = useRunTrace(
    projectId,
    runId,
    { node: slot?.id },
    refreshKey,
    !!slot,
  );
  const summary = nodeTraceSummary(entries, Date.now());
  const requestTools = new Set(
    summary.requests.flatMap((request) => request.tools.map((tool) => tool.id + ':' + tool.name)),
  );
  const extraTools = summary.tools.filter((tool) => !requestTools.has(tool.id + ':' + tool.name));

  return (
    <div className="run-inspector">
      <header className="run-inspector-head">
        <div>
          <h3>{title}</h3>
          <small>
            节点 <code>{selected}</code>
            {node ? ' · ' + node.type : ''}
          </small>
        </div>
        <button type="button" className="proj-btn" onClick={() => onSelect(undefined)}>
          关闭
        </button>
      </header>
      {slot ? (
        <>
          <div className="run-inspector-state">
            <StateBadge state={slot.status} />
            <small>第 {slot.round} 轮</small>
          </div>
          {slot.reason && (
            <p role="status" className="run-inspector-reason">
              等待/失败原因：{slot.reason}
            </p>
          )}
          {pending.length > 0 && (
            <p role="status" className="run-inspector-waiting">
              等待用户处理：{pending.map((item) => item.title).join('、')}
            </p>
          )}
          {slot.child && (
            <div className="run-inspector-actions">
              <button type="button" className="proj-btn" onClick={() => onEnter(slot.node)}>
                <Icon name="diagram-3" size={13} /> 展开子图
              </button>
            </div>
          )}
        </>
      ) : (
        <p className="run-hint">该节点当前没有活动槽位。</p>
      )}
      <section className="run-inspector-section" aria-label="节点输入输出">
        <JsonBlock label="输入" value={slot?.input} empty="（无输入）" />
        <JsonBlock
          label="输出"
          value={slot?.output}
          empty={slot?.status === 'skipped' ? '（已跳过）' : '（尚未产生输出）'}
        />
      </section>
      <section className="run-inspector-section" aria-label="节点操作">
        {isRoot ? (
          slot ? (
            <div className="run-inspector-rerun">
              <button
                type="button"
                className="proj-btn"
                disabled={!canRerun}
                onClick={() => onRerun({ slotId: slot.id, node: slot.node, label: title, only: false })}
              >
                从此节点运行
              </button>
              <button
                type="button"
                className="proj-btn"
                disabled={!canRerun}
                onClick={() => onRerun({ slotId: slot.id, node: slot.node, label: title, only: true })}
              >
                单节点试跑
              </button>
              {!canRerun && (
                <p className="run-hint">
                  {live ? '正在重新连接，恢复后可局部重跑。' : '历史运行只读，不能局部重跑。'}
                </p>
              )}
            </div>
          ) : (
            <p className="run-hint">没有槽位，无法从此节点运行。</p>
          )
        ) : (
          <p className="run-hint">仅根帧节点支持局部重跑；当前为子帧节点，请返回根帧选择。</p>
        )}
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
        {slot &&
          !loading &&
          !error &&
          !summary.invocations.length &&
          !summary.requests.length &&
          !summary.tools.length && <p className="run-hint">该节点暂无模型调用记录。</p>}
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
                  <small>
                    {injection.source}
                  </small>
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
          <h4>能力</h4>
          {(view.capabilityState ?? [])
            .filter((instance) => instance.slotId === slot.id)
            .map((instance) => (
              <div key={instance.instanceId} className="run-context-list">
                <small>
                  {instance.role} · 实例 {shortRunId(instance.instanceId)}
                </small>
                {instance.skills.map((skill) => (
                  <p key={skill.source + '/' + skill.id} className="run-hint">
                    技能 {skill.source}/{skill.id} · {skill.mode} · {skill.loaded ? '已加载' : '未加载'} ·{' '}
                    {skill.digest.slice(0, 19)}…
                  </p>
                ))}
                {instance.mcp.map((entry) => (
                  <p key={entry.serverId} className="run-hint">
                    MCP {entry.serverId} · 已加载{' '}
                    {entry.tools.filter((tool) => tool.loaded).length} / {entry.tools.length} ·{' '}
                    {entry.tools.map((tool) => tool.publicName).join('、') || '无工具'}
                  </p>
                ))}
                {!instance.skills.length && !instance.mcp.length && (
                  <p className="run-hint">此实例没有绑定技能或 MCP 工具。</p>
                )}
              </div>
            ))}
          {!(view.capabilityState ?? []).some((instance) => instance.slotId === slot.id) && (
            <p className="run-hint">该节点没有能力绑定记录。</p>
          )}
        </section>
      )}
    </div>
  );
}

function EdgeInspector({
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
  onSelect,
  onEnter,
  onEdgeClose,
  onRerun,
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
  onSelect: (node?: string) => void;
  onEnter: (nodeId: string) => void;
  onEdgeClose: () => void;
  onRerun: (target: RunRerunTarget) => void;
}) {
  if (edge !== undefined)
    return <EdgeInspector frame={frame} edge={edge} nodes={nodes} onClose={onEdgeClose} />;
  if (selected)
    return (
      <NodeInspector
        projectId={projectId}
        runId={runId}
        view={view}
        nodes={nodes}
        frame={frame}
        selected={selected}
        refreshKey={refreshKey}
        live={live}
        online={online}
        onSelect={onSelect}
        onEnter={onEnter}
        onRerun={onRerun}
      />
    );
  return (
    <div className="run-inspector run-inspector-empty">
      <h3>检查器</h3>
      <p className="run-hint">点击节点查看输入输出、模型调用与工具；点击连线查看传递值。</p>
    </div>
  );
}
