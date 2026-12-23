import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Icon from '../primitives/Icon';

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
        style={collapsible && !expanded ? { maxHeight: lines + 'lh' } : undefined}
        className={collapsible && !expanded ? 'process-preview' : undefined}
        onFocusCapture={() => {
          if (collapsible && !expanded) {
            pause?.();
            setExpanded(true);
          }
        }}
      >
        <div ref={content} className="process-content">
          {children}
        </div>
      </div>
      {collapsible && showToggle && (
        <button
          type="button"
          className="process-expand"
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
          <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
        </button>
      )}
    </>
  );
}

export function TeamText({ children }: { children: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="team-text">
      <CollapsibleText lines={4} expanded={expanded} setExpanded={setExpanded}>
        {children}
      </CollapsibleText>
    </div>
  );
}
