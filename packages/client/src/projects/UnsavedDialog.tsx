import { useRef, useState, type RefObject } from 'react';
import { Trash2Icon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { useRequestDialog } from '@/components/patterns/request-dialog';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  workflowName: string;
  message?: string;
  onSave: () => Promise<boolean>;
  onDiscard: () => void;
  onCancel: () => void;
};

export default function UnsavedDialog({
  trigger,
  workflowName,
  message,
  onSave,
  onDiscard,
  onCancel,
}: Props) {
  const saveButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const discardRef = useRef(false);
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose: () => {
      if (discardRef.current) onDiscard();
      else onCancel();
    },
    beforeDismiss: () => !busyRef.current,
  });

  async function save() {
    if (busyRef.current) return;
    setBusy(true);
    setProblem('');
    try {
      await onSave();
    } catch (error) {
      setProblem(
        error instanceof Error && error.message
          ? error.message
          : '保存失败，请关闭此提示后查看编辑器中的错误信息。',
      );
    } finally {
      setBusy(false);
    }
  }

  function discard() {
    if (busyRef.current) return;
    discardRef.current = true;
    close();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        showCloseButton={false}
        initialFocus={saveButton}
        finalFocus={trigger}
        className="w-[min(460px,calc(100%-2rem))] max-w-[calc(100%-2rem)] gap-0 p-0 sm:max-w-[460px]"
      >
        <DialogHeader className="flex-none gap-1.5 px-6 pt-4.5 pb-3">
          <DialogTitle>保存未保存的更改？</DialogTitle>
          <DialogDescription>
            {message ?? `工作流“${workflowName}”有未保存的更改。保存后继续，或放弃本次更改。`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-auto px-6 pt-1 pb-4">
          {problem && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter className="mx-0 mb-0 flex-none flex-row flex-wrap items-center justify-end gap-2 rounded-b-xl border-t bg-card px-6 py-3 sm:justify-end">
          <p className="mr-auto flex-1 basis-24 text-xs text-muted-foreground" role="status">
            {busy ? '正在保存…' : ''}
          </p>
          <Button
            type="button"
            variant="outline"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            aria-disabled={busy || undefined}
            onClick={discard}
          >
            <Trash2Icon data-icon="inline-start" aria-hidden="true" />
            放弃更改
          </Button>
          <Button
            ref={saveButton}
            type="button"
            disabled={busy}
            aria-disabled={busy || undefined}
            onClick={() => void save()}
          >
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {busy ? '正在保存…' : '保存并继续'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
