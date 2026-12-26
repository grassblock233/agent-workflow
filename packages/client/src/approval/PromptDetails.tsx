import type { ReactNode } from 'react';
import type { Interaction, Values } from '@weave/contracts';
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
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from '@/components/ui/item';
import { toText } from '../api/index';

type Task = {
  id: string;
  title: string;
  description: string;
  dependencies: string[];
  acceptanceCriteria: string[];
};
type Plan = { version: number; tasks: Task[]; deferred: unknown[] };

/** Collapsible detail block: body is only mounted after opening (or kept mounted when asked). */
function Detail({ summary, children, defaultOpen, keepMounted }: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  keepMounted?: boolean;
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} className="min-w-0">
      <CollapsibleTrigger
        render={<Button type="button" variant="ghost" size="xs" className="h-auto w-fit max-w-full justify-start px-0 text-left whitespace-normal" />}
      >
        {summary}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted={keepMounted} className="flex flex-col gap-2 pt-1">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function TextBlock({ text }: { text: string }) {
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap className="max-h-72">{text}</CodeBlockContent>
      <CodeBlockActions>
        <CodeBlockCopyButton value={text} />
      </CodeBlockActions>
    </CodeBlock>
  );
}

function Changes({ plan, previous }: { plan: Plan; previous?: Plan }) {
  const removed = previous?.tasks.filter((old) => !plan.tasks.some((t) => old.id === t.id)) ?? [];
  return (
    <div className="flex flex-col gap-2">
      {previous && <strong>相对 v{previous.version} 的变化</strong>}
      {removed.map((t) => (
        <s key={t.id} className="text-muted-foreground">
          移除 {t.id} · {t.title}
        </s>
      ))}
      {plan.tasks.map((t) => {
        const old = previous?.tasks.find((x) => x.id === t.id);
        const tag = !previous ? '' : !old ? '新增 · ' : toText(old) === toText(t) ? '沿用 · ' : '修改 · ';
        return (
          <Detail
            key={t.id}
            summary={
              <>
                <span className="min-w-0 wrap-anywhere">
                  {tag}
                  {t.id} · {t.title}
                </span>
                <small className="min-w-0 text-muted-foreground wrap-anywhere">
                  依赖 {t.dependencies.join('、') || '无'}　验收 {t.acceptanceCriteria.join('、') || '无'}
                </small>
              </>
            }
          >
            <p>{t.description}</p>
            <TextBlock text={toText(t)} />
            {old && toText(old) !== toText(t) && (
              <>
                <strong>上一版</strong>
                <TextBlock text={toText(old)} />
              </>
            )}
          </Detail>
        );
      })}
      {!!plan.deferred.length && (
        <>
          <strong>延期验收</strong>
          <TextBlock text={toText(plan.deferred)} />
        </>
      )}
    </div>
  );
}

function previewText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function previewTextList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string' && !!item.trim())
        .map((item) => item.trim())
    : [];
}

function previewRecords(value: unknown): Values[] {
  return Array.isArray(value)
    ? value.filter((item): item is Values => !!item && typeof item === 'object' && !Array.isArray(item))
    : [];
}

function PreviewSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <strong>{title}</strong>
      {children}
    </section>
  );
}

