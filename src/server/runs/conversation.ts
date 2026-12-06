import type {DiscussionEntry} from '../../shared/conversation.ts';
import type {Records} from '../infrastructure/storage.ts';
import {scopedAnalysisVersion, type Run} from './types.ts';

const isText = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);

// Project only named public fields from durable replies; never return whole model results.
export function publicDiscussion(db: Records, run: Run, firstPass = 1): DiscussionEntry[] {
    const result: DiscussionEntry[] = [];
    const read = (key: string) => db.get<Record<string, unknown>>('value', `${run.id}/reply/${key}`);
    for (let pass = firstPass; pass <= run.round; pass++) {
        for (const [host, stage, kind] of [['host', 'design', 'participant'], ['review_host', 'review', 'review_participant']] as const) {
            const room = `${pass}/${host}`;
            const topics = read(`${room}/agenda`)?.topics;
            if (!isTextList(topics) || !topics.length) continue;
            const members = new Set(run.graph.nodes.filter(n => n.kind === kind).map(n => n.id));
            const base = {pass, stage, speakerId: host};
            result.push({...base, id: `${room}/agenda`, kind: 'agenda', topics});
            for (const [i, topic] of topics.entries()) {
                for (let round = 1; round <= run.graph.maxRoundsPerTopic; round++) {
                    const key = `${room}/${i}/${round}`;
                    const context = {...base, topic, round};
                    const selected = read(`${key}/select`)?.speakers;
                    if (!isTextList(selected) || !selected.length || new Set(selected).size !== selected.length || !selected.every(id => members.has(id))) break;
                    result.push({...context, id: `${key}/select`, kind: 'selection', speakerIds: selected});
                    for (const speakerId of selected) {
                        const id = `${key}/${speakerId}`;
                        const text = read(id)?.text;
                        if (!isText(text)) break;
                        result.push({...context, id, kind: 'speech', speakerId, text});
                    }
                    const decision = read(`${key}/decide`);
                    if (typeof decision?.converged !== 'boolean' || !isText(decision.summary)) break;
                    result.push({...context, id: `${key}/decide`, kind: decision.converged ? 'summary' : 'disagreement', text: decision.summary});
                    if (decision.converged) break;
                    const ruling = read(`${key}/summary`)?.summary;
                    if (isText(ruling)) result.push({...context, id: `${key}/summary`, kind: 'ruling', text: ruling});
                }
            }
            const verdict = stage === 'review' ? read(`verdict/${pass}`) : undefined;
            if (typeof verdict?.passed === 'boolean' && isTextList(verdict.issues) && verdict.passed === !verdict.issues.length) {
                const outcome = verdict.passed ? '规格审查通过。' : `规格需返工：\n${verdict.issues.join('\n')}`;
                const suggestions = run.graphVersion === scopedAnalysisVersion && isTextList(verdict.suggestions) && verdict.suggestions.length
                    ? `\n\n可选建议\n${verdict.suggestions.join('\n')}` : '';
                result.push({...base, id: `verdict/${pass}`, kind: 'verdict', text: outcome + suggestions});
            }
        }
    }
    return result;
}
