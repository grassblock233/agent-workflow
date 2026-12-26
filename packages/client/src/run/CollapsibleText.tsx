import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from 'cn';
import MarkdownText from '@/lib/markdown-text';

/**
 * 长文本预览与展开。只负责测量是否超过行数并保留展开状态；预览高度按行数动态裁剪，
 * 不再使用遮罩渐变或业务 CSS。展开/收起的阅读意图由调用方持有。
 */
export default function CollapsibleText({
  children,
  expanded,
  setExpanded,
  pause,
  multipart = false,
  preview = true,
  showToggle = true,
  lines = 8,
}: {
  children: ReactNode;
  expanded: boolean;
  setExpanded: (value: boolean) => void;
  pause?: () => void;
  multipart?: boolean;
  preview?: boolean;
  showToggle?: boolean;
  lines?: number;
}) {
  const [long, setLong] = useState(false);
  const collapsible = preview && (long || multipart);
  const content = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (!preview || multipart) return;
    const element = content.current!;
    const measure = () => {
      const line = parseFloat(getComputedStyle(element).lineHeight);
      setLong(element.offsetHeight > lines * line + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [preview, multipart, lines]);

  return (
    <>
      <div
        id={id}
        className={cn(collapsible && !expanded && 'process-preview overflow-clip')}
        style={collapsible && !expanded ? { maxHeight: `${lines}lh` } : undefined}
        onFocusCapture={() => {
          if (collapsible && !expanded) {
            pause?.();
            setExpanded(true);
          }
        }}
      >
        <div ref={content} className="process-content flow-root">
          {children}
        </div>
      </div>
      {collapsible && showToggle && (
        <Button
          type="button"
          variant="link"
          size="xs"
          className="process-expand h-auto gap-1 p-0 text-xs"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => {
            if (!expanded) pause?.();
            setExpanded(!expanded);
            if (expanded)
              requestAnimationFrame(() =>
                content.current?.parentElement?.scrollIntoView({ block: 'nearest' }),
              );
          }}
        >
          {expanded ? '收起' : '展开全文'}
          {expanded ? <ChevronUpIcon data-icon="inline-end" /> : <ChevronDownIcon data-icon="inline-end" />}
        </Button>
      )}
    </>
  );
}

export function TeamText({ children, markdown = false }: { children: string; markdown?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      className={cn(
        'team-text min-w-0 text-sm leading-relaxed wrap-break-word',
        !markdown && 'whitespace-pre-wrap',
      )}
    >
      <CollapsibleText lines={4} expanded={expanded} setExpanded={setExpanded}>
        {markdown ? <MarkdownText text={children} /> : children}
      </CollapsibleText>
    </div>
  );
}
