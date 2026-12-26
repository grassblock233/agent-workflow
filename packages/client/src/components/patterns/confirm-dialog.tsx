import type { ReactNode } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Spinner } from '@/components/ui/spinner';
import { alertDialogHeaderClass, dialogBodyClass, dialogFooterClass } from './dialog-layout';

type ConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  /** 影响范围、引用或变更清单等需要随确认一起阅读的内容。 */
  children?: ReactNode;
  confirmLabel: string;
  confirmingLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  /** 影响范围不允许继续时禁用确认（例如仍有进行中的运行或目标目录冲突）。 */
  confirmDisabled?: boolean;
  /** 操作失败时保留对话框并展示错误，由调用方决定何时清空。 */
  error?: string;
  onConfirm: () => void;
};

/**
 * 受控 AlertDialog 确认框：确认按钮不自动关闭，成功由调用方关闭；失败时保持打开并显示错误，
 * 忙碌时拒绝 Esc/取消，避免异步动作仍在进行时丢失上下文。
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  confirmLabel,
  confirmingLabel,
  cancelLabel = '取消',
  destructive = false,
  busy = false,
  confirmDisabled = false,
  error,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next, details) => {
        if (!next && busy) {
          details.cancel();
          return;
        }
        onOpenChange(next);
      }}
    >
      <AlertDialogContent
        className="flex max-h-[min(84dvh,720px)] w-[min(460px,calc(100%-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[460px]"
      >
        <AlertDialogHeader className={alertDialogHeaderClass}>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
        </AlertDialogHeader>
        {(children || error) && (
          <div className={dialogBodyClass}>
            {children}
            {error && (
              <Alert variant="destructive">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
          </div>
        )}
        <AlertDialogFooter className={dialogFooterClass}>
          <AlertDialogCancel disabled={busy}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            disabled={busy || confirmDisabled}
            onClick={onConfirm}
          >
            {busy && <Spinner data-icon="inline-start" />}
            {busy ? (confirmingLabel ?? confirmLabel) : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
