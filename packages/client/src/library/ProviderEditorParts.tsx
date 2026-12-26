import { useId } from 'react';
import { ChevronDownIcon, ChevronUpIcon, Trash2Icon } from 'lucide-react';
import type { ModelResource, Provider, Resource } from '@weave/contracts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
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

export const EFFORTS = {
  default: '跟随供应商',
  none: '关闭',
  enabled: '开启（默认强度）',
  low: '低',
  high: '高',
  max: '最大',
} as const;
export type ModelEffort = keyof typeof EFFORTS;

export const LIMITS = {
  window: '上下文窗口',
  maxOutput: '最大输出 token 数',
  maxInput: '最大输入（可选）',
  outputCapability: '供应商输出上限（可选）',
} as const;

export type ProviderModelDraft = {
  row?: Resource<ModelResource>;
  uid: string;
  id: string;
  name: string;
  expanded: boolean;
  window: string;
  maxOutput: string;
  maxInput: string;
  outputCapability: string;
  effort: ModelEffort;
  tools: boolean;
  jsonObject: boolean;
  images: boolean;
};

const PROTOCOLS = [
  { value: 'chat', label: 'OpenAI Chat Completions' },
  { value: 'responses', label: 'OpenAI Responses' },
];
const EFFORT_ITEMS = Object.entries(EFFORTS).map(([value, label]) => ({ value, label }));

