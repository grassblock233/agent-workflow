import { useRef, useState, type RefObject } from 'react';
import { describeProjectError } from './logic';
import { useModalDialog } from './useModalDialog';

type Props = {
  trigger: RefObject<HTMLElement | null>;
  name: string;
  savedName: string;
  dirty: boolean;
  onDelete: () => Promise<void>;
  onClose: () => void;
};

export default function DeleteWorkflowDialog({ trigger, name, savedName, dirty, onDelete, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const { onCancel, requestClose } = useModalDialog({
    dialog,
    trigger,
    initialFocus: cancel,
    onClose,
    beforeDismiss: () => !busy,
  });

  async function remove() {
    if (busy) return;
    setBusy(true);
    setProblem('');
    try {
      await onDelete();
      onClose();
    } catch (error) {
      setProblem(describeProjectError(error, 'library'));
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="proj-dialog proj-small-dialog delete-workflow-dialog"
      aria-labelledby="delete-workflow-title"
      aria-describedby="delete-workflow-description"
      onCancel={onCancel}
    >
      <div className="proj-dialog-layout">
        <header className="proj-dialog-head">
          <h2 id="delete-workflow-title">是否删除工作流</h2>
          <p id="delete-workflow-description">
            将永久删除“{name}”{name !== savedName && `（保存名为“${savedName}”）`}及其当前定义，无法撤销。
            {dirty && '当前未保存的更改也会丢失。'}
            运行历史会保留。其他工作流中对它的引用可能失效。
          </p>
        </header>
        <div className="proj-dialog-body">
          {problem && <p className="proj-alert" role="alert">{problem}</p>}
        </div>
        <footer className="proj-dialog-foot">
          <button ref={cancel} type="button" className="proj-btn" disabled={busy} onClick={requestClose}>
            取消
          </button>
          <button type="button" className="proj-btn danger" disabled={busy} onClick={remove}>
            {busy ? '正在删除…' : '确认删除'}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
