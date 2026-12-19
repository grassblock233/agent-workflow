import { useRef, useState, type RefObject } from 'react';
import Icon from '../primitives/Icon';
import { useModalDialog } from './useModalDialog';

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
  const dialog = useRef<HTMLDialogElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const busyRef = useRef(false);
  busyRef.current = busy;
  const { onCancel: onCancelEvent, requestClose, close } = useModalDialog({
    dialog,
    trigger,
    initialFocus: saveButton,
    onClose: onCancel,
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

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog"
      aria-labelledby="proj-unsaved-title"
      aria-describedby="proj-unsaved-description"
      onCancel={onCancelEvent}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="proj-unsaved-title">保存未保存的更改？</h2>
          <p id="proj-unsaved-description">
            {message ?? `工作流“${workflowName}”有未保存的更改。保存后继续，或放弃本次更改。`}
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && (
            <p className="proj-alert" role="alert">
              {problem}
            </p>
          )}
        </div>
        <footer className="proj-dialog-foot">
          <p className="proj-foot-status" role="status">
            {busy ? '正在保存…' : ''}
          </p>
          <button
            type="button"
            className="proj-btn"
            aria-disabled={busy || undefined}
            onClick={requestClose}
          >
            取消
          </button>
          <button
            type="button"
            className="proj-btn danger"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busyRef.current) close(onDiscard);
            }}
          >
            <Icon name="trash3" size={14} />
            放弃更改
          </button>
          <button
            ref={saveButton}
            type="button"
            className="proj-btn primary"
            disabled={busy}
            aria-disabled={busy || undefined}
            onClick={() => void save()}
          >
            {busy ? '正在保存…' : '保存并继续'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