/** 提供商连接字段：地址、协议、密钥只写不回读，清除密钥需要显式勾选。 */
export function ProviderConnectionFields({
  rowId,
  id,
  name,
  protocol,
  base,
  keyValue,
  clear,
  hasKey,
  same,
  busy,
  loading,
  focusKey,
  onIdChange,
  onNameChange,
  onProtocolChange,
  onBaseChange,
  onKeyChange,
  onClearChange,
}: {
  rowId?: string;
  id: string;
  name: string;
  protocol: Provider['protocol'];
  base: string;
  keyValue: string;
  clear: boolean;
  hasKey: boolean;
  same: boolean;
  busy: boolean;
  loading: boolean;
  focusKey?: boolean;
  onIdChange: (value: string) => void;
  onNameChange: (value: string) => void;
  onProtocolChange: (value: Provider['protocol']) => void;
  onBaseChange: (value: string) => void;
  onKeyChange: (value: string) => void;
  onClearChange: (checked: boolean) => void;
}) {
  return (
    <>
      <FieldGroup className="model-pair model-connection grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="provider-id">Provider ID</FieldLabel>
          <Input
            id="provider-id"
            required
            disabled={!!rowId || busy}
            pattern="[a-z][a-z0-9_\-]{0,63}"
            placeholder="acme-gateway"
            value={id}
            onChange={(event) => onIdChange(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="provider-name">显示名称</FieldLabel>
          <Input
            id="provider-name"
            placeholder="提供商名称"
            value={name}
            disabled={busy}
            onChange={(event) => onNameChange(event.target.value)}
          />
        </Field>
        <FieldDescription className="col-span-full">
          Provider ID 需小写字母开头，可包含小写字母、数字、下划线和连字符。
        </FieldDescription>
        <Field>
          <FieldLabel htmlFor="provider-protocol">API 协议</FieldLabel>
          <Select
            items={PROTOCOLS}
            value={protocol}
            disabled={busy || loading}
            onValueChange={(value) => {
              if (value != null) onProtocolChange(value as Provider['protocol']);
            }}
          >
            <SelectTrigger id="provider-protocol" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {PROTOCOLS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor="provider-base">API 地址</FieldLabel>
          <Input
            id="provider-base"
            type="text"
            inputMode="url"
            required
            disabled={busy || loading}
            placeholder="https://gateway.example/v1"
            value={base}
            onChange={(event) => onBaseChange(event.target.value)}
          />
        </Field>
      </FieldGroup>
      <Field className="model-connection">
        <FieldLabel htmlFor="provider-key">API 密钥</FieldLabel>
        <Input
          id="provider-key"
          type="password"
          autoFocus={focusKey}
          autoComplete="new-password"
          disabled={busy || loading || clear}
          placeholder={hasKey ? '留空保留已保存的密钥' : '输入 API 密钥'}
          value={keyValue}
          onChange={(event) => onKeyChange(event.target.value)}
        />
      </Field>
      {hasKey && (
        <FieldSet className="model-flags model-connection">
          <FieldLegend variant="label" className="sr-only">
            密钥选项
          </FieldLegend>
          <FieldGroup className="gap-2">
            <Field orientation="horizontal">
              <Checkbox
                id="provider-clear-key"
                disabled={busy || loading}
                checked={clear}
                onCheckedChange={(checked) => onClearChange(checked === true)}
              />
              <FieldLabel htmlFor="provider-clear-key" className="font-normal">
                清除已保存的密钥
              </FieldLabel>
            </Field>
          </FieldGroup>
        </FieldSet>
      )}
      {!same && rowId && (
        <p className="text-xs text-muted-foreground">
          更改地址或协议后，原连接的密钥不会自动转用。
        </p>
      )}
    </>
  );
}

/** 一个模型条目：折叠时只显示 ID / 显示名称，展开后编辑 token 上限、输入类型与能力。 */
export function ProviderModelEntry({
  model,
  index,
  busy,
  onPatch,
  onRemove,
}: {
  model: ProviderModelDraft;
  index: number;
  busy: boolean;
  onPatch: (changes: Partial<ProviderModelDraft>) => void;
  onRemove: () => void;
}) {
  const baseId = useId();
  const inputId = (part: string) => baseId + '-' + part;
  return (
    <Card size="sm" className="model-entry">
      <CardHeader className="model-entry-head flex flex-row flex-wrap items-end gap-2">
        <Field className="min-w-32 flex-1">
          <FieldLabel htmlFor={inputId('id')} className="sr-only">
            模型 ID
          </FieldLabel>
          <Input
            id={inputId('id')}
            disabled={busy}
            placeholder="模型 ID"
            required
            value={model.id}
            onChange={(event) => onPatch({ id: event.target.value })}
          />
        </Field>
        <Field className="min-w-32 flex-1">
          <FieldLabel htmlFor={inputId('name')} className="sr-only">
            模型显示名称
          </FieldLabel>
          <Input
            id={inputId('name')}
            disabled={busy}
            placeholder="显示名称"
            value={model.name}
            onChange={(event) => onPatch({ name: event.target.value })}
          />
        </Field>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={'模型参数 ' + (index + 1)}
          aria-expanded={model.expanded}
          onClick={() => onPatch({ expanded: !model.expanded })}
        >
          {model.expanded ? (
            <ChevronUpIcon aria-hidden="true" />
          ) : (
            <ChevronDownIcon aria-hidden="true" />
          )}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={'移除模型 ' + (index + 1)}
          disabled={busy}
          onClick={onRemove}
        >
          <Trash2Icon aria-hidden="true" />
        </Button>
      </CardHeader>
      {model.expanded && (
        <CardContent className="flex flex-col gap-3">
          <FieldGroup className="model-pair grid grid-cols-1 gap-3 sm:grid-cols-2">
            {(Object.keys(LIMITS) as (keyof typeof LIMITS)[]).map((key) => (
              <Field key={key}>
                <FieldLabel htmlFor={inputId(key)}>{LIMITS[key]}</FieldLabel>
                <Input
                  id={inputId(key)}
                  disabled={busy}
                  value={model[key]}
                  onChange={(event) => onPatch({ [key]: event.target.value } as Partial<ProviderModelDraft>)}
                />
              </Field>
            ))}
          </FieldGroup>
          <FieldSet className="model-flags">
            <FieldLegend variant="label">输入类型</FieldLegend>
            <FieldGroup className="gap-2">
              <Field orientation="horizontal">
                <Checkbox id={inputId('text')} checked disabled />
                <FieldLabel htmlFor={inputId('text')} className="font-normal">
                  文本
                </FieldLabel>
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  id={inputId('images')}
                  disabled={busy}
                  checked={model.images}
                  onCheckedChange={(checked) => onPatch({ images: checked === true })}
                />
                <FieldLabel htmlFor={inputId('images')} className="font-normal">
                  图片
                </FieldLabel>
              </Field>
            </FieldGroup>
          </FieldSet>
          {model.images && (
            <p className="text-xs text-muted-foreground">
              记录模型支持图片。当前工作流仅发送文本。
            </p>
          )}
          <Field>
            <FieldLabel htmlFor={inputId('effort')}>默认思考强度</FieldLabel>
            <Select
              items={EFFORT_ITEMS}
              disabled={busy}
              value={model.effort}
              onValueChange={(value) => {
                if (value != null) onPatch({ effort: String(value) as ModelEffort });
              }}
            >
              <SelectTrigger id={inputId('effort')} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {EFFORT_ITEMS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <FieldSet aria-label="工具与结构化输出">
            <FieldLegend variant="label" className="sr-only">
              工具与结构化输出
            </FieldLegend>
            <FieldGroup className="gap-2">
              <Field orientation="horizontal">
                <Checkbox
                  id={inputId('tools')}
                  disabled={busy}
                  checked={model.tools}
                  onCheckedChange={(checked) => onPatch({ tools: checked === true })}
                />
                <FieldLabel htmlFor={inputId('tools')} className="font-normal">
                  原生工具
                </FieldLabel>
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  id={inputId('json-object')}
                  disabled={busy}
                  checked={model.jsonObject}
                  onCheckedChange={(checked) => onPatch({ jsonObject: checked === true })}
                />
                <FieldLabel htmlFor={inputId('json-object')} className="font-normal">
                  JSON 对象
                </FieldLabel>
              </Field>
            </FieldGroup>
          </FieldSet>
        </CardContent>
      )}
    </Card>
  );
}
