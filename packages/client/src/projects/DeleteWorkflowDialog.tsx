import { useRef, useState, type RefObject } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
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
import { Spinner } from '@/components/ui/spinner';
import { useRequestDialog } from '@/components/patterns/request-dialog';
import {
  alertDialogHeaderClass,
  dialogBodyClass,
  dialogFooterClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { describeProjectError } from './logic';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  name: string;
  savedName: string;
  dirty: boolean;
  onDelete: () => Promise<void>;
  onClose: () => void;
};

export default function DeleteWorkflowDialog({
  trigger,
  name,
  savedName,
  dirty,
  onDelete,
  onClose,
}: Props) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { open, close, requestClose, onOpenChange, onOpenChangeComplete } = useRequestDialog({
    onClose,
    beforeDismiss: () => !busyRef.current,
  });

  async function remove() {
    if (busyRef.current) return;
    setBusy(true);
    setProblem('');
    try {
      await onDelete();
      setBusy(false);
      close();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
      setBusy(false);
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <AlertDialogContent initialFocus={cancel} finalFocus={trigger} className={smallDialogContentClass}>
        <AlertDialogHeader className={alertDialogHeaderClass}>
          <AlertDialogTitle>是否删除工作流</AlertDialogTitle>
          <AlertDialogDescription>
            将永久删除“{name}”{name !== savedName && `（保存名为“${savedName}”）`}及其当前定义，无法撤销。
            {dirty && '当前未保存的更改也会丢失。'}
            运行历史会保留。其他工作流中对它的引用可能失效。
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem && (
          <div className={dialogBodyClass}>
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          </div>
        )}
        <AlertDialogFooter className={dialogFooterClass}>
          <Button
            ref={cancel}
            type="button"
            variant="outline"
            disabled={busy}
            onClick={requestClose}
          >
            取消
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {busy ? '正在删除…' : '确认删除'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
