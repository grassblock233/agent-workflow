import { useEffect, useRef, type RefObject } from 'react';
import { previewPanelOverscroll } from './panelOverscroll';

interface DragState {
  pointerId: number;
  startX: number;
  startWidth: number;
  collapseReady: boolean;
}

export default function PanelResize({
  panel,
  side,
  label,
  className,
  minWidth,
  maxWidth,
  widthProperty,
  controls,
  collapse,
}: {
  panel: RefObject<HTMLElement | null>;
  side: 'left' | 'right';
  label: string;
  className: string;
  minWidth: number;
  maxWidth: number | ((panel: HTMLElement) => number);
  widthProperty: string;
  controls: string;
  collapse?: {
    /** 从最小宽度继续拖动时，越过多少像素后松开才收起面板。 */
    distance: number;
    onCollapse: () => void;
  };
}) {
  const direction = side === 'right' ? 1 : -1;
  const separator = useRef<HTMLDivElement>(null);
  const drag = useRef<DragState | null>(null);

  useEffect(() => {
    const element = panel.current;
    const handle = separator.current;
    if (!element || !handle) return;
    const saved = Number(localStorage.getItem(widthProperty));
    if (typeof maxWidth === 'number' && saved >= minWidth && saved <= maxWidth)
      element.style.setProperty(widthProperty, saved + 'px');
    const syncWidth = () => {
      const limit = typeof maxWidth === 'number' ? maxWidth : maxWidth(element);
      handle.setAttribute('aria-valuemax', String(limit));
      handle.setAttribute(
        'aria-valuenow',
        String(Math.max(minWidth, Math.min(element.offsetWidth, limit))),
      );
    };
    const observer = new ResizeObserver(syncWidth);
    observer.observe(element, { box: 'border-box' });
    if (typeof maxWidth === 'function' && element.parentElement) observer.observe(element.parentElement);
    syncWidth();
    return () => observer.disconnect();
  }, [panel, maxWidth, minWidth, widthProperty]);

  useEffect(() => {
    const element = panel.current;
    return () => {
      const active = drag.current;
      if (!active || !element) return;
      drag.current = null;
      element.style.setProperty(widthProperty, active.startWidth + 'px');
    };
  }, [panel, widthProperty]);

  function showWidth(width: number) {
    const element = panel.current;
    if (!element) return;
    const limit = typeof maxWidth === 'number' ? maxWidth : maxWidth(element);
    const next = Math.min(limit, Math.max(minWidth, width));
    element.style.setProperty(widthProperty, next + 'px');
    return next;
  }

  function resize(width: number) {
    const next = showWidth(width);
    if (next === undefined) return;
    if (typeof maxWidth === 'number') localStorage.setItem(widthProperty, String(next));
  }

  function markCollapseReady(handle: HTMLDivElement, active: DragState, ready: boolean) {
    if (active.collapseReady === ready) return;
    active.collapseReady = ready;
    if (ready) {
      handle.dataset.collapseReady = 'true';
      handle.setAttribute('aria-valuetext', '松开以收起');
    } else {
      delete handle.dataset.collapseReady;
      handle.removeAttribute('aria-valuetext');
    }
  }

  function requestedWidth(active: DragState, clientX: number) {
    return active.startWidth + direction * (clientX - active.startX);
  }

  function finishDrag(pointerId: number, handle: HTMLDivElement, releaseX?: number) {
    const active = drag.current;
    if (active?.pointerId !== pointerId) return;
    drag.current = null;
    delete handle.dataset.resizing;
    markCollapseReady(handle, active, false);
    if (!collapse) return;
    if (releaseX === undefined) {
      showWidth(active.startWidth);
      return;
    }
    // 松手位置可能不同于最后一次 pointermove。
    const width = requestedWidth(active, releaseX);
    resize(width);
    if (previewPanelOverscroll(width, minWidth, collapse.distance).collapseReady) {
      collapse.onCollapse();
    }
  }

  return (
    <div
      ref={separator}
      className={`tasks-panel-resize ${className}`}
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation="vertical"
      aria-controls={controls}
      aria-valuemin={minWidth}
      onPointerDown={(event) => {
        if (!panel.current || drag.current || event.button !== 0) return;
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        delete event.currentTarget.dataset.collapseReady;
        event.currentTarget.removeAttribute('aria-valuetext');
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth: panel.current.offsetWidth,
          collapseReady: false,
        };
        event.currentTarget.dataset.resizing = '';
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (active?.pointerId !== event.pointerId) return;
        const width = requestedWidth(active, event.clientX);
        if (!collapse) {
          resize(width);
          return;
        }
        const preview = previewPanelOverscroll(width, minWidth, collapse.distance);
        markCollapseReady(event.currentTarget, active, preview.collapseReady);
        if (preview.overdrag > 0) {
          panel.current?.style.setProperty(widthProperty, preview.width + 'px');
        } else {
          showWidth(width);
        }
      }}
      onPointerUp={(event) => finishDrag(event.pointerId, event.currentTarget, event.clientX)}
      onPointerCancel={(event) => finishDrag(event.pointerId, event.currentTarget)}
      onLostPointerCapture={(event) => finishDrag(event.pointerId, event.currentTarget)}
      onKeyDown={(event) => {
        const width = panel.current?.offsetWidth;
        if (!width) return;
        switch (event.key) {
          case 'ArrowLeft':
            resize(width - direction * 16);
            break;
          case 'ArrowRight':
            resize(width + direction * 16);
            break;
          case 'Home':
            resize(minWidth);
            break;
          case 'End':
            resize(Infinity);
            break;
          default:
            return;
        }
        event.preventDefault();
      }}
    />
  );
}
