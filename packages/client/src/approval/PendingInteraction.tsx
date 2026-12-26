import { useEffect, useRef } from 'react';
import type { Interaction } from '@weave/contracts';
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
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="pending-interaction"
      aria-labelledby="pending-interaction-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2 id="pending-interaction-title">{item.title || '待处理事项'}</h2>
        <button type="button" className="proj-btn" onClick={onClose}>
          {item.kind === 'reconciliation' ? '稍后处理' : '关闭'}
        </button>
      </header>
      <p className="run-hint">
        未提交的输入会自动保存。关闭窗口将保留待办。
      </p>
      {!online && <p role="status">正在重新连接，恢复后可继续处理。</p>}
      <Todo item={item} online={online} refresh={refresh} />
    </dialog>
  );
}
