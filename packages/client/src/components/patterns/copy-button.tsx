import { useEffect, useState } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';

/**
 * 带中文反馈的复制按钮：复制成功后 2.4 秒内显示“已复制”，失败时保留可读原因。
 * 值可以是惰性函数，点击时才读取当前序列化文本。
 */
export function CopyButton({ label, value }: { label: string; value: string | (() => string) }) {
  const [feedback, set] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => set(''), 2400);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(typeof value === 'string' ? value : value());
      set('已复制');
    } catch {
      set('复制失败，请手动复制');
    }
  }
  return (
    <Button type="button" variant="outline" size="sm" aria-live="polite" onClick={copy}>
      {feedback ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
      {feedback || label}
    </Button>
  );
}
