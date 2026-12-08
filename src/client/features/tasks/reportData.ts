import type {LogEntry, RunStatus} from '../../../server/runs/log-types';
export type {LogEntry};
export type LogPage = {entries: LogEntry[]; more: boolean; status: RunStatus};

// Read persisted public events; never infer a node's failure from a run-wide error.
export function selectNodeEvents(entries: LogEntry[], agentId?: string, round?: number) {
    return entries.filter(entry => (round === undefined || entry.round === round)
        && (agentId === undefined || entry.agentId === agentId));
}

export async function readReportPages(read: (after: number) => Promise<LogPage>) {
    const entries: LogEntry[] = [];
    let after = 0;
    for (;;) {
        const page = await read(after);
        for (const entry of page.entries) {
            if (!Number.isSafeInteger(entry.id) || entry.id <= after) throw new Error('报告游标异常，请重新读取。');
            entries.push(entry);
            after = entry.id;
        }
        if (!page.more) return entries;
        if (!page.entries.length) throw new Error('报告分页为空，无法继续读取。');
    }
}