/** Structured plan preview shown before an agent execution module is approved. */
function ExecutionPreview({ data }: { data: Values }) {
  const summary = previewText(data.summary);
  const document =
    data.taskDocument && typeof data.taskDocument === 'object' && !Array.isArray(data.taskDocument)
      ? (data.taskDocument as Values)
      : undefined;
  const documentTitle = previewText(document?.title);
  const documentMarkdown = typeof document?.markdown === 'string' ? document.markdown : '';
  const agents = previewRecords(data.agents);
  const members = previewRecords(data.members);
  const tools = previewTextList(data.tools);
  const dependencies = previewRecords(data.dependencies);
  const confirmations = previewRecords(data.confirmations);
  const recognized =
    !!summary ||
    !!document ||
    agents.length > 0 ||
    members.length > 0 ||
    tools.length > 0 ||
    dependencies.length > 0 ||
    confirmations.length > 0;
  if (!recognized) return <TextBlock text={toText(data)} />;
  return (
    <div className="execution-preview flex flex-col gap-3">
      {summary && <p>{summary}</p>}
      {document && (
        <Detail summary={`任务文档${documentTitle ? '：' + documentTitle : ''}`}>
          <TextBlock text={documentMarkdown || toText(document)} />
        </Detail>
      )}
      {agents.length > 0 && (
        <PreviewSection title="执行 Agent">
          <ItemGroup className="gap-1.5">
            {agents.map((agent, index) => {
              const node = previewText(agent.node);
              const role = previewText(agent.role);
              const model = previewText(agent.model);
              const agentTools = previewTextList(agent.tools);
              const agentSkills = Array.isArray(agent.skills) ? agent.skills.length : 0;
              const agentMcp = Array.isArray(agent.mcp) ? agent.mcp.length : 0;
              const detail = [
                node && role ? '节点 ' + node : '',
                model ? '模型 ' + model : '',
                '工具 ' + (agentTools.join('、') || '无'),
                agentSkills ? '技能 ' + agentSkills : '',
                agentMcp ? 'MCP ' + agentMcp : '',
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <Item key={node || index} variant="muted" size="sm" className="block">
                  <ItemContent>
                    <ItemTitle className="line-clamp-none">{role || node || '未命名 Agent'}</ItemTitle>
                    <ItemDescription className="line-clamp-none">{detail}</ItemDescription>
                  </ItemContent>
                </Item>
              );
            })}
          </ItemGroup>
        </PreviewSection>
      )}
      {members.length > 0 && (
        <PreviewSection title="成员">
          <ItemGroup className="gap-1.5">
            {members.map((member, index) => {
              const id = previewText(member.id);
              const role = previewText(member.role);
              const template = previewText(member.template);
              const status = previewText(member.status);
              const model = previewText(member.model);
              const memberTools = previewTextList(member.tools);
              const detail = [
                '角色 ' + (role || '未指定'),
                template ? '模板 ' + template : '',
                status ? '状态 ' + status : '',
                model ? '模型 ' + model : '',
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <Item key={id || index} variant="muted" size="sm" className="block">
                  <ItemContent>
                    <ItemTitle className="line-clamp-none">{id || '成员 ' + (index + 1)}</ItemTitle>
                    <ItemDescription className="line-clamp-none">{detail}</ItemDescription>
                    <ItemDescription className="line-clamp-none">工具：{memberTools.join('、') || '无'}</ItemDescription>
                  </ItemContent>
                </Item>
              );
            })}
          </ItemGroup>
        </PreviewSection>
      )}
      {tools.length > 0 && (
        <PreviewSection title="可用工具">
          <p>{tools.join('、')}</p>
        </PreviewSection>
      )}
      {dependencies.length > 0 && (
        <PreviewSection title="依赖">
          <ItemGroup className="gap-1">
            {dependencies.map((dependency, index) => {
              const node = previewText(dependency.node);
              const label = previewText(dependency.label);
              const requires = previewTextList(dependency.requires);
              return (
                <Item key={node || index} variant="muted" size="sm" className="block">
                  <ItemContent>
                    <ItemDescription className="line-clamp-none text-foreground">
                      {label ? `${label}（${node}）` : node || '依赖 ' + (index + 1)}：
                      {requires.length ? requires.join('、') : '无前置依赖'}
                    </ItemDescription>
                  </ItemContent>
                </Item>
              );
            })}
          </ItemGroup>
        </PreviewSection>
      )}
      {confirmations.length > 0 && (
        <PreviewSection title="所需确认">
          <ItemGroup className="gap-1">
            {confirmations.map((confirmation, index) => {
              const node = previewText(confirmation.node);
              const kind = previewText(confirmation.kind);
              const title = previewText(confirmation.title);
              const detail = [node ? '节点 ' + node : '', kind ? '类型 ' + kind : '']
                .filter(Boolean)
                .join(' · ');
              return (
                <Item key={node || index} variant="muted" size="sm" className="block">
                  <ItemContent>
                    <ItemTitle className="line-clamp-none">{title || node || '确认 ' + (index + 1)}</ItemTitle>
                    {detail && <ItemDescription className="line-clamp-none">{detail}</ItemDescription>}
                  </ItemContent>
                </Item>
              );
            })}
          </ItemGroup>
        </PreviewSection>
      )}
    </div>
  );
}

