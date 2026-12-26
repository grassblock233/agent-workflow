import { useId, useRef, useState } from 'react';
import { PlusIcon, XIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { useFieldDisabled } from './PropertiesFields';

type Option = { label: string; recommended?: boolean };
const limit = 6;

export function QuestionOptions({
  options,
  single,
  change,
}: {
  options: Option[];
  single: boolean;
  change: (options: Option[]) => void;
}) {
  const base = useId();
  const disabled = useFieldDisabled();
  const [adding, setAdding] = useState(false);
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const empty = options.findIndex((option) => !option.label.trim());
  const draft = !options.length || (adding && options.length < limit);
  const rows = draft ? [...options, { label: '' }] : options;

  function add() {
    if (empty >= 0) inputs.current[empty]?.focus();
    else if (draft) inputs.current[options.length]?.focus();
    else if (options.length < limit) setAdding(true);
  }

  return (
    // 动态选项列表刻意不用 `<fieldset>`：Chromium 在 flex fieldset 中增删带
    // `@container/field-group` 的 FieldGroup 兄弟节点时会把该容器高度算成 0，
    // 删除选项后所有行失去布局盒（getByRole 因 AX 排除超时）。改用普通 div 分组，
    // role=group + aria-label 保留原有「选项」分组语义。
    <div
      role="group"
      aria-label="选项"
      className="question-options flex min-w-0 flex-col gap-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">选项</span>
        <small className="text-xs text-muted-foreground">
          {options.length} / {limit}
        </small>
      </div>
      {/* 行/错误/添加按钮收在稳定的普通 flex 容器里；FieldGroup 的 `@container/field-group`
          在本列表没有 container query 消费者，显式还原 container-type，规避上述布局问题。 */}
      <div className="flex min-w-0 flex-col gap-2">
        <FieldGroup className="gap-2 [container-type:normal]!">
          {rows.map((option, index) => {
          const pending = index === options.length;
          const name = `选项 ${index + 1}`;
          const invalid = !pending && !option.label.trim();
          return (
            <Field
              key={index}
              orientation="horizontal"
              className="question-option grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2"
              data-invalid={invalid || undefined}
            >
              <Input
                ref={(element) => {
                  inputs.current[index] = element;
                }}
                autoFocus={pending && adding}
                aria-label={name}
                aria-invalid={invalid || undefined}
                disabled={disabled || undefined}
                placeholder={name}
                value={option.label}
                onChange={(event) => {
                  const next = [...options];
                  next[index] = { ...option, label: event.target.value };
                  if (pending) setAdding(false);
                  change(next);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (index + 1 < rows.length) inputs.current[index + 1]?.focus();
                  else add();
                }}
              />
              <Field orientation="horizontal" className="w-auto items-center gap-1.5">
                <Checkbox
                  id={`${base}-recommend-${index}`}
                  aria-label={`推荐${name}`}
                  disabled={pending || disabled}
                  checked={!!option.recommended}
                  onCheckedChange={(checked) => {
                    const next = !!checked;
                    change(
                      options.map((item, i) => {
                        if (i === index) return { ...item, recommended: next };
                        return single && next && item.recommended
                          ? { ...item, recommended: false }
                          : item;
                      }),
                    );
                  }}
                />
                <FieldLabel
                  htmlFor={`${base}-recommend-${index}`}
                  className="choice min-h-0 font-normal"
                >
                  推荐
                </FieldLabel>
              </Field>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`删除${name}`}
                title="删除选项"
                disabled={!options.length || disabled}
                onClick={() => {
                  if (pending) setAdding(false);
                  else change(options.filter((_, i) => i !== index));
                  inputs.current[Math.max(0, index - 1)]?.focus();
                }}
              >
                <XIcon />
              </Button>
            </Field>
          );
          })}
        </FieldGroup>
        {empty >= 0 && <FieldError>请填写选项 {empty + 1} 或删除该行</FieldError>}
        {options.length < limit && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            disabled={disabled}
            onClick={add}
          >
            <PlusIcon data-icon="inline-start" />
            添加选项
          </Button>
        )}
      </div>
    </div>
  );
}
