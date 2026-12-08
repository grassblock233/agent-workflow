export type TaskResult = {commit: string; summary: string; checks: string[]};
export type TaskResults = Record<number, Record<string, TaskResult>>;
