import type { Interaction, Values } from '@weave/contracts';
import { toText } from '../api/index';
import { ScopeDetails } from './ScopeDetails';

type Task = {
  id: string;
  title: string;
  description: string;
  dependencies: string[];
  acceptanceCriteria: string[];
};
type Plan = { version: number; tasks: Task[]; deferred: unknown[] };
function Changes({ plan, previous }: { plan: Plan; previous?: Plan }) {
  const removed = previous?.tasks.filter((old) => !plan.tasks.some((t) => old.id === t.id)) ?? [];
  return (
    <>
      {previous && <strong>相对 v{previous.version} 的变化</strong>}
      {removed.map((t) => (
        <s key={t.id}>
          移除 {t.id} · {t.title}
        </s>
      ))}
      {plan.tasks.map((t) => {
        const old = previous?.tasks.find((x) => x.id === t.id);
        const tag = !previous ? '' : !old ? '新增 · ' : toText(old) === toText(t) ? '沿用 · ' : '修改 · ';
        return (
          <details key={t.id}>
            <summary>
              {tag}
              {t.id} · {t.title}　
              <small>
                依赖 {t.dependencies.join('、') || '无'}　验收 {t.acceptanceCriteria.join('、') || '无'}
              </small>
            </summary>
            <p>{t.description}</p>
            <pre>{toText(t)}</pre>
            {old && toText(old) !== toText(t) && (
              <>
                <strong>上一版</strong>
                <pre>{toText(old)}</pre>
              </>
            )}
          </details>
        );
      })}
      {!!plan.deferred.length && (
        <>
          <strong>延期验收</strong>
          <pre>{toText(plan.deferred)}</pre>
        </>
      )}
    </>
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
  if (!recognized) return <pre>{toText(data)}</pre>;
  return (
    <div className="stack execution-preview">
      {summary && <p>{summary}</p>}
      {document && (
        <details>
          <summary>任务文档{documentTitle ? '：' + documentTitle : ''}</summary>
          <pre>{documentMarkdown || toText(document)}</pre>
        </details>
      )}
      {agents.length > 0 && (
        <section>
          <strong>执行 Agent</strong>
          <ul>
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
                <li key={node || index}>
                  {role || node || '未命名 Agent'}
                  <small>{detail}</small>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {members.length > 0 && (
        <section>
          <strong>成员</strong>
          <ul>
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
                <li key={id || index}>
                  <strong>{id || '成员 ' + (index + 1)}</strong>
                  <small>{detail}</small>
                  <small>工具：{memberTools.join('、') || '无'}</small>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {tools.length > 0 && (
        <section>
          <strong>可用工具</strong>
          <p>{tools.join('、')}</p>
        </section>
      )}
      {dependencies.length > 0 && (
        <section>
          <strong>依赖</strong>
          <ul>
            {dependencies.map((dependency, index) => {
              const node = previewText(dependency.node);
              const label = previewText(dependency.label);
              const requires = previewTextList(dependency.requires);
              return (
                <li key={node || index}>
                  {label ? `${label}（${node}）` : node || '依赖 ' + (index + 1)}：
                  {requires.length ? requires.join('、') : '无前置依赖'}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {confirmations.length > 0 && (
        <section>
          <strong>所需确认</strong>
          <ul>
            {confirmations.map((confirmation, index) => {
              const node = previewText(confirmation.node);
              const kind = previewText(confirmation.kind);
              const title = previewText(confirmation.title);
              const detail = [node ? '节点 ' + node : '', kind ? '类型 ' + kind : '']
                .filter(Boolean)
                .join(' · ');
              return (
                <li key={node || index}>
                  {title || node || '确认 ' + (index + 1)}
                  {detail && <small>{detail}</small>}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

export default function PromptDetails({ item }: { item: Interaction }) {
  if (item.details == null) return null;
  const data = item.details as Values;
  if (item.kind === 'reconciliation' && data.operationId) {
    const previous = data.previous as { action: string; note?: string } | undefined;
    return (
      <section className="stack">
        <strong>{String(data.stage)} · {String(data.role)} · 第 {Number(data.attempt)} 次尝试</strong>
        <pre>{String(data.summary)}</pre>
        {typeof data.process === 'string' && (
          <small>进程标识 {data.process}　{[data.exitReason, data.exitCode].filter(v => v != null).join(' · ')}</small>
        )}
        {previous && <p>上次选择「{previous.action}」 {previous.note}</p>}
        <p role="status">{[data.failure, data.change, data.observed].filter(Boolean).join(' · ')}</p>
      </section>
    );
  }
  if (item.kind === 'judge_unresolved' && data.materials && typeof data.materials === 'object')
    return (
      <>
        <p>判断结果不明确。选择是或否只决定工作流走向，不会授予交付权限。</p>
        {Object.entries(data.materials).map(([key, text]) => (
          <details key={key} open>
            <summary>{key}</summary>
            <pre>{String(text)}</pre>
          </details>
        ))}
      </>
    );
  if (item.kind === 'execution_preview') {
    if (data && typeof data === 'object' && !Array.isArray(data)) return <ExecutionPreview data={data} />;
    return <pre>{toText(item.details)}</pre>;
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
      HTTP_400: '请求参数有误，请检查模型配置和输入内容',
      HTTP_401: '认证失败，请检查 API 密钥是否有效',
      HTTP_402: '模型服务账户余额不足或有待付款项，请充值或完成付款后重试',
      HTTP_403: '访问被拒绝，请检查账户和模型访问权限',
      HTTP_404: '找不到接口或模型，请检查服务地址和模型名称',
      HTTP_408: '请求超时，请稍后重试',
      HTTP_413: '请求内容过大，请缩短输入后重试',
      HTTP_422: '模型服务无法处理请求，请检查参数和输入格式',
      HTTP_429: '请求受到限制，请稍后重试或检查账户配额',
      HTTP_500: '模型服务内部错误，请稍后重试',
      HTTP_502: '模型服务网关响应异常，请稍后重试',
      HTTP_503: '模型服务暂时不可用，请稍后重试',
      HTTP_504: '模型服务网关超时，请稍后重试',
    };
    const code = String(data.code ?? '');
    const usage = data.usage as Values | undefined;
    return (
      <div className="stack">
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
          <details>
            <summary>中断前正文</summary>
            <pre>{String(data.fragment)}</pre>
          </details>
        )}
      </div>
    );
  }
  if (item.kind === 'revision_scope') return (
    <section className="stack">
      <ScopeDetails data={data} />
      <p>确认仅适用于本次候选，仍需独立复审。要求撤销将阻塞交付并保留现场，不会自动改写文件。</p>
    </section>
  );
  if (item.kind === 'team_plan') {
    const tasks = previewRecords(data.tasks);
    const members = previewRecords(data.members);
    return (
      <section className="stack">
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
          <details key={String(t.id)}>
            <summary>
              {String(t.id)} · {String(t.title)} · {String(t.member)} · {String(t.tree)}
            </summary>
            <p>依赖 {previewTextList(t.depends).join('、') || '无'}</p>
            <p>{String(t.description)}</p>
            {Array.isArray(t.revisionIds) && <p>关联修订 {t.revisionIds.join('、')} · {previewTextList(t.files).join('、')}</p>}
            <p>交付目标　{String(t.target)}</p>
            <p>验证　{String(t.verification)}</p>
          </details>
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
      <>
        <strong>任务计划 v{String((data.plan as Plan).version)}</strong>
        <Changes plan={data.plan as Plan} previous={data.previous as Plan | undefined} />
        <small>
          基线 <code>{String(data.base)}</code>
        </small>
        <details>
          <summary>完整计划</summary>
          <pre>{toText(data.plan)}</pre>
        </details>
      </>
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
        <>
          <strong>在本机执行命令</strong>
          <pre>{target.command}</pre>
          <code>{String(target.cwd)}</code>
          <small>
            {String(target.interpreter)} ·{' '}
            {target.background
              ? '后台运行，无自动超时'
              : '前台运行，超时 ' + String(target.timeout) + ' 毫秒'}
          </small>
        </>
      );
  }
  return <pre>{toText(item.details)}</pre>;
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
