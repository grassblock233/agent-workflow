import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from 'cn';

type Choice = { value: string; label: string };

// Base UI Select 用 null 表示未选择；空字符串选项（“全部 Agent”）在组件内部映射为哨兵值。
const all = '__all__';

/**
 * 过程或轮次下拉选择。保留旧的可访问名称与选项顺序，键盘、分组与碰撞翻转由 Select 原语承担。
 */
export default function ProcessFilter({ label, centered, caption, value, options, onChange }: {
  label: string;
  centered?: boolean;
  caption?: string;
  value: string;
  options: Choice[];
  onChange: (value: string) => void;
}) {
  const items = options.map(option => ({
    value: option.value === '' ? all : option.value,
    label: option.label,
  }));
  const selected = value === '' ? all : value;
  return (
    <div
      className="process-filter flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
      data-centered={centered ? 'true' : undefined}
    >
      {caption && <span className="shrink-0">{caption}</span>}
      <Select
        items={items}
        value={selected}
        onValueChange={(next) => {
          if (next == null) return;
          onChange(next === all ? '' : next);
        }}
      >
        <SelectTrigger
          aria-label={label}
          title={items.find(option => option.value === selected)?.label}
          size="sm"
          className={cn(
            'process-filter-trigger min-w-0 max-w-44 bg-card',
            centered &&
              'mx-auto max-w-[min(100%,16em)] px-2.5 [&>svg]:hidden [&_[data-slot=select-value]]:justify-center [&_[data-slot=select-value]]:text-center',
          )}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align={centered ? 'center' : 'start'} alignItemWithTrigger={false}>
          <SelectGroup>
            {items.map(option => (
              <SelectItem
                key={option.value}
                value={option.value}
                className={cn(centered && 'justify-center pr-1.5 pl-1.5 text-center')}
              >
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}
