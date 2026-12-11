import {record, type Complete, type Message} from '../workflow/model.ts';
import type {Json} from '../workflow/graph.ts';
import {hostPrompts} from './agent-prompts.ts';

export class InvalidJsonReply extends Error {
    constructor() {
        super('模型未返回有效的 JSON 对象，无法继续当前步骤。请新建运行后重试。');
    }
}

export function readJsonReply(text: string): Record<string, Json> {
    const trimmed = text.trim();
    // Accept a single complete wrapper, not JSON extracted from arbitrary prose or an ambiguous reply.
    const body = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)?.[1] ?? trimmed;
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw new InvalidJsonReply(); }
    if (!record(parsed)) throw new InvalidJsonReply();
    return parsed as Record<string, Json>;
}

export function completeJson(complete: Complete, report?: (request: Parameters<Complete>[0]) => void): Complete {
    return async request => {
        if (request.jsonObject === false) return complete(request);
        const initial = await complete({...request, jsonObject: true});
        if (initial.kind === 'tools') return initial;
        try {
            readJsonReply(initial.message.content);
            return initial;
        } catch (error) {
            if (!(error instanceof InvalidJsonReply)) throw error;
            report?.(request);
        }
        request.signal.throwIfAborted();
        const instruction = hostPrompts.jsonRetry;
        const [first, ...rest] = request.messages;
        const messages: Message[] = first?.role === 'system'
            ? [{...first, content: `${first.content}\n${instruction}`}, ...rest]
            : [{role: 'system', content: instruction}, ...request.messages];
        const retry = await complete({...request, messages, jsonObject: true, finalReplyOnly: true});
        request.signal.throwIfAborted();
        // Never hand a tool call from the format-only retry to the workflow host.
        try {
            if (retry.kind !== 'reply') throw new InvalidJsonReply();
            readJsonReply(retry.message.content);
        } catch (error) {
            report?.({...request, finalReplyOnly: true});
            throw error;
        }
        return retry;
    };
}
