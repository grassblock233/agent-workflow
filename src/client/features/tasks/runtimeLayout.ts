import type {Positions} from './model';

export function runtimeLayoutKey(workspaceId: string, runId: string, round: number) {
    return `weave-tasks-runtime-layout/${encodeURIComponent(workspaceId)}/${encodeURIComponent(runId)}/${round}`;
}

export function readRuntimeLayout(key: string): Positions {
    try {
        const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null');
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return Object.fromEntries(Object.entries(value as Record<string, unknown>).flatMap(([id, position]) => {
                if (!position || typeof position !== 'object') return [];
                const {x, y} = position as {x?: unknown; y?: unknown};
                return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? [[id, {x, y}]] : [];
            }));
        }
    } catch { /* Storage is optional. */ }
    return {};
}

export function writeRuntimeLayout(key: string, positions: Positions) {
    try {
        window.localStorage.setItem(key, JSON.stringify(positions));
    } catch { /* The canvas still keeps positions in memory. */ }
}

export function saveRuntimeLayout(key: string, positions: Positions, inMemory?: Positions) {
    const next = {...inMemory, ...readRuntimeLayout(key), ...positions};
    writeRuntimeLayout(key, next);
    return next;
}
