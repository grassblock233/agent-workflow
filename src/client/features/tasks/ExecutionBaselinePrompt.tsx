import {useId, useLayoutEffect, useRef, useState, type RefObject} from 'react';
import {active, api, type Question, type Snapshot} from './model';

type Props = {
    snapshot?: Snapshot;
    suspended: boolean;
    refresh: () => void;
    fallbackFocus: RefObject<HTMLElement | null>;
    onAnswered?: () => void;
};

export default function ExecutionBaselinePrompt({snapshot, ...props}: Props) {
    const run = snapshot?.run;
    if (!run || run.kind !== 'execution' || !active(run)) return null;
    const question = snapshot.questions.find(q => q.runId === run.runId
        && q.kind === 'business' && q.id === `${run.runId}/git-baseline/empty-commit`);
    return question ? <BaselineDecision key={question.id} question={question} {...props}/> : null;
}

function BaselineDecision({question, suspended, refresh, fallbackFocus, onAnswered}: Omit<Props, 'snapshot'> & {question: Question}) {
    const [state, setState] = useState<'open' | 'later' | 'answered'>('open');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const posting = useRef(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const title = useRef<HTMLHeadingElement>(null);
    const titleId = useId();
    const descriptionId = useId();
    const open = state === 'open' && !suspended;

    useLayoutEffect(() => {
        if (!open || !dialog.current) return;
        const modal = dialog.current;
        const opener = document.activeElement;
        const button = trigger.current;
        modal.showModal();
        title.current?.focus();
        return () => {
            modal.close();
            // The pending-question button can disappear on answer or on the next poll.
            if (opener instanceof HTMLElement && opener.isConnected && opener !== button && opener !== document.body) opener.focus();
            else fallbackFocus.current?.focus();
        };
    }, [open, fallbackFocus]);

    useLayoutEffect(() => {
        if (state === 'later' && !suspended) trigger.current?.focus();
    }, [state, suspended]);

    function later() {
        if (!posting.current) setState('later');
    }

    async function answer(value: '同意' | '拒绝') {
        if (posting.current) return;
        posting.current = true;
        setBusy(true);
        setError('');
        try {
            await api.answer(question, value);
            setState('answered');
            onAnswered?.();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : '提交答复失败，请重试。');
            posting.current = false;
        } finally {
            setBusy(false);
            refresh();
        }
    }

    if (state === 'answered') return null;
    return <>
        <button ref={trigger} type="button" className="tasks-ghost tasks-baseline-trigger" aria-haspopup="dialog"
                onClick={() => setState('open')}>待确认：首次空提交</button>
        {open && <dialog ref={dialog} className="tasks-baseline-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}
            onCancel={event => {event.preventDefault(); later();}}>
            <h2 ref={title} id={titleId} tabIndex={-1}>允许创建首次空提交？</h2>
            <p id={descriptionId}>此仓库尚无提交。同意后，后端会在当前分支创建首次空提交，再继续准备执行。拒绝会结束本次执行准备。</p>
            {busy && <p role="status">正在提交答复…</p>}
            {error && <p className="tasks-notice tasks-notice-error" role="alert">{error}</p>}
            <footer>
                <button type="button" className="tasks-ghost" disabled={busy} onClick={later}>稍后处理</button>
                <button type="button" className="tasks-ghost" disabled={busy} onClick={() => void answer('拒绝')}>拒绝</button>
                <button type="button" className="tasks-primary" disabled={busy} onClick={() => void answer('同意')}>同意</button>
            </footer>
        </dialog>}
    </>;
}
