import { useLayoutEffect, type RefObject, type SyntheticEvent } from 'react';

type FocusTarget = RefObject<HTMLElement | null> | (() => HTMLElement | null | undefined);

function resolve(target: FocusTarget | undefined) {
  if (!target) return undefined;
  return typeof target === 'function' ? target() : (target.current ?? undefined);
}

// Opens a native modal, moves focus inside it and gives focus back to the trigger on unmount.
export function useModalDialog({
  dialog,
  trigger,
  initialFocus,
  onClose,
  beforeDismiss,
}: {
  dialog: RefObject<HTMLDialogElement | null>;
  trigger?: RefObject<HTMLElement | null>;
  initialFocus?: FocusTarget;
  onClose: () => void;
  beforeDismiss?: () => boolean | void;
}) {
  useLayoutEffect(() => {
    const modal = dialog.current!;
    const opener =
      trigger?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    if (!modal.open) modal.showModal();
    (resolve(initialFocus) ?? modal.querySelector<HTMLElement>('h2'))?.focus();
    return () => {
      if (modal.open) modal.close();
      if (opener?.isConnected) opener.focus();
    };
    // The dialog opens once per mount; closing unmounts it from the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function close(afterClose = onClose) {
    const modal = dialog.current;
    if (!modal?.open || modal.hasAttribute('data-closing')) return;
    modal.setAttribute('data-closing', '');
    modal.inert = true;
    const animations = modal.getAnimations?.() ?? [];
    if (!animations.length) {
      afterClose();
      return;
    }
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (dialog.current === modal && modal.open) afterClose();
    });
  }

  function requestClose() {
    if (beforeDismiss?.() !== false) close();
  }

  function onCancel(event: SyntheticEvent<HTMLDialogElement>) {
    event.preventDefault();
    requestClose();
  }

  return { close, requestClose, onCancel };
}
