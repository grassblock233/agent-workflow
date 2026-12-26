import { memo } from 'react';
import type { Trace, Values } from '@weave/contracts';
import { WrenchIcon } from 'lucide-react';
import { cn } from 'cn';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from '@/components/ui/code-block';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  Trace as ActivityTrace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';
import { toText } from '../api/index';
import { RequestUsage } from '../approval/PromptDetails';
import { formatDateTime } from '../projects/logic';
import {
  formatDuration,
  shortRunId,
  traceLabel,
  traceLevel,
  traceSummary,
  type TraceLevel,
} from './runLogic';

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
  running: '进行中',
  cancelled: '已取消',
  pending: '待执行',
};

function toolRawStatus(tool: Values): string {
  const result = tool.result as Values | undefined;
  return String(tool.status ?? result?.status ?? 'pending');
}

function toolStatus(tool: Values): string {
  const raw = toolRawStatus(tool);
  return toolState[raw] ?? raw;
}

function toolLineStatus(tool: Values): 'running' | 'error' | 'pending' | undefined {
  const raw = toolRawStatus(tool);
  if (raw === 'error' || raw === 'failed') return 'error';
  if (raw === 'waiting' || raw === 'pending') return 'pending';
  if (raw === 'running') return 'running';
  return undefined;
}

/** First meaningful argument used as the one-line target of a tool row. */
function toolTarget(tool: Values): string | null {
  const args = tool.arguments as Values | undefined;
  const target = args?.command ?? args?.cmd ?? args?.path ?? args?.file_path ?? args?.pattern;
  return typeof target === 'string' ? target : null;
}

export function toolFailure(tool: Values) {
  const code = (tool.result as Values | undefined)?.code;
  if (typeof code !== 'string') return '';
  if (tool.name === 'finish_task' && code.startsWith('UNKNOWN_OUTPUT '))
    return '当前角色未声明输出字段「' + code.slice('UNKNOWN_OUTPUT '.length) + '」，本次提交未被接受。';
  return code;
}

function Note({ children }: { children: React.ReactNode }) {
  return <h4 className="mt-1 text-xs font-medium text-muted-foreground">{children}</h4>;
}

function TextBlock({ text, max = 'max-h-64', wrap = true }: { text: string; max?: string; wrap?: boolean }) {
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap={wrap} className={max}>{text}</CodeBlockContent>
      <CodeBlockActions>
        <CodeBlockCopyButton value={text} />
      </CodeBlockActions>
    </CodeBlock>
  );
}

/**
 * Tool row in a run trace: label and target stay on the line; arguments, result and model content
 * only mount inside the collapsible body once opened.
 */
