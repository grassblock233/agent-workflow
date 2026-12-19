import { useEffect, useState } from 'react';
import type { PromptPreview as Preview, PromptPreviewRequest } from '@weave/contracts';
import { request } from '../api/index';

const sources = {
  base: '基础指导',
  role: '角色原文',
  capability: '能力指导',
  delivery: '交付指导',
};

type PreviewSkillItem = {
  id?: string;
  source?: string;
  description?: string;
  enabled?: boolean;
  modelInvocable?: boolean;
  userInvocable?: boolean;
  references?: number;
  alternatives?: { source: string; id: string }[];
};
type PreviewSkillCatalog = {
  revision?: string;
  complete?: boolean;
  items?: PreviewSkillItem[];
  diagnostics?: { code: string; message: string }[];
};
type PreviewMcpTool = {
  rawName?: string;
  publicName?: string;
  available?: boolean;
  loading?: string;
  grant?: string;
  selected?: boolean;
};
type PreviewMcpCatalog = {
  serverId: string;
  connectionId?: string;
  enabled?: boolean;
  tools?: PreviewMcpTool[];
  diagnostics?: string[];
}[];

const grantText: Record<string, string> = { deny: '禁止', ask: '每次询问', allow: '允许' };
const loadingText: Record<string, string> = { 'on-demand': '按需加载', direct: '首轮直接加载' };

export default function PromptPreview({
  projectId,
  value,
}: {
  projectId: string;
  value: PromptPreviewRequest;
}) {
  return (
    <PreviewForDraft key={JSON.stringify([projectId, value])} projectId={projectId} value={value} />
  );
}

