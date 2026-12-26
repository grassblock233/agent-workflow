import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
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

export type FieldOption = { value: string; label: string };

/**
 * 只读属性面板把整组字段放在 disabled fieldset 内；Base UI 的 Checkbox/Select 不是原生表单
 * 控件，需要显式接收禁用状态，因此由 provider 把 `readOnly` 传给每个字段控件。
 */
const FieldDisabledContext = createContext(false);

export function FieldDisabledProvider({
  disabled,
  children,
}: {
  disabled?: boolean;
  children: ReactNode;
}) {
  return <FieldDisabledContext.Provider value={disabled === true}>{children}</FieldDisabledContext.Provider>;
}

export function useFieldDisabled(disabled?: boolean) {
  return disabled === true || useContext(FieldDisabledContext);
}

const EMPTY_VALUE = '__empty__';

/**
 * 属性面板统一字段组合：FieldGroup/Field/FieldLabel 负责标签与说明，控件仍由业务状态受控。
 * 所有 label 都通过 htmlFor 与控件 id 关联，保留原有可访问名称。
 */
export function SelectField({
  id,
  label,
  value,
  options,
  onChange,
  placeholder,
  disabled,
  description,
  className,
}: {
  id?: string;
  label: string;
  value: string;
  options: FieldOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  description?: string;
  className?: string;
}) {
  const generated = useId();
  const fieldId = id ?? generated;
  const off = useFieldDisabled(disabled);
  // Base UI Select 把空串视为“未选择”。有 placeholder 时空串映射为 null；否则空串是真实选项
  // （如“工程默认”“临时角色”“未设置”），用内部哨兵值让标签按已选择样式显示，回调仍返回 ''。
  const hasEmptyOption = options.some((option) => option.value === '');
  const encode = (raw: string) => (hasEmptyOption && raw === '' ? EMPTY_VALUE : raw);
  const decode = (raw: string) => (hasEmptyOption && raw === EMPTY_VALUE ? '' : raw);
  const encoded = placeholder !== undefined && value === '' ? null : encode(value);
  const items = options.map((option) => ({ label: option.label, value: encode(option.value) }));
  // 与原生 select 一致：当前值不在选项里（例如被删除的角色/端口）时显示为空，而不是原文。
  const selected =
    encoded !== null && items.some((item) => item.value === encoded) ? encoded : null;
  return (
    <Field className={className} data-disabled={off || undefined}>
      <FieldLabel htmlFor={fieldId}>{label}</FieldLabel>
      <Select
        items={items}
        value={selected}
        onValueChange={(next) => onChange(next == null ? '' : decode(String(next)))}
        disabled={off}
      >
        <SelectTrigger id={fieldId} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {options.map((option) => (
              <SelectItem key={option.value} value={encode(option.value)}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

export function TextField({
  id,
  label,
  value,
  onChange,
  placeholder,
  description,
  disabled,
  className,
  inputClassName,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  description?: string;
  disabled?: boolean;
  className?: string;
  inputClassName?: string;
}) {
  const generated = useId();
  const fieldId = id ?? generated;
  const off = useFieldDisabled(disabled);
  return (
    <Field className={className} data-disabled={off || undefined}>
      <FieldLabel htmlFor={fieldId}>{label}</FieldLabel>
      <Input
        id={fieldId}
        value={value}
        placeholder={placeholder}
        disabled={off}
        className={inputClassName}
        onChange={(event) => onChange(event.target.value)}
      />
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

export function TextAreaField({
  id,
  label,
  value,
  onChange,
  placeholder,
  description,
  disabled,
  className,
  textareaClassName,
  rows = 2,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  description?: string;
  disabled?: boolean;
  className?: string;
  textareaClassName?: string;
  rows?: number;
}) {
  const generated = useId();
  const fieldId = id ?? generated;
  const off = useFieldDisabled(disabled);
  return (
    <Field className={className} data-disabled={off || undefined}>
      <FieldLabel htmlFor={fieldId}>{label}</FieldLabel>
      <Textarea
        id={fieldId}
        rows={rows}
        value={value}
        placeholder={placeholder}
        disabled={off}
        className={cn('field-sizing-fixed min-h-0', textareaClassName)}
        onChange={(event) => onChange(event.target.value)}
      />
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

export function CheckboxField({
  id,
  label,
  ariaLabel,
  checked,
  onChange,
  disabled,
  className,
  labelClassName,
}: {
  id?: string;
  label: string;
  ariaLabel?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
  labelClassName?: string;
}) {
  const generated = useId();
  const fieldId = id ?? generated;
  const off = useFieldDisabled(disabled);
  return (
    <Field
      orientation="horizontal"
      className={cn('w-auto items-center gap-2', className)}
      data-disabled={off || undefined}
    >
      <Checkbox
        id={fieldId}
        aria-label={ariaLabel ?? label}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
        disabled={off}
      />
      <FieldLabel htmlFor={fieldId} className={cn('choice min-h-7 font-normal', labelClassName)}>
        {label}
      </FieldLabel>
    </Field>
  );
}

type ToolParameter = { type?: string; minimum?: number; maximum?: number };

/**
 * 数字字段保留原 `NumberField` 语义：
 * - 编辑期间允许空值；失焦后空/非法显示并写回 0（工具参数则恢复上次有效值）；
 * - 从其他控件点入、点击输入框左侧或 Tab 首次进入时，光标落到已有数字末尾。
 */
export function NumberField({
  label,
  value,
  min = 1,
  toolParameter,
  onChange,
}: {
  label: string;
  value: number;
  min?: number;
  toolParameter?: ToolParameter;
  onChange: (value: number) => void;
}) {
  const generated = useId();
  const [draft, setDraft] = useState(String(value));
  const lastEmitted = useRef(value);
  const enteringField = useRef(false);
  const off = useFieldDisabled();

  useEffect(() => {
    if (value !== lastEmitted.current) {
      lastEmitted.current = value;
      setDraft(String(value));
    }
  }, [value]);

  function emit(next: number) {
    lastEmitted.current = next;
    onChange(next);
  }

  return (
    <Field data-disabled={off || undefined}>
      <FieldLabel htmlFor={generated}>{label}</FieldLabel>
      <Input
        id={generated}
        type="number"
        disabled={off}
        min={toolParameter ? toolParameter.minimum : min}
        max={toolParameter?.maximum}
        step={toolParameter?.type === 'number' ? 'any' : 1}
        value={draft}
        onMouseDown={(e) => {
          enteringField.current = document.activeElement !== e.currentTarget;
        }}
        onFocus={() => {
          // 数字框不支持 setSelectionRange，键盘进入也在首次定位后移动光标。
          if (!enteringField.current) {
            window.getSelection()?.modify('move', 'forward', 'lineboundary');
          }
        }}
        onClick={(e) => {
          if (enteringField.current && document.activeElement === e.currentTarget)
            window.getSelection()?.modify('move', 'forward', 'lineboundary');
          enteringField.current = false;
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          if (toolParameter && (e.target.value === '' || !e.target.validity.valid)) return;
          if (e.target.value === '') {
            emit(0);
            return;
          }
          if (Number.isFinite(e.target.valueAsNumber)) emit(e.target.valueAsNumber);
        }}
        onBlur={() => {
          enteringField.current = false;
          if (toolParameter) {
            setDraft(String(value));
          } else if (draft === '' || !Number.isFinite(Number(draft))) {
            setDraft('0');
            if (lastEmitted.current !== 0) emit(0);
          } else {
            setDraft(String(Number(draft)));
          }
        }}
      />
    </Field>
  );
}
