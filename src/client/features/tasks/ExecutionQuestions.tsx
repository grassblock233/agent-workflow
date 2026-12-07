import {useState} from 'react';
import {active, api, isExecutionBaselineQuestion, type Snapshot} from './model';
import {AskCard} from './RequirementsStage';

export default function ExecutionQuestions({snapshot, busy, perform}: {
    snapshot?: Snapshot;
    busy: boolean;
    perform: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
    const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
    if (!snapshot || !active(snapshot.run)) return null;
    const pending = snapshot.questions.filter(q => q.runId === snapshot.run.runId && q.kind === 'business' &&
        !isExecutionBaselineQuestion(q) && !answered.has(q.id));
    if (!pending.length) return null;

    return <section className="exec-questions" aria-label="执行提问">
        <p className="exec-questions-title" role="status">{pending.length} 项执行提问待回答</p>
        {pending.map(q => <AskCard key={q.id} q={q} busy={busy} showBatchTitle
            onSaveDraft={(target, draft) => perform(() => api.saveAnswerDraft(target, draft))}
            onAnswer={(target, answer) => void perform(async () => {
                await api.answer(target, answer);
                setAnswered(previous => new Set(previous).add(target.id));
            })}/>)}
    </section>;
}
