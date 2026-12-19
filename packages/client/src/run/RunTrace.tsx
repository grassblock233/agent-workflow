import { memo, useRef, useState } from 'react';
import type { Trace, Values } from '@weave/contracts';
import { toText } from '../api/index';
import { RequestUsage } from '../approval/PromptDetails';
import { formatDateTime } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';
import {
  formatDuration,
  shortRunId,
  traceFooterText,
  traceLabel,
  traceLevel,
  traceSummary,
  type TraceLevel,
} from './runLogic';
import { useRunTrace } from './useRunTrace';

const levelText: Record<TraceLevel, string> = {
  info: '信息',
  warn: '警告',
  error: '错误',
};

function traceTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return formatDateTime(value) + ':' + String(date.getSeconds()).padStart(2, '0');
}

const toolState: Record<string, string> = {
  success: '成功',
  error: '失败',
  failed: '失败',
  waiting: '等待中',
  cancelled: '已取消',
  pending: '待执行',
};

function toolStatus(tool: Values): string {
  const result = tool.result as Values | undefined;
  const raw = String(tool.status ?? result?.status ?? 'pending');
  return toolState[raw] ?? raw;
}

function toolTarget(tool: Values) {
  const args = tool.arguments as Values | undefined;
  const target = args?.command ?? args?.cmd ?? args?.path ?? args?.file_path ?? args?.pattern;
  return typeof target === 'string' ? <code className="tool-target">{target}</code> : null;
}

export function toolFailure(tool: Values) {
  const code = (tool.result as Values | undefined)?.code;
  if (typeof code !== 'string') return '';
  if (tool.name === 'finish_task' && code.startsWith('UNKNOWN_OUTPUT '))
    return '当前角色未声明输出字段「' + code.slice('UNKNOWN_OUTPUT '.length) + '」，本次提交未被接受。';
  return code;
}

const ToolDetails = memo(function ToolDetails({ tool }: { tool: Values }) {
  const [open, setOpen] = useState(false);
  const status = toolStatus(tool);
  const reason = status === '失败' ? toolFailure(tool) : '';
  return (
    <details className="run-trace-tool" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <strong>{String(tool.name ?? '工具')}</strong>
        <small className={status === '失败' ? 'tool-failed' : undefined}>
          {status}{reason && ' · ' + reason}
        </small>
        {toolTarget(tool)}
      </summary>
      {open && <>
        {tool.evidenceRef ? <small>证据 {String(tool.evidenceRef)}</small> : null}
        {tool.arguments !== undefined && (
          <>
            <h4>参数</h4>
            <pre>{toText(tool.arguments)}</pre>
          </>
        )}
        {tool.result !== undefined && (
          <>
            <h4>工具结果</h4>
            <pre>{toText(tool.result)}</pre>
          </>
        )}
        {tool.modelContent != null && (
          <>
            <h4>实际回填</h4>
            <pre>{String(tool.modelContent)}</pre>
          </>
        )}
      </>}
    </details>
  );
});

export function TraceTools({ tools }: { tools: Values[] }) {
  if (!tools.length) return null;
  return (
    <div className="run-trace-tools">
      {tools.map((tool, index) => (
        <ToolDetails key={String(tool.evidenceRef ?? tool.id ?? index)} tool={tool} />
      ))}
    </div>
  );
}

function Injections({ items }: { items: unknown }) {
  if (!Array.isArray(items) || !items.length) return null;
  return (
    <details className="run-trace-injections">
      <summary>上下文注入（{items.length}）</summary>
      {items.map((raw, index) => {
        const item = (raw ?? {}) as Values;
        return (
          <div className="run-trace-injection" key={String(item.id ?? index)}>
            <small>{String(item.source ?? '')}</small>
            <pre>{toText(item.text ?? item)}</pre>
          </div>
        );
      })}
    </details>
  );
}

function elapsed(detail: Values): number | undefined {
  const started = typeof detail.startedAt === 'string' ? Date.parse(detail.startedAt) : NaN;
  const ended = typeof detail.endedAt === 'string' ? Date.parse(detail.endedAt) : NaN;
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return undefined;
  return Math.max(0, ended - started);
}

