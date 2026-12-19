import { useEffect, useRef, type RefObject } from 'react';
import { sidebarSnap } from './panelOverscroll';

interface DragState {
  pointerId: number;
  startX: number;
  startWidth: number;
  startCollapsed: boolean;
  startProperty: string;
  collapsed: boolean;
  anchor: number;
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
    collapsed: boolean;
    onPreview: (collapsed: boolean) => void;
    onCommit: (collapsed: boolean) => void;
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

  const onPreview = collapse?.onPreview;
  useEffect(() => {
    const element = panel.current;
    return () => {
      const active = drag.current;
      if (!active || !element) return;
      drag.current = null;
      element.style.setProperty(widthProperty, active.startProperty);
      onPreview?.(active.startCollapsed);
    };
  }, [panel, widthProperty, onPreview]);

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

  function updateDrag(active: DragState, handle: HTMLDivElement, clientX: number) {
    const width = active.startWidth + direction * (clientX - active.startX);
    if (!collapse) {
      resize(width);
      return width;
    }
    const next = sidebarSnap(width, minWidth, active.collapsed, active.anchor);
    active.anchor = next.anchor;
    if (active.collapsed !== next.collapsed) {
      active.collapsed = next.collapsed;
      if (next.collapsed) handle.blur();
      collapse.onPreview(next.collapsed);
    }
    handle.dataset.resizing = next.collapsed || width < minWidth ? 'snap' : 'free';
    if (!next.collapsed) showWidth(width);
    return width;
  }

  function finishDrag(pointerId: number, handle: HTMLDivElement, releaseX?: number) {
    const active = drag.current;
    if (active?.pointerId !== pointerId) return;
    drag.current = null;
    if (collapse) {
      if (releaseX === undefined) {
        panel.current?.style.setProperty(widthProperty, active.startProperty);
        collapse.onPreview(active.startCollapsed);
      } else {
        const width = updateDrag(active, handle, releaseX);
        if (active.collapsed && active.startCollapsed) {
          panel.current?.style.setProperty(widthProperty, active.startProperty);
        } else {
          resize(active.collapsed ? minWidth : width);
          collapse.onCommit(active.collapsed);
        }
      }
    }
    delete handle.dataset.resizing;
  }

  return (
    <div
      ref={separator}
      className={`tasks-panel-resize ${className}`}
      role="separator"
      tabIndex={collapse?.collapsed ? -1 : 0}
      aria-hidden={collapse?.collapsed}
      aria-label={label}
      aria-orientation="vertical"
      aria-controls={controls}
      aria-valuemin={minWidth}
      onPointerDown={(event) => {
        if (!panel.current || drag.current || event.button !== 0) return;
        // 避免分隔条移动后浏览器从原按下位置启动画布原生拖动。
        if (collapse) event.preventDefault();
        if (!collapse?.collapsed) event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        const startWidth = panel.current.offsetWidth;
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth,
          startProperty: panel.current.style.getPropertyValue(widthProperty),
          startCollapsed: collapse?.collapsed ?? false,
          collapsed: collapse?.collapsed ?? false,
          anchor: startWidth,
        };
        event.currentTarget.dataset.resizing = '';
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (active?.pointerId !== event.pointerId) return;
        updateDrag(active, event.currentTarget, event.clientX);
      }}
      onPointerUp={(event) => finishDrag(event.pointerId, event.currentTarget, event.clientX)}
      onPointerCancel={(event) => finishDrag(event.pointerId, event.currentTarget)}
      onLostPointerCapture={(event) => finishDrag(event.pointerId, event.currentTarget)}
      onKeyDown={(event) => {
        const width = panel.current?.offsetWidth;
        if (!width || collapse?.collapsed || drag.current) return;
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
