import {useEffect, useRef, type RefObject} from 'react';

const minWidth = 195;
const maxWidth = (width: number) => Math.min(560, Math.floor(width * .44));

export default function SidebarResize({sidebar}: {sidebar: RefObject<HTMLElement | null>}) {
    const separator = useRef<HTMLDivElement>(null);
    const drag = useRef<{id: number; x: number; width: number} | null>(null);

    useEffect(() => {
        const panel = sidebar.current;
        const layout = panel?.parentElement;
        const handle = separator.current;
        if (!panel || !layout || !handle) return;
        const update = () => {
            handle.setAttribute('aria-valuenow', String(panel.offsetWidth));
            handle.setAttribute('aria-valuemax', String(maxWidth(layout.clientWidth)));
        };
        const observer = new ResizeObserver(update);
        observer.observe(panel);
        observer.observe(layout);
        update();
        return () => observer.disconnect();
    }, [sidebar]);

    function resize(width: number) {
        const layout = sidebar.current?.parentElement;
        if (!layout) return;
        const next = Math.max(minWidth, Math.min(maxWidth(layout.clientWidth), Math.round(width)));
        layout.style.setProperty('--sidebar-width', `${next}px`);
    }

    return <div ref={separator} className="wb-sidebar-resize" role="separator" tabIndex={0}
        aria-label="调整左侧栏宽度" aria-orientation="vertical" aria-controls="wb-sidebar" aria-valuemin={minWidth}
        onPointerDown={e => {
            if (!e.isPrimary || e.button !== 0 || drag.current || !sidebar.current) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = {id: e.pointerId, x: e.clientX, width: sidebar.current.offsetWidth};
            e.currentTarget.dataset.dragging = 'true';
        }}
        onPointerMove={e => {
            const start = drag.current;
            if (start?.id === e.pointerId) resize(start.width + e.clientX - start.x);
        }}
        onLostPointerCapture={e => {
            if (drag.current?.id !== e.pointerId) return;
            drag.current = null;
            delete e.currentTarget.dataset.dragging;
        }}
        onKeyDown={e => {
            const panel = sidebar.current;
            if (!panel?.parentElement) return;
            const step = e.shiftKey ? 48 : 16;
            const width = panel.offsetWidth;
            switch (e.key) {
                case 'ArrowLeft': resize(width - step); break;
                case 'ArrowRight': resize(width + step); break;
                case 'Home': resize(minWidth); break;
                case 'End': resize(maxWidth(panel.parentElement.clientWidth)); break;
                default: return;
            }
            e.preventDefault();
        }}/>
}
