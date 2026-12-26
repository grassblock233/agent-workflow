import { useRef, type RefObject } from 'react';
import { CircleIcon, RotateCwIcon, TriangleAlertIcon, XIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import {
  alertDialogHeaderClass,
  dialogBodyClass,
  dialogFooterClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';

type CloseState =
  | { phase: 'busy'; activeRuns: number; pending: number }
  | { phase: 'failed'; message: string };

type Props = {
  trigger: RefObject<HTMLElement | null>;
  state: CloseState;
  onBack: () => void;
  onContinue: () => void;
  onRetry: () => void;
};

/**
 * 显式关闭工程的占用确认与失败重试弹窗：
 * - 仍被运行占用时说明关闭后任务继续、工程仍由桌面版占用，可返回工程或继续关闭；
 * - 无法确认编辑会话已释放时保留窗口与草稿，可重试关闭或返回工程。
 */
export default function ProjectCloseDialog({ trigger, state, onBack, onContinue, onRetry }: Props) {
  const backButton = useRef<HTMLButtonElement>(null);
  const { open, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose: onBack,
  });

  const busy = state.phase === 'busy';
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <AlertDialogContent initialFocus={backButton} finalFocus={trigger} className={smallDialogContentClass}>
        <AlertDialogHeader className={alertDialogHeaderClass}>
          <AlertDialogTitle>{busy ? '关闭工程' : '关闭工程失败'}</AlertDialogTitle>
          {busy ? (
            <AlertDialogDescription>
              关闭后任务会继续，当前工程仍由桌面版占用。关闭窗口后可从欢迎页的“后台任务”重新进入工程查看进度。
            </AlertDialogDescription>
          ) : (
            <AlertDialogDescription>
              工程仍未关闭，当前窗口与草稿已保留。可以重试关闭，或返回工程继续编辑。
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        <div className={dialogBodyClass}>
          {busy ? (
            <p
              className="flex flex-wrap items-center gap-1.5 rounded-xl border bg-muted/50 px-2.5 py-2 text-xs text-muted-foreground"
              role="status"
            >
              <CircleIcon aria-hidden="true" className="size-2 fill-current" />
              仍有 {state.activeRuns} 个运行中的任务
              {state.pending > 0 ? `、${state.pending} 项待处理操作` : ''}；任务不会因关闭窗口而停止。
            </p>
          ) : (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{state.message}</AlertDescription>
            </Alert>
          )}
        </div>
        <AlertDialogFooter className={dialogFooterClass}>
          <Button ref={backButton} type="button" variant="outline" onClick={requestClose}>
            返回工程
          </Button>
          {busy ? (
            <Button type="button" variant="destructive" onClick={onContinue}>
              <XIcon data-icon="inline-start" aria-hidden="true" />
              继续关闭
            </Button>
          ) : (
            <Button type="button" onClick={onRetry}>
              <RotateCwIcon data-icon="inline-start" aria-hidden="true" />
              重试关闭
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