const ToolDetails = memo(function ToolDetails({ tool }: { tool: Values }) {
  const status = toolStatus(tool);
  const failed = status === '失败';
  const reason = failed ? toolFailure(tool) : '';
  const target = toolTarget(tool);
  const hasDetails =
    tool.evidenceRef !== undefined ||
    tool.arguments !== undefined ||
    tool.result !== undefined ||
    tool.modelContent != null;
  const line = (
    <TraceLine status={toolLineStatus(tool)}>
      <TraceIcon>
        <WrenchIcon />
      </TraceIcon>
      <TraceTitle>{String(tool.name ?? '工具')}</TraceTitle>
      {target && <TraceDescription className="min-w-0 flex-1 truncate">· {target}</TraceDescription>}
      <TraceDescription className={cn(failed && 'text-destructive')}>
        · {status}
        {reason ? ' · ' + reason : ''}
      </TraceDescription>
    </TraceLine>
  );
  if (!hasDetails) return line;
  return (
    <TraceCollapsible className="run-trace-tool">
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-2">
        {tool.evidenceRef !== undefined && <small>证据 {String(tool.evidenceRef)}</small>}
        {tool.arguments !== undefined && (
          <>
            <Note>参数</Note>
            <TextBlock text={toText(tool.arguments)} />
          </>
        )}
        {tool.result !== undefined && (
          <>
            <Note>工具结果</Note>
            <TextBlock text={toText(tool.result)} />
          </>
        )}
        {tool.modelContent != null && (
          <>
            <Note>实际回填</Note>
            <TextBlock text={String(tool.modelContent)} />
          </>
        )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
});

export function TraceTools({ tools }: { tools: Values[] }) {
  if (!tools.length) return null;
  return (
    <ActivityTrace className="run-trace-tools">
      {tools.map((tool, index) => (
        <ToolDetails key={String(tool.evidenceRef ?? tool.id ?? tool.name ?? index)} tool={tool} />
      ))}
    </ActivityTrace>
  );
}

function Injections({ items }: { items: unknown }) {
  if (!Array.isArray(items) || !items.length) return null;
  return (
    <Collapsible className="run-trace-injections rounded-xl border px-2.5 py-1.5">
      <CollapsibleTrigger
        render={<Button type="button" variant="ghost" size="xs" className="w-fit" />}
      >
        上下文注入（{items.length}）
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2 pt-1">
        {items.map((raw, index) => {
          const item = (raw ?? {}) as Values;
          return (
            <div className="run-trace-injection flex flex-col gap-1" key={String(item.id ?? index)}>
              <small>{String(item.source ?? '')}</small>
              <TextBlock text={toText(item.text ?? item)} />
            </div>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}

function elapsed(detail: Values): number | undefined {
  const started = typeof detail.startedAt === 'string' ? Date.parse(detail.startedAt) : NaN;
  const ended = typeof detail.endedAt === 'string' ? Date.parse(detail.endedAt) : NaN;
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return undefined;
  return Math.max(0, ended - started);
}

function Section({ summary, children }: { summary: string; children: React.ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={<Button type="button" variant="ghost" size="xs" className="w-fit" />}
      >
        {summary}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2 pt-1">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Friendly detail rendering for one trace row; the raw detail stays available separately. */
export function TraceDetail({ row }: { row: Trace }) {
  if (!row.detail || typeof row.detail !== 'object') return <TextBlock text={toText(row.detail)} />;
  const data = row.detail as Values;
  if (row.type === 'invocation') {
    const usage = data.usage as Values | undefined;
    const output = data.output as Values | undefined;
    return (
      <div className="run-trace-detail flex flex-col gap-1.5">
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
          <p role="alert" className="text-sm text-destructive">
            {String(data.reason)}
          </p>
        )}
        {typeof output?.text === 'string' && (
          <>
            <Note>最终回复</Note>
            <TextBlock text={output.text} max="max-h-72" />
          </>
        )}
        {data.task != null && (
          <Section summary="任务与系统提示">
            <Note>任务</Note>
            <TextBlock text={toText(data.task)} />
            <Note>系统提示</Note>
            <TextBlock text={toText(data.systemPrompt)} />
          </Section>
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
      <div className="run-trace-detail flex flex-col gap-1.5">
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
          <p role="alert" className="text-sm text-destructive">
            请求未完成 · {status}
            {code ? ' · ' + code : ''}
          </p>
        )}
        {typeof reply?.text === 'string' && reply.text && (
          <>
            <Note>模型回复</Note>
            <TextBlock text={reply.text} max="max-h-72" />
          </>
        )}
        {!!retries.length && (
          <Section summary={`重试（${retries.length}）`}>
            <TextBlock text={toText(retries)} />
          </Section>
        )}
        {data.compression != null && (
          <Section summary="上下文压缩">
            <TextBlock text={toText(data.compression)} />
          </Section>
        )}
        {tools.length > 0 && (
          <>
            <Note>工具调用与结果</Note>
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
      <TextBlock text={toText(data)} />
    );
  }
  const summary = data.text ?? data.summary ?? data.reason ?? data.message;
  return typeof summary === 'string' ? <p>{summary}</p> : null;
}

/**
 * Compact expandable log row; the locate action sends the canvas to the source node.
 * The body stays mounted (like the previous disclosure element) so raw detail remains
 * readable and searchable; `hidden` keeps collapsed content out of layout and the a11y tree.
 */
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
    <li className="run-log-row flex flex-col gap-1 rounded-xl border px-3 py-2" data-level={level}>
      <div className="run-log-head flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <time dateTime={row.time} className="whitespace-nowrap tabular-nums">{traceTime(row.time)}</time>
        <Badge variant={level === 'error' ? 'destructive' : level === 'warn' ? 'warning' : 'secondary'}>
          {levelText[level]}
        </Badge>
        <code className="run-log-type text-foreground">{traceLabel(row)}</code>
        <span className="run-log-node text-foreground">{nodeLabel ?? shortRunId(row.nodeInvocationId)}</span>
        <span className="run-log-summary min-w-0 flex-1 wrap-anywhere text-foreground">{traceSummary(row) || '—'}</span>
        {onLocate && (
          <Button type="button" variant="outline" size="xs" className="run-log-locate" onClick={onLocate}>
            定位节点
          </Button>
        )}
      </div>
      <Collapsible className="run-log-detail">
        <CollapsibleTrigger
          render={<Button type="button" variant="ghost" size="xs" className="w-fit" />}
        >
          完整记录
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted className="flex flex-col gap-2 pt-1">
          <TraceDetail row={row} />
          <Collapsible>
            <CollapsibleTrigger
              render={<Button type="button" variant="ghost" size="xs" className="w-fit" />}
            >
              原始 detail
            </CollapsibleTrigger>
            <CollapsibleContent keepMounted className="pt-1">
              <TextBlock text={toText(row.detail)} />
            </CollapsibleContent>
          </Collapsible>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}
