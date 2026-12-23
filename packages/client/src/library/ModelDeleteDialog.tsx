import { useId, useRef, useState, type ReactNode } from 'react';
import { describeProjectError } from '../projects/logic';
import { useModalDialog } from '../projects/useModalDialog';

type Props = {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
};

export default function ModelDeleteDialog({ title, children, confirmLabel, onConfirm, onClose }: Props) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    initialFocus: cancel,
    onClose,
    beforeDismiss: () => !busy,
  });

  async function confirmRemoval() {
    if (busy) return;
    setBusy(true);
    setProblem('');
    try {
      await onConfirm();
      onClose();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog model-delete-dialog"
      aria-labelledby={id}
      aria-describedby={id + '-description'}
      onCancel={(event) => {
        event.stopPropagation();
        onCancel(event);
      }}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id={id}>{title}</h2>
        </header>
        <div className="proj-dialog-body">
          <div id={id + '-description'}>{children}</div>
          {problem && <p className="proj-alert" role="alert">{problem}</p>}
        </div>
        <footer className="proj-dialog-foot">
          <button ref={cancel} type="button" className="proj-btn" disabled={busy} onClick={requestClose}>
            取消
          </button>
          <button type="button" className="proj-btn danger" disabled={busy} onClick={confirmRemoval}>
            {busy ? '正在处理…' : confirmLabel}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
