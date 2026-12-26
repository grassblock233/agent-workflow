import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import type { PromptPreview as Preview, PromptPreviewRequest } from '@weave/contracts';
import { request } from '../api/index';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';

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

/** 预览内的可折叠块：默认展开由调用方按来源决定，内容只在展开时挂载。 */
function Disclosure({
  title,
  defaultOpen,
  children,
}: {
  title: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} className="flex flex-col gap-1">
      <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-lg py-1 text-left text-sm font-medium hover:underline">
        <span>{title}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-1">{children}</CollapsibleContent>
    </Collapsible>
  );
}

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
    <Collapsible className="stack flex flex-col gap-2">
      <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 rounded-lg py-1 text-left text-sm font-medium hover:underline">
        <span>完整提示词预览</span>
        <ChevronDownIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2">
        {manual.length > 0 && (
          <FieldSet aria-label="预览时选择手动技能">
            <FieldLegend variant="label">
              预览首轮时选择手动技能（仅用于本次预览，不会修改角色或启动 MCP）
            </FieldLegend>
            <FieldGroup className="gap-2">
              {manual.map((skill) => {
                const skillKey = skill.source + '|' + skill.id;
                const id = 'preview-skill-' + encodeURIComponent(skillKey);
                return (
                  <Field key={skillKey} orientation="horizontal">
                    <Checkbox
                      id={id}
                      checked={picked[skillKey] === true}
                      onCheckedChange={(checked) => toggle(skillKey, checked === true)}
                    />
                    <FieldLabel htmlFor={id} className="font-normal">
                      {skill.source}/{skill.id}
                      {skill.required ? ' · 必需' : ''}
                    </FieldLabel>
                  </Field>
                );
              })}
            </FieldGroup>
          </FieldSet>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!value.definition.systemPrompt.trim() || pending}
            onClick={() => {
              setResult(undefined);
              submit(result?.preview ? 0 : attempt + 1);
            }}
          >
            {pending && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {pending
              ? '正在生成'
              : result?.preview
                ? '清除预览'
                : result?.error
                  ? '重试'
                  : '生成预览'}
          </Button>
        </div>
        {result?.error && (
          <Alert variant="destructive">
            <AlertDescription>预览失败。{result.error}</AlertDescription>
          </Alert>
        )}
        {preview && (
          <>
            {preview.sections.map(({ id, source, text }) => (
              <Disclosure
                key={id}
                defaultOpen={source === 'role'}
                title={
                  <>
                    {sources[source]}
                    {source === 'capability' ? ' · ' + id : ''}
                  </>
                }
              >
                <pre className="library-tool-text m-0 overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</pre>
              </Disclosure>
            ))}
            {preview.environment.length > 0 && (
              <Disclosure title="环境信息">
                <pre className="library-tool-text m-0 overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{preview.environment.join('\n')}</pre>
              </Disclosure>
            )}
            {preview.tools.length > 0 && (
              <p>可见工具 {preview.tools.map(({ name }) => name).join('、')}</p>
            )}
            {(preview.catalogRevision !== undefined || preview.estimatedInput !== undefined) && (
              <p className="lib-hint text-xs text-muted-foreground">
                目录修订 {preview.catalogRevision || '未提供'} · 首轮输入估算{' '}
                {preview.estimatedInput ?? '未知'} Token
              </p>
            )}
            <section aria-label="首轮工具" className="flex flex-col gap-1">
              <p>
                首轮工具（{initialTools.length}）：
                {initialTools.length ? initialTools.join('、') : '无'}
              </p>
              <p className="lib-hint text-xs text-muted-foreground">
                首轮工具是实际第一次模型请求可见的定义；按需加载的 MCP
                工具与技能正文会在后续轮次出现。
              </p>
            </section>
            <section aria-label="启动正文" className="flex flex-col gap-1">
              <h4 className="text-xs font-semibold text-muted-foreground">
                启动正文（固定加载 {fixedSkills.length}）
              </h4>
              {fixedSkills.length ? (
                fixedSkills.map((skill, index) => (
                  <Disclosure
                    key={skill.source + '/' + skill.id}
                    defaultOpen={index === 0}
                    title={
                      <>
                        {skill.source}/{skill.id} · 摘要 {skill.digest.slice(0, 19)}…
                      </>
                    }
                  >
                    <pre className="library-tool-text m-0 overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{skill.content}</pre>
                  </Disclosure>
                ))
              ) : (
                <p className="lib-hint text-xs text-muted-foreground">
                  没有固定加载的技能正文；固定加载或已选手动技能会在这里出现，其余技能由模型按需加载。
                </p>
              )}
            </section>
            <section aria-label="技能目录" className="flex flex-col gap-1">
              <h4 className="text-xs font-semibold text-muted-foreground">
                技能目录（{skillCatalog?.items?.length ?? 0} 项）
              </h4>
              {skillCatalog?.complete === false && (
                <Alert variant="warning">
                  <AlertDescription>
                    部分技能来源不可读；目录不完整，缺失项可能无法加载。
                  </AlertDescription>
                </Alert>
              )}
              {(skillCatalog?.items ?? []).map((item) => (
                <p
                  key={(item.source ?? '') + '/' + (item.id ?? '')}
                  className="lib-hint text-xs text-muted-foreground"
                >
                  {item.id}（{item.source}）· {item.enabled === false ? '已禁用' : '启用'} ·
                  模型调用 {item.modelInvocable === false ? '禁止' : '允许'} · 用户调用{' '}
                  {item.userInvocable === false ? '禁止' : '允许'}
                  {(item.alternatives?.length ?? 0) > 0
                    ? ' · 同名来源 ' +
                      item.alternatives!.map((alt) => alt.source + '/' + alt.id).join('、')
                    : ''}
                </p>
              ))}
              {(skillCatalog?.diagnostics ?? []).map((item, index) => (
                <Alert key={item.code + index} variant="destructive">
                  <AlertDescription>
                    目录诊断 {item.code}: {item.message}
                  </AlertDescription>
                </Alert>
              ))}
              {!skillCatalog?.items?.length && (
                <p className="lib-hint text-xs text-muted-foreground">没有可用的技能条目。</p>
              )}
              {skillCatalog && (
                <Disclosure title="技能目录原始数据">
                  <pre className="library-tool-text m-0 overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{JSON.stringify(skillCatalog, null, 2)}</pre>
                </Disclosure>
              )}
            </section>
            <section aria-label="MCP 能力" className="flex flex-col gap-1">
              <h4 className="text-xs font-semibold text-muted-foreground">
                MCP 能力（{mcpCatalog?.length ?? 0} 个服务）
              </h4>
              {(mcpCatalog ?? []).map((entry) => (
                <div key={entry.serverId} className="flex flex-col gap-1">
                  <p className="lib-hint text-xs text-muted-foreground">
                    {entry.serverId}
                    {entry.connectionId ? '（连接 ' + entry.connectionId + '）' : ''} ·{' '}
                    {entry.enabled ? '服务已启用' : '服务已停用'}
                  </p>
                  {(entry.tools ?? []).map((tool) => (
                    <p
                      key={(tool.rawName ?? '') + (tool.publicName ?? '')}
                      className="lib-hint text-xs text-muted-foreground"
                    >
                      工具 {tool.publicName || tool.rawName}（原名 {tool.rawName}）·{' '}
                      {loadingText[tool.loading ?? ''] ?? tool.loading ?? '加载方式未知'} ·
                      授权：{grantText[tool.grant ?? ''] ?? tool.grant ?? '未知'} ·{' '}
                      {tool.available ? '配置可用' : '配置不可用'}
                    </p>
                  ))}
                  {!(entry.tools ?? []).length && (
                    <p className="lib-hint text-xs text-muted-foreground">没有可用的绑定工具。</p>
                  )}
                  {(entry.diagnostics ?? []).map((diagnostic, index) => (
                    <Alert key={index} variant="destructive">
                      <AlertDescription>MCP 诊断: {diagnostic}</AlertDescription>
                    </Alert>
                  ))}
                </div>
              ))}
              {!mcpCatalog?.length && (
                <p className="lib-hint text-xs text-muted-foreground">
                  当前角色没有绑定 MCP 服务；预览不会启动外部服务。
                </p>
              )}
              {mcpCatalog && (
                <Disclosure title="MCP 能力原始数据">
                  <pre className="library-tool-text m-0 overflow-auto rounded-lg border border-border bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{JSON.stringify(mcpCatalog, null, 2)}</pre>
                </Disclosure>
              )}
            </section>
            <section aria-label="缺失与阻塞原因" className="flex flex-col gap-1">
              <h4 className="text-xs font-semibold text-muted-foreground">
                缺失与阻塞原因（{warnings.length}）
              </h4>
              {warnings.length ? (
                warnings.map((warning, index) => (
                  <p key={warning + index} className="text-xs text-muted-foreground">
                    {warning}
                  </p>
                ))
              ) : (
                <p className="lib-hint text-xs text-muted-foreground">没有缺失或阻塞原因。</p>
              )}
            </section>
          </>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