/** Friendly detail rendering for one trace row; the raw detail stays available separately. */
export function TraceDetail({ row }: { row: Trace }) {
  if (!row.detail || typeof row.detail !== 'object') return <pre>{toText(row.detail)}</pre>;
  const data = row.detail as Values;
  if (row.type === 'invocation') {
    const usage = data.usage as Values | undefined;
    const output = data.output as Values | undefined;
    return (
      <div className="stack run-trace-detail">
        <strong>
          {String(data.agent ?? '角色调用')} · {String(data.status ?? '未知')} · {Number(data.steps ?? 0)}{' '}
          步
        </strong>
        <small>
          实例 {String(data.instance ?? '未知')}　调用 {row.id}
        </small>
        {usage && (
          <p>
            已上报输入 {Number(usage.input ?? 0)} · 输出 {Number(usage.output ?? 0)} Token
            {usage.incomplete ? '（部分用量未知）' : ''}
          </p>
        )}
        {data.reason != null && (
          <p role="alert" className="proj-alert">
            {String(data.reason)}
          </p>
        )}
        {typeof output?.text === 'string' && (
          <>
            <h4>最终回复</h4>
            <pre>{output.text}</pre>
          </>
        )}
        {data.task != null && (
          <details>
            <summary>任务与系统提示</summary>
            <h4>任务</h4>
            <pre>{toText(data.task)}</pre>
            <h4>系统提示</h4>
            <pre>{toText(data.systemPrompt)}</pre>
          </details>
        )}
        <Injections items={data.injections} />
      </div>
    );
  }
  if (row.type === 'business' || row.type === 'summary') {
    const reply = data.reply as Values | undefined;
    const status = String(reply?.status ?? '尚未取得完整响应');
    const code = reply?.code != null ? String(reply.code) : '';
    const duration = elapsed(data);
    const tools = Array.isArray(data.tools) ? (data.tools as Values[]) : [];
    const retries = Array.isArray(data.retries) ? (data.retries as Values[]) : [];
    return (
      <div className="stack run-trace-detail">
        <strong>
          {row.type === 'summary' ? '上下文摘要' : '模型请求'}
          {data.step != null ? ' · 第 ' + String(data.step) + ' 步' : ''} ·{' '}
          {String(data.model ?? data.agent ?? '模型未知')} · {status}
          {code ? '（' + code + '）' : ''}
        </strong>
        <small>
          {data.startedAt != null && '开始 ' + String(data.startedAt)}
          {duration !== undefined ? ' · 耗时 ' + formatDuration(duration) : ''}
          {data.retryOf != null ? ' · 重试自 ' + shortRunId(String(data.retryOf)) : ''}
        </small>
        <RequestUsage data={data} />
        {reply && reply.status !== 'completed' && (
          <p role="alert" className="proj-alert">
            请求未完成 · {status}
            {code ? ' · ' + code : ''}
          </p>
        )}
        {typeof reply?.text === 'string' && reply.text && (
          <>
            <h4>模型回复</h4>
            <pre>{reply.text}</pre>
          </>
        )}
        {!!retries.length && (
          <details>
            <summary>重试（{retries.length}）</summary>
            <pre>{toText(retries)}</pre>
          </details>
        )}
        {data.compression != null && (
          <details>
            <summary>上下文压缩</summary>
            <pre>{toText(data.compression)}</pre>
          </details>
        )}
        {tools.length > 0 && (
          <>
            <h4>工具调用与结果</h4>
            <TraceTools tools={tools} />
          </>
        )}
        <Injections items={data.injections} />
      </div>
    );
  }
  if (row.type === 'tool') {
    const entries = Array.isArray(data.entries) ? (data.entries as Values[]) : [];
    return entries.length ? (
      <TraceTools
        tools={entries.map((entry) => {
          const call = entry.call as Values | undefined;
          const result = entry.result as Values | undefined;
          return {
            id: call?.id,
            name: call?.name,
            arguments: call?.arguments,
            status: result?.status,
            result: entry.result,
            modelContent: entry.modelContent,
            evidenceRef: entry.key,
          } as Values;
        })}
      />
    ) : (
      <pre>{toText(data)}</pre>
    );
  }
  const summary = data.text ?? data.summary ?? data.reason ?? data.message;
  return typeof summary === 'string' ? <p>{summary}</p> : null;
}

