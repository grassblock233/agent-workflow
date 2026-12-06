import {useEffect, useRef, useState} from 'react';
import {active, api, ApiError, collectReview, type Reviews, type Run, type RunGraph, type Snapshot} from './model';

export function useRun(id: string) {
    const [snapshot, setSnapshot] = useState<Snapshot>();
    const [error, setError] = useState<{id: string; text: string}>();
    const [reviews, setReviews] = useState<{id: string; data: Reviews}>();
    const retry = useRef<() => void>(() => {});
    useEffect(() => {
        if (!id) return;
        const controller = new AbortController();
        const {signal} = controller;
        let timer: number | undefined;
        let pending = false;
        let dirty = false;
        function remember(run: Run, graph: RunGraph) {
            if (!run.review || run.revision !== graph.revision) return;
            setReviews(prev => {
                const base = prev?.id === id ? prev.data : {};
                const data = collectReview(run, graph, base);
                return data === base ? prev : {id, data};
            });
        }
        async function poll() {
            if (pending || signal.aborted) return;
            pending = true;
            dirty = false;
            let again = true;
            let delay = 1200;
            try {
                const [before, graph, questions] = await Promise.all([api.run(id, signal), api.graph(id, signal), api.questions(id, signal)]);
                const after = await api.run(id, signal);
                if (signal.aborted) return;
                remember(before, graph);
                if (after.revision !== before.revision) remember(after, graph);
                if (graph.revision !== after.revision || before.revision !== after.revision) { delay = 120; return; }
                setSnapshot(prev => prev?.run.runId === id && prev.run.revision === after.revision
                    && prev.graph.instances.map(i => i.id).join('|') === graph.instances.map(i => i.id).join('|')
                    && prev.questions.map(q => q.id).join('|') === questions.map(q => q.id).join('|')
                    ? prev : {run: after, graph, questions});
                setError(undefined);
                again = active(after);
            } catch (e) {
                if (signal.aborted) return;
                setError({id, text: e instanceof Error ? e.message : String(e)});
                again = !(e instanceof ApiError && e.status === 404);
                delay = 2500;
            } finally {
                pending = false;
                if (!signal.aborted && (dirty || again)) timer = window.setTimeout(poll, dirty ? 0 : delay);
            }
        }
        retry.current = () => {
            window.clearTimeout(timer);
            if (pending) dirty = true;
            else void poll();
        };
        void poll();
        return () => { controller.abort(); window.clearTimeout(timer); retry.current = () => {}; };
    }, [id]);
    return {
        snapshot: snapshot?.run.runId === id ? snapshot : undefined,
        error: error?.id === id ? error.text : '',
        reviews: reviews?.id === id ? reviews.data : {},
        refresh: () => retry.current(),
    };
}
