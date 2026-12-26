import type { Interaction } from '@weave/contracts';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import { Todo } from './Todo';

/**
 * Pending control for non-question interactions (plan, approval, execution preview, baseline,
 * reconciliation, ...). Opened from 待处理; closing never answers or approves anything.
 * Shell approvals keep their dedicated explicit decision control.
 */
export default function PendingInteraction({
  item,
  online,
  onClose,
  refresh,
}: {
  item: Interaction;
  online: boolean;
  onClose: () => void;
  refresh: () => void;
}) {
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({ onClose });
  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        className="pending-interaction flex max-h-[82dvh] w-[min(680px,calc(100%-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[680px]"
        showCloseButton={false}
      >
        <DialogHeader className="flex flex-row items-center justify-between gap-2.5 px-[18px] pt-3.5 pb-2">
          <DialogTitle className="min-w-0 text-[17px]">
            {item.title || '待处理事项'}
          </DialogTitle>
          <Button type="button" variant="outline" size="sm" onClick={requestClose}>
            关闭
          </Button>
        </DialogHeader>
        <p className="m-0 px-[18px] text-xs text-muted-foreground">
          未提交的输入会自动保存。只有点击「提交回答」才会继续处理此待办。
        </p>
        {!online && (
          <p role="status" className="mx-[18px] mt-1 text-xs text-warning">
            正在重新连接，恢复后可继续处理。
          </p>
        )}
        <div className="min-h-0 overflow-auto px-[18px] pt-1 pb-4">
          <Todo item={item} online={online} refresh={refresh} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