/** Compact expandable log row; the locate action sends the canvas to the source node. */
export function TraceEntry({
  row,
  nodeLabel,
  onLocate,
}: {
  row: Trace;
  nodeLabel?: string;
  onLocate?: () => void;
}) {
  const level = traceLevel(row);
  return (
    <li className={'run-log-row is-' + level}>
      <div className="run-log-head">
        <time dateTime={row.time}>{traceTime(row.time)}</time>
        <span className={'run-log-level is-' + level}>{levelText[level]}</span>
        <code className="run-log-type">{traceLabel(row)}</code>
        <span className="run-log-node">{nodeLabel ?? shortRunId(row.nodeInvocationId)}</span>
        <span className="run-log-summary">{traceSummary(row) || '—'}</span>
        {onLocate && (
          <button type="button" className="proj-btn run-log-locate" onClick={onLocate}>
            定位节点
          </button>
        )}
      </div>
      <details className="run-log-detail">
        <summary>完整记录</summary>
        <TraceDetail row={row} />
        <details>
          <summary>原始 detail</summary>
          <pre>{toText(row.detail)}</pre>
        </details>
      </details>
    </li>
  );
}

/** Modal detail view used by discussion reports and delivery evidence requests. */
export default function RunTraceDialog({
  projectId,
  runId,
  title,
  filter,
  refreshKey,
  nodeLabel,
  onLocate,
  onClose,
}: {
  projectId: string;
  runId: string;
  title: string;
  filter: { node?: string; invocation?: string; evidence?: string };
  refreshKey: number;
  nodeLabel?: (slotId: string) => string;
  onLocate?: (slotId: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { onCancel } = useModalDialog({ dialog, onClose });
  const { entries, more, loading, loadingMore, error, loadMore, reload } = useRunTrace(
    projectId,
    runId,
    filter,
    refreshKey,
  );
  return (
    <dialog
      ref={dialog}
      className="report run-trace-dialog"
      aria-labelledby="run-trace-dialog-title"
      onCancel={onCancel}
    >
      <header>
        <h2 id="run-trace-dialog-title">{title}</h2>
        <button type="button" className="proj-btn" onClick={onClose}>
          关闭
        </button>
      </header>
      <p className="run-hint">
        来自项目运行轨迹，按当前筛选条件读取；展开行可查看工具参数、结果、耗时与上下文注入。
      </p>
      {error && (
        <p role="alert" className="proj-alert">
          {error}
        </p>
      )}
      {loading && !entries.length && <p role="status">正在读取调用记录…</p>}
      {!loading && !error && !entries.length && <p>没有匹配的调用记录。</p>}
      {!!entries.length && (
        <ul className="run-log-rows">
          {entries.map((row) => (
            <TraceEntry
              key={row.id}
              row={row}
              nodeLabel={nodeLabel?.(row.nodeInvocationId)}
              onLocate={
                onLocate
                  ? () => {
                      onLocate(row.nodeInvocationId);
                      onClose();
                    }
                  : undefined
              }
            />
          ))}
        </ul>
      )}
      {(entries.length > 0 || more || loadingMore) && (
        <div className="run-log-foot">
          <small role="status">
            {loadingMore
              ? '正在读取更多记录…'
              : loading
                ? '正在刷新记录…'
                : traceFooterText(entries.length, more)}
          </small>
          {more && (
            <button
              type="button"
              className="proj-btn"
              disabled={loading || loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? '正在读取…' : '加载更多'}
            </button>
          )}
        </div>
      )}
      {error && (
        <button type="button" className="proj-btn" onClick={reload}>
          重试
        </button>
      )}
    </dialog>
  );
}
