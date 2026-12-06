export type ChoiceQuestion = { question: string; options: string[] };
export type ChoiceAnswer = { option: number } | { custom: string };
export type AnswerDraft = { index: number; answers: (ChoiceAnswer | null)[] };

export function validQuestions(items: unknown): items is ChoiceQuestion[] {
    return Array.isArray(items) && items.length > 0 && items.length <= 24 && items.every(q => q && Object.keys(q).length === 2 && typeof q.question === 'string' && q.question.trim() && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 12 && q.options.every((s: unknown) => typeof s === 'string' && s.trim()) && new Set(q.options.map((s: string) => s.trim())).size === q.options.length);
}

export function validAnswer(q: ChoiceQuestion, a: unknown, draft = false): a is ChoiceAnswer {
    if (!a || typeof a !== 'object' || Object.keys(a).length !== 1) return false;
    return 'option' in a ? typeof a.option === 'number' && Number.isInteger(a.option) && a.option >= 0 && a.option < q.options.length : 'custom' in a && typeof a.custom === 'string' && (draft || !!a.custom.trim());
}

export type DiscussionEntry = {
    order?: number;
    id: string;
    kind: 'agenda' | 'selection' | 'speech' | 'summary' | 'disagreement' | 'ruling' | 'verdict';
    speakerId: string;
    pass: number;
    stage: 'design' | 'review';
    topic?: string;
    round?: number;
    text?: string;
    topics?: string[];
    speakerIds?: string[];
};

export type AnalysisConversation = {
    request?: string;
    draft?: string;
    questions: {
        id: string;
        agentId?: string;
        question: string;
        items?: ChoiceQuestion[];
        order?: number;
        answerOrder?: number;
        answer?: string
    }[];
    discussion: DiscussionEntry[];
};
