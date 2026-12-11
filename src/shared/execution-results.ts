export type TaskResult = {commit: string; summary: string; checks: string[]};
export type TaskResults = Record<number, Record<string, TaskResult>>;

export type MergeResult = {commit: string; summary: string};
export type ReviewResult = {
    reviewedCommit: string;
    verdict: 'passed' | 'failed';
    items: {check: string; passed: boolean; evidence: string}[];
    issues: string[];
    suggestions: string[];
    noTestsReason?: string;
};
export type MergeResults = Record<number, MergeResult>;
export type ReviewResults = Record<number, ReviewResult>;
