import type { ComponentProps } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from 'cn';

type CountBadgeProps = Omit<ComponentProps<typeof Badge>, 'variant'> & {
  tone?: 'muted' | 'primary';
};

/**
 * 侧栏、页签与分组标题共用的小号计数徽标。
 * 继续输出 `studio-count` / `studio-tab-pending` 类名，供浏览器验收定位对应计数。
 */
export function CountBadge({ tone = 'muted', className, ...props }: CountBadgeProps) {
  return (
    <Badge
      variant="secondary"
      className={cn(
        'inline-flex h-[17px] flex-none items-center justify-center rounded-full text-[10.5px] font-semibold tabular-nums',
        tone === 'muted'
          ? 'min-w-[18px] bg-accent px-1.5 text-muted-foreground'
          : 'min-w-[17px] bg-primary/10 px-1 text-primary',
        className,
      )}
      {...props}
    />
  );
}
