import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { sidebarSnap } from './panelOverscroll';

export type PanelResizeAxis = 'horizontal' | 'vertical';
export type PanelResizeSide = 'left' | 'right';

export interface PanelResizeCollapse {
  collapsed: boolean;
  onPreview: (collapsed: boolean) => void;
  onCommit: (collapsed: boolean) => void;
}

interface PanelResizeOptionsBase {
  min: number;
  max: number | ((panel: HTMLElement) => number);
}

export interface HorizontalPanelResizeOptions extends PanelResizeOptionsBase {
  /** Horizontal resize changes a width; the separator itself is vertical. */
  axis: 'horizontal';
  /** Which edge of the panel the separator sits on. */
  side: PanelResizeSide;
  /** Panel whose CSS custom property holds the width. */
  panel: RefObject<HTMLElement | null>;
  /** CSS custom property written on the panel; also the storage key. */
  widthProperty: string;
  /** Sidebar-only overscroll collapse; preview during drag, commit on release. */
  collapse?: PanelResizeCollapse;
}

export interface VerticalPanelResizeOptions extends PanelResizeOptionsBase {
  /** Vertical resize changes the height of the separator's parent element. */
  axis: 'vertical';
  /** Storage key for the persisted height. */
  storageKey: string;
}

export type UsePanelResizeOptions = HorizontalPanelResizeOptions | VerticalPanelResizeOptions;

