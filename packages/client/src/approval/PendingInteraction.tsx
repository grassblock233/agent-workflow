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
      className="proj-dialog pending-interaction"
      aria-labelledby="pending-interaction-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <Todo item={item} online={online} refresh={refresh} onClose={onClose} />
    </dialog>
  );
}
