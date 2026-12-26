import { useId } from 'react';
import type { ModelResource, Resource } from '@weave/contracts';
import { modelOptionLabel } from '../projects/logic';
import { AGENT_TOOL_GROUPS } from './agentLogic';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

/** 角色节点的基本信息：工程内 ID、名称、说明与未归组工具提示。 */
export function AgentRoleFields({
  mode,
  agentId,
  name,
  description,
  busy,
  problem,
  extraTools,
  optionalTools,
  onAgentIdChange,
  onNameChange,
  onDescriptionChange,
}: {
  mode: 'new' | 'edit' | 'copy';
  agentId: string;
  name: string;
  description: string;
  busy: boolean;
  problem: string;
  extraTools: string[];
  optionalTools: string[];
  onAgentIdChange: (value: string) => void;
  onNameChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
}) {
  const nameInvalid = problem.includes('名称');
  return (
    <FieldGroup className="gap-3">
      {mode !== 'edit' && (
        <Field>
          <FieldLabel htmlFor="agent-editor-id">工程内 ID</FieldLabel>
          <Input
            id="agent-editor-id"
            value={agentId}
            disabled={busy}
            autoComplete="off"
            placeholder="留空自动生成；也可填写语义化 ID"
            onChange={(event) => onAgentIdChange(event.target.value)}
          />
        </Field>
      )}
      <Field data-invalid={nameInvalid || undefined}>
        <FieldLabel htmlFor="agent-editor-name">
          名称
          <Badge
            variant="secondary"
            className="h-4 px-1.5 text-[10px] font-medium"
          >
            必填
          </Badge>
        </FieldLabel>
        <Input
          id="agent-editor-name"
          value={name}
          disabled={busy}
          autoComplete="off"
          aria-invalid={nameInvalid || undefined}
          onChange={(event) => onNameChange(event.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="agent-editor-description">说明</FieldLabel>
        <Input
          id="agent-editor-description"
          value={description}
          disabled={busy}
          autoComplete="off"
          placeholder="角色职责（可选）"
          onChange={(event) => onDescriptionChange(event.target.value)}
        />
      </Field>
      {(extraTools.length > 0 || optionalTools.length > 0) && (
        <FieldDescription>
          其他工具（在预览页编辑 JSON） · {[...extraTools, ...optionalTools].join('、')}
        </FieldDescription>
      )}
    </FieldGroup>
  );
}

/** 模型节点的「模型」字段：默认模型、目录模型与已缺失的当前模型。 */
export function AgentModelField({
  value,
  models,
  defaultModel,
  modelMissing,
  busy,
  onChange,
}: {
  value: string;
  models: Resource<ModelResource>[];
  defaultModel?: Resource<ModelResource>;
  modelMissing: boolean;
  busy: boolean;
  onChange: (value: string) => void;
}) {
  const items = [
    {
      value: '',
      label:
        '使用工程默认模型' + (defaultModel ? '（' + modelOptionLabel(defaultModel) + '）' : ''),
    },
    ...models.map((model) => ({ value: model.id, label: modelOptionLabel(model) })),
    ...(modelMissing ? [{ value, label: value + '（当前模型不可用）' }] : []),
  ];
  return (
    <Field>
      <FieldLabel htmlFor="agent-editor-model">模型</FieldLabel>
      <Select
        items={items}
        value={value}
        disabled={busy}
        onValueChange={(next) => onChange(next ?? '')}
      >
        <SelectTrigger id="agent-editor-model" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <FieldDescription>模型能请求的工具仍受当前工程授权约束。</FieldDescription>
    </Field>
  );
}

/** 系统提示词字段。 */
export function AgentPromptField({
  value,
  busy,
  invalid,
  onChange,
}: {
  value: string;
  busy: boolean;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field data-invalid={invalid || undefined} className="agent-form-wide col-span-full">
      <FieldLabel htmlFor="agent-editor-prompt">
        系统提示词
        <Badge
          variant="secondary"
          className="h-4 px-1.5 text-[10px] font-medium"
        >
          必填
        </Badge>
      </FieldLabel>
      <Textarea
        id="agent-editor-prompt"
        rows={8}
        value={value}
        disabled={busy}
        placeholder="描述角色职责、工作方式、输出要求与约束。"
        aria-invalid={invalid || undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      <FieldDescription>
        提示词是角色核心；模型请求、工具调用与结束判断沿用现有 Agent 核心。
      </FieldDescription>
    </Field>
  );
}

/** 工具节点的工具列表：组内每个工具一个复选项，保留「已接单工具不可取消」的既有约束。 */
export function AgentToolFields({
  groupId,
  summary,
  tools,
  busy,
  onToggle,
}: {
  groupId: string;
  summary: string;
  tools: string[];
  busy: boolean;
  onToggle: (tool: string, checked: boolean) => void;
}) {
  const baseId = useId();
  const group = AGENT_TOOL_GROUPS.find((entry) => entry.id === groupId);
  return (
    <>
      <p className="text-xs text-muted-foreground">
        工具调用受工程授权约束。Agent 管理随群聊或执行模块生效。
      </p>
      {groupId === 'manage' ? (
        <p>允许作为编排器创建团队并分派任务。</p>
      ) : (
        <FieldSet>
          <FieldLegend variant="label" className="sr-only">
            {group?.label ?? groupId} 工具
          </FieldLegend>
          <FieldGroup className="gap-2">
            {(group?.tools ?? []).map((tool) => {
              const id = baseId + '-' + tool;
              const checked = tools.includes(tool);
              return (
                <Field key={tool} orientation="horizontal">
                  <Checkbox
                    id={id}
                    checked={checked}
                    disabled={checked && summary === tool}
                    onCheckedChange={(next) => onToggle(tool, next === true)}
                  />
                  <FieldLabel htmlFor={id} className="font-normal">
                    {tool}
                  </FieldLabel>
                </Field>
              );
            })}
          </FieldGroup>
        </FieldSet>
      )}
      <p className="text-xs text-muted-foreground">要停用整组能力，请断开连接或移除节点。</p>
    </>
  );
}
