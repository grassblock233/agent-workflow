import { useId } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import type { AgentDefinition } from '../api/library';
import { skillKey } from './agentAssembly';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

export type SkillCatalogItem = {
  source: string;
  id: string;
  description: string;
  modelInvocable: boolean;
  userInvocable: boolean;
};

export type McpBindingInfo = {
  serverId: string;
  connectionId: string;
  tools: string[];
  configured: boolean;
  enabled: boolean;
  targetOk: boolean;
  grants: Record<string, string>;
};

export type CapabilityPatch = {
  skills?: AgentDefinition['skills'];
  mcp?: AgentDefinition['mcp'];
};

type SkillBinding = NonNullable<AgentDefinition['skills']>[number];
type McpBinding = NonNullable<AgentDefinition['mcp']>[number];

type CapabilityFieldsProps = {
  onRenamePart: (id: string) => void;
  onEditCapabilities: (patch: CapabilityPatch) => void;
};

/** 单个技能绑定：来源与名称、调用方式（按元数据禁用不允许的模式）与必需开关。 */
function SkillBindingFields({
  skill,
  index,
  skills,
  skillItems,
  onRenamePart,
  onEditCapabilities,
}: CapabilityFieldsProps & {
  skill: SkillBinding;
  index: number;
  skills: SkillBinding[];
  skillItems: SkillCatalogItem[];
}) {
  const baseId = useId();
  const item = skillItems.find(
    (entry) => entry.source === skill.source && entry.id === skill.id,
  );
  const sourceItems = [
    ...(!item
      ? [{
          value: skill.source + '|' + skill.id,
          label: skill.source + '/' + skill.id + '（缺失）',
          disabled: false,
        }]
      : []),
    ...skillItems.map((entry) => ({
      value: entry.source + '|' + entry.id,
      label: entry.source + '/' + entry.id + ' · ' + entry.description,
      disabled:
        skills.some(
          (other, otherIndex) =>
            otherIndex !== index && skillKey(other) === skillKey(entry),
        ) === true,
    })),
  ];
  const modeItems: { value: string; label: string; disabled: boolean }[] = [
    {
      value: 'auto',
      label: '自动调用（模型按需加载）',
      disabled: item?.modelInvocable === false,
    },
    { value: 'always', label: '固定加载', disabled: item?.modelInvocable === false },
    {
      value: 'manual',
      label: '仅用户显式选择',
      disabled: item?.userInvocable === false,
    },
  ];
  const sourceId = baseId + '-source';
  const modeId = baseId + '-mode';
  const requiredId = baseId + '-required';
  const reasons: string[] = [];
  if (item) {
    if (!item.modelInvocable) reasons.push('禁止模型调用');
    if (!item.userInvocable) reasons.push('禁止用户调用');
  }
  const metadataHint = !item
    ? '技能当前不可用，保存后运行前需要修复。'
    : reasons.length
      ? '元数据限制：' + reasons.join('、')
      : '';
  return (
    <div className="agent-row flex min-w-0 flex-col gap-2.5 rounded-[10px] border border-border bg-card p-2.5">
      <div className="agent-row-head flex flex-wrap items-center justify-between gap-2">
        <strong>技能 {index + 1}</strong>
      </div>
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor={sourceId}>来源与名称</FieldLabel>
          <Select
            items={sourceItems.map(({ label, value }) => ({ label, value }))}
            value={skill.source + '|' + skill.id}
            onValueChange={(value) => {
              if (value == null) return;
              const [source = '', id = ''] = String(value).split('|');
              const next = [...skills];
              const current = next[index];
              if (!current) return;
              const nextItem = skillItems.find(
                (entry) => entry.source === source && entry.id === id,
              );
              let mode = current.mode;
              // 元数据禁止的模式不能继续保留：切换技能后自动落到仍允许的调用方式。
              if (nextItem && mode !== 'manual' && !nextItem.modelInvocable) mode = 'manual';
              if (
                nextItem &&
                mode === 'manual' &&
                !nextItem.userInvocable &&
                nextItem.modelInvocable
              )
                mode = 'auto';
              onRenamePart(skillKey({ source, id }));
              next[index] = { ...current, source, id, mode };
              onEditCapabilities({ skills: next });
            }}
          >
            <SelectTrigger id={sourceId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {sourceItems.map((entry) => (
                  <SelectItem key={entry.value} value={entry.value} disabled={entry.disabled}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor={modeId}>调用方式</FieldLabel>
          <Select
            items={modeItems.map(({ label, value }) => ({ label, value }))}
            value={skill.mode}
            onValueChange={(value) => {
              if (value == null) return;
              const next = [...skills];
              const current = next[index];
              if (!current) return;
              next[index] = { ...current, mode: String(value) as SkillBinding['mode'] };
              onEditCapabilities({ skills: next });
            }}
          >
            <SelectTrigger id={modeId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {modeItems.map((entry) => (
                  <SelectItem key={entry.value} value={entry.value} disabled={entry.disabled}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      </FieldGroup>
      {metadataHint && (
        <p className="text-xs text-muted-foreground">{metadataHint}</p>
      )}
      <Field orientation="horizontal">
        <Checkbox
          id={requiredId}
          checked={skill.required === true}
          onCheckedChange={(checked) => {
            const next = [...skills];
            const current = next[index];
            if (!current) return;
            next[index] = { ...current, required: checked === true };
            onEditCapabilities({ skills: next });
          }}
        />
        <FieldLabel htmlFor={requiredId} className="font-normal">
          必需（不可用时阻止启动）
        </FieldLabel>
      </Field>
    </div>
  );
}

/** 单个 MCP 绑定：工程服务别名、工具清单与授权状态、加载方式与必需开关。 */
function McpBindingFields({
  binding,
  index,
  bindings,
  mcpBindings,
  onRenamePart,
  onEditCapabilities,
}: CapabilityFieldsProps & {
  binding: McpBinding;
  index: number;
  bindings: McpBinding[];
  mcpBindings: McpBindingInfo[];
}) {
  const baseId = useId();
  const info = mcpBindings.find((entry) => entry.serverId === binding.serverId);
  const selectedTools = Array.isArray(binding.tools) ? binding.tools : [];
  const catalogTools = info?.tools ?? [];
  const missingTools = selectedTools.filter((tool) => !catalogTools.includes(tool));
  const toolRows = catalogTools.map((tool) => {
    const reasons: string[] = [];
    if (!info) reasons.push('服务未在当前工程绑定');
    else {
      if (!info.configured) reasons.push('本机缺少服务配置');
      if (info.configured && !info.enabled) reasons.push('服务已停用');
      if (info.configured && !info.targetOk) reasons.push('工程绑定目标与本机配置不一致');
      if ((info.grants[tool] ?? 'deny') === 'deny') reasons.push('未授权');
    }
    return { tool, reasons };
  });
  const forbidden = [
    ...toolRows
      .filter((row) => row.reasons.length > 0)
      .map((row) => row.tool + '（' + row.reasons.join('、') + '）'),
    ...missingTools.map((tool) => tool + '（不在最新目录）'),
  ];
  const loadingLabel =
    binding.loading === 'direct'
      ? '首轮直接加载'
      : binding.loading === 'on-demand'
        ? '按需加载'
        : '继承服务配置';
  const serverOptions = [
    ...(!info
      ? [{ value: binding.serverId, label: binding.serverId + '（未绑定）', disabled: false }]
      : []),
    ...mcpBindings.map((entry) => ({
      value: entry.serverId,
      label: entry.serverId,
      disabled:
        bindings.some(
          (other, otherIndex) =>
            otherIndex !== index && other.serverId === entry.serverId,
        ) === true,
    })),
  ];
  const loadingItems = [
    { value: '', label: '继承服务配置' },
    { value: 'direct', label: '首轮直接加载' },
    { value: 'on-demand', label: '按需加载' },
  ];
  const serverId = baseId + '-server';
  const loadingId = baseId + '-loading';
  const requiredId = baseId + '-required';
  return (
    <div className="agent-row flex min-w-0 flex-col gap-2.5 rounded-[10px] border border-border bg-card p-2.5">
      <div className="agent-row-head flex flex-wrap items-center justify-between gap-2">
        <strong>MCP 绑定 {index + 1}</strong>
      </div>
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor={serverId}>工程服务别名</FieldLabel>
          <Select
            items={serverOptions.map(({ label, value }) => ({ label, value }))}
            value={binding.serverId}
            onValueChange={(value) => {
              if (value == null) return;
              const next = [...bindings];
              const current = next[index];
              if (!current) return;
              onRenamePart('mcp:' + String(value));
              next[index] = { ...current, serverId: String(value) };
              onEditCapabilities({ mcp: next });
            }}
          >
            <SelectTrigger id={serverId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {serverOptions.map((entry) => (
                  <SelectItem key={entry.value} value={entry.value} disabled={entry.disabled}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      </FieldGroup>
      <p className="lib-hint text-xs text-muted-foreground">
        已选 {selectedTools.length} 项 / 目录 {catalogTools.length} 项 · 加载方式{' '}
        {loadingLabel} · {binding.required === true ? '必需' : '可选'} ·{' '}
        {!info
          ? '服务未绑定当前工程'
          : !info.configured
            ? '本机缺少服务配置'
            : info.enabled
              ? '服务已启用'
              : '服务已停用'}
      </p>
      {forbidden.length > 0 && (
        <Alert variant="warning" className="w-fit max-w-full">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription>
            禁止项：{forbidden.join('；')}。仍可保存为草稿；运行前预览会提示缺失或未授权。
          </AlertDescription>
        </Alert>
      )}
      <FieldSet>
        <FieldLegend variant="label" className="sr-only">
          {binding.serverId} 工具
        </FieldLegend>
        <FieldGroup className="gap-2">
          {catalogTools.map((tool) => {
            const grant = info?.grants[tool] ?? 'deny';
            const status = !info
              ? '服务未绑定'
              : !info.configured
                ? '缺少配置'
                : !info.enabled
                  ? '服务已停用'
                  : !info.targetOk
                    ? '目标不一致'
                    : grant === 'deny'
                      ? '未授权'
                      : '已授权：' + (grant === 'ask' ? '每次询问' : '允许');
            const id = baseId + '-tool-' + tool;
            return (
              <Field key={tool} orientation="horizontal">
                <Checkbox
                  id={id}
                  checked={selectedTools.includes(tool)}
                  onCheckedChange={(checked) => {
                    const next = [...bindings];
                    const current = next[index];
                    if (!current) return;
                    const tools = new Set<string>(current.tools ?? []);
                    if (checked === true) tools.add(tool);
                    else tools.delete(tool);
                    next[index] = { ...current, tools: [...tools] };
                    onEditCapabilities({ mcp: next });
                  }}
                />
                <FieldLabel htmlFor={id} className="font-normal">
                  {tool} <small className="text-xs text-muted-foreground">{status}</small>
                </FieldLabel>
              </Field>
            );
          })}
        </FieldGroup>
      </FieldSet>
      {!catalogTools.length && (
        <p className="text-xs text-muted-foreground">
          该服务没有缓存的工具目录；请先在“MCP
          服务”中启用并刷新目录，或保存为草稿后修复。
        </p>
      )}
      {missingTools.length > 0 && (
        <p className="text-xs text-muted-foreground">
          已选但不在最新目录：{missingTools.join('、')}
        </p>
      )}
      <Field>
        <FieldLabel htmlFor={loadingId}>加载方式</FieldLabel>
        <Select
          items={loadingItems}
          value={binding.loading ?? ''}
          onValueChange={(value) => {
            const next = [...bindings];
            const current = next[index];
            if (!current) return;
            const loading = String(value ?? '');
            next[index] = {
              ...current,
              ...(loading
                ? { loading: loading as McpBinding['loading'] }
                : { loading: undefined }),
            };
            onEditCapabilities({ mcp: next });
          }}
        >
          <SelectTrigger id={loadingId} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {loadingItems.map((entry) => (
                <SelectItem key={entry.value} value={entry.value}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>
      <Field orientation="horizontal">
        <Checkbox
          id={requiredId}
          checked={binding.required === true}
          onCheckedChange={(checked) => {
            const next = [...bindings];
            const current = next[index];
            if (!current) return;
            next[index] = { ...current, required: checked === true };
            onEditCapabilities({ mcp: next });
          }}
        />
        <FieldLabel htmlFor={requiredId} className="font-normal">
          必需（工具不可用或未授权时阻止启动）
        </FieldLabel>
      </Field>
    </div>
  );
}

/**
 * 扩展能力节点（技能 / MCP）的字段分组。绑定与草稿由 AgentEditor 持有，
 * 这里只把当前绑定渲染成受控字段，并通过回调把新绑定交回编辑器。
 */
export function AgentCapabilities({
  propertyKey,
  propertyBase,
  skillItems,
  mcpBindings,
  onRenamePart,
  onEditCapabilities,
}: {
  propertyKey: string;
  propertyBase: AgentDefinition;
  skillItems: SkillCatalogItem[];
  mcpBindings: McpBindingInfo[];
  onRenamePart: (id: string) => void;
  onEditCapabilities: (patch: CapabilityPatch) => void;
}) {
  const skills = propertyBase.skills ?? [];
  const mcp = propertyBase.mcp ?? [];
  return (
    <section
      className="agent-form-section flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-muted/40 p-3 max-[520px]:p-2.5"
      aria-labelledby="agent-editor-capabilities"
    >
      <h3 id="agent-editor-capabilities" className="text-sm font-semibold">
        能力配置
      </h3>
      <p className="text-xs text-muted-foreground">
        角色只保存显式选择的技能与 MCP
        工具；工程授权与本机连接分别管理。未授权的绑定可保存为草稿，运行前预览会给出提示。
      </p>
      {skills.map((skill, index) =>
        skillKey(skill) === propertyKey ? (
          <SkillBindingFields
            key={'skill-' + index}
            skill={skill}
            index={index}
            skills={skills}
            skillItems={skillItems}
            onRenamePart={onRenamePart}
            onEditCapabilities={onEditCapabilities}
          />
        ) : null,
      )}
      {mcp.map((binding, index) =>
        'mcp:' + binding.serverId === propertyKey ? (
          <McpBindingFields
            key={'mcp-' + index}
            binding={binding}
            index={index}
            bindings={mcp}
            mcpBindings={mcpBindings}
            onRenamePart={onRenamePart}
            onEditCapabilities={onEditCapabilities}
          />
        ) : null,
      )}
    </section>
  );
}
