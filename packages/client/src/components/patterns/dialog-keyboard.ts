import type { KeyboardEvent } from 'react';

/**
 * 模态弹窗内的非 Escape 按键不向全局快捷键传播（编辑器 Delete、撤销、重做等）。
 * Escape 仍交给 Base UI 的 document 监听与受控 `onOpenChange` 处理，以便 `beforeDismiss` 生效。
 */
export function stopShortcutPropagation<T extends Element>(event: KeyboardEvent<T>) {
  if (event.key !== 'Escape') event.stopPropagation();
}
