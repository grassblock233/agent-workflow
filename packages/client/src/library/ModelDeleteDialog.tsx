import { useRef, useState, type ReactNode } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { describeProjectError } from '../projects/logic';
import {
  alertDialogHeaderClass,
  dialogBodyClass,
  dialogFooterClass,
  smallDialogContentClass,
} from '@/components/patterns/dialog-layout';
import { stopShortcutPropagation } from '@/components/patterns/dialog-keyboard';
import { useRequestDialog } from '@/components/patterns/request-dialog';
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

type Props = {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
};

export default function ModelDeleteDialog({
  title,
  children,
  confirmLabel,
  onConfirm,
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

  async function confirmRemoval() {
    if (busyRef.current) return;
    setBusy(true);
    setProblem('');
    try {
      await onConfirm();
      close();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
      setBusy(false);
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <AlertDialogContent
        initialFocus={cancel}
        className={smallDialogContentClass}
        onKeyDown={stopShortcutPropagation}
      >
        <AlertDialogHeader className={alertDialogHeaderClass}>
          <AlertDialogTitle>{title}</AlertDialogTitle>
        </AlertDialogHeader>
        <div className={dialogBodyClass}>
          <AlertDialogDescription render={<div className="flex flex-col gap-2" />}>
            {children}
          </AlertDialogDescription>
          {problem && (
            <Alert variant="destructive">
              <TriangleAlertIcon aria-hidden="true" />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          )}
        </div>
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
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void confirmRemoval()}
          >
            {busy && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {busy ? '正在处理…' : confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
