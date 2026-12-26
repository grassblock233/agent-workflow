import type { RefObject } from 'react';
import { cn } from 'cn';
import type { PanelResizeAxis, PanelResizeHandleProps } from './usePanelResize';

export interface PanelSeparatorProps extends PanelResizeHandleProps {
  /** Resize axis; a horizontal width drag uses a vertical separator and vice versa. */
  axis: PanelResizeAxis;
  label: string;
  controls?: string;
  /** Extra layout hooks such as `left-resize` or `studio-side-resize`. */
  className?: string;
  handleRef: RefObject<HTMLDivElement | null>;
}

/**
 * Shared resize drag bar. It owns the separator DOM contract (existing
 * `.tasks-panel-resize` / `.studio-height-resize` class hooks, role and ARIA
 * orientation/controls/values, focus order, `aria-hidden` when collapsed) and
 * the drag/hover visuals through Tailwind utilities; callers pass their edge
 * placement (`left-…`/`right-…`) because sidebars, cards and canvas details sit
 * on different edges. Pointer/keyboard behaviour lives in `usePanelResize`.
 */
export function PanelSeparator({
  axis,
  label,
  controls,
  className,
  handleRef,
  ...handleProps
}: PanelSeparatorProps) {
  const baseClass = axis === 'horizontal' ? 'tasks-panel-resize' : 'studio-height-resize';
  const axisClass =
    axis === 'horizontal'
      ? 'absolute top-0 bottom-0 z-[9] h-auto w-2 cursor-ew-resize touch-none hover:bg-[linear-gradient(90deg,transparent_3px,var(--primary)_3px_5px,transparent_5px)] focus-visible:bg-[linear-gradient(90deg,transparent_3px,var(--primary)_3px_5px,transparent_5px)] [[data-resizing]]:bg-[linear-gradient(90deg,transparent_3px,var(--primary)_3px_5px,transparent_5px)] max-[700px]:hidden'
      : 'absolute -top-1 inset-x-0 z-[4] h-2 cursor-ns-resize touch-none hover:bg-[linear-gradient(180deg,transparent_3px,var(--primary)_3px_5px,transparent_5px)] focus-visible:bg-[linear-gradient(180deg,transparent_3px,var(--primary)_3px_5px,transparent_5px)] [[data-resizing]]:bg-[linear-gradient(180deg,transparent_3px,var(--primary)_3px_5px,transparent_5px)]';
  return (
    <div
      ref={handleRef}
      className={cn(baseClass, axisClass, className)}
      role="separator"
      aria-label={label}
      aria-orientation={axis === 'horizontal' ? 'vertical' : 'horizontal'}
      aria-controls={controls}
      {...handleProps}
    />
  );
}

export default PanelSeparator;
