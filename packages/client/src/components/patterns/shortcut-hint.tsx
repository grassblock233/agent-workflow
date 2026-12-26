import { Kbd, KbdGroup } from '@/components/ui/kbd';

/**
 * 快捷键提示：按当前平台显示修饰键（macOS 为 ⌘，其余为 Ctrl），
 * 供 Tooltip 与按钮说明以 Kbd 呈现，避免把快捷键写成普通文本。
 */
export function ShortcutHint({ mod = false, keys }: { mod?: boolean; keys: string[] }) {
  const mac =
    typeof navigator !== 'undefined' &&
    /Mac|iPhone|iPad|iPod/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
  const all = mod ? [mac ? '⌘' : 'Ctrl', ...keys] : keys;
  return (
    <KbdGroup>
      {all.map((key, index) => (
        <Kbd key={index}>{key}</Kbd>
      ))}
    </KbdGroup>
  );
}