/** Props the separator spreads verbatim; all sizing logic lives in the hook. */
export interface PanelResizeHandleProps {
  'aria-valuemin': number;
  'aria-valuemax'?: number;
  'aria-valuenow'?: number;
  tabIndex: number;
  'aria-hidden'?: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

export interface PanelResizeBinding {
  handleRef: RefObject<HTMLDivElement | null>;
  handleProps: PanelResizeHandleProps;
  /** True while the sidebar-style collapse preview is active. */
  collapsed: boolean;
}

interface DragState {
  pointerId: number;
  /** clientX for horizontal panels, clientY for vertical ones. */
  startCoordinate: number;
  /** offsetWidth for horizontal panels, offsetHeight for vertical ones. */
  startSize: number;
  /** Inline width property (horizontal) or inline height (vertical) before the drag. */
  startStyle: string;
  startCollapsed: boolean;
  collapsed: boolean;
  anchor: number;
  /** Last clamped size written during the drag; persisted once on release. */
  size: number | undefined;
}

const KEYBOARD_STEP = 16;
const INFINITY = Number.POSITIVE_INFINITY;

// Restore before paint in browsers, without React's server warning during static renders.
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Unstyled panel sizing engine shared by the horizontal `PanelResize` (sidebar,
 * card, canvas detail) and the vertical `VerticalResize` (bottom panel).
 *
 * The hook owns pointer capture, drag state, min/max clamping, storage, keyboard
 * steps, cancel/lost-capture rollback and the sidebar overscroll collapse state
 * machine. It never renders DOM; `PanelSeparator` provides the handle element.
 *
 * Drag preview writes the size without touching storage. Only keyboard changes
 * and successful releases persist, so a cancelled drag cannot leave a stored
 * width behind. `data-resizing` (`''`, `'free'`, `'snap'`) is written to the
 * handle element synchronously so the sidebar's CSS transition rules behave
 * exactly as before; `data-collapse-ready` and `aria-valuetext` stay unset.
 */
export function usePanelResize(options: UsePanelResizeOptions): PanelResizeBinding {
  const axis = options.axis;
  const min = options.min;
  const max = options.max;
  const side = axis === 'horizontal' ? options.side : 'left';
  const panel = axis === 'horizontal' ? options.panel : undefined;
  const widthProperty = axis === 'horizontal' ? options.widthProperty : undefined;
  const storageKey = axis === 'vertical' ? options.storageKey : undefined;
  const collapse = axis === 'horizontal' ? options.collapse : undefined;
  const direction = side === 'right' ? 1 : -1;

  const handleRef = useRef<HTMLDivElement>(null);
  const drag = useRef<DragState | null>(null);
  const [metrics, setMetrics] = useState<{ max: number; now: number } | null>(null);
  const latest = useRef({ min, max });
  latest.current = { min, max };
  const previewRef = useRef(collapse?.onPreview);
  previewRef.current = collapse?.onPreview;

  function resolveTarget(handle: HTMLElement | null): HTMLElement | null {
    if (axis === 'horizontal') return panel?.current ?? null;
    return handle?.parentElement ?? null;
  }

  function limitOf(
    element: HTMLElement,
    minValue: number,
    maxValue: number | ((panel: HTMLElement) => number),
  ): number {
    const raw = typeof maxValue === 'function' ? maxValue(element) : maxValue;
    // The bottom panel keeps its minimum even when the 65% workspace cap shrinks below it.
    return axis === 'vertical' ? Math.max(minValue, raw) : raw;
  }

  function readSize(element: HTMLElement): number {
    return axis === 'horizontal' ? element.offsetWidth : element.offsetHeight;
  }

  function writeSize(element: HTMLElement, size: number) {
    if (axis === 'horizontal') {
      if (widthProperty) element.style.setProperty(widthProperty, size + 'px');
    } else {
      element.style.height = size + 'px';
    }
  }

  function readStartStyle(element: HTMLElement): string {
    if (axis === 'horizontal') {
      return widthProperty ? element.style.getPropertyValue(widthProperty) : '';
    }
    return element.style.height;
  }

  function restoreStartStyle(element: HTMLElement, value: string) {
    if (axis === 'horizontal') {
      if (widthProperty) element.style.setProperty(widthProperty, value);
    } else {
      element.style.height = value;
    }
  }

  function readStoredSize(): number {
    const key = axis === 'horizontal' ? widthProperty : storageKey;
    if (!key) return Number.NaN;
    try {
      return Number(localStorage.getItem(key));
    } catch {
      return Number.NaN;
    }
  }

  function persistSize(value: number) {
    const key = axis === 'horizontal' ? widthProperty : storageKey;
    if (!key) return;
    // Canvas widths depend on the parent container, so they were never persisted.
    if (axis === 'horizontal' && typeof max !== 'number') return;
    try {
      localStorage.setItem(key, String(axis === 'horizontal' ? value : Math.round(value)));
    } catch {
      // Storage may be unavailable (private mode, quota); the layout stays usable.
    }
  }

  /** Clamp and write a preview size without persisting it. */
  function previewSize(element: HTMLElement, size: number): number {
    const next = Math.min(limitOf(element, min, max), Math.max(min, size));
    writeSize(element, next);
    return next;
  }

  /** Clamp, write and persist a completed size change (keyboard or release). */
  function commitSize(element: HTMLElement, size: number): number {
    const next = previewSize(element, size);
    persistSize(next);
    return next;
  }

  // Restore a stored size before paint. Numeric horizontal limits re-run it like
  // before; function limits (canvas detail, bottom panel) must not re-apply the
  // stored size when a re-render hands us a new inline callback mid-drag.
  const restoreMin = axis === 'horizontal' ? min : 0;
  const restoreMax = axis === 'horizontal' && typeof max === 'number' ? max : null;
  useIsomorphicLayoutEffect(() => {
    const element = resolveTarget(handleRef.current);
    if (!element) return;
    const saved = readStoredSize();
    if (axis === 'horizontal') {
      if (widthProperty && typeof max === 'number' && saved >= min && saved <= max) {
        element.style.setProperty(widthProperty, saved + 'px');
      }
    } else if (Number.isFinite(saved) && saved >= min) {
      element.style.height = Math.min(limitOf(element, min, max), saved) + 'px';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axis, panel, widthProperty, storageKey, restoreMin, restoreMax]);

  // Keep aria-valuemax/aria-valuenow in sync with the rendered layout.
  const syncMax = typeof max === 'number' ? max : null;
  useIsomorphicLayoutEffect(() => {
    const handle = handleRef.current;
    const element = resolveTarget(handle);
    if (!handle || !element) return;
    const sync = () => {
      const current = latest.current;
      const limit = limitOf(element, current.min, current.max);
      const now =
        axis === 'horizontal'
          ? Math.max(current.min, Math.min(element.offsetWidth, limit))
          : Math.round(element.offsetHeight);
      setMetrics((previous) =>
        previous && previous.max === limit && previous.now === now ? previous : { max: limit, now },
      );
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    observer?.observe(element, { box: 'border-box' });
    // Function limits depend on the parent's size (canvas detail width).
    if (axis === 'horizontal' && typeof latest.current.max === 'function' && element.parentElement) {
      observer?.observe(element.parentElement);
    }
    sync();
    return () => observer?.disconnect();
    // `latest` carries the current limits for function callbacks; only numeric limits re-run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axis, panel, min, syncMax, widthProperty, storageKey]);

  // If the handle disappears while dragging (layout switch mid-drag), restore the
  // starting size and collapse preview so the panel is not left in a half state.
  useIsomorphicLayoutEffect(() => {
    const target = resolveTarget(handleRef.current);
    return () => {
      const active = drag.current;
      if (!active) return;
      drag.current = null;
      if (target) restoreStartStyle(target, active.startStyle);
      previewRef.current?.(active.startCollapsed);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axis, panel, widthProperty]);

  function rollbackDrag(active: DragState, target: HTMLElement | null) {
    if (target) restoreStartStyle(target, active.startStyle);
    if (collapse) collapse.onPreview(active.startCollapsed);
  }

  function updateDrag(
    active: DragState,
    handle: HTMLDivElement,
    target: HTMLElement | null,
    clientX: number,
    clientY: number,
  ): number {
    if (axis === 'horizontal') {
      const width = active.startSize + direction * (clientX - active.startCoordinate);
      if (!collapse) {
        if (target) active.size = previewSize(target, width);
        return width;
      }
      const next = sidebarSnap(width, min, active.collapsed, active.anchor);
      active.anchor = next.anchor;
      if (active.collapsed !== next.collapsed) {
        active.collapsed = next.collapsed;
        if (next.collapsed) handle.blur();
        collapse.onPreview(next.collapsed);
      }
      handle.dataset.resizing = next.collapsed || width < min ? 'snap' : 'free';
      if (!next.collapsed && target) active.size = previewSize(target, width);
      return width;
    }
    const height = active.startSize - (clientY - active.startCoordinate);
    if (target) active.size = previewSize(target, height);
    return height;
  }

  function finishDrag(
    pointerId: number,
    handle: HTMLDivElement,
    release?: { clientX: number; clientY: number },
  ) {
    const active = drag.current;
    if (active?.pointerId !== pointerId) return;
    drag.current = null;
    const target = resolveTarget(handle);
    if (axis === 'horizontal') {
      if (collapse) {
        if (!release) {
          rollbackDrag(active, target);
        } else {
          const width = updateDrag(active, handle, target, release.clientX, release.clientY);
          if (active.collapsed && active.startCollapsed) {
            // Still collapsed after dragging: keep the pre-drag width, do not commit.
            if (target) restoreStartStyle(target, active.startStyle);
          } else {
            // Collapsing from expanded persists the minimum width; expanding persists the new width.
            if (target) commitSize(target, active.collapsed ? min : width);
            collapse.onCommit(active.collapsed);
          }
        }
      } else if (!release) {
        rollbackDrag(active, target);
      } else if (target && active.size !== undefined) {
        // Persist the last previewed width once instead of writing on every pointermove.
        persistSize(active.size);
      }
    } else if (!release) {
      rollbackDrag(active, target);
    } else if (target) {
      // Pointer release keeps the last previewed height (or the current one if never moved).
      persistSize(active.size ?? readSize(target));
    }
    delete handle.dataset.resizing;
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    const handle = event.currentTarget;
    const target = resolveTarget(handle);
    if (!target || drag.current || event.button !== 0) return;
    // Avoid the browser starting a native drag from the old pointer position once the separator moves.
    if (collapse) event.preventDefault();
    if (!collapse?.collapsed) handle.focus({ preventScroll: true });
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // Capture is best-effort; dragging still works while the pointer stays on the handle.
    }
    const startSize = readSize(target);
    drag.current = {
      pointerId: event.pointerId,
      startCoordinate: axis === 'horizontal' ? event.clientX : event.clientY,
      startSize,
      startStyle: readStartStyle(target),
      startCollapsed: collapse?.collapsed ?? false,
      collapsed: collapse?.collapsed ?? false,
      anchor: startSize,
      size: undefined,
    };
    handle.dataset.resizing = '';
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    const handle = event.currentTarget;
    updateDrag(active, handle, resolveTarget(handle), event.clientX, event.clientY);
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    finishDrag(event.pointerId, event.currentTarget, {
      clientX: event.clientX,
      clientY: event.clientY,
    });
  }

  function handlePointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    finishDrag(event.pointerId, event.currentTarget);
  }

  function handleLostPointerCapture(event: ReactPointerEvent<HTMLDivElement>) {
    finishDrag(event.pointerId, event.currentTarget);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (drag.current) return;
    if (axis === 'horizontal') {
      const element = resolveTarget(handleRef.current);
      const width = element?.offsetWidth;
      if (!element || !width || collapse?.collapsed) return;
      let next: number;
      switch (event.key) {
        case 'ArrowLeft':
          next = width - direction * KEYBOARD_STEP;
          break;
        case 'ArrowRight':
          next = width + direction * KEYBOARD_STEP;
          break;
        case 'Home':
          next = min;
          break;
        case 'End':
          next = INFINITY;
          break;
        default:
          return;
      }
      commitSize(element, next);
      event.preventDefault();
      return;
    }
    const element = resolveTarget(handleRef.current);
    if (!element) return;
    const height = element.offsetHeight;
    let next: number;
    switch (event.key) {
      case 'ArrowUp':
        next = height + KEYBOARD_STEP;
        break;
      case 'ArrowDown':
        next = height - KEYBOARD_STEP;
        break;
      case 'Home':
        next = min;
        break;
      case 'End':
        next = limitOf(element, min, max);
        break;
      default:
        return;
    }
    commitSize(element, next);
    event.preventDefault();
  }

  const collapsed = collapse?.collapsed ?? false;
  return {
    handleRef,
    collapsed,
    handleProps: {
      'aria-valuemin': min,
      ...(metrics ? { 'aria-valuemax': metrics.max, 'aria-valuenow': metrics.now } : {}),
      tabIndex: collapsed ? -1 : 0,
      // With collapse enabled the old markup rendered aria-hidden="false" while expanded
      // and "true" while collapsed; without collapse the attribute is absent.
      'aria-hidden': collapse ? collapse.collapsed : undefined,
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerCancel,
      onLostPointerCapture: handleLostPointerCapture,
      onKeyDown: handleKeyDown,
    },
  };
}
