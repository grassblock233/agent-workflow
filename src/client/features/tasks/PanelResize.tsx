import {useEffect, useRef, type RefObject} from 'react';

export default function PanelResize({panel, side, label, className, minWidth, maxWidth, widthProperty, controls}: {
    panel: RefObject<HTMLElement | null>;
    side: 'left' | 'right';
    label: string;
    className: string;
    minWidth: number;
    maxWidth: number | ((panel: HTMLElement) => number);
    widthProperty: string;
    controls: string;
}) {
    const direction = side === 'right' ? 1 : -1;
    const separator = useRef<HTMLDivElement>(null);
    const drag = useRef<{pointerId: number; startX: number; startWidth: number} | null>(null);

    useEffect(() => {
        const element = panel.current;
        const handle = separator.current;
        if (!element || !handle) return;
        const syncWidth = () => {
            const limit = typeof maxWidth === 'number' ? maxWidth : maxWidth(element);
            handle.setAttribute('aria-valuemax', String(limit));
            handle.setAttribute('aria-valuenow', String(Math.min(element.offsetWidth, limit)));
        };
        const observer = new ResizeObserver(syncWidth);
        observer.observe(element, {box: 'border-box'});
        if (typeof maxWidth === 'function' && element.parentElement) observer.observe(element.parentElement);
        syncWidth();
        return () => observer.disconnect();
    }, [panel, maxWidth]);

    function resize(width: number) {
        const element = panel.current;
        if (!element) return;
        const limit = typeof maxWidth === 'number' ? maxWidth : maxWidth(element);
        element.style.setProperty(widthProperty, `${Math.min(limit, Math.max(minWidth, width))}px`);
    }

    return <div ref={separator} className={`tasks-panel-resize ${className}`} role="separator" tabIndex={0}
        aria-label={label} aria-orientation="vertical" aria-controls={controls}
        aria-valuemin={minWidth}
        onPointerDown={event => {
            if (!panel.current || drag.current || event.button !== 0) return;
            event.currentTarget.focus({preventScroll: true});
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {pointerId: event.pointerId, startX: event.clientX, startWidth: panel.current.offsetWidth};
            event.currentTarget.dataset.resizing = '';
        }}
        onPointerMove={event => {
            const active = drag.current;
            if (active?.pointerId === event.pointerId) resize(active.startWidth + direction * (event.clientX - active.startX));
        }}
        onLostPointerCapture={event => {
            if (drag.current?.pointerId !== event.pointerId) return;
            drag.current = null;
            delete event.currentTarget.dataset.resizing;
        }}
        onKeyDown={event => {
            const width = panel.current?.offsetWidth;
            if (!width) return;
            switch (event.key) {
                case 'ArrowLeft': resize(width - direction * 16); break;
                case 'ArrowRight': resize(width + direction * 16); break;
                case 'Home': resize(minWidth); break;
                case 'End': resize(Infinity); break;
                default: return;
            }
            event.preventDefault();
        }}
    />;
}