export default function PromptDetails({ item }: { item: Interaction }) {
  if (item.details == null) return null;
  const data = item.details as Values;
  if (item.kind === 'judge_unresolved' && data.materials && typeof data.materials === 'object')
    return (
      <div className="flex flex-col gap-2">
        <p>判断结果不明确。选择是或否只决定工作流走向，不会授予交付权限。</p>
        {Object.entries(data.materials).map(([key, text]) => (
          <Detail key={key} summary={key} defaultOpen keepMounted>
            <TextBlock text={String(text)} />
          </Detail>
        ))}
      </div>
    );
  if (item.kind === 'execution_preview') {
    if (data && typeof data === 'object' && !Array.isArray(data)) return <ExecutionPreview data={data} />;
    return <TextBlock text={toText(item.details)} />;
  }
  if (item.kind === 'model_interrupted') {
    const reasons: Record<string, string> = {
      TRUNCATED: '模型输出已截断',
      DISCONNECTED: '响应流已断开',
      TIMEOUT: '模型请求超时',
      SERVICE_STOPPED: '本机服务已停止',
      CHECKPOINT_INTERRUPTED: '请求在保存完整响应前中断',
      CONTEXT_CAPACITY: '可用输入空间不足',
      NO_INPUT_BUDGET: '当前额度没有为输入留出空间',
    };
    const code = String(data.code ?? '');
    const usage = data.usage as Values | undefined;
    return (
      <div className="flex flex-col gap-1.5">
        <strong>{reasons[code] || (code ? '模型服务返回错误' : '模型响应中断')}</strong>
        <small>{[data.role, data.model, code].filter(Boolean).map(String).join(' · ')}</small>
        {data.output != null && <small>请求输出额度 {String(data.output)} Token</small>}
        {usage && (
          <small>
            已上报输入 {String(usage.input ?? '未知')} · 输出 {String(usage.output ?? '未知')} Token
          </small>
        )}
        {data.maxOutput != null && <small>可重试额度 1–{String(data.maxOutput)} Token</small>}
        <p>重新请求会从完整检查点开始，可能产生新的 Token 用量。中断片段只供查阅。</p>
        {!!data.fragment && (
          <Detail summary="中断前正文">
            <TextBlock text={String(data.fragment)} />
          </Detail>
        )}
      </div>
    );
  }
  if (item.kind === 'team_plan') {
    const tasks = previewRecords(data.tasks);
    const members = previewRecords(data.members);
    return (
      <section className="flex flex-col gap-2">
        <strong>执行计划 v{String(data.version)}</strong>
        <p>{previewText(data.reason)}</p>
        <small>
          拟派 {members.length} 人 · {new Set(tasks.map((t) => t.tree)).size} 棵逻辑工作树 · {tasks.length}{' '}
          项任务
        </small>
        {members.map((m) => (
          <div key={String(m.name)}>
            {String(m.name)} · {String(m.template)} · {previewText(m.model) || '工程默认模型'}
          </div>
        ))}
        {tasks.map((t) => (
          <Detail
            key={String(t.id)}
            summary={`${String(t.id)} · ${String(t.title)} · ${String(t.member)} · ${String(t.tree)}`}
          >
            <p>依赖 {previewTextList(t.depends).join('、') || '无'}</p>
            <p>{String(t.description)}</p>
            <p>交付目标　{String(t.target)}</p>
            <p>验证　{String(t.verification)}</p>
          </Detail>
        ))}
        {typeof data.reuse === 'string' && (
          <div>
            复用提交 <code>{data.reuse}</code>
          </div>
        )}
        <small>批准后才会创建执行成员并准备工作树。</small>
      </section>
    );
  }
  if (item.kind === 'plan' && data.plan)
    return (
      <div className="flex flex-col gap-2">
        <strong>任务计划 v{String((data.plan as Plan).version)}</strong>
        <Changes plan={data.plan as Plan} previous={data.previous as Plan | undefined} />
        <small>
          基线 <code>{String(data.base)}</code>
        </small>
        <Detail summary="完整计划">
          <TextBlock text={toText(data.plan)} />
        </Detail>
      </div>
    );
  if (item.kind === 'approval' && typeof data.target === 'string') {
    let target: Values | undefined;
    try {
      target = JSON.parse(data.target);
    } catch {
      /* 其他工具可使用普通路径 */
    }
    if (typeof target?.command === 'string')
      return (
        <div className="flex flex-col gap-2">
          <strong>在本机执行命令</strong>
          <TextBlock text={target.command} />
          <code>{String(target.cwd)}</code>
          <small>
            {String(target.interpreter)} ·{' '}
            {target.background
              ? '后台运行，无自动超时'
              : '前台运行，超时 ' + String(target.timeout) + ' 毫秒'}
          </small>
        </div>
      );
  }
  return <TextBlock text={toText(item.details)} />;
}

export function RequestUsage({ data }: { data: Values }) {
  const estimate = data.estimate as { window: number; occupancy: number; value: number } | undefined;
  const usage = (data.reply as { usage?: { input?: number; output?: number } })?.usage;
  if (!estimate) return null;
  return (
    <p>
      请求输入估算 {estimate.value} / {estimate.window} Token（{(estimate.occupancy * 100).toFixed(1)}
      %）　供应商上报输入 {usage?.input ?? '未知'} · 输出 {usage?.output ?? '未知'}
    </p>
  );
}
