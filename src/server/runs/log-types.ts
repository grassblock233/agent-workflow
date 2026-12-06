import type { DiscussionEntry } from '../../shared/conversation.ts';

export type RunStatus = 'running' | 'waiting' | 'completed' | 'cancelled' | 'interrupted' | 'failed';

export type LogEntry = {
    id: number;
    time: string;
    kind: 'run' | 'phase' | 'node' | 'tool' | 'approval' | 'question' | 'effect';
    state?: 'started' | 'done' | 'failed' | 'waiting' | 'approved' | 'denied';
    title: string;
    phase: string;
    round: number;
    step?: string;
    agentId?: string;
    role?: string;
    task?: string;
    topic?: string;
    discussionRound?: number;
    tool?: string;
    callId?: string;
    questionId?: string;
    command?: string;
    cwd?: string;
    reason?: string;
    detail?: string;
    exitCode?: number | null;
    discussion?: DiscussionEntry;
};

