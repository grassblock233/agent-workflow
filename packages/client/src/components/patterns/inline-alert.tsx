import type { ReactNode } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { cn } from 'cn';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

type InlineAlertProps = {
  children: ReactNode;
  tone?: 'destructive' | 'warning';
  action?: { label: string; onClick: () => void; disabled?: boolean };
  onDismiss?: () => void;
  className?: string;
  /** 持续性状态使用 `status`；默认 `alert` 用于需要立即播报的错误与警告。 */
  role?: 'alert' | 'status';
};

/** 页面内的单行提示：带警告图标、可选操作与关闭入口，错误信息始终保留在页面内。 */
export function InlineAlert({
  children,
  tone = 'warning',
  action,
  onDismiss,
  className,
  role = 'alert',
}: InlineAlertProps) {
  return (
    <Alert
      variant={tone}
      role={role}
      className={cn(
        'flex w-fit max-w-full flex-wrap items-center gap-x-2 gap-y-1.5 py-1.5 pr-2 pl-3 *:[svg]:translate-y-0',
        className,
      )}
    >
      <TriangleAlertIcon aria-hidden="true" />
      <AlertDescription className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 wrap-anywhere">{children}</span>
        {action && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={action.disabled}
            onClick={action.onClick}
          >
            {action.label}
          </Button>
        )}
        {onDismiss && (
          <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>
            关闭
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
