import { useCallback, useState } from 'react';

type ChangeDetails = { cancel: () => void };

/**
 * 受控 Dialog/AlertDialog 的打开与安全关闭：组件挂载即打开，退出动画结束后
 * 才通知调用方卸载；`beforeDismiss` 返回 false 时取消本次关闭，适合保存或提交中的弹窗。
 */
export function useRequestDialog({
  onClose,
  beforeDismiss,
}: {
  onClose: () => void;
  beforeDismiss?: () => boolean | void;
}) {
  const [open, setOpen] = useState(true);
  const close = useCallback(() => setOpen(false), []);
  const onOpenChange = useCallback(
    (next: boolean, details: ChangeDetails) => {
      if (next) {
        setOpen(true);
        return;
      }
      if (beforeDismiss?.() === false) {
        details.cancel();
        return;
      }
      setOpen(false);
    },
    [beforeDismiss],
  );
  const onOpenChangeComplete = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) onClose();
    },
    [onClose],
  );
  return { open, close, requestClose: close, onOpenChange, onOpenChangeComplete };
}