function PreviewForDraft({ projectId, value }: { projectId: string; value: PromptPreviewRequest }) {
  const [attempt, submit] = useState(0);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [result, setResult] = useState<{
    preview?: Preview;
    error?: string;
  }>();
  const manual = (value.definition.skills ?? []).filter((skill) => skill.mode === 'manual');
  const selections = manual
    .filter((skill) => picked[skill.source + '|' + skill.id])
    .map(({ source, id }) => ({ source, id }));
  const payload: PromptPreviewRequest = selections.length
    ? { ...value, skillSelections: selections }
    : value;
  const key = JSON.stringify(payload);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const preview = await request<Preview>(
          'projects/' + encodeURIComponent(projectId) + '/prompt-preview',
          JSON.parse(key),
          'POST',
          controller.signal,
        );
        if (!controller.signal.aborted) setResult({ preview });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ error: (error as Error).message });
      }
    };
    void load();
    return () => controller.abort();
  }, [projectId, attempt, key]);
  const pending = !!attempt && !result;
  const preview = result?.preview;
  const initialTools = preview?.initialTools ?? [];
  const fixedSkills = preview?.fixedSkills ?? [];
  const skillCatalog = preview?.skillCatalog as PreviewSkillCatalog | undefined;
  const mcpCatalog = preview?.mcpCatalog as PreviewMcpCatalog | undefined;
  const warnings = preview?.warnings ?? [];
  const toggle = (key: string, checked: boolean) => {
    setPicked((current) => ({ ...current, [key]: checked }));
    if (result) setResult(undefined);
  };
  return (
    <details className="stack">
      <summary>完整提示词预览</summary>
      {manual.length > 0 && (
        <fieldset aria-label="预览时选择手动技能">
          <legend>预览首轮时选择手动技能（仅用于本次预览，不会修改角色或启动 MCP）</legend>
          {manual.map((skill) => {
            const skillKey = skill.source + '|' + skill.id;
            return (
              <label className="run-field run-choice" key={skillKey}>
                <input
                  type="checkbox"
                  checked={picked[skillKey] === true}
                  onChange={(event) => toggle(skillKey, event.target.checked)}
                />
                <span>
                  {skill.source}/{skill.id}
                  {skill.required ? ' · 必需' : ''}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      <button
        type="button"
        disabled={!value.definition.systemPrompt.trim() || pending}
        onClick={() => {
          setResult(undefined);
          submit(result?.preview ? 0 : attempt + 1);
        }}
      >
        {pending ? '正在生成' : result?.preview ? '清除预览' : result?.error ? '重试' : '生成预览'}
      </button>
      {result?.error && <p role="alert">预览失败。{result.error}</p>}
      {preview && (
        <>
          {preview.sections.map(({ id, source, text }) => (
            <details key={id} open={source === 'role'}>
              <summary>
                {sources[source]}
                {source === 'capability' ? ' · ' + id : ''}
              </summary>
              <pre className="library-tool-text">{text}</pre>
            </details>
          ))}
          {preview.environment.length > 0 && (
            <details>
              <summary>环境信息</summary>
              <pre className="library-tool-text">{preview.environment.join('\n')}</pre>
            </details>
          )}
          {preview.tools.length > 0 && (
            <p>可见工具 {preview.tools.map(({ name }) => name).join('、')}</p>
          )}
          {(preview.catalogRevision !== undefined || preview.estimatedInput !== undefined) && (
            <p className="lib-hint">
              目录修订 {preview.catalogRevision || '未提供'} · 首轮输入估算 {preview.estimatedInput ?? '未知'} Token
            </p>
          )}
          <section aria-label="首轮工具">
            <p>首轮工具（{initialTools.length}）：{initialTools.length ? initialTools.join('、') : '无'}</p>
            <p className="lib-hint">首轮工具是实际第一次模型请求可见的定义；按需加载的 MCP 工具与技能正文会在后续轮次出现。</p>
          </section>
          <section aria-label="启动正文">
            <h4>启动正文（固定加载 {fixedSkills.length}）</h4>
            {fixedSkills.length ? (
              fixedSkills.map((skill, index) => (
                <details key={skill.source + '/' + skill.id} open={index === 0}>
                  <summary>
                    {skill.source}/{skill.id} · 摘要 {skill.digest.slice(0, 19)}…
                  </summary>
                  <pre className="library-tool-text">{skill.content}</pre>
                </details>
              ))
            ) : (
              <p className="lib-hint">
                没有固定加载的技能正文；固定加载或已选手动技能会在这里出现，其余技能由模型按需加载。
              </p>
            )}
          </section>
          <section aria-label="技能目录">
            <h4>技能目录（{skillCatalog?.items?.length ?? 0} 项）</h4>
            {skillCatalog?.complete === false && (
              <p className="proj-alert">部分技能来源不可读；目录不完整，缺失项可能无法加载。</p>
            )}
            {(skillCatalog?.items ?? []).map((item) => (
              <p key={(item.source ?? '') + '/' + (item.id ?? '')} className="lib-hint">
                {item.id}（{item.source}）· {item.enabled === false ? '已禁用' : '启用'} · 模型调用{' '}
                {item.modelInvocable === false ? '禁止' : '允许'} · 用户调用{' '}
                {item.userInvocable === false ? '禁止' : '允许'}
                {(item.alternatives?.length ?? 0) > 0
                  ? ' · 同名来源 ' + item.alternatives!.map((alt) => alt.source + '/' + alt.id).join('、')
                  : ''}
              </p>
            ))}
            {(skillCatalog?.diagnostics ?? []).map((item, index) => (
              <p key={item.code + index} className="proj-alert">
                目录诊断 {item.code}: {item.message}
              </p>
            ))}
            {!skillCatalog?.items?.length && <p className="lib-hint">没有可用的技能条目。</p>}
            {skillCatalog && (
              <details>
                <summary>技能目录原始数据</summary>
                <pre className="library-tool-text">{JSON.stringify(skillCatalog, null, 2)}</pre>
              </details>
            )}
          </section>
          <section aria-label="MCP 能力">
            <h4>MCP 能力（{mcpCatalog?.length ?? 0} 个服务）</h4>
            {(mcpCatalog ?? []).map((entry) => (
              <div key={entry.serverId}>
                <p className="lib-hint">
                  {entry.serverId}
                  {entry.connectionId ? '（连接 ' + entry.connectionId + '）' : ''} ·{' '}
                  {entry.enabled ? '服务已启用' : '服务已停用'}
                </p>
                {(entry.tools ?? []).map((tool) => (
                  <p
                    key={(tool.rawName ?? '') + (tool.publicName ?? '')}
                    className="lib-hint"
                  >
                    工具 {tool.publicName || tool.rawName}（原名 {tool.rawName}）·{' '}
                    {loadingText[tool.loading ?? ''] ?? tool.loading ?? '加载方式未知'} · 授权：
                    {grantText[tool.grant ?? ''] ?? tool.grant ?? '未知'} ·{' '}
                    {tool.available ? '配置可用' : '配置不可用'}
                  </p>
                ))}
                {!(entry.tools ?? []).length && <p className="lib-hint">没有可用的绑定工具。</p>}
                {(entry.diagnostics ?? []).map((diagnostic, index) => (
                  <p key={index} className="proj-alert">
                    MCP 诊断: {diagnostic}
                  </p>
                ))}
              </div>
            ))}
            {!mcpCatalog?.length && (
              <p className="lib-hint">当前角色没有绑定 MCP 服务；预览不会启动外部服务。</p>
            )}
            {mcpCatalog && (
              <details>
                <summary>MCP 能力原始数据</summary>
                <pre className="library-tool-text">{JSON.stringify(mcpCatalog, null, 2)}</pre>
              </details>
            )}
          </section>
          <section aria-label="缺失与阻塞原因">
            <h4>缺失与阻塞原因（{warnings.length}）</h4>
            {warnings.length ? (
              warnings.map((warning, index) => (
                <p key={warning + index} className="proj-hint">
                  {warning}
                </p>
              ))
            ) : (
              <p className="lib-hint">没有缺失或阻塞原因。</p>
            )}
          </section>
        </>
      )}
    </details>
  );
}
